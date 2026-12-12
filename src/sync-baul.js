'use strict';
/**
 * Baúl sincronizado entre instalaciones (PC local <-> VPS). Ver docs/SYNC_BAUL.md.
 *
 * - El principal (VPS) atiende POST /api/cuentas/sync; el cliente (PC) le manda
 *   su estado cada `cadaSeg` y al momento cuando cambia algo de su baúl.
 * - Cada intercambio va cifrado con `baulSync.clave` (la misma en los dos
 *   config.json): scrypt + AES-256-GCM, el cifrado del baúl exportable. Lleva
 *   hora y un número de un solo uso: uno viejo o repetido se rechaza.
 * - Un dueño por cuenta: la que está asignada en una instalación es de esa
 *   instalación; la otra la ve como `remota` y no la asigna ni la elimina.
 *   La credencial buena es la del dueño; si nadie la usa, gana la más reciente.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const baul = require('./baul');

const VENTANA_MS = 5 * 60 * 1000;
const TIPO = 'sync-baul';
const fallo = (msg, http = 400) => Object.assign(new Error(msg), { http });
const huella = (txt) => crypto.createHash('sha256').update(String(txt)).digest('hex');
const ahoraIso = () => new Date().toISOString();

function claveDe(cfg) {
  const k = cfg.baulSync && cfg.baulSync.clave;
  return k && String(k).length >= baul.CLAVE_MIN ? String(k) : null;
}
const esCliente = (cfg) => !!claveDe(cfg) && !!(cfg.baulSync && cfg.baulSync.url);
const esPrincipal = (cfg) => !!claveDe(cfg) && !esCliente(cfg);

// ---------------------------------------------------------------- sobres

function sellar(objeto, cfg) {
  const datos = { ...objeto, tipo: TIPO, ts: Date.now(), nonce: crypto.randomBytes(12).toString('hex') };
  return { formato: baul.FORMATO, version: baul.VERSION, creado: ahoraIso(), ...baul.cifrar(datos, claveDe(cfg)) };
}

const vistos = new Map();   // nonce -> cuándo se vio (solo en memoria)

function abrir(sobre, cfg, ahora = Date.now()) {
  const clave = claveDe(cfg);
  if (!clave) throw fallo('El baúl sincronizado no está configurado aquí.', 404);
  let d;
  try { d = baul.descifrar(sobre, clave); } catch { throw fallo('La clave del baúl sincronizado no coincide en las dos instalaciones.', 403); }
  if (!d || d.tipo !== TIPO) throw fallo('Sobre de sincronización no válido.', 400);
  if (!Number.isFinite(d.ts) || Math.abs(ahora - d.ts) > VENTANA_MS) {
    throw fallo('Sobre caducado: revisa que la hora de las dos máquinas sea correcta.', 409);
  }
  for (const [n, t] of vistos) if (ahora - t > 2 * VENTANA_MS) vistos.delete(n);
  if (!d.nonce || vistos.has(d.nonce)) throw fallo('Sobre repetido: se ignora.', 409);
  vistos.set(d.nonce, ahora);
  return d;
}

// ---------------------------------------------------------------- estado local

/** Recalcula la huella de la credencial vigente de cada cuenta (la del proyecto si está asignada). */
function refrescarHuellas(store) {
  for (const c of store.listarCuentas()) {
    if (c.estado === 'conectando') continue;
    const txt = baul.credencialVigente(store, c);
    if (!txt) continue;
    const h = huella(txt);
    if (h !== c.cred_huella) store.marcarSyncCuenta(c.id, { cred_huella: h, cred_at: ahoraIso() });
  }
}

function describir(store, c, conCredencial) {
  const o = {
    id: c.id, proveedor: c.proveedor, etiqueta: c.etiqueta,
    cuenta_email: c.cuenta_email || null, plan: c.plan || null,
    created_at: c.created_at, updated_at: c.updated_at,
    asignada: c.estado === 'asignada',
    cred_huella: c.cred_huella || null, cred_at: c.cred_at || null,
    limites: store.listarLimitesCuenta(c.id, c.proveedor).map((l) => ({
      tipo: l.tipo, utilizacion: l.utilizacion, reinicia_en: l.reinicia_en,
      estado: l.estado, sobreuso: !!l.sobreuso, visto_en: l.visto_en
    }))
  };
  if (conCredencial) {
    const txt = baul.credencialVigente(store, c);
    if (txt) o.credencial = txt;
  }
  return o;
}

const sincronizables = (store) => store.listarCuentas().filter((c) => c.estado !== 'conectando');

function valida(r) {
  return r && typeof r.id === 'string' && /^[\w.-]{1,80}$/.test(r.id)
    && (r.proveedor === 'claude' || r.proveedor === 'codex')
    && String(r.etiqueta || '').trim()
    && (r.credencial === undefined || (typeof r.credencial === 'string' && r.credencial.length < 64 * 1024));
}

/**
 * Aplica aquí el estado de la otra instalación (`origen`). Devuelve qué cambió
 * y los conflictos que el usuario tiene que resolver.
 */
function fusionar(store, cfg, { cuentas = [], borradas = [] }, origen) {
  const res = { nuevas: 0, actualizadas: 0, credenciales: 0, borradas: 0, conflictos: [] };
  store.aplicandoSync = true;   // estos cambios no disparan otra sincronización
  try {
    for (const b of Array.isArray(borradas) ? borradas : []) {
      if (!b || typeof b.id !== 'string') continue;
      const l = store.getCuenta(b.id);
      if (!l) { if (!store.cuentaBorrada(b.id)) store.borrarCuenta(b.id); continue; }
      if (l.estado === 'asignada') {
        res.conflictos.push(`«${l.etiqueta}» se eliminó en ${origen}, pero aquí está asignada a un proyecto: se conserva.`);
        continue;
      }
      try { fs.rmSync(l.session_dir, { recursive: true, force: true }); } catch { /* da igual */ }
      store.borrarCuenta(l.id);
      res.borradas += 1;
    }

    for (const r of Array.isArray(cuentas) ? cuentas : []) {
      if (!valida(r) || store.cuentaBorrada(r.id)) continue;   // eliminada aquí: ya viaja como borrada
      const l = store.getCuenta(r.id);
      const remota = r.asignada ? origen : null;

      if (!l) {
        if (!r.credencial) continue;   // llegará cuando la otra parte la mande
        try { JSON.parse(r.credencial); } catch { continue; }
        const dir = path.join(cfg.dataDir, 'cuentas', r.id, 'session');
        baul.escribirCredencial(r.proveedor, dir, r.credencial);
        store.crearCuenta({ id: r.id, proveedor: r.proveedor, etiqueta: String(r.etiqueta).trim().slice(0, 80), sessionDir: dir });
        store.updateCuenta(r.id, { estado: 'libre', cuenta_email: r.cuenta_email || null, plan: r.plan || null });
        const h = huella(r.credencial);
        store.marcarSyncCuenta(r.id, { remota, cred_huella: h, cred_at: r.cred_at || ahoraIso(), huella_sync: h });
        for (const lim of r.limites || []) store.guardarLimiteCuentaSync(lim, r.id, r.proveedor);
        res.nuevas += 1;
        continue;
      }

      // Nombre, correo y plan: gana el cambio más reciente.
      const cambios = {};
      if (String(r.updated_at || '') > String(l.updated_at || '')) {
        for (const k of ['etiqueta', 'cuenta_email', 'plan']) if (r[k] && r[k] !== l[k]) cambios[k] = String(r[k]).slice(0, 120);
      }
      if (Object.keys(cambios).length) { store.updateCuenta(l.id, cambios); res.actualizadas += 1; }

      // Quién la usa.
      if (r.asignada && l.estado === 'asignada') {
        res.conflictos.push(`«${l.etiqueta}» está asignada aquí y en ${origen} a la vez: libérala en una de las dos.`);
      }
      if ((l.remota || null) !== remota) store.marcarSyncCuenta(l.id, { remota });

      // Credencial: manda el dueño; si nadie la usa, la más reciente.
      if (r.credencial && huella(r.credencial) !== l.cred_huella) {
        const manda = l.estado !== 'asignada'
          && (r.asignada || !l.cred_huella || String(r.cred_at || '') >= String(l.cred_at || ''));
        let ok = false;
        try { JSON.parse(r.credencial); ok = true; } catch { /* dañada: se ignora */ }
        if (manda && ok) {
          baul.escribirCredencial(l.proveedor, l.session_dir, r.credencial);
          const h = huella(r.credencial);
          store.marcarSyncCuenta(l.id, { cred_huella: h, cred_at: r.cred_at || ahoraIso(), huella_sync: h });
          res.credenciales += 1;
        }
      } else if (r.cred_huella && r.cred_huella === l.cred_huella && l.huella_sync !== r.cred_huella) {
        store.marcarSyncCuenta(l.id, { huella_sync: r.cred_huella });   // la otra parte ya la tiene
      }

      // Límites de uso: el más reciente (el dueño es quien los consulta).
      for (const lim of r.limites || []) store.guardarLimiteCuentaSync(lim, l.id, l.proveedor);
    }
  } finally {
    store.aplicandoSync = false;
  }
  return res;
}

// ---------------------------------------------------------------- principal

/** El principal atiende un intercambio: aplica lo del cliente y le devuelve su estado. */
function atender(store, cfg, sobre) {
  if (!esPrincipal(cfg)) throw fallo('Esta instalación no es la principal del baúl sincronizado.', 404);
  const d = abrir(sobre, cfg);
  const origen = String(d.origen || 'otra instalación').slice(0, 60);
  refrescarHuellas(store);
  const resumen = fusionar(store, cfg, d, origen);
  const suyas = new Map((Array.isArray(d.cuentas) ? d.cuentas : []).filter(valida).map((c) => [c.id, c]));
  const cuentas = sincronizables(store).map((c) => {
    const s = suyas.get(c.id);
    const mando = c.estado === 'asignada' || !s || !s.cred_huella
      || (!s.asignada && String(c.cred_at || '') >= String(s.cred_at || ''));
    return describir(store, c, mando && (!s || s.cred_huella !== c.cred_huella));
  });
  store.event('baul.sync', null, { origen, nuevas: resumen.nuevas, credenciales: resumen.credenciales, borradas: resumen.borradas, conflictos: resumen.conflictos.length });
  return { sobre: sellar({ origen: cfg.nombre || 'principal', cuentas, borradas: store.listarCuentasBorradas() }, cfg), resumen };
}

// ---------------------------------------------------------------- cliente

async function intercambiar(store, cfg, fetchFn = fetch) {
  refrescarHuellas(store);
  const cuentas = sincronizables(store).map((c) => describir(store, c, !!c.cred_huella && c.cred_huella !== c.huella_sync));
  const sobre = sellar({ origen: cfg.nombre || 'cliente', cuentas, borradas: store.listarCuentasBorradas() }, cfg);
  const url = `${String(cfg.baulSync.url).replace(/\/+$/, '')}/api/cuentas/sync`;
  const r = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sobre }),
    signal: AbortSignal.timeout(30000)
  });
  let j = {};
  try { j = await r.json(); } catch { /* respuesta vacía */ }
  if (!r.ok) throw fallo(j.error || `el principal respondió ${r.status}`, r.status);
  const d = abrir(j.sobre, cfg);
  return { origen: String(d.origen || 'principal').slice(0, 60), resumen: fusionar(store, cfg, d, String(d.origen || 'principal').slice(0, 60)) };
}

/** Bucle del cliente y estado para la interfaz. */
class SyncBaul {
  constructor(store, cfg, { fetchFn = fetch } = {}) {
    this.store = store;
    this.cfg = cfg;
    this.fetchFn = fetchFn;
    this.estado = { rol: null, ultimoOk: null, error: null, conflictos: [], con: null };
    this.enCurso = null;
    this.otraVez = false;
    this.temporizador = null;
    this.pendiente = null;
  }

  /** Se lee de la configuración cada vez: se puede activar o cambiar sin reiniciar. */
  get rol() { return esCliente(this.cfg) ? 'cliente' : esPrincipal(this.cfg) ? 'principal' : null; }

  arrancar() {
    this.parar();
    if (this.rol !== 'cliente') return;
    const cada = Math.max(30, Number(this.cfg.baulSync.cadaSeg) || 120) * 1000;
    setTimeout(() => this.ahora().catch(() => {}), 10000).unref();
    this.temporizador = setInterval(() => this.ahora().catch(() => {}), cada);
    this.temporizador.unref();
  }

  parar() { if (this.temporizador) clearInterval(this.temporizador); this.temporizador = null; }

  /** Estado para la interfaz: nunca la clave. */
  resumen() {
    const b = this.cfg.baulSync || {};
    return { ...this.estado, rol: this.rol, configurado: !!claveDe(this.cfg), url: this.rol === 'cliente' ? b.url : null, nombre: this.cfg.nombre || null };
  }

  /**
   * Activar, cambiar o desactivar desde la interfaz. `clave` vacía desactiva;
   * sin `clave`, se conserva la que había. `url` vacía: esta es la principal.
   * Devuelve lo que hay que guardar en config.json.
   */
  configurar({ clave, url } = {}) {
    const actual = this.cfg.baulSync || {};
    const nueva = clave === undefined ? actual.clave : String(clave);
    if (nueva && nueva.length < baul.CLAVE_MIN) throw fallo(`La clave debe tener al menos ${baul.CLAVE_MIN} caracteres.`);
    const dir = String(url || '').trim().replace(/\/+$/, '');
    if (dir && !/^https?:\/\/[^\s/]+(:\d+)?$/i.test(dir)) throw fallo('La dirección del principal es del tipo https://servidor:puerto (sin ruta).');
    const baulSync = nueva ? { ...actual, clave: nueva, url: dir || undefined } : null;
    if (baulSync && !baulSync.url) delete baulSync.url;
    this.cfg.baulSync = baulSync;
    this.estado = { rol: null, ultimoOk: null, error: null, conflictos: [], con: null };
    this.arrancar();
    return baulSync;
  }

  /** Sincroniza ya (si hay una en marcha, espera a que acabe y hace otra). */
  ahora() {
    if (this.rol !== 'cliente') return Promise.resolve(null);
    if (this.enCurso) { this.otraVez = true; return this.enCurso; }
    this.enCurso = (async () => {
      try {
        const out = await intercambiar(this.store, this.cfg, this.fetchFn);
        this.estado = { ...this.estado, ultimoOk: ahoraIso(), error: null, conflictos: out.resumen.conflictos, con: out.origen };
        return out;
      } catch (e) {
        this.estado = { ...this.estado, error: e.message };
        throw e;
      } finally {
        this.enCurso = null;
        if (this.otraVez) { this.otraVez = false; setImmediate(() => this.ahora().catch(() => {})); }
      }
    })();
    return this.enCurso;
  }

  /** Tras un cambio del baúl: sincroniza en unos segundos (agrupa varios cambios seguidos). */
  pronto() {
    if (this.rol !== 'cliente' || this.store.aplicandoSync) return;
    clearTimeout(this.pendiente);
    this.pendiente = setTimeout(() => this.ahora().catch(() => {}), 2000);
    this.pendiente.unref();
  }

  atender(sobre) {
    const out = atender(this.store, this.cfg, sobre);
    this.estado = { ...this.estado, ultimoOk: ahoraIso(), error: null, conflictos: out.resumen.conflictos };
    return out;
  }
}

module.exports = { SyncBaul, atender, intercambiar, fusionar, abrir, sellar, huella, esCliente, esPrincipal };

'use strict';
/**
 * Equipo de instalaciones: el baúl de cuentas compartido entre instalaciones
 * iguales (PC, VPS…) por la red Tailscale. Ver docs/SYNC_BAUL.md.
 *
 * - Ninguna manda: cada una apunta a las otras pegando su «enlace para formar
 *   equipo» y cualquiera inicia un intercambio (cada `cadaSeg` y al momento
 *   cuando cambia su baúl). Para formar equipo, cada una añade a la otra.
 * - Sin clave que escribir: cada instalación tiene un par de claves X25519; el
 *   enlace lleva su dirección, su id y su clave pública. La clave de cada
 *   pareja sale de un intercambio Diffie-Hellman (nunca viaja) y cifra cada
 *   sobre con AES-256-GCM, con hora y número de un solo uso.
 * - Un dueño por cuenta: la asignada en una instalación se ve «en uso en …» en
 *   las demás, que no la asignan ni la eliminan. También mientras la usa un
 *   turno de Sistema (`cuentas.reserva`). La credencial buena es la del dueño; si
 *   nadie la usa, la que se renovó más tarde, y una que funciona solo cede ante
 *   otra comprobada. Una que se sabe caducada no se
 *   manda ni sustituye a nadie (src/salud-cuentas.js). Las eliminadas se eliminan en todas.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const baul = require('./baul');
const salud = require('./salud-cuentas');

const PROTO = 'codex-web-equipo/1';
const VENTANA_MS = 5 * 60 * 1000;
const MAX_SOLICITUDES = 10;
const fallo = (msg, http = 400) => Object.assign(new Error(msg), { http });
const { huella } = salud;
const ahoraIso = () => new Date().toISOString();
const b64u = (buf) => Buffer.from(buf).toString('base64url');

// ---------------------------------------------------------------- identidad y enlaces

/** Id y claves de esta instalación (se crean la primera vez). */
function identidad(store) {
  let id = store.ajusteEquipo('id');
  let privada = store.ajusteEquipo('privada');
  if (!id || !privada) {
    const par = crypto.generateKeyPairSync('x25519');
    id = `inst-${crypto.randomBytes(6).toString('hex')}`;
    privada = par.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    store.ponerAjusteEquipo('id', id);
    store.ponerAjusteEquipo('privada', privada);
  }
  const clavePrivada = crypto.createPrivateKey({ key: Buffer.from(privada, 'base64'), format: 'der', type: 'pkcs8' });
  const publica = b64u(crypto.createPublicKey(clavePrivada).export({ format: 'der', type: 'spki' }));
  return { id, clavePrivada, publica };
}

const limpiarBase = (u) => String(u || '').trim().replace(/\/+$/, '');
const baseValida = (u) => /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(u);

/** «https://host:puerto/#equipo:<id>:<clave pública>» → partes, o error. */
function leerEnlace(texto) {
  const m = /^\s*(https?:\/\/[^\s/#]+)\/?#equipo:(inst-[0-9a-f]{12}):([A-Za-z0-9_-]{40,80})\s*$/i.exec(String(texto || ''));
  if (!m) throw fallo('Ese no es un enlace de equipo: cópialo entero desde el baúl de la otra instalación («Mi enlace»).');
  const base = limpiarBase(m[1]);
  if (!baseValida(base)) throw fallo('La dirección del enlace no es válida.');
  try { crypto.createPublicKey({ key: Buffer.from(m[3], 'base64url'), format: 'der', type: 'spki' }); } catch { throw fallo('La clave del enlace está dañada: vuelve a copiarlo.'); }
  return { base, id: m[2].toLowerCase(), publica: m[3] };
}

function claveDePareja(yo, otroId, otraPublica) {
  const suya = crypto.createPublicKey({ key: Buffer.from(otraPublica, 'base64url'), format: 'der', type: 'spki' });
  const comun = crypto.diffieHellman({ privateKey: yo.clavePrivada, publicKey: suya });
  const sal = [yo.id, otroId].sort().join('|');
  return Buffer.from(crypto.hkdfSync('sha256', comun, sal, PROTO, 32));
}

// ---------------------------------------------------------------- sobres

function sellar(objeto, clave, de, para) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', clave, iv);
  c.setAAD(Buffer.from(`${PROTO}:${de}>${para}`));
  const datos = Buffer.concat([c.update(JSON.stringify({ ...objeto, ts: Date.now(), nonce: crypto.randomBytes(12).toString('hex') }), 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), datos: datos.toString('base64') };
}

const vistos = new Map();   // nonce -> cuándo (solo en memoria)

function abrir(sobre, clave, de, para, ahora = Date.now()) {
  let d;
  try {
    const x = crypto.createDecipheriv('aes-256-gcm', clave, Buffer.from(String(sobre.iv), 'base64'));
    x.setAAD(Buffer.from(`${PROTO}:${de}>${para}`));
    x.setAuthTag(Buffer.from(String(sobre.tag), 'base64'));
    d = JSON.parse(Buffer.concat([x.update(Buffer.from(String(sobre.datos), 'base64')), x.final()]).toString('utf8'));
  } catch {
    throw fallo('No se pudo leer el sobre: la otra instalación cambió de identidad. Quítala y vuelve a añadir su enlace.', 403);
  }
  if (!Number.isFinite(d.ts) || Math.abs(ahora - d.ts) > VENTANA_MS) throw fallo('Sobre caducado: revisa que la hora de las dos máquinas sea correcta.', 409);
  for (const [n, t] of vistos) if (ahora - t > 2 * VENTANA_MS) vistos.delete(n);
  if (!d.nonce || vistos.has(d.nonce)) throw fallo('Sobre repetido: se ignora.', 409);
  vistos.set(d.nonce, ahora);
  return d;
}

// ---------------------------------------------------------------- estado de las cuentas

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

// Las cuentas por API key no se comparten: ni la clave ni que existen.
const sincronizables = (store) => store.listarCuentas().filter((c) => c.estado !== 'conectando' && c.tipo !== 'clave');

/** Una cuenta es de esta instalación si está en un proyecto o la usa un turno de Sistema. */
const mia = (c) => c.estado === 'asignada' || !!c.reserva;
const caducada = (store, c) => (salud.deCuenta(store, c) || {}).estado === 'caducada';

function describir(store, cfg, c, conCredencial) {
  const prueba = salud.leerPrueba(c);
  const o = {
    id: c.id, proveedor: c.proveedor, etiqueta: c.etiqueta,
    cuenta_email: c.cuenta_email || null, plan: c.plan || null,
    created_at: c.created_at, updated_at: c.updated_at,
    // Quién la usa y desde cuándo (lo decide el dueño; viaja de mano en mano).
    en_uso_en: mia(c) ? nombreDe(cfg) : (c.remota || null),
    uso_at: c.uso_at || c.created_at,
    cred_huella: c.cred_huella || null, cred_at: c.cred_at || null,
    // Lo que se vio de esa misma credencial: funciona o caducada, y cuándo.
    prueba: prueba && prueba.huella === c.cred_huella ? { estado: prueba.estado, at: prueba.at } : null,
    limites: store.listarLimitesCuenta(c.id, c.proveedor).map((l) => ({
      tipo: l.tipo, utilizacion: l.utilizacion, reinicia_en: l.reinicia_en,
      estado: l.estado, sobreuso: !!l.sobreuso, visto_en: l.visto_en
    }))
  };
  if (conCredencial && !caducada(store, c)) {
    const txt = baul.credencialVigente(store, c);
    if (txt) o.credencial = txt;
  }
  return o;
}

const nombreDe = (cfg) => String(cfg.nombre || 'codex-web').slice(0, 60);

function valida(r) {
  return r && typeof r.id === 'string' && /^[\w.-]{1,80}$/.test(r.id)
    && (r.proveedor === 'claude' || r.proveedor === 'codex')
    && String(r.etiqueta || '').trim()
    && (r.credencial === undefined || (typeof r.credencial === 'string' && r.credencial.length < 64 * 1024));
}

/** La prueba que manda el otro, si es de fiar en su forma. */
const pruebaDe = (r) => (r.prueba && ['funciona', 'caducada'].includes(r.prueba.estado) && Number.isFinite(Date.parse(r.prueba.at)) ? r.prueba : null);

/** ¿Su credencial debe sustituir a la de aquí? */
function mandaLaSuya(store, l, r, origen) {
  const suya = pruebaDe(r);
  if ((suya && suya.estado === 'caducada') || salud.leer(r.proveedor, r.credencial).muerta) return false;
  const local = baul.credencialVigente(store, l);
  if (!local || !l.cred_huella) return true;
  const nueva = salud.masNueva(l.proveedor, r.credencial, local);
  const posterior = nueva === null ? String(r.cred_at || '') >= String(l.cred_at || '') : nueva;
  // La de aquí no vale: sirve la suya si funciona o es posterior, aunque la cuenta esté en uso aquí.
  if (caducada(store, l)) return posterior || !!suya;
  if (mia(l)) return false;
  if (r.en_uso_en === origen) return true;
  // Una que funciona solo cede ante otra comprobada (una versión anterior no lo dice: decide la fecha).
  const sinProbar = r.prueba !== undefined && !suya && (salud.deCuenta(store, l) || {}).estado === 'funciona';
  return posterior && !sinProbar;
}

const jsonValido = (t) => { try { JSON.parse(t); return true; } catch { return false; } };

/**
 * Aplica aquí lo que cuenta otra instalación (`origen`, su nombre). Devuelve
 * qué cambió y los conflictos que el usuario tiene que resolver.
 */
function fusionar(store, cfg, { cuentas = [], borradas = [] }, origen) {
  const yo = nombreDe(cfg);
  const res = { nuevas: 0, actualizadas: 0, credenciales: 0, borradas: 0, conflictos: [] };
  store.aplicandoSync = true;   // estos cambios no disparan otra sincronización
  try {
    for (const b of Array.isArray(borradas) ? borradas : []) {
      if (!b || typeof b.id !== 'string') continue;
      const l = store.getCuenta(b.id);
      if (!l) { if (!store.cuentaBorrada(b.id)) store.borrarCuenta(b.id); continue; }
      if (mia(l)) {
        res.conflictos.push(`«${l.etiqueta}» se eliminó en ${origen}, pero aquí ${l.estado === 'asignada' ? 'está asignada a un proyecto' : 'la está usando Sistema'}: se conserva.`);
        continue;
      }
      try { fs.rmSync(l.session_dir, { recursive: true, force: true }); } catch { /* da igual */ }
      store.borrarCuenta(l.id);
      res.borradas += 1;
    }

    for (const r of Array.isArray(cuentas) ? cuentas : []) {
      if (!valida(r) || store.cuentaBorrada(r.id)) continue;   // eliminada aquí: ya viaja como borrada
      const l = store.getCuenta(r.id);
      const enUso = r.en_uso_en && r.en_uso_en !== yo ? String(r.en_uso_en).slice(0, 60) : null;

      if (!l) {
        if (!r.credencial || !jsonValido(r.credencial)) continue;   // llegará cuando la manden
        const dir = path.join(cfg.dataDir, 'cuentas', r.id, 'session');
        baul.escribirCredencial(r.proveedor, dir, r.credencial);
        store.crearCuenta({ id: r.id, proveedor: r.proveedor, etiqueta: String(r.etiqueta).trim().slice(0, 80), sessionDir: dir });
        store.updateCuenta(r.id, { estado: 'libre', cuenta_email: r.cuenta_email || null, plan: r.plan || null });
        store.marcarSyncCuenta(r.id, { remota: enUso, uso_at: r.uso_at || ahoraIso(), cred_huella: huella(r.credencial), cred_at: r.cred_at || ahoraIso() });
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

      // Quién la usa: manda el cambio de dueño más reciente.
      const usoLocal = l.uso_at || l.created_at;
      if (mia(l)) {
        if (enUso && String(r.uso_at || '') > String(usoLocal)) {
          res.conflictos.push(`«${l.etiqueta}» se está usando aquí y en ${enUso} a la vez: déjala solo en una de las dos.`);
        } else if (!enUso && String(r.uso_at || '') > String(usoLocal)) {
          // Se soltó en otra después de cogerla aquí: sigue siendo de aquí, con fecha nueva para que se sepa.
          store.marcarSyncCuenta(l.id, { uso_at: ahoraIso() });
        }
      } else if ((r.en_uso_en === origen) !== (l.remota === origen)) {
        // De lo que hace ella misma, cada una sabe más que nadie: no decide la fecha.
        store.marcarSyncCuenta(l.id, { remota: enUso, uso_at: r.uso_at || usoLocal });
      } else if (String(r.uso_at || '') > String(usoLocal) || (!l.uso_at && (l.remota || null) !== enUso)) {
        store.marcarSyncCuenta(l.id, { remota: enUso, uso_at: r.uso_at || usoLocal });
      }

      // Credencial: la del dueño; si nadie la usa, la que se renovó más tarde. Nunca una caducada.
      if (r.credencial && huella(r.credencial) !== l.cred_huella && jsonValido(r.credencial)) {
        if (mandaLaSuya(store, l, r, origen)) {
          const proyecto = l.estado === 'asignada' && l.project_id ? store.getProject(l.project_id) : null;
          for (const dir of [proyecto && proyecto.session_dir, l.session_dir]) if (dir) baul.escribirCredencial(l.proveedor, dir, r.credencial, { respaldo: true });
          store.marcarSyncCuenta(l.id, { cred_huella: huella(r.credencial), cred_at: r.cred_at || ahoraIso() });
          res.credenciales += 1;
        }
      }

      // Lo que el otro vio de la misma credencial también vale aquí.
      const p = pruebaDe(r);
      const local = store.getCuenta(l.id);
      const sabida = salud.leerPrueba(local);
      if (p && r.cred_huella === local.cred_huella && !(sabida && sabida.huella === r.cred_huella && sabida.at >= p.at)) {
        store.marcarSyncCuenta(l.id, { prueba: JSON.stringify({ huella: r.cred_huella, estado: p.estado, at: p.at }) });
      }

      for (const lim of r.limites || []) store.guardarLimiteCuentaSync(lim, l.id, l.proveedor);
    }
  } finally {
    store.aplicandoSync = false;
  }
  return res;
}

// ---------------------------------------------------------------- el equipo

class Equipo {
  constructor(store, cfg, { fetchFn = fetch, tailscaleBin = null } = {}) {
    this.store = store;
    this.cfg = cfg;
    this.fetchFn = fetchFn;
    this.tailscaleBin = tailscaleBin;
    this.yo = identidad(store);
    this.enCurso = new Map();     // id del miembro -> promesa del intercambio
    this.conflictos = [];
    this.temporizador = null;
    this.pendiente = null;
  }

  // ---------- quién soy

  base() { return limpiarBase(this.store.ajusteEquipo('enlace') || ''); }

  enlace() {
    const b = this.base();
    return b ? `${b}/#equipo:${this.yo.id}:${this.yo.publica}` : null;
  }

  ponerBase(texto) {
    const b = limpiarBase(texto);
    if (!baseValida(b)) throw fallo('La dirección es del tipo http(s)://equipo.tu-red.ts.net:puerto, sin ruta.');
    this.store.ponerAjusteEquipo('enlace', b);
    return this.enlace();
  }

  /** Dirección probable de esta instalación en Tailscale (su nombre y el puerto de la app). */
  sugerencia() {
    if (this.base()) return Promise.resolve(this.base());
    // Si solo escucha dentro de la máquina (como el VPS, detrás de `tailscale
    // serve`), su nombre en Tailscale con este puerto no llevaría a ningún sitio.
    const hosts = this.cfg.bindHosts || ['127.0.0.1'];
    if (hosts.every((h) => /^(127\.|::1$|localhost$)/.test(String(h)))) return Promise.resolve(null);
    const bin = this.tailscaleBin || (process.platform === 'win32' ? 'C:\\Program Files\\Tailscale\\tailscale.exe' : 'tailscale');
    return new Promise((resolve) => {
      execFile(bin, ['status', '--json'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        try {
          const nombre = String(JSON.parse(stdout).Self.DNSName || '').replace(/\.$/, '');
          resolve(!err && nombre ? `http://${nombre}:${this.cfg.port}` : null);
        } catch { resolve(null); }
      });
    });
  }

  resumen() {
    return {
      yo: { id: this.yo.id, nombre: nombreDe(this.cfg), base: this.base() || null, enlace: this.enlace() },
      miembros: this.store.listarEquipo().map((m) => ({
        id: m.id, nombre: m.nombre, base: m.base, publica: m.publica, estado: m.estado, ultimo_ok: m.ultimo_ok, error: m.error
      })),
      conflictos: this.conflictos
    };
  }

  // ---------- miembros

  /** Añadir la instalación de un enlace (o aceptar su solicitud). */
  async anadir(texto) {
    const e = leerEnlace(texto);
    if (e.id === this.yo.id) throw fallo('Ese es el enlace de esta misma instalación: pega el de la otra.');
    if (!this.store.listarEquipo().some((m) => m.estado === 'activo')) this.store.olvidarUsos();
    const ya = this.store.getMiembroEquipo(e.id);
    if (ya && ya.publica !== e.publica) throw fallo('Esa instalación ya está en el equipo con otra identidad: quítala primero.');
    this.store.guardarMiembroEquipo({ id: e.id, nombre: ya ? ya.nombre : e.base.replace(/^https?:\/\//, ''), base: e.base, publica: e.publica, estado: ya && ya.estado === 'activo' ? 'activo' : 'esperando' });
    await this.saludar(e.id).catch(() => {});
    return this.store.getMiembroEquipo(e.id);
  }

  quitar(id) {
    const m = this.store.getMiembroEquipo(id);
    this.store.borrarMiembroEquipo(id);
    // Ya no nos dirá cuándo las suelta: dejan de verse en uso allí.
    if (m) this.store.olvidarRemotas(m.nombre);
  }

  /** Avisa a un miembro de que lo añadimos; si él ya nos tenía, el equipo queda formado. */
  async saludar(id) {
    const m = this.store.getMiembroEquipo(id);
    if (!m) return null;
    if (!this.enlace()) {
      this.store.actualizarMiembroEquipo(id, { error: 'Antes guarda la dirección de esta instalación («Mi enlace»).' });
      return null;
    }
    const clave = claveDePareja(this.yo, m.id, m.publica);
    try {
      const r = await this.fetchFn(`${m.base}/api/equipo/hola`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ de: this.yo.id, enlace: this.enlace(), sobre: sellar({ tipo: 'hola', nombre: nombreDe(this.cfg) }, clave, this.yo.id, m.id) }),
        signal: AbortSignal.timeout(20000)
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 202) {
        this.store.actualizarMiembroEquipo(id, { estado: 'esperando', error: null });
        return 'esperando';
      }
      if (!r.ok) throw fallo(j.error || `respondió ${r.status}`, r.status);
      const d = abrir(j.sobre, clave, m.id, this.yo.id);
      this.store.actualizarMiembroEquipo(id, { estado: 'activo', nombre: String(d.nombre || m.nombre).slice(0, 60), error: null });
      this.pronto();
      return 'activo';
    } catch (e) {
      this.store.actualizarMiembroEquipo(id, { error: mensajeRed(e) });
      throw e;
    }
  }

  /** Lo que llega a POST /api/equipo/hola. */
  atenderHola({ de, enlace, sobre } = {}) {
    const e = leerEnlace(enlace);
    if (e.id !== de) throw fallo('El enlace no corresponde a quien lo manda.', 403);
    const clave = claveDePareja(this.yo, e.id, e.publica);
    const d = abrir(sobre || {}, clave, e.id, this.yo.id);   // demuestra que tiene la clave privada del enlace
    if (d.tipo !== 'hola') throw fallo('Sobre no válido.', 400);
    const nombre = String(d.nombre || e.base).slice(0, 60);
    const m = this.store.getMiembroEquipo(e.id);
    if (m && m.publica !== e.publica) throw fallo('Esta instalación te conoce con otra identidad: quítala allí y vuelve a añadirla.', 409);
    if (!m || m.estado === 'solicitud') {
      // No la hemos añadido: queda como solicitud, a la vista en el baúl.
      if (!m && this.store.listarEquipo().filter((x) => x.estado === 'solicitud').length >= MAX_SOLICITUDES) throw fallo('Demasiadas solicitudes pendientes.', 429);
      this.store.guardarMiembroEquipo({ id: e.id, nombre, base: e.base, publica: e.publica, estado: 'solicitud' });
      return { status: 202, cuerpo: { estado: 'pendiente' } };
    }
    this.store.actualizarMiembroEquipo(e.id, { estado: 'activo', nombre, base: e.base, error: null });
    this.pronto();
    return { status: 200, cuerpo: { sobre: sellar({ tipo: 'hola', nombre: nombreDe(this.cfg) }, clave, this.yo.id, e.id) } };
  }

  // ---------- sincronización

  /** Lo que llega a POST /api/equipo/sync: aplica lo del otro y le devuelve lo nuestro. */
  atenderSync({ de, sobre } = {}) {
    const m = this.store.getMiembroEquipo(String(de || ''));
    if (!m || m.estado !== 'activo') throw fallo('Esa instalación no está en el equipo de esta. Añade su enlace aquí.', 403);
    const clave = claveDePareja(this.yo, m.id, m.publica);
    const d = abrir(sobre || {}, clave, m.id, this.yo.id);
    if (d.tipo !== 'sync') throw fallo('Sobre no válido.', 400);
    refrescarHuellas(this.store);
    const resumen = fusionar(this.store, this.cfg, d, m.nombre);
    // Lo que el otro dice tener: así sabemos qué credenciales ya no hace falta mandarle.
    const suyas = new Map((Array.isArray(d.cuentas) ? d.cuentas : []).filter(valida).map((c) => [c.id, c]));
    for (const [cid, c] of suyas) if (c.cred_huella) this.store.ponerHuellaEquipo(m.id, cid, c.cred_huella);
    const cuentas = sincronizables(this.store).map((c) => {
      const s = suyas.get(c.id);
      // Las suyas mejores ya se han aplicado arriba: si aún difiere, la buena es la de aquí,
      // salvo que la esté usando él y no se sepa que la suya ha caducado.
      const mando = mia(c) || !s || !s.cred_huella || s.en_uso_en !== m.nombre || (pruebaDe(s) || {}).estado === 'caducada';
      return describir(this.store, this.cfg, c, mando && (!s || s.cred_huella !== c.cred_huella));
    });
    this.anotar(m.id, resumen);
    return { sobre: sellar({ tipo: 'sync', nombre: nombreDe(this.cfg), cuentas, borradas: this.store.listarCuentasBorradas() }, clave, this.yo.id, m.id) };
  }

  anotar(id, resumen) {
    this.store.actualizarMiembroEquipo(id, { ultimo_ok: ahoraIso(), error: null });
    if (resumen.conflictos.length) this.conflictos = resumen.conflictos.slice(-10);
    if (resumen.nuevas || resumen.credenciales || resumen.borradas) {
      this.store.event('equipo.sync', null, { miembro: id, nuevas: resumen.nuevas, credenciales: resumen.credenciales, borradas: resumen.borradas });
    }
  }

  /** Un intercambio con un miembro (si ya hay uno en marcha con él, espera a ese). */
  intercambiar(id) {
    if (this.enCurso.has(id)) return this.enCurso.get(id);
    const p = this._intercambiar(id).finally(() => this.enCurso.delete(id));
    this.enCurso.set(id, p);
    return p;
  }

  async _intercambiar(id) {
    const m = this.store.getMiembroEquipo(id);
    if (!m) return null;
    if (m.estado === 'esperando') return this.saludar(id);
    if (m.estado !== 'activo') return null;
    const clave = claveDePareja(this.yo, m.id, m.publica);
    refrescarHuellas(this.store);
    const conocidas = this.store.huellasEquipo(m.id);
    const cuentas = sincronizables(this.store).map((c) => describir(this.store, this.cfg, c, !!c.cred_huella && conocidas.get(c.id) !== c.cred_huella));
    try {
      const r = await this.fetchFn(`${m.base}/api/equipo/sync`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ de: this.yo.id, sobre: sellar({ tipo: 'sync', nombre: nombreDe(this.cfg), cuentas, borradas: this.store.listarCuentasBorradas() }, clave, this.yo.id, m.id) }),
        signal: AbortSignal.timeout(30000)
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 403 && /no está en el equipo/.test(j.error || '')) {
        this.store.actualizarMiembroEquipo(id, { estado: 'esperando' });
        throw fallo(`${m.nombre} ya no te tiene en su equipo: que vuelva a añadir tu enlace.`, 403);
      }
      if (!r.ok) throw fallo(j.error || `respondió ${r.status}`, r.status);
      const d = abrir(j.sobre || {}, clave, m.id, this.yo.id);
      const resumen = fusionar(this.store, this.cfg, d, String(d.nombre || m.nombre).slice(0, 60));
      for (const c of Array.isArray(d.cuentas) ? d.cuentas : []) if (valida(c) && c.cred_huella) this.store.ponerHuellaEquipo(m.id, c.id, c.cred_huella);
      if (d.nombre && d.nombre !== m.nombre) this.store.actualizarMiembroEquipo(id, { nombre: String(d.nombre).slice(0, 60) });
      this.anotar(m.id, resumen);
      return resumen;
    } catch (e) {
      this.store.actualizarMiembroEquipo(id, { error: mensajeRed(e) });
      throw e;
    }
  }

  /** Con todos los miembros a la vez; los fallos quedan anotados en cada uno. */
  async conTodos() {
    const ids = this.store.listarEquipo().filter((m) => m.estado === 'activo' || m.estado === 'esperando').map((m) => m.id);
    return Promise.allSettled(ids.map((id) => this.intercambiar(id)));
  }

  /** Antes de usar una cuenta: se pone al día con el equipo, sin esperar mucho a quien no responda. */
  async alDia(ms = 5000) {
    if (!this.store.listarEquipo().some((m) => m.estado === 'activo')) return;
    let reloj;
    await Promise.race([this.conTodos(), new Promise((r) => { reloj = setTimeout(r, ms); })]);
    clearTimeout(reloj);
  }

  arrancar() {
    this.parar();
    if (!this.store.listarEquipo().length) this.store.olvidarRemotas();
    const cada = Math.max(30, Number(this.cfg.equipoCadaSeg) || 120) * 1000;
    setTimeout(() => this.conTodos(), 10000).unref();
    this.temporizador = setInterval(() => this.conTodos(), cada);
    this.temporizador.unref();
  }

  parar() { if (this.temporizador) clearInterval(this.temporizador); this.temporizador = null; }

  /** Tras un cambio del baúl: con todos en unos segundos (agrupa cambios seguidos). */
  pronto() {
    if (this.store.aplicandoSync) return;
    clearTimeout(this.pendiente);
    this.pendiente = setTimeout(() => this.conTodos(), 2000);
    this.pendiente.unref();
  }
}

function mensajeRed(e) {
  const m = String((e && e.message) || e);
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|timeout|aborted/i.test(m)) return 'No responde: ¿está encendida y en Tailscale?';
  return m.slice(0, 200);
}

module.exports = { Equipo, fusionar, leerEnlace, identidad, claveDePareja, sellar, abrir, huella };

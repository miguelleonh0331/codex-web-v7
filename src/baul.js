'use strict';
/**
 * Exportar e importar el baul de sesiones (las cuentas del pool) entre
 * servidores, para no volver a iniciar sesion en cada cuenta.
 *
 * Lleva, por cuenta: proveedor, etiqueta, correo, plan y el archivo de
 * credencial tal cual (.credentials.json de Claude, auth.json de Codex).
 * Todo va cifrado con una contrasena que elige el usuario: scrypt para
 * derivar la clave y AES-256-GCM, que ademas detecta si el archivo se toco.
 * Sin la contrasena el archivo no sirve; la contrasena no se guarda en
 * ningun sitio.
 *
 * Supuesto del usuario: los dos servidores nunca usan la misma cuenta a la
 * vez (si lo hicieran, al renovar una el otro podria quedarse sin acceso).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { archivoCredencial } = require('./cuentas');

const FORMATO = 'codex-web-v7-baul';
const VERSION = 1;
const AAD = Buffer.from(`${FORMATO}/${VERSION}`);
const KDF = { N: 2 ** 15, r: 8, p: 1 };
const CLAVE_MIN = 10;
const CRED_MAX = 64 * 1024;

const fallo = (msg, http = 400) => Object.assign(new Error(msg), { http });

function derivar(clave, salt, k = KDF) {
  return crypto.scryptSync(String(clave), salt, 32, { N: k.N, r: k.r, p: k.p, maxmem: 128 * k.N * k.r * 2 });
}

function cifrar(objeto, clave) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', derivar(clave, salt), iv);
  c.setAAD(AAD);
  const datos = Buffer.concat([c.update(JSON.stringify(objeto), 'utf8'), c.final()]);
  return {
    kdf: { nombre: 'scrypt', ...KDF, salt: salt.toString('base64') },
    cifrado: 'aes-256-gcm', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'),
    datos: datos.toString('base64')
  };
}

function descifrar(sobre, clave) {
  if (!sobre || sobre.formato !== FORMATO) throw fallo('Este archivo no es un baúl de sesiones exportado desde codex-web.');
  if (sobre.version !== VERSION) throw fallo(`Versión de baúl no admitida (${sobre.version}).`);
  const k = sobre.kdf || {};
  // Parametros acotados: un archivo manipulado no puede pedir memoria sin fin.
  if (k.nombre !== 'scrypt' || ![2 ** 14, 2 ** 15, 2 ** 16].includes(k.N) || k.r !== 8 || k.p !== 1) {
    throw fallo('Parámetros de cifrado no admitidos.');
  }
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', derivar(clave, Buffer.from(k.salt, 'base64'), k), Buffer.from(sobre.iv, 'base64'));
    d.setAAD(AAD);
    d.setAuthTag(Buffer.from(sobre.tag, 'base64'));
    const plano = Buffer.concat([d.update(Buffer.from(sobre.datos, 'base64')), d.final()]);
    return JSON.parse(plano.toString('utf8'));
  } catch {
    throw fallo('Contraseña incorrecta o archivo dañado.');
  }
}

/**
 * La credencial vigente de una cuenta. Si esta asignada, la buena es la del
 * proyecto (alli se renueva al trabajar); si no, la de su propia carpeta.
 */
function credencialVigente(store, cuenta) {
  const dirs = [];
  if (cuenta.estado === 'asignada' && cuenta.project_id) {
    const pr = store.getProject(cuenta.project_id);
    if (pr) dirs.push(pr.session_dir);
  }
  dirs.push(cuenta.session_dir);
  for (const dir of dirs) {
    try {
      const txt = fs.readFileSync(archivoCredencial(cuenta.proveedor, dir), 'utf8');
      JSON.parse(txt);
      return txt;
    } catch { /* siguiente */ }
  }
  return null;
}

function exportar(store, { clave, instalacion = '' }) {
  if (String(clave || '').length < CLAVE_MIN) throw fallo(`La contraseña debe tener al menos ${CLAVE_MIN} caracteres.`);
  const cuentas = [];
  const sinCredencial = [];
  for (const c of store.listarCuentas()) {
    // Las claves de pago no salen de esta instalación (src/claves.js).
    if (c.tipo === 'clave') { sinCredencial.push(`${c.etiqueta} (API key: se escribe en cada instalación)`); continue; }
    const credencial = credencialVigente(store, c);
    if (!credencial) { sinCredencial.push(c.etiqueta); continue; }
    cuentas.push({ proveedor: c.proveedor, etiqueta: c.etiqueta, cuenta_email: c.cuenta_email || null, plan: c.plan || null, credencial });
  }
  if (!cuentas.length) throw fallo('No hay ninguna cuenta con sesión iniciada que exportar.');
  const creado = new Date().toISOString();
  return {
    sobre: {
      formato: FORMATO, version: VERSION, creado, instalacion,
      // A la vista solo cuantas hay; el resto va cifrado.
      resumen: { cuentas: cuentas.length },
      ...cifrar({ exportado_en: creado, instalacion, cuentas }, clave)
    },
    exportadas: cuentas.length,
    sinCredencial
  };
}

/** La cuenta del baul local que corresponde a una importada, si la hay. */
function buscarIgual(locales, c) {
  const email = (c.cuenta_email || '').toLowerCase();
  return locales.find((l) => l.proveedor === c.proveedor
    && (email ? (l.cuenta_email || '').toLowerCase() === email : l.etiqueta === c.etiqueta)) || null;
}

function validar(c) {
  if (!c || (c.proveedor !== 'claude' && c.proveedor !== 'codex')) return 'proveedor desconocido';
  if (!String(c.etiqueta || '').trim()) return 'sin etiqueta';
  if (typeof c.credencial !== 'string' || !c.credencial || c.credencial.length > CRED_MAX) return 'credencial vacía o demasiado grande';
  try { JSON.parse(c.credencial); } catch { return 'credencial dañada'; }
  return null;
}

function escribirCredencial(proveedor, dir, txt) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const destino = archivoCredencial(proveedor, dir);
  const tmp = `${destino}.nuevo`;
  fs.writeFileSync(tmp, txt, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, destino);
}

/**
 * Importa un baul. Sin aplicar, solo dice que haria con cada cuenta.
 * modo 'saltar' (por defecto) deja como estan las que ya existen;
 * 'reemplazar' les pone la credencial del archivo.
 */
function importar(store, cfg, { sobre, clave, aplicar = false, modo = 'saltar', nuevoId }) {
  const datos = descifrar(sobre, clave);
  if (!Array.isArray(datos.cuentas)) throw fallo('El baúl no contiene cuentas.');
  const locales = store.listarCuentas();
  const plan = datos.cuentas.map((c) => {
    const error = validar(c);
    const base = { proveedor: c && c.proveedor, etiqueta: c && c.etiqueta, cuenta_email: (c && c.cuenta_email) || null, plan: (c && c.plan) || null };
    if (error) return { ...base, accion: 'invalida', motivo: error };
    const igual = buscarIgual(locales, c);
    if (!igual) return { ...base, accion: 'nueva', c };
    if (modo !== 'reemplazar') return { ...base, accion: 'saltar', motivo: 'ya está en este baúl' };
    if (igual.estado === 'asignada') return { ...base, accion: 'saltar', motivo: 'está asignada a un proyecto: libérala primero' };
    return { ...base, accion: 'reemplazar', c, local: igual };
  });
  const resumen = { origen: datos.instalacion || null, exportado_en: datos.exportado_en || null,
    cuentas: plan.map(({ c, local, ...resto }) => resto) };
  if (!aplicar) return { ...resumen, aplicado: false };

  const cuenta = { creadas: 0, reemplazadas: 0, saltadas: 0 };
  for (const p of plan) {
    if (p.accion === 'nueva') {
      const id = nuevoId();
      const dir = path.join(cfg.dataDir, 'cuentas', id, 'session');
      escribirCredencial(p.c.proveedor, dir, p.c.credencial);
      store.crearCuenta({ id, proveedor: p.c.proveedor, etiqueta: p.c.etiqueta, sessionDir: dir });
      store.updateCuenta(id, { estado: 'libre', cuenta_email: p.c.cuenta_email || null, plan: p.c.plan || null });
      cuenta.creadas += 1;
    } else if (p.accion === 'reemplazar') {
      escribirCredencial(p.c.proveedor, p.local.session_dir, p.c.credencial);
      store.updateCuenta(p.local.id, { estado: 'libre', cuenta_email: p.c.cuenta_email || p.local.cuenta_email, plan: p.c.plan || p.local.plan });
      cuenta.reemplazadas += 1;
    } else cuenta.saltadas += 1;
  }
  store.event('baul.importado', null, { origen: resumen.origen, ...cuenta });
  return { ...resumen, aplicado: true, ...cuenta };
}

module.exports = { exportar, importar, cifrar, descifrar, credencialVigente, escribirCredencial, FORMATO, VERSION, CLAVE_MIN };

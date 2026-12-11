'use strict';
/**
 * Copia de seguridad / migracion de una sesion del baul de cuentas.
 *
 * El archivo de sesion (auth.json de Codex, .credentials.json de Claude)
 * lleva tokens OAuth: es una CREDENCIAL. Por eso solo sale cifrado, nunca
 * en claro: AES-256-GCM con una clave derivada por scrypt de una frase de
 * paso que escribe el usuario. Salt e IV aleatorios en cada exportacion.
 *
 * Los metadatos visibles (proveedor, etiqueta, email, plan, fecha) van
 * autenticados como AAD: si alguien los cambia en el archivo, el tag GCM
 * deja de cuadrar y la importacion falla igual que con una frase mala.
 *
 * Logica pura: ni base de datos ni rutas. Lo usa src/server.js.
 */
const crypto = require('node:crypto');

const FORMATO = 'codex-web-baul-sesion';
const VERSION = 1;
const FRASE_MIN = 12;
/** Tope del archivo exportado (y del cuerpo de la peticion de importar). */
const MAX_BYTES = 256 * 1024;
/** Unico archivo de credencial que se acepta por proveedor (mismo nombre que cuentas.archivoCredencial). */
const ARCHIVOS = { codex: ['auth.json'], claude: ['.credentials.json'] };
/** Coste de scrypt al exportar: 2^15 * 8 * 128 = 32 MiB de memoria, ~0,1 s. */
const KDF = { N: 32768, r: 8, p: 1 };
/** Lo maximo que se acepta al importar: impide que un archivo pida GB de memoria. */
const KDF_MAX_MEM = 64 * 1024 * 1024;
const ERROR_DESCIFRAR = 'no se pudo descifrar el archivo: la frase de paso es incorrecta o el archivo fue modificado';

function scrypt(frase, salt, { N, r, p }) {
  const maxmem = 128 * N * r * p + 1024 * 1024;
  return new Promise((resolve, reject) => {
    crypto.scrypt(frase, salt, 32, { N, r, p, maxmem }, (err, clave) => (err ? reject(err) : resolve(clave)));
  });
}

function validarFrase(frase) {
  if (typeof frase !== 'string' || frase.length < FRASE_MIN) {
    throw new Error(`la frase de paso debe tener al menos ${FRASE_MIN} caracteres`);
  }
}

function validarProveedor(proveedor) {
  if (!Object.prototype.hasOwnProperty.call(ARCHIVOS, proveedor)) throw new Error('proveedor debe ser codex o claude');
}

/** Solo los nombres esperados, cada uno con un JSON de objeto dentro (asi son ambos archivos de credencial). */
function validarArchivos(proveedor, archivos) {
  if (!archivos || typeof archivos !== 'object' || Array.isArray(archivos)) throw new Error('faltan los archivos de credencial');
  const nombres = Object.keys(archivos);
  const permitidos = ARCHIVOS[proveedor];
  if (!nombres.length) throw new Error('faltan los archivos de credencial');
  for (const n of nombres) {
    if (!permitidos.includes(n)) throw new Error(`archivo no permitido para ${proveedor}: ${n}`);
    if (typeof archivos[n] !== 'string') throw new Error(`contenido invalido en ${n}`);
    let d;
    try { d = JSON.parse(archivos[n]); } catch { throw new Error(`${n} no es un JSON valido`); }
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error(`${n} no tiene forma de credencial`);
  }
  for (const n of permitidos) if (!nombres.includes(n)) throw new Error(`falta ${n}`);
}

/** Datos adicionales autenticados: todo lo que va en claro en el archivo. */
function aad(o) {
  return Buffer.from(JSON.stringify([o.formato, o.version, o.exportada, o.proveedor, o.etiqueta, o.cuenta_email, o.plan]), 'utf8');
}

function texto(v, max = 200) {
  if (v === null || v === undefined || v === '') return null;
  return String(v).slice(0, max);
}

/**
 * Cifra la credencial. `archivos` = { nombreDeArchivo: contenido }.
 * Devuelve el objeto listo para JSON.stringify y descargar.
 */
async function exportar({ proveedor, archivos, meta = {} }, frase) {
  validarFrase(frase);
  validarProveedor(proveedor);
  validarArchivos(proveedor, archivos);
  const etiqueta = texto(meta.etiqueta);
  if (!etiqueta) throw new Error('la cuenta necesita una etiqueta');
  const salida = {
    formato: FORMATO,
    version: VERSION,
    exportada: new Date().toISOString(),
    proveedor,
    etiqueta,
    cuenta_email: texto(meta.cuenta_email),
    plan: texto(meta.plan)
  };
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const clave = await scrypt(frase, salt, KDF);
  const cifra = crypto.createCipheriv('aes-256-gcm', clave, iv);
  cifra.setAAD(aad(salida));
  const datos = Buffer.concat([cifra.update(JSON.stringify({ archivos }), 'utf8'), cifra.final()]);
  salida.cifrado = {
    alg: 'aes-256-gcm', kdf: 'scrypt', ...KDF,
    salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cifra.getAuthTag().toString('base64')
  };
  salida.datos = datos.toString('base64');
  if (Buffer.byteLength(JSON.stringify(salida)) > MAX_BYTES) throw new Error('la credencial es demasiado grande para exportarla');
  return salida;
}

function b64(v, nombre, bytes) {
  if (typeof v !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) throw new Error(`campo ${nombre} invalido`);
  const b = Buffer.from(v, 'base64');
  if (bytes && b.length !== bytes) throw new Error(`campo ${nombre} invalido`);
  return b;
}

function validarKdf(c) {
  const N = Number(c.N), r = Number(c.r), p = Number(c.p);
  const potenciaDeDos = Number.isInteger(N) && N >= 16384 && (N & (N - 1)) === 0;
  if (!potenciaDeDos || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 4) {
    throw new Error('parametros de cifrado no admitidos');
  }
  if (128 * N * r * p > KDF_MAX_MEM) throw new Error('parametros de cifrado no admitidos');
  return { N, r, p };
}

/**
 * Valida y descifra un archivo exportado (objeto o texto JSON).
 * Devuelve { proveedor, etiqueta, cuenta_email, plan, exportada, archivos }.
 */
async function importar(json, frase) {
  validarFrase(frase);
  let o = json;
  if (typeof json === 'string') {
    if (Buffer.byteLength(json) > MAX_BYTES) throw new Error('el archivo es demasiado grande');
    try { o = JSON.parse(json); } catch { throw new Error('el archivo no es un JSON valido'); }
  } else if (o && typeof o === 'object' && Buffer.byteLength(JSON.stringify(o)) > MAX_BYTES) {
    throw new Error('el archivo es demasiado grande');
  }
  if (!o || typeof o !== 'object' || Array.isArray(o) || o.formato !== FORMATO) {
    throw new Error('no es un backup de sesion del baul');
  }
  if (o.version !== VERSION) throw new Error(`version de backup no admitida: ${o.version}`);
  validarProveedor(o.proveedor);
  if (typeof o.etiqueta !== 'string' || !o.etiqueta.trim()) throw new Error('el backup no trae etiqueta');
  if (typeof o.exportada !== 'string') throw new Error('el backup no trae fecha de exportacion');
  for (const k of ['cuenta_email', 'plan']) {
    if (o[k] !== null && o[k] !== undefined && typeof o[k] !== 'string') throw new Error(`campo ${k} invalido`);
  }
  const c = o.cifrado;
  if (!c || typeof c !== 'object' || c.alg !== 'aes-256-gcm' || c.kdf !== 'scrypt') throw new Error('cifrado no admitido');
  const kdf = validarKdf(c);
  const salt = b64(c.salt, 'salt');
  if (salt.length < 16) throw new Error('campo salt invalido');
  const iv = b64(c.iv, 'iv', 12);
  const tag = b64(c.tag, 'tag', 16);
  const datos = b64(o.datos, 'datos');

  const meta = {
    formato: o.formato, version: o.version, exportada: o.exportada, proveedor: o.proveedor,
    etiqueta: o.etiqueta, cuenta_email: o.cuenta_email ?? null, plan: o.plan ?? null
  };
  const clave = await scrypt(frase, salt, kdf);
  let claro;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', clave, iv);
    d.setAAD(aad(meta));
    d.setAuthTag(tag);
    claro = Buffer.concat([d.update(datos), d.final()]).toString('utf8');
  } catch { throw new Error(ERROR_DESCIFRAR); }

  let contenido;
  try { contenido = JSON.parse(claro); } catch { throw new Error('el contenido descifrado no es valido'); }
  const archivos = contenido && contenido.archivos;
  validarArchivos(o.proveedor, archivos);
  return {
    proveedor: o.proveedor,
    etiqueta: o.etiqueta.trim().slice(0, 200),
    cuenta_email: meta.cuenta_email,
    plan: meta.plan,
    exportada: o.exportada,
    archivos
  };
}

/** sesion-<proveedor>-<etiqueta>-<AAAA-MM-DD>.json, sin caracteres raros. */
function nombreDescarga(proveedor, etiqueta, fecha = new Date()) {
  const limpia = String(etiqueta || 'cuenta').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 60) || 'cuenta';
  return `sesion-${proveedor}-${limpia}-${fecha.toISOString().slice(0, 10)}.json`;
}

module.exports = { exportar, importar, nombreDescarga, FORMATO, VERSION, FRASE_MIN, MAX_BYTES, ARCHIVOS, ERROR_DESCIFRAR };

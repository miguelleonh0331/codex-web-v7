'use strict';
/**
 * Clave de DeepSeek.
 *
 * Mismo trato que la de Groq y por los mismos motivos: vive en un fichero
 * propio con permisos 600 y NUNCA sale entera por la API. El config.json se
 * queda para ajustes, no para secretos: lo lee medio sistema y se copia en
 * los respaldos.
 *
 * DeepSeek habla el dialecto de OpenAI, asi que esto sirve igual para
 * cualquier otro servicio compatible cambiando la URL.
 */
const fs = require('node:fs');
const path = require('node:path');

const BASE = 'https://api.deepseek.com';
const ESPERA_MS = 12000;

/** Donde vive la clave. Fuera del repositorio y solo legible por el servicio. */
function archivoClave(cfg) {
  return cfg.deepseekKeyFile || path.join(cfg.dataDir, 'secretos', 'deepseek.key');
}

function clave(cfg) {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  try { return fs.readFileSync(archivoClave(cfg), 'utf8').trim() || null; } catch { return null; }
}

function disponible(cfg) { return !!clave(cfg); }

function base(cfg) { return String(cfg.deepseekBaseUrl || BASE).replace(/\/+$/, ''); }

/**
 * Estado de la clave SIN devolverla.
 *
 * Se ensenan los cuatro ultimos caracteres, lo justo para reconocer cual
 * tienes puesta. Devolverla entera seria regalar en cada carga de la pagina
 * lo que se guardo con permisos 600.
 */
function estadoClave(cfg) {
  const k = clave(cfg);
  if (!k) return { configurada: false, cola: null, origen: null };
  return {
    configurada: true,
    cola: k.slice(-4),
    origen: process.env.DEEPSEEK_API_KEY ? 'variable de entorno' : archivoClave(cfg)
  };
}

/** Comprueba contra el servicio que una clave sirve de verdad. */
async function probar(cfg, k) {
  const limpia = String(k || '').trim();
  try {
    const r = await fetch(`${base(cfg)}/models`, {
      headers: { authorization: `Bearer ${limpia}` },
      signal: AbortSignal.timeout(ESPERA_MS)
    });
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'la clave no es valida' };
    if (!r.ok) return { ok: false, error: `el servicio respondio ${r.status}` };
    const d = await r.json();
    const modelos = (d.data || []).map(m => m.id).filter(Boolean);
    return { ok: true, modelos };
  } catch (e) {
    // Sin red, DNS caido o TLS interceptado: no es lo mismo que una clave
    // mala, y decirlo evita que alguien ande cambiando de clave sin motivo.
    return { ok: false, error: `no se pudo comprobar: ${e.message}` };
  }
}

/**
 * Guarda la clave, pero solo si funciona.
 *
 * Guardar una clave mala sin avisar dejaria tareas fallando con 401 mucho
 * despues, lejos del momento en que se pego.
 */
async function guardarClave(cfg, k) {
  const limpia = String(k || '').trim();
  if (!limpia) throw new Error('clave vacia');
  if (process.env.DEEPSEEK_API_KEY) {
    throw new Error('hay una clave en la variable de entorno DEEPSEEK_API_KEY: esa manda sobre el fichero');
  }
  const prueba = await probar(cfg, limpia);
  if (!prueba.ok) throw new Error(prueba.error);

  const f = archivoClave(cfg);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, limpia, { mode: 0o600 });
  try { fs.chmodSync(f, 0o600); } catch { /* ya estaba */ }
  return { ...estadoClave(cfg), ...prueba };
}

function borrarClave(cfg) {
  try { fs.rmSync(archivoClave(cfg), { force: true }); } catch { /* no estaba */ }
  return estadoClave(cfg);
}

module.exports = { BASE, base, clave, disponible, estadoClave, probar, guardarClave, borrarClave, archivoClave };

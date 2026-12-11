'use strict';
/**
 * Respaldo opcional de actividad.js con un modelo externo (Groq).
 *
 * Solo entra cuando las reglas no saben decir nada mejor que «Ejecutando …»
 * y la orden es larga (un script de varias lineas, un heredoc): ahi un modelo
 * sabe resumir en ocho palabras lo que ninguna regla adivina.
 *
 * Reglas que no se negocian:
 *   - Apagado por defecto. Se enciende con `actividadIA: true` en la config.
 *   - Nunca bloquea: la frase por reglas ya esta pintada; esta la sustituye
 *     cuando llega. Si no llega (sin clave, sin red, tope), no pasa nada.
 *   - Antes de salir del servidor, la orden pasa por limpiarSecretos() y se
 *     recorta. Prefiere tapar de mas.
 *   - Cache por hash de la orden y tope de llamadas por minuto: el mismo
 *     script lanzado veinte veces cuesta una llamada.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const actividad = require('./actividad');

const MODELO = 'openai/gpt-oss-20b';
const URL = 'https://api.groq.com/openai/v1/chat/completions';
const ESPERA_MS = 8000;
const MIN_LARGO = 160;          // caracteres; o varias lineas
const MAX_ENTRADA = 3000;
const CACHE_MAX = 300;
const POR_MINUTO = 6;
const MAX_PALABRAS = 8;

const SISTEMA =
  'Te paso una orden de consola que esta ejecutando un agente en un servidor. '
  + 'Di que hace en UNA frase en espanol de como mucho ocho palabras, empezando por un verbo '
  + 'en gerundio (por ejemplo: «Actualizando precios en la base de datos»). '
  + 'Sin comillas, sin markdown, sin rutas completas, sin punto final. '
  + 'No copies valores que parezcan claves o contrasenas. Si no lo sabes, responde: Ejecutando un script';

function clave(cfg) {
  if (process.env.GROQ_API_KEY) return process.env.GROQ_API_KEY.trim();
  const f = cfg.groqKeyFile || path.join(cfg.dataDir || '.', 'secretos', 'groq.key');
  try { return fs.readFileSync(f, 'utf8').trim() || null; } catch { return null; }
}

/** ¿Merece la pena preguntar? Solo ordenes largas: lo corto ya lo leen las reglas. */
function apta(orden) {
  const s = String(orden || '');
  return s.length >= MIN_LARGO || /\n.*\S/.test(s.trim());
}

/** Deja la respuesta del modelo en una frase limpia, o null si no sirve. */
function sanear(texto) {
  let t = String(texto || '').replace(/[*_`#>«»"“”]+/g, '').replace(/\s+/g, ' ').trim();
  t = t.split(/(?<=[.!?])\s/)[0].replace(/[.!?;:,]+$/, '').trim();
  if (!t || actividad.pareceSecreto(t)) return null;
  const palabras = t.split(' ');
  if (palabras.length > MAX_PALABRAS + 4) return null;     // se ha ido por las ramas
  t = palabras.slice(0, MAX_PALABRAS).join(' ');
  t = t.charAt(0).toUpperCase() + t.slice(1);
  return t.length > actividad.MAX_FRASE ? `${t.slice(0, actividad.MAX_FRASE - 1)}…` : t;
}

async function llamarGroq(cfg, orden) {
  const k = clave(cfg);
  if (!k) return null;
  const cuerpo = {
    model: cfg.actividadIAModelo || MODELO,
    max_tokens: 400,
    temperature: 0.2,
    reasoning_effort: 'low',
    messages: [{ role: 'system', content: SISTEMA }, { role: 'user', content: orden }]
  };
  const pedir = (b) => fetch(URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
    body: JSON.stringify(b),
    signal: AbortSignal.timeout(ESPERA_MS)
  });
  let r = await pedir(cuerpo);
  if (r.status === 400) { const sin = { ...cuerpo }; delete sin.reasoning_effort; r = await pedir(sin); }
  if (!r.ok) return null;
  const d = await r.json();
  return (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || null;
}

/**
 * Crea el respaldo para cli-vivo.usarIA(). Lee `cfg.actividadIA` en cada
 * llamada, asi que encenderlo o apagarlo en caliente funciona.
 *
 * Devuelve fn(orden, listo): la frase si ya esta en cache, o null; si lanza
 * la consulta, llama a listo(frase) cuando vuelva (y nunca si falla).
 * `opts.llamar(orden)` sustituye a la red (pruebas).
 */
function crear(cfg, opts = {}) {
  const llamar = opts.llamar || ((orden) => llamarGroq(cfg, orden));
  const cache = new Map();          // hash -> frase | null (fallo: no repetir)
  const enVuelo = new Map();        // hash -> [listo]
  let llamadas = [];                // marcas de tiempo del ultimo minuto
  const ahora = opts.ahora || Date.now;

  function guardar(h, frase) {
    cache.set(h, frase);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  function respaldo(orden, listo) {
    if (!cfg || cfg.actividadIA !== true) return null;
    if (!apta(orden)) return null;
    const h = crypto.createHash('sha256').update(String(orden)).digest('hex');
    if (cache.has(h)) return cache.get(h);
    if (enVuelo.has(h)) { if (listo) enVuelo.get(h).push(listo); return null; }

    const tope = Number(cfg.actividadIAPorMinuto) > 0 ? Number(cfg.actividadIAPorMinuto) : POR_MINUTO;
    const t = ahora();
    llamadas = llamadas.filter((x) => t - x < 60000);
    if (llamadas.length >= tope) return null;
    llamadas.push(t);

    const limpia = actividad.limpiarSecretos(String(orden)).slice(0, MAX_ENTRADA);
    enVuelo.set(h, listo ? [listo] : []);
    Promise.resolve()
      .then(() => llamar(limpia))
      .then((txt) => sanear(txt), () => null)
      .then((frase) => {
        guardar(h, frase);
        const esperan = enVuelo.get(h) || [];
        enVuelo.delete(h);
        if (frase) for (const f of esperan) { try { f(frase); } catch { /* nada */ } }
      });
    return null;
  }
  respaldo.cache = cache;
  return respaldo;
}

module.exports = { crear, apta, sanear, SISTEMA, POR_MINUTO, MIN_LARGO };

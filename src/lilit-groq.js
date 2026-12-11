'use strict';
/**
 * Mejora opcional del aviso de LILIT con un modelo externo (Groq).
 *
 * El diccionario de frases es la via principal y siempre funciona. Esto solo
 * reescribe el aviso para que suene mas natural cuando hay varias cosas a la
 * vez y una lista de frases sueltas queda torpe.
 *
 * Tres reglas que no se negocian:
 *   - Si no hay clave, no responde o tarda, se usa el diccionario. LILIT
 *     nunca se queda muda por culpa de esto.
 *   - Para redactar avisos nunca se le manda contenido del trabajo: solo el
 *     tipo de incidencia y el nombre del especialista.
 *   - Tiene su propio limite de ritmo: avisar no puede costar mas que
 *     trabajar.
 *
 * Excepcion pedida por el usuario (2026-12-10): resumir() SI recibe la
 * respuesta de Jefe Maestro, para explicarla en lenguaje sencillo. Antes de
 * salir se le quitan claves, tokens y contrasenas (ocultarSecretos) y se
 * recorta. Ver lilit-resumen.js.
 */
const fs = require('node:fs');
const path = require('node:path');

const MODELO = 'openai/gpt-oss-20b';
const URL = 'https://api.groq.com/openai/v1/chat/completions';
// gpt-oss razona antes de escribir y ese razonamiento gasta presupuesto: con
// menos margen devuelve el campo de texto vacio.
const MAX_TOKENS = 220;
const ESPERA_MS = 6000;
const MIN_ENTRE_LLAMADAS = 20000;

let ultima = 0;

function clave(cfg) {
  if (process.env.GROQ_API_KEY) return process.env.GROQ_API_KEY.trim();
  const f = cfg.groqKeyFile || path.join(cfg.dataDir, 'secretos', 'groq.key');
  try { return fs.readFileSync(f, 'utf8').trim() || null; } catch { return null; }
}

function disponible(cfg) { return !!clave(cfg); }

/**
 * Reescribe los avisos en una sola frase hablada.
 * Devuelve null si no se puede: el llamante usa entonces el diccionario.
 */
async function redactar(cfg, hallazgos, respaldo) {
  const k = clave(cfg);
  if (!k || !hallazgos.length) return null;
  if (Date.now() - ultima < MIN_ENTRE_LLAMADAS) return null;
  ultima = Date.now();

  // Solo el tipo y el nombre. Ni una linea de lo que hablaste con nadie.
  const resumen = hallazgos
    .map((h) => `${h.tipo}${h.quien ? ` (${h.quien})` : ''}${h.n != null ? ` x${h.n}` : ''}`)
    .join('; ');

  try {
    const r = await fetch(URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODELO,
        max_tokens: MAX_TOKENS,
        temperature: 0.8,
        messages: [
          { role: 'system', content:
            'Eres LILIT, auditora de un equipo de agentes. Avisas por voz en espanol. '
            + 'Responde UNA sola frase corta y natural, como se lo dirias a alguien al lado. '
            + 'Sin emojis, sin markdown, sin rutas ni cifras largas. Nunca inventes detalles.' },
          { role: 'user', content: `Incidencias: ${resumen}. Avisame en una frase.` }
        ]
      }),
      signal: AbortSignal.timeout(ESPERA_MS)
    });
    if (!r.ok) return null;
    const d = await r.json();
    const texto = ((d.choices && d.choices[0] && d.choices[0].message
      && d.choices[0].message.content) || '').trim();
    // Una frase vacia o kilometrica no sirve para hablar: mejor el respaldo.
    if (!texto || texto.length > 240) return null;
    return texto.replace(/\s+/g, ' ');
  } catch {
    return null;   // red, tiempo agotado, clave mala: da igual, hay respaldo
  }
}

// ------------------------------------------- resumen de Jefe Maestro

const RESUMEN_MAX_TOKENS = 1200;   // gpt-oss razona antes: margen de sobra
const RESUMEN_ESPERA_MS = 30000;
const RESUMEN_MIN_ENTRE = 3000;    // limite propio, aparte del de redactar()
const RESUMEN_MAX_ENTRADA = 9000;
let ultimoResumen = 0;

/**
 * Quita de un texto lo que no debe salir del servidor: claves privadas,
 * tokens de servicios conocidos, cabeceras Bearer, "password=..." y
 * cadenas largas que parecen secretos. Prefiere tapar de mas.
 */
function ocultarSecretos(texto) {
  return String(texto || '')
    .replace(/-----BEGIN [A-Z0-9 ]*(PRIVATE KEY|CERTIFICATE)-----[\s\S]*?-----END [A-Z0-9 ]*(PRIVATE KEY|CERTIFICATE)-----/g, '[clave omitida]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{20,})/g, '[secreto]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[secreto]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[secreto]')
    .replace(/((?:password|passwd|pwd|contrase(?:ñ|n)a|secret|token|api[_-]?key|access[_-]?key|clave)["']?\s*[:=]\s*)(["']?)[^\s"',;]{4,}\2/gi, '$1[secreto]')
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, '$1[secreto]@')
    .replace(/\b(?=[A-Za-z0-9_+=-]{32,}\b)(?=[A-Za-z0-9_+=-]*\d)(?=[A-Za-z0-9_+=-]*[A-Za-z])[A-Za-z0-9_+=-]{32,}\b/g, '[dato largo]');
}

/** Recorta textos muy largos conservando el principio y el final (donde suele ir la conclusion). */
function recortar(texto, max = RESUMEN_MAX_ENTRADA) {
  if (texto.length <= max) return texto;
  const cabeza = Math.floor(max * 0.6);
  return `${texto.slice(0, cabeza)}\n[... recortado ...]\n${texto.slice(texto.length - (max - cabeza))}`;
}

const RESUMEN_SISTEMA =
  'Eres LILIT. Te paso la respuesta que acaba de dar Jefe Maestro, el coordinador de un equipo de '
  + 'agentes de IA que trabaja en el servidor del usuario. Explicasela al usuario, que no es tecnico, '
  + 'en espanol sencillo y cercano: que se hizo o que paso, como quedo (terminado, a medias o con '
  + 'problemas) y si necesita algo de el (aprobar, probar algo, responder una duda). '
  + 'Maximo cuatro frases cortas, unas ochenta palabras. Sin markdown, sin listas, sin emojis. '
  + 'No copies rutas, comandos, nombres de archivo ni codigo: di para que sirven. '
  + 'No inventes nada que no este en el texto; si algo no queda claro, dilo asi.';

/**
 * Resume en lenguaje sencillo una respuesta de Jefe Maestro.
 * Devuelve { texto } o { error }: nunca lanza.
 */
async function resumir(cfg, texto, { proyecto } = {}) {
  const k = clave(cfg);
  if (!k) return { error: 'sin clave' };
  const espera = RESUMEN_MIN_ENTRE - (Date.now() - ultimoResumen);
  if (espera > 0) await new Promise((r) => setTimeout(r, espera));
  ultimoResumen = Date.now();

  const entrada = recortar(ocultarSecretos(texto));
  const cuerpo = {
    model: MODELO,
    max_tokens: RESUMEN_MAX_TOKENS,
    temperature: 0.3,
    reasoning_effort: 'low',
    messages: [
      { role: 'system', content: RESUMEN_SISTEMA },
      { role: 'user', content: `${proyecto ? `Proyecto: ${proyecto}\n\n` : ''}Respuesta de Jefe Maestro:\n${entrada}` }
    ]
  };
  const llamar = (b) => fetch(URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
    body: JSON.stringify(b),
    signal: AbortSignal.timeout(RESUMEN_ESPERA_MS)
  });
  try {
    let r = await llamar(cuerpo);
    // Si el servicio no acepta el ajuste de razonamiento, se intenta sin el.
    if (r.status === 400) {
      const sin = { ...cuerpo };
      delete sin.reasoning_effort;
      r = await llamar(sin);
    }
    if (!r.ok) return { error: `Groq respondio ${r.status}` };
    const d = await r.json();
    let out = ((d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '').trim();
    out = out.replace(/[*_`#>]+/g, '').replace(/^\s*[-•]\s+/gm, '').replace(/\s+/g, ' ').trim();
    if (!out) return { error: 'respuesta vacia' };
    if (out.length > 900) out = `${out.slice(0, 897).replace(/\s+\S*$/, '')}...`;
    return { texto: out };
  } catch (e) {
    return { error: e.name === 'TimeoutError' ? 'Groq tardo demasiado' : `sin conexion con Groq: ${e.message}` };
  }
}

/** Donde vive la clave. Fuera del repositorio y solo legible por el servicio. */
function archivoClave(cfg) {
  return cfg.groqKeyFile || path.join(cfg.dataDir, 'secretos', 'groq.key');
}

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
    origen: process.env.GROQ_API_KEY ? 'variable de entorno' : archivoClave(cfg)
  };
}

/** Comprueba contra el servicio que una clave sirve de verdad. */
async function probar(k) {
  try {
    const r = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { authorization: `Bearer ${String(k || '').trim()}` },
      signal: AbortSignal.timeout(ESPERA_MS)
    });
    if (r.status === 401) return { ok: false, error: 'la clave no es valida' };
    if (!r.ok) return { ok: false, error: `el servicio respondio ${r.status}` };
    const d = await r.json();
    const modelos = (d.data || []).map((m) => m.id);
    return {
      ok: true,
      modelos: modelos.length,
      // Si el modelo que usamos no esta, conviene saberlo antes de depender de el.
      tieneElNuestro: modelos.includes(MODELO)
    };
  } catch (e) {
    return { ok: false, error: `no se pudo comprobar: ${e.message}` };
  }
}

/**
 * Guarda la clave, pero solo si funciona.
 *
 * Guardar una clave mala sin avisar dejaria a LILIT usando el diccionario
 * para siempre sin que nadie entendiera por que.
 */
async function guardarClave(cfg, k) {
  const limpia = String(k || '').trim();
  if (!limpia) throw new Error('clave vacia');
  if (process.env.GROQ_API_KEY) {
    throw new Error('hay una clave en la variable de entorno GROQ_API_KEY: esa manda sobre el fichero');
  }
  const prueba = await probar(limpia);
  if (!prueba.ok) throw new Error(prueba.error);

  const f = archivoClave(cfg);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, limpia, { mode: 0o600 });
  try { fs.chmodSync(f, 0o600); } catch { /* ya estaba */ }
  ultima = 0;                      // que la siguiente redaccion pueda salir ya
  return { ...estadoClave(cfg), ...prueba };
}

function borrarClave(cfg) {
  try { fs.rmSync(archivoClave(cfg), { force: true }); } catch { /* no estaba */ }
  return estadoClave(cfg);
}

module.exports = {
  redactar, resumir, ocultarSecretos, recortar, disponible, clave, MODELO,
  estadoClave, guardarClave, borrarClave, probar, archivoClave
};

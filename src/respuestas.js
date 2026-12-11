'use strict';
/**
 * Respuestas rapidas que se escriben segun la pregunta del agente
 * (pedido del usuario, 2026-12-11). Sustituyen a los encargos fijos de
 * encima del cuadro de escribir.
 *
 *   - Solo si el ultimo mensaje de la conversacion es del agente y pregunta
 *     algo o pide una decision. Si no, no hay nada que mostrar.
 *   - Groq propone 2 o 3 respuestas cortas, una sola vez por mensaje (se
 *     guardan en memoria por id de mensaje).
 *   - Sin clave de Groq, solo las preguntas de si o no tienen respuesta
 *     (Si / No); el resto, nada.
 *   - Al tocarla se escribe en el cuadro: no se envia sola.
 */
const lilitGroq = require('./lilit-groq');

const ESPERA_MS = 15000;
const MIN_GLOBAL_MS = 1500;
const REINTENTO_MS = 60000;
const TOPE_ENTRADA = 1800;
const TOPE_OPCION = 70;
const MAX_OPCIONES = 3;
const CACHE = 300;

// Visto en zynervox: con solo "si pregunta algo", el modelo devolvia [] ante
// "Si quieres la lista completa, te la paso". Un ofrecimiento tambien espera
// respuesta, y se le dice con ejemplos.
const SISTEMA =
  'Te paso el ultimo mensaje que un agente de IA le escribio a su usuario. Fijate sobre todo en el final. '
  + 'Si pregunta algo, pide una decision, propone algo u ofrece hacer algo (por ejemplo "si quieres X, te lo paso", '
  + '"puedo hacer X", "¿lo hago?", "¿te paso...?", "dime si..."), propone de 2 a 3 respuestas cortas que el usuario '
  + 'podria enviarle, en espanol, en primera persona del usuario y concretas a lo que se pregunta u ofrece: si ofrece '
  + 'opciones, una por opcion; si es de si o no, una afirmativa que diga que acepta (p. ej. "Si, pasame la lista '
  + 'completa") y una negativa. Maximo 60 caracteres cada una. Si el mensaje solo informa y no espera respuesta, '
  + 'devuelve []. Responde SOLO un array JSON de strings, sin texto alrededor.';

const PREGUNTA = /[?¿]|\b(si quieres|si prefieres|quieres que|prefieres|te parece|confirm(a|as|ame)|av[ií]same|dime (si|qu[eé]|c[oó]mo|cu[aá]l)|elige|escoge|decide|procedo|lo hago|sigo con|apruebas|autorizas|opci[oó]n (a|b|1|2))\b/i;
const SI_NO = /¿?\s*(quieres|deseas|procedo|lo hago|sigo|contin[uú]o|apruebas|autorizas|te parece|confirmas|lo aplico|lo instalo|lo subo)\b[^?]*\?\s*$|si quieres[^.?!]*[.?!]?\s*$/i;

/** cache: mensajeId -> { opciones, ts } | { pendiente } | { error, ts } */
const cache = new Map();
let ultimaGlobal = -Infinity;

/** La pregunta pendiente: el ultimo mensaje de la conversacion, si es del agente y pregunta. */
function preguntaPendiente(mensajes) {
  const lista = mensajes || [];
  // Tras «Reiniciar contexto» lo anterior ya no cuenta: el chat empieza limpio.
  const esCorte = (m) => { const meta = typeof m.meta === 'string' ? (() => { try { return JSON.parse(m.meta); } catch { return null; } })() : m.meta; return !!(meta && meta.corte); };
  let desde = 0;
  lista.forEach((m, i) => { if (esCorte(m)) desde = i + 1; });
  const conv = lista.slice(desde).filter((m) => m.role === 'user' || m.role === 'assistant');
  const ultimo = conv[conv.length - 1];
  if (!ultimo || ultimo.role !== 'assistant') return null;
  const cola = String(ultimo.body || '').trim().slice(-700);
  if (!PREGUNTA.test(cola)) return null;
  return { id: ultimo.id, body: String(ultimo.body || '') };
}

function siNo(body) {
  const fin = String(body || '').trim().split(/\n+/).slice(-2).join(' ');
  return SI_NO.test(fin) ? ['Sí, adelante.', 'No, por ahora no.'] : [];
}

/** Saca el array JSON de la respuesta del modelo y lo deja limpio. */
function opcionesDe(texto) {
  const s = String(texto || '');
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a < 0 || b <= a) return null;
  let lista;
  try { lista = JSON.parse(s.slice(a, b + 1)); } catch { return null; }
  if (!Array.isArray(lista)) return null;
  const vistas = new Set();
  return lista
    .filter((x) => typeof x === 'string')
    .map((x) => x.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim())
    .filter((x) => x && x.length <= TOPE_OPCION * 2)
    .map((x) => (x.length > TOPE_OPCION ? `${x.slice(0, TOPE_OPCION - 1).replace(/\s+\S*$/, '')}…` : x))
    .filter((x) => { const k = x.toLowerCase(); if (vistas.has(k)) return false; vistas.add(k); return true; })
    .slice(0, MAX_OPCIONES);
}

async function llamarGroq(cfg, texto) {
  const k = lilitGroq.clave(cfg);
  const cuerpo = {
    model: lilitGroq.MODELO, max_tokens: 600, temperature: 0.3, reasoning_effort: 'low',
    messages: [{ role: 'system', content: SISTEMA }, { role: 'user', content: texto }]
  };
  const pedir = (b) => fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
    body: JSON.stringify(b),
    signal: AbortSignal.timeout(ESPERA_MS)
  });
  let r = await pedir(cuerpo);
  if (r.status === 400) { const sin = { ...cuerpo }; delete sin.reasoning_effort; r = await pedir(sin); }
  if (!r.ok) throw new Error(`Groq respondio ${r.status}`);
  const d = await r.json();
  return (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '';
}

function guardar(id, valor) {
  cache.set(id, valor);
  if (cache.size > CACHE) cache.delete(cache.keys().next().value);
}

/**
 * Lo que hay que mostrar para estos mensajes. No espera a Groq: si hace
 * falta, lo lanza y responde { pendiente: true }; la siguiente consulta ya
 * trae las opciones.
 */
function leer(cfg, mensajes, { llamar = llamarGroq, ahora = Date.now } = {}) {
  const p = preguntaPendiente(mensajes);
  if (!p) return { mensajeId: null, opciones: [] };
  const c = cache.get(p.id);
  if (c && c.opciones) return { mensajeId: p.id, opciones: c.opciones };
  if (c && c.pendiente) return { mensajeId: p.id, opciones: [], pendiente: true };
  const t = ahora();
  if (!lilitGroq.disponible(cfg) || (c && c.error && t - c.ts < REINTENTO_MS)) {
    return { mensajeId: p.id, opciones: siNo(p.body) };
  }
  if (t - ultimaGlobal < MIN_GLOBAL_MS) return { mensajeId: p.id, opciones: [], pendiente: true };
  ultimaGlobal = t;
  guardar(p.id, { pendiente: true });
  const entrada = lilitGroq.ocultarSecretos(p.body.length > TOPE_ENTRADA ? `…${p.body.slice(-TOPE_ENTRADA)}` : p.body);
  Promise.resolve()
    .then(() => llamar(cfg, entrada))
    .then((out) => {
      const op = opcionesDe(out);
      if (op == null) throw new Error('respuesta sin formato');
      // Si el modelo no ve pregunta pero es claramente de si o no, el respaldo.
      guardar(p.id, { opciones: op.length ? op : siNo(p.body), ts: ahora() });
    })
    .catch(() => guardar(p.id, { error: true, ts: ahora() }));
  return { mensajeId: p.id, opciones: [], pendiente: true };
}

function _reiniciar() { cache.clear(); ultimaGlobal = -Infinity; }

module.exports = { leer, preguntaPendiente, opcionesDe, siNo, _reiniciar };

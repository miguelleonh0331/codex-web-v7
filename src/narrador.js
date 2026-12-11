'use strict';
/**
 * Resumen en vivo de lo que esta haciendo un especialista (opcion 2 pedida
 * por el usuario el 2026-12-11): junto a «esta trabajando…» se ve una o dos
 * frases con el analisis tecnico en curso, escritas por Groq a partir de los
 * ultimos pasos que lanzo (comandos y herramientas) y de lo que dijo que iba
 * a hacer.
 *
 * Reglas:
 *   - Solo se llama a Groq cuando alguien lo esta mirando (lo pide el
 *     navegador) y hay pasos nuevos: un especialista trabajando sin nadie
 *     delante no gasta nada.
 *   - Ritmo acotado: como mucho una llamada cada MIN_AGENTE_MS por
 *     especialista y una cada MIN_GLOBAL_MS en total.
 *   - Nunca se manda la salida de los comandos, solo lo que se lanza; y
 *     antes de salir pasa por ocultarSecretos.
 *   - Si no hay clave, falla o tarda, no pasa nada: se queda el ultimo
 *     resumen y la tira EJECUTANDO sigue mostrando el comando tal cual.
 */
const cliVivo = require('./cli-vivo');
const lilitGroq = require('./lilit-groq');

const MIN_AGENTE_MS = 8000;
const MIN_GLOBAL_MS = 1500;
const ESPERA_MS = 15000;
const PASOS = 4;
const TOPE_PASO = 700;
const TOPE_INTENCION = 500;
const TOPE_ENTRADA = 3500;
const TOPE_SALIDA = 260;
const MAX_AGENTES = 50;

const SISTEMA =
  'Eres el narrador tecnico de un agente de IA que trabaja en un servidor Linux. Te paso los '
  + 'ultimos comandos y herramientas que ha lanzado y, si lo hay, lo que dijo que iba a hacer. '
  + 'Escribe en espanol UNA o DOS frases, maximo 200 caracteres, que expliquen que analisis o '
  + 'trabajo tecnico esta haciendo AHORA (el ultimo paso, marcado AHORA) y para que. Empieza con '
  + 'un gerundio (Revisando, Comprobando, Editando...). Puedes nombrar entre parentesis las '
  + 'herramientas clave (por ejemplo: free, df, systemctl). Sin markdown, sin emojis, sin rutas '
  + 'largas. No inventes resultados: describe lo que hace, no lo que encontro.';

/** agentId -> { turno, seq, texto, ts, enVuelo, ultima, error } */
const estados = new Map();
let ultimaGlobal = 0;

function estadoDe(agentId) {
  let e = estados.get(agentId);
  if (!e) {
    e = { turno: null, seq: 0, texto: null, ts: null, enVuelo: false, ultima: 0, error: null };
    estados.set(agentId, e);
    if (estados.size > MAX_AGENTES) {
      const viejo = estados.keys().next().value;
      if (viejo !== agentId) estados.delete(viejo);
    }
  }
  return e;
}

function corto(s, n) {
  const t = String(s == null ? '' : s).trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

/** El texto que va a Groq: intencion + ultimos pasos, ya sin secretos. */
function entrada(lineas) {
  const pasos = lineas.filter((l) => l.clase === 'herramienta').slice(-PASOS);
  if (!pasos.length) return null;
  // Lo ultimo que dijo antes de estos pasos: suele decir para que los lanza.
  const dicho = lineas.filter((l) => l.clase === 'dice' && l.seq <= pasos[pasos.length - 1].seq).pop();
  const partes = [];
  if (dicho) partes.push(`Lo que dijo: ${corto(dicho.detalle || dicho.texto, TOPE_INTENCION)}`);
  pasos.forEach((p, i) => {
    const que = p.orden != null ? `$ ${p.orden}` : `${p.verbo || ''} ${p.ruta || ''}`.trim() || p.texto;
    const marca = i === pasos.length - 1 ? 'AHORA' : `antes (${pasos.length - 1 - i})`;
    partes.push(`[${marca}] ${corto(que, TOPE_PASO)}`);
  });
  return lilitGroq.recortar(lilitGroq.ocultarSecretos(partes.join('\n')), TOPE_ENTRADA);
}

/** Llamada real a Groq. Devuelve el texto o lanza. */
async function llamarGroq(cfg, texto) {
  const k = lilitGroq.clave(cfg);
  const cuerpo = {
    model: lilitGroq.MODELO,
    max_tokens: 500,          // gpt-oss razona antes de escribir
    temperature: 0.2,
    reasoning_effort: 'low',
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

function limpiar(t) {
  let s = String(t || '').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim();
  if (s.length > TOPE_SALIDA) s = `${s.slice(0, TOPE_SALIDA - 1).replace(/\s+\S*$/, '')}…`;
  return s;
}

/**
 * Lo que hay que mostrar ahora. Si hay pasos nuevos y toca, lanza en segundo
 * plano el resumen siguiente (no se espera: la respuesta sale al instante).
 */
function leer(cfg, agentId, { trabajando, llamar = llamarGroq, ahora = Date.now } = {}) {
  const vivo = cliVivo.leer(agentId, 0, 120);
  const e = estadoDe(agentId);
  if (e.turno !== vivo.turno) Object.assign(e, { turno: vivo.turno, seq: 0, texto: null, ts: null, error: null });
  const disponible = lilitGroq.disponible(cfg);
  const pasos = vivo.lineas.filter((l) => l.clase === 'herramienta');
  const ultimo = pasos.length ? pasos[pasos.length - 1].seq : 0;
  const pendiente = ultimo > e.seq;
  const t = ahora();

  if (trabajando && disponible && pendiente && !e.enVuelo
      && t - e.ultima >= MIN_AGENTE_MS && t - ultimaGlobal >= MIN_GLOBAL_MS) {
    const texto = entrada(vivo.lineas);
    if (texto) {
      e.enVuelo = true;
      e.ultima = t;
      ultimaGlobal = t;
      const turno = e.turno;
      Promise.resolve()
        .then(() => llamar(cfg, texto))
        .then((out) => {
          const s = limpiar(out);
          if (e.turno !== turno) return;          // ya empezo otro turno
          if (s) { e.texto = s; e.ts = ahora(); e.error = null; }
          e.seq = ultimo;
        })
        .catch((err) => { e.error = err && err.name === 'TimeoutError' ? 'Groq tardó demasiado' : 'sin respuesta de Groq'; })
        .finally(() => { e.enVuelo = false; });
    }
  }
  return { texto: e.texto, ts: e.ts, turno: e.turno, pendiente, resumiendo: e.enVuelo, disponible, error: e.error };
}

function olvidar(agentId) { estados.delete(agentId); }
function _reiniciar() { estados.clear(); ultimaGlobal = 0; }

module.exports = { leer, olvidar, entrada, limpiar, _reiniciar, MIN_AGENTE_MS };

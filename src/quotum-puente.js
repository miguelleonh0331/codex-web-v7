'use strict';
/**
 * Traductor entre Claude Code (API de Anthropic) y quotum.org (formato «chat»
 * de OpenAI). Escucha solo en 127.0.0.1, en un puerto cualquiera.
 *
 * No guarda la clave: la manda el CLI en cada peticion y de aqui solo sale
 * hacia quotum. Las llamadas van de una en una, que es lo que admite una
 * cuenta gratis.
 */
const http = require('node:http');
const crypto = require('node:crypto');

const MAX_CUERPO = 8 * 1024 * 1024;
const MAX_IMAGENES = 4;
const ESPERAS = 5;                 // reintentos cuando quotum esta ocupado
const PULSO_MS = 10000;
const destino = () => (process.env.V4_QUOTUM_URL || 'https://api.quotum.org/v1').replace(/\/$/, '');
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------- de ida

const bloques = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : []);
const textoDe = (c) => bloques(c).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
const imagenDe = (b) => (b.source && b.source.type === 'base64'
  ? { type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } } : null);

function mensajeUsuario(contenido, salida) {
  const partes = [];
  for (const b of bloques(contenido)) {
    if (b.type === 'tool_result') {
      const texto = textoDe(b.content);
      salida.push({ role: 'tool', tool_call_id: b.tool_use_id, content: (b.is_error ? 'Error: ' : '') + (texto || '(sin texto)') });
      // Un resultado solo lleva texto: sus imagenes van en el mensaje siguiente.
      for (const i of bloques(b.content)) if (i.type === 'image' && imagenDe(i)) partes.push(imagenDe(i));
    } else if (b.type === 'text') partes.push({ type: 'text', text: b.text });
    else if (b.type === 'image' && imagenDe(b)) partes.push(imagenDe(b));
  }
  if (!partes.length) return;
  salida.push({ role: 'user', content: partes.every((p) => p.type === 'text') ? partes.map((p) => p.text).join('\n') : partes });
}

function mensajeAgente(contenido, salida) {
  const llamadas = bloques(contenido).filter((b) => b.type === 'tool_use')
    .map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } }));
  const texto = textoDe(contenido);
  // El razonamiento no se devuelve: quotum no lo pide.
  if (texto || llamadas.length) salida.push({ role: 'assistant', content: texto || null, ...(llamadas.length ? { tool_calls: llamadas } : {}) });
}

/** quotum admite pocas imagenes por peticion: se quedan las ultimas. */
function recortarImagenes(mensajes) {
  let quedan = MAX_IMAGENES;
  for (const m of [...mensajes].reverse()) {
    if (!Array.isArray(m.content)) continue;
    for (let i = m.content.length - 1; i >= 0; i--) {
      if (m.content[i].type === 'image_url' && quedan-- <= 0) m.content[i] = { type: 'text', text: '[imagen anterior omitida]' };
    }
  }
}

function esfuerzo(b) {
  if (!b.thinking || b.thinking.type === 'disabled') return 'none';
  return (b.output_config && b.output_config.effort) || 'low';
}

const ELECCION = { any: 'required', none: 'none', auto: 'auto' };

/** Peticion de Claude Code -> peticion para quotum. */
function aChat(b) {
  const messages = [];
  const sistema = bloques(b.system).filter((x) => x.type === 'text' && !/^x-anthropic-billing-header/.test(x.text)).map((x) => x.text).join('\n\n');
  if (sistema) messages.push({ role: 'system', content: sistema });
  for (const m of b.messages || []) {
    if (m.role === 'assistant') mensajeAgente(m.content, messages);
    else if (m.role === 'system') messages.push({ role: 'system', content: textoDe(m.content) });
    else mensajeUsuario(m.content, messages);
  }
  recortarImagenes(messages);
  const tools = (b.tools || []).filter((t) => t.input_schema).slice(0, 64)
    .map((t) => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema } }));
  const out = { model: b.model, messages, stream: true, max_tokens: b.max_tokens, reasoning_effort: esfuerzo(b) };
  if (tools.length) {
    out.tools = tools;
    const e = b.tool_choice;
    if (e) out.tool_choice = e.type === 'tool' ? { type: 'function', function: { name: e.name } } : ELECCION[e.type] || 'auto';
  }
  if (typeof b.temperature === 'number') out.temperature = b.temperature;
  if (Array.isArray(b.stop_sequences) && b.stop_sequences.length) out.stop = b.stop_sequences.slice(0, 4);
  return out;
}

// ----------------------------------------------------------- de vuelta

/** Lee los «data: {…}» de la respuesta. El ultimo valor es '[DONE]' si llego entera. */
async function* eventos(cuerpo) {
  const dec = new TextDecoder();
  let resto = '';
  for await (const trozo of cuerpo) {
    resto += dec.decode(trozo, { stream: true });
    const lineas = resto.split(/\r?\n/);
    resto = lineas.pop();
    for (const l of lineas) {
      if (!l.startsWith('data:')) continue;
      const d = l.slice(5).trim();
      yield d === '[DONE]' ? d : JSON.parse(d);
    }
  }
}

const PARADA = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use' };

/**
 * Convierte la respuesta de quotum en eventos de Anthropic y los pasa a `emitir`.
 * Las herramientas se juntan y salen al final, con sus argumentos completos.
 */
async function traducir(cuerpo, { modelo, entradaAprox }, emitir) {
  let indice = -1;
  let abierto = null;
  let fin = null;
  let uso = null;
  let entera = false;
  const llamadas = new Map();
  const cerrar = () => {
    if (!abierto) return;
    if (abierto === 'thinking') emitir({ type: 'content_block_delta', index: indice, delta: { type: 'signature_delta', signature: 'quotum' } });
    emitir({ type: 'content_block_stop', index: indice });
    abierto = null;
  };
  const abrir = (tipo, bloque) => {
    if (abierto === tipo) return;
    cerrar();
    abierto = tipo;
    emitir({ type: 'content_block_start', index: ++indice, content_block: bloque });
  };

  emitir({ type: 'message_start', message: { id: 'msg_' + crypto.randomUUID().replace(/-/g, ''), type: 'message', role: 'assistant', model: modelo,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: entradaAprox, output_tokens: 1 } } });
  for await (const ev of eventos(cuerpo)) {
    if (ev === '[DONE]') { entera = true; break; }
    if (ev.error) throw new Error(ev.error.message || ev.error.code || 'el modelo falló');
    if (ev.usage) uso = ev.usage;
    const c = ev.choices && ev.choices[0];
    if (!c) continue;
    if (c.finish_reason) fin = c.finish_reason;
    const d = c.delta || {};
    const piensa = d.reasoning_content || d.reasoning;
    if (typeof piensa === 'string' && piensa) {
      abrir('thinking', { type: 'thinking', thinking: '', signature: '' });
      emitir({ type: 'content_block_delta', index: indice, delta: { type: 'thinking_delta', thinking: piensa } });
    }
    if (d.content) {
      abrir('text', { type: 'text', text: '' });
      emitir({ type: 'content_block_delta', index: indice, delta: { type: 'text_delta', text: d.content } });
    }
    for (const t of d.tool_calls || []) {
      const x = llamadas.get(t.index || 0) || { id: '', nombre: '', args: '' };
      const f = t.function || {};
      if (t.id) x.id = t.id;
      if (f.name) x.nombre = f.name;
      x.args += f.arguments || '';
      llamadas.set(t.index || 0, x);
    }
  }
  if (!entera) throw new Error('la respuesta se cortó a medias');
  cerrar();
  let usadas = 0;
  for (const x of llamadas.values()) {
    let args = x.args || '{}';
    // Cortada por longitud: a medias no se ejecuta.
    try { JSON.parse(args); } catch { if (fin === 'length') continue; args = JSON.stringify({ argumentos_no_validos: args }); }
    abrir('tool_use', { type: 'tool_use', id: x.id || 'call_' + crypto.randomUUID(), name: x.nombre, input: {} });
    emitir({ type: 'content_block_delta', index: indice, delta: { type: 'input_json_delta', partial_json: args } });
    cerrar();
    usadas++;
  }
  const u = uso || {};
  const cache = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  emitir({ type: 'message_delta', delta: { stop_reason: fin === 'length' ? 'max_tokens' : usadas ? 'tool_use' : PARADA[fin] || 'end_turn', stop_sequence: null },
    usage: { input_tokens: Math.max(1, (u.prompt_tokens || entradaAprox) - cache), cache_read_input_tokens: cache, output_tokens: u.completion_tokens || 0 } });
  emitir({ type: 'message_stop' });
}

/** Los mismos eventos, juntos en una sola respuesta (peticiones sin streaming). */
function juntador() {
  let m = null;
  return {
    emitir(ev) {
      if (ev.type === 'message_start') m = ev.message;
      else if (ev.type === 'content_block_start') m.content.push({ ...ev.content_block });
      else if (ev.type === 'content_block_delta') {
        const b = m.content[ev.index];
        const d = ev.delta;
        if (d.type === 'text_delta') b.text += d.text;
        else if (d.type === 'thinking_delta') b.thinking += d.thinking;
        else if (d.type === 'signature_delta') b.signature = d.signature;
        else b.input = JSON.parse(d.partial_json);
      } else if (ev.type === 'message_delta') { Object.assign(m, ev.delta); Object.assign(m.usage, ev.usage); }
    },
    mensaje: () => m
  };
}

// ------------------------------------------------------------- errores

// Sin tokens hasta otro dia (o sin permiso): reintentar no sirve de nada.
const AGOTADO = /^(free-daily-cap|free-quota-spent|free-messages-spent|free-month-spent|free-pool-spent|free-messages-closed|daily-budget|insufficient_credit)$/;
const LARGO = /^(free-input-too-long|input-limit|context_length_exceeded|body-too-large)$/;

function error(estado, e) {
  const codigo = String(e.code || '');
  const detalle = `${codigo}${e.message && e.message !== codigo ? ': ' + e.message : ''}`;
  if (AGOTADO.test(codigo)) {
    const cuando = Date.parse(e.reset_at) ? ` Vuelven el ${new Date(e.reset_at).toLocaleString('es')}.` : '';
    return { estado: 400, tipo: 'invalid_request_error', mensaje: `quotum: se acabaron los tokens gratis por ahora.${cuando} (${detalle})` };
  }
  // Con estas palabras Claude Code sabe que debe compactar.
  if (LARGO.test(codigo)) return { estado: 400, tipo: 'invalid_request_error', mensaje: `prompt is too long (quotum: ${detalle})` };
  if (estado === 401) return { estado, tipo: 'authentication_error', mensaje: `invalid api key (quotum: ${detalle})` };
  if (estado === 429) return { estado, tipo: 'rate_limit_error', mensaje: `quotum: ${detalle}` };
  if (estado >= 500) return { estado, tipo: 'api_error', mensaje: `quotum: ${detalle}` };
  return { estado: 400, tipo: 'invalid_request_error', mensaje: `quotum: ${detalle}` };
}

/** Llama a quotum y espera lo que pida si esta ocupado. Devuelve { cuerpo } o { fallo }. */
async function llamar(peticion, clave, señal, esperaMs) {
  for (let n = 0; ; n++) {
    const r = await fetch(`${destino()}/chat/completions`, {
      method: 'POST', signal: señal, redirect: 'error', body: JSON.stringify(peticion),
      // Nombre nuevo en cada intento: con el mismo, quotum contesta vacio.
      headers: { 'content-type': 'application/json', authorization: `Bearer ${clave}`, 'idempotency-key': crypto.randomUUID() }
    });
    if (r.status === 200) return { cuerpo: r.body };
    const e = (await r.json().catch(() => ({}))).error || {};
    const fallo = error(r.status, e);
    const pide = Number(r.headers.get('retry-after')) || 2 ** (n + 1);
    if (![429, 502, 503].includes(fallo.estado) || n >= ESPERAS || pide > 60) return { fallo };
    await pausa(esperaMs === undefined ? pide * 1000 : esperaMs);
    if (señal.aborted) return { fallo };
  }
}

// ------------------------------------------------------------ servidor

function leer(req) {
  return new Promise((ok, mal) => {
    const trozos = [];
    let n = 0;
    req.on('data', (t) => { n += t.length; if (n > MAX_CUERPO) { mal(new Error('body-too-large')); req.destroy(); } else trozos.push(t); });
    req.on('end', () => ok(Buffer.concat(trozos).toString('utf8')));
    req.on('error', mal);
  });
}

let servidor = null;
let cola = Promise.resolve();

async function atender(req, res, esperaMs) {
  const responder = (estado, cuerpo) => { res.writeHead(estado, { 'content-type': 'application/json' }); res.end(JSON.stringify(cuerpo)); };
  const fallar = (f) => responder(f.estado, { type: 'error', error: { type: f.tipo, message: f.mensaje } });
  const ruta = req.url.split('?')[0];
  if (req.method !== 'POST' || !/^\/v1\/messages(\/count_tokens)?$/.test(ruta)) return fallar({ estado: 404, tipo: 'not_found_error', mensaje: 'ruta desconocida' });
  const clave = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!clave) return fallar({ estado: 401, tipo: 'authentication_error', mensaje: 'invalid api key: falta la clave' });

  const pedido = JSON.parse(await leer(req));
  const peticion = aChat(pedido);
  const entradaAprox = Math.ceil(JSON.stringify([peticion.messages, peticion.tools || []]).length / 4);
  if (ruta.endsWith('count_tokens')) return responder(200, { input_tokens: entradaAprox });

  const corte = new AbortController();
  res.on('close', () => corte.abort());
  const turno = cola.then(async () => {
    if (corte.signal.aborted) return;
    const { cuerpo, fallo } = await llamar(peticion, clave, corte.signal, esperaMs);
    if (fallo) return fallar(fallo);
    const datos = { modelo: pedido.model, entradaAprox };
    if (!pedido.stream) {
      const j = juntador();
      await traducir(cuerpo, datos, j.emitir);
      return responder(200, j.mensaje());
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const emitir = (ev) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    const pulso = setInterval(() => emitir({ type: 'ping' }), PULSO_MS);
    try { await traducir(cuerpo, datos, emitir); }
    catch (e) { emitir({ type: 'error', error: { type: 'api_error', message: `quotum: ${e.message}` } }); }
    finally { clearInterval(pulso); }
    res.end();
  });
  cola = turno.catch(() => {});
  return turno;
}

/** Pone en marcha el traductor. `esperaMs` acorta las esperas en las pruebas. */
async function iniciar({ esperaMs } = {}) {
  if (servidor) return url();
  const s = http.createServer((req, res) => {
    atender(req, res, esperaMs).catch((e) => {
      if (res.headersSent) return res.end();
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `No se pudo hablar con quotum: ${(e.cause && e.cause.code) || e.message}` } }));
    });
  });
  await new Promise((ok, mal) => { s.once('error', mal); s.listen(0, '127.0.0.1', ok); });
  s.unref();
  servidor = s;
  return url();
}

const url = () => (servidor ? `http://127.0.0.1:${servidor.address().port}` : null);

function parar() {
  const s = servidor;
  servidor = null;
  if (s) { s.close(); s.closeAllConnections(); }
}

module.exports = { iniciar, parar, url, aChat };

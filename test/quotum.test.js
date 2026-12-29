'use strict';
// quotum a prueba en Sistema: traductor entre Claude Code y el formato «chat». Todo inventado, sin red.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const { Sistema, LanzadorDirecto } = require('../src/sistema');
const claves = require('../src/claves');
const cuentas = require('../src/cuentas');
const proveedores = require('../src/proveedores');
const puente = require('../src/quotum-puente');

const CLAVE = 'clave-inventada-para-pruebas-0002';
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

/** quotum falso: contesta lo que toque de `guion` (un objeto con estado y error, o una lista de trozos). */
async function falso(t, guion) {
  const vistas = [];
  let activas = 0;
  let maximo = 0;
  const s = http.createServer((req, res) => {
    let c = '';
    req.on('data', (d) => (c += d)).on('end', async () => {
      vistas.push({ url: req.url, h: req.headers, b: JSON.parse(c) });
      maximo = Math.max(maximo, ++activas);
      await pausa(20);
      activas--;
      const g = guion[Math.min(vistas.length, guion.length) - 1];
      if (!Array.isArray(g)) { res.writeHead(g.estado, { 'content-type': 'application/json', ...g.h }); return res.end(JSON.stringify({ error: g.error })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const todo = g.map((x) => `data: ${typeof x === 'string' ? x : JSON.stringify(x)}\n\n`).join('');
      for (let i = 0; i < todo.length; i += 7) res.write(Buffer.from(todo).subarray(i, i + 7));   // partido donde caiga
      res.write(Buffer.from(todo).subarray(Math.ceil(todo.length / 7) * 7));
      res.end();
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  process.env.V4_QUOTUM_URL = `http://127.0.0.1:${s.address().port}/v1`;
  const base = await puente.iniciar({ esperaMs: 5 });
  t.after(() => { puente.parar(); delete process.env.V4_QUOTUM_URL; s.close(); s.closeAllConnections(); });
  const pedir = (cuerpo, h = { 'x-api-key': CLAVE }) => fetch(`${base}/v1/messages?beta=true`, { method: 'POST', headers: h,
    body: JSON.stringify({ model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hola' }], ...cuerpo }) });
  return { vistas, base, pedir, maximo: () => maximo };
}
const delta = (d, fin = null) => ({ choices: [{ index: 0, delta: d, finish_reason: fin }] });
const USO = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 40 } } };
const HOLA = [delta({ content: 'Ho' }), delta({ content: 'la, ñandú' }), delta({}, 'stop'), USO, '[DONE]'];

test('De ida: herramientas, resultados, imágenes y razonamiento', () => {
  const img = (n) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'D' + n } });
  const r = puente.aChat({ model: 'm', max_tokens: 50, system: [{ type: 'text', text: 'x-anthropic-billing-header: a' }, { type: 'text', text: 'Reglas' }],
    thinking: { type: 'adaptive' }, output_config: { effort: 'medium' }, tool_choice: { type: 'any' },
    tools: [{ name: 'Read', description: 'lee', input_schema: { type: 'object' } }, { type: 'web_search_20260318', name: 'web_search' }],
    messages: [{ role: 'user', content: 'lee a.txt' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'mmm', signature: 's' }, { type: 'text', text: 'Voy' }, { type: 'tool_use', id: 'c1', name: 'Read', input: { f: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content: [{ type: 'text', text: 'no está' }, img(0)] }, { type: 'text', text: 'sigue' }, ...[1, 2, 3, 4].map(img)] }] });
  assert.equal(r.reasoning_effort, 'medium');
  assert.equal(r.tool_choice, 'required');
  assert.deepEqual(r.tools.map((x) => x.function.name), ['Read']);
  assert.deepEqual(r.messages.slice(0, 4), [{ role: 'system', content: 'Reglas' }, { role: 'user', content: 'lee a.txt' },
    { role: 'assistant', content: 'Voy', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"f":"a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'Error: no está' }]);
  const fotos = r.messages[4].content.filter((x) => x.type === 'image_url').map((x) => x.image_url.url);
  assert.deepEqual(fotos, [1, 2, 3, 4].map((n) => `data:image/png;base64,D${n}`), 'como mucho cuatro, las últimas');
  assert.equal(puente.aChat({ messages: [] }).reasoning_effort, 'none');
});

test('De vuelta: texto y herramientas, con y sin streaming; la clave va solo en la cabecera', async (t) => {
  const f = await falso(t, [HOLA, HOLA, [delta({ reasoning_content: 'pienso' }), delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'Write', arguments: '{"a"' } }] }),
    delta({ tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }), delta({ tool_calls: [{ index: 1, id: 'c2', function: { name: 'Read', arguments: '{}' } }] }, 'tool_calls'), USO, '[DONE]']]);
  const m = await (await f.pedir({})).json();
  assert.deepEqual([m.content, m.stop_reason], [[{ type: 'text', text: 'Hola, ñandú' }], 'end_turn']);
  assert.deepEqual([m.usage.input_tokens, m.usage.cache_read_input_tokens, m.usage.output_tokens], [60, 40, 9]);
  const sse = await (await f.pedir({ stream: true })).text();
  assert.deepEqual([...sse.matchAll(/^event: (\w+)/gm)].map((x) => x[1]),
    ['message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
  const h = await (await f.pedir({}, { authorization: 'Bearer ' + CLAVE })).json();
  assert.equal(h.stop_reason, 'tool_use');
  assert.deepEqual(h.content.slice(1), [{ type: 'tool_use', id: 'c1', name: 'Write', input: { a: 1 } }, { type: 'tool_use', id: 'c2', name: 'Read', input: {} }]);
  for (const v of f.vistas) {
    assert.equal(v.url, '/v1/chat/completions');
    assert.equal(v.h.authorization, 'Bearer ' + CLAVE);
    assert.ok(!JSON.stringify(v.b).includes(CLAVE));
  }
  assert.equal(new Set(f.vistas.map((v) => v.h['idempotency-key'])).size, 3);
});

test('Ocupado: espera y repite; sin tokens gratis: lo dice y no insiste', async (t) => {
  const f = await falso(t, [{ estado: 429, error: { code: 'free-busy' }, h: { 'retry-after': '1' } }, { estado: 503, error: { code: 'free-preempted' } }, HOLA,
    { estado: 429, error: { code: 'free-quota-spent', message: 'used up', reset_at: '2027-01-04T20:00:00.000Z' } },
    { estado: 413, error: { code: 'free-input-too-long' } }, { estado: 401, error: { code: 'invalid-key' } }]);
  assert.equal((await f.pedir({})).status, 200);
  assert.equal(f.vistas.length, 3);
  const leer = async () => { const r = await f.pedir({}); return [r.status, (await r.json()).error.message]; };
  const sin = await leer();
  assert.equal(sin[0], 400);
  assert.match(sin[1], /se acabaron los tokens gratis.*Vuelven el/);
  assert.match((await leer())[1], /^prompt is too long/);
  assert.equal((await leer())[0], 401);
  assert.equal(f.vistas.length, 6, 'ninguno de estos se repite');
});

test('Respuesta cortada o con error a medias: el CLI recibe un error, no un texto a medias dado por bueno', async (t) => {
  const f = await falso(t, [HOLA.slice(0, 2), [delta({ content: 'x' }), { error: { code: 'provider-failure' } }], HOLA]);
  for (const re of [/se cortó a medias/, /provider-failure/]) {
    const sse = await (await f.pedir({ stream: true })).text();
    assert.match(sse, /event: error/);
    assert.match(sse, re);
    assert.ok(!sse.includes('message_stop'));
  }
  assert.equal((await f.pedir({})).status, 200, 'la cola sigue');
});

test('De una en una, solo en este equipo, y sin clave no llama', async (t) => {
  const f = await falso(t, [HOLA]);
  await Promise.all([1, 2, 3, 4].map(() => f.pedir({}).then((r) => r.json())));
  assert.equal(f.vistas.length, 4);
  assert.equal(f.maximo(), 1);
  assert.match(f.base, /^http:\/\/127\.0\.0\.1:/);
  assert.equal((await f.pedir({}, {})).status, 401);
  assert.equal((await fetch(f.base + '/otra')).status, 404);
  assert.equal(f.vistas.length, 4);
});

function entorno(t, quotum) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotum-'));
  const cfg = { dataDir: dir, sessionDir: path.join(dir, 'session'), logsDir: dir, zonaHoraria: 'America/Lima', claudeBin: '/no-existe', codexBin: '/no-existe', quotum };
  const store = new Store(path.join(dir, 'v4.db'));
  const c = claves.crear(store, { id: 'q1', proveedor: 'quotum', etiqueta: 'Prueba', sessionDir: path.join(dir, 'cuentas', 'q1'), clave: CLAVE, topeTurno: 1, topeDiario: 5 });
  const s = new Sistema({ cfg, store, lanzador: new LanzadorDirecto(), intervaloMs: 40,
    binarios: { claude: { bin: process.execPath, pre: [path.join(__dirname, 'fake-clave-cli.js')] } } }).iniciar();
  t.after(async () => { s.parar(); await pausa(80); store.db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return { dir, cfg, store, s, c };
}

test('Apagado no existe, y encendido solo en Sistema: nunca en un proyecto', (t) => {
  const e = entorno(t, false);
  assert.ok(!e.s.opciones().proveedores.some((p) => p.nombre === 'quotum'));
  assert.throws(() => e.s.crearChat({ proveedor: 'quotum' }), /desconocido/);
  e.cfg.quotum = true;
  assert.ok(e.s.opciones().proveedores.some((p) => p.nombre === 'quotum'));
  assert.ok(!proveedores.disponibles(e.cfg).some((p) => p.nombre === 'quotum'));
  assert.equal(proveedores.PROVEEDORES.quotum, undefined);
  assert.throws(() => cuentas.asignar(e.store, e.c, { id: 'p1' }), /solo se usa en el chat de Sistema/);
});

test('En Sistema trabaja acotado: su carpeta, sin comandos ni navegador, y con la clave por ayudante', async (t) => {
  await falso(t, [HOLA]);
  const e = entorno(t, true);
  const chat = e.s.crearChat({ proveedor: 'quotum', cuentaId: 'pool:q1' });
  await e.s.enviar(chat.id, 'hola');
  for (let i = 0; i < 300 && e.s.turnoActivo(chat.id); i++) await pausa(40);
  assert.equal(e.s.estado(chat.id).mensajes.at(-1).texto, 'Hecho.');
  const l = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'quotum', 'llamada-1.json'), 'utf8'));
  const de = (n) => l.args[l.args.indexOf(n) + 1];
  assert.equal(de('--permission-mode'), 'acceptEdits');
  assert.equal(de('--tools'), 'Read,Edit,Write,Glob,Grep');
  assert.ok(!l.args.includes('bypassPermissions') && !l.args.includes('--mcp-config'));
  assert.ok(!de('--append-system-prompt').includes('control total'));
  assert.equal(l.env.ANTHROPIC_BASE_URL, puente.url());
  assert.equal(l.clave, CLAVE);
  assert.ok(!JSON.stringify([l.args, l.env]).includes(CLAVE));
  assert.ok(fs.existsSync(path.join(e.dir, 'pruebas-quotum')));
  assert.ok(claves.gastoHoy(e.store, e.cfg, 'q1').usd < 0.01, 'con la tarifa de quotum, no la que cree el CLI');
});

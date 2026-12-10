'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/db');
const { ResumenesJefe, resumenLocal } = require('../src/lilit-resumen');
const lilitGroq = require('../src/lilit-groq');

function entorno(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lilit-'));
  const store = new Store(path.join(dir, 'v4.db'));
  const ts = new Date().toISOString();
  store.db.prepare(`INSERT INTO projects (id, name, session_dir, ruta_principal, created_at, updated_at)
    VALUES ('p1', 'Tienda', '/s', '/r', ?, ?)`).run(ts, ts);
  const agente = (id, nombre, jefe) => store.db.prepare(`INSERT INTO agents
    (id, project_id, name, instructions, home, workspace, es_arquitecto, created_at, updated_at)
    VALUES (?, 'p1', ?, 'x', '/h', '/w', ?, ?, ?)`).run(id, nombre, jefe ? 1 : 0, ts, ts);
  agente('jefe', 'Jefe Maestro', true);
  agente('back', 'Backend', false);
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

test('Resume solo las respuestas nuevas de Jefe Maestro al terminar turno', async (t) => {
  const { store } = entorno(t);
  store.addMessage('jefe', 'assistant', 'Respuesta vieja, anterior a la instalacion.', { turn_id: 1 });
  const vistos = [];
  const r = new ResumenesJefe({
    cfg: {}, store, intervaloMs: 0, hayModelo: () => true,
    resumir: async (texto, ctx) => { vistos.push({ texto, ctx }); return { texto: `Sencillo: ${texto.slice(0, 20)}` }; }
  }).iniciar();

  store.addMessage('jefe', 'assistant', 'He desplegado la tienda y los pagos funcionan.', { turn_id: 2 });
  store.addMessage('jefe', 'assistant', 'Backend, revisa la cola de pagos.', { turn_id: 2, to: 'back', mailbox_id: 9 });
  store.addMessage('back', 'assistant', 'Cola revisada.', { turn_id: 3 });
  store.addMessage('jefe', 'user', 'Gracias', null);
  store.addMessage('jefe', 'assistant', 'Mensaje suelto sin turno.', null);
  await r.ronda();

  assert.equal(vistos.length, 1);
  assert.equal(vistos[0].ctx.proyecto, 'Tienda');
  const no = r.noOidos();
  assert.equal(no.length, 1);
  assert.equal(no[0].origen, 'groq');
  assert.match(no[0].resumen, /^Sencillo: He desplegado/);
  assert.equal(r.pendientes(), 0);

  r.marcarOidos([no[0].id]);
  assert.equal(r.noOidos().length, 0);
  assert.equal(r.listar().length, 1);

  // Una segunda ronda no repite nada.
  await r.ronda();
  assert.equal(vistos.length, 1);
});

test('Sin clave: extracto limpio del propio texto', async (t) => {
  const { store } = entorno(t);
  const r = new ResumenesJefe({ cfg: {}, store, intervaloMs: 0, hayModelo: () => false, resumir: async () => { throw new Error('no debe llamarse'); } }).iniciar();
  store.addMessage('jefe', 'assistant', '## Hecho\n\n- **Instalé** el certificado.\n```bash\nsudo certbot\n```\nTodo quedó funcionando. Falta que pruebes el pago.', { turn_id: 5 });
  await r.ronda();
  const [x] = r.noOidos();
  assert.equal(x.origen, 'local');
  assert.doesNotMatch(x.resumen, /[`*#]|certbot/);
  assert.match(x.resumen, /^Hecho. Instalé/);
  assert.match(x.resumen, /Instalé el certificado/);
});

test('Si Groq falla tres veces da el extracto, y rehacer lo intenta de nuevo', async (t) => {
  const { store } = entorno(t);
  let funciona = false;
  const r = new ResumenesJefe({
    cfg: {}, store, intervaloMs: 0, hayModelo: () => true,
    resumir: async () => (funciona ? { texto: 'Ya está todo listo.' } : { error: 'Groq respondio 503' })
  }).iniciar();
  store.addMessage('jefe', 'assistant', 'Terminé la migración de la base de datos.', { turn_id: 7 });
  await r.ronda();
  assert.equal(r.pendientes(), 1);
  assert.equal(r.noOidos().length, 0);
  await r.ronda();
  await r.ronda();
  const [x] = r.noOidos();
  assert.equal(x.origen, 'local');
  assert.equal(x.error, 'Groq respondio 503');

  funciona = true;
  const y = await r.rehacer(x.id);
  assert.equal(y.origen, 'groq');
  assert.equal(y.resumen, 'Ya está todo listo.');
  await assert.rejects(r.rehacer(999), /no encontrado/);
});

test('ocultarSecretos tapa claves, tokens y contrasenas', () => {
  const t = lilitGroq.ocultarSecretos([
    'clave sk-ant-api03-abcdefghijklmnopqrstuvwxyz y gsk_ABCDEFGHIJKLMNOPQRSTUVWX',
    'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 AKIAABCDEFGHIJKLMNOP',
    'Authorization: Bearer abcdefghijklmnop.qrstuv',
    'password=Sup3rS3creta DB_PASSWORD: "otra-clave" contraseña: hola1234',
    'postgres://admin:secreto123@db:5432/x',
    'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmn',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----',
    'hash 9f3f6037ef57a4f025eed473ff18fc5dd8ae2cb1 en /opt/codex-web-v7'
  ].join('\n'));
  for (const s of ['sk-ant-api03', 'gsk_ABC', 'ghp_ABC', 'AKIAABC', 'abcdefghijklmnop.qrstuv', 'Sup3rS3creta', 'otra-clave',
    'hola1234', 'secreto123', 'eyJhbGci', 'AAAA', '9f3f6037ef57']) {
    assert.ok(!t.includes(s), `quedo a la vista: ${s}`);
  }
  assert.match(t, /\/opt\/codex-web-v7/);
  assert.match(lilitGroq.recortar('a'.repeat(20000), 1000), /recortado/);
  assert.equal(lilitGroq.recortar('corto'), 'corto');
});

test('resumir: manda el texto ya limpio y reintenta sin reasoning_effort si Groq lo rechaza', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'groq-'));
  const cfg = { dataDir: dir, groqKeyFile: path.join(dir, 'groq.key') };
  fs.writeFileSync(cfg.groqKeyFile, 'gsk_prueba');
  const original = global.fetch;
  const cuerpos = [];
  global.fetch = async (url, o) => {
    const b = JSON.parse(o.body);
    cuerpos.push(b);
    if (b.reasoning_effort) return { ok: false, status: 400, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '**Listo**: la web ya funciona.\n- Nada más.' } }] }) };
  };
  t.after(() => { global.fetch = original; fs.rmSync(dir, { recursive: true, force: true }); });
  const out = await lilitGroq.resumir(cfg, 'Desplegado. password=noSalir', { proyecto: 'Tienda' });
  assert.equal(out.texto, 'Listo: la web ya funciona. Nada más.');
  assert.equal(cuerpos.length, 2);
  assert.ok(!cuerpos[0].messages[1].content.includes('noSalir'));
  assert.match(cuerpos[0].messages[1].content, /Proyecto: Tienda/);
  assert.equal(cuerpos[1].reasoning_effort, undefined);
});

test('resumenLocal nunca devuelve vacio', () => {
  assert.match(resumenLocal('```\nsolo codigo\n```'), /sin texto/);
  assert.ok(resumenLocal('x'.repeat(2000)).length <= 300);
});

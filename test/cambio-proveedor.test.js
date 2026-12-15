'use strict';
// Fallos vistos en contabo77 (2026-12-15):
//  1. Codex 0.174 rechaza -C en «exec resume»: cada reanudacion fallaba.
//  2. Al pasar un especialista de Codex a Claude se quedaba el id del hilo de
//     Codex y Claude fallaba en cada turno.
//  3. Claude dejaba result vacio y solo se veia «error reportado por Claude».
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { spawn } = require('node:child_process');
const { Store } = require('../src/db');
const claude = require('../src/proveedores/claude');
const codex = require('../src/proveedores/codex');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('Codex: -C solo al abrir conversacion; «exec resume» no lo admite', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cambio-prov-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { appDir: path.resolve(__dirname, '..'), dataDir: dir, port: 1, bridgeToken: 'x', sessionDirCodex: dir + '/s' };
  const agente = { id: 'a', name: 'a', workspace: dir, home: dir, project_id: 'p' };
  const nueva = codex.preparar(cfg, { ...agente, session_id: null }, { id: 1, prompt: 'hola' }, 'sistema');
  assert.equal(nueva.args[nueva.args.indexOf('-C') + 1], dir);
  const sigue = codex.preparar(cfg, { ...agente, session_id: 'hilo-1' }, { id: 2, prompt: 'hola' }, 'sistema');
  assert.deepEqual(sigue.args.slice(0, 3), ['exec', 'resume', 'hilo-1']);
  assert.ok(!sigue.args.includes('-C'));
  assert.equal(sigue.cwd, dir);
});

test('Claude: el error muestra el motivo aunque result venga vacio', () => {
  const fallo = (final) => claude.resultado(final, {}).error;
  assert.equal(fallo({ is_error: true, result: 'limite alcanzado' }), 'limite alcanzado');
  assert.equal(fallo({ is_error: true, subtype: 'error_during_execution', errors: ['No conversation found with session ID: x'] }),
    'No conversation found with session ID: x');
  assert.equal(fallo({ is_error: true, subtype: 'error_during_execution' }), 'error reportado por Claude (error_during_execution)');
  assert.equal(fallo({ is_error: true }), 'error reportado por Claude');
});

test('HTTP: cambiar de proveedor empieza la conversacion de cero; cambiar el modelo no', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cambio-prov-http-'));
  const sock = net.createServer(); await new Promise((r) => sock.listen(0, '127.0.0.1', r)); const port = sock.address().port; await new Promise((r) => sock.close(r));
  const app = path.resolve(__dirname, '..'), config = path.join(dir, 'config.json'); let log = '', db;
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: '/no-provider', requireAuth: true, authToken: 'tk', bridgeToken: 'tb', rtkBin: null }));
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (x) => (log += x)); child.stderr.on('data', (x) => (log += x));
  t.after(async () => { if (child.exitCode === null) { const fin = new Promise((r) => child.once('close', r)); child.kill('SIGTERM'); await fin; } db?.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  const api = async (p, body, method) => { const r = await fetch(base + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', 'x-v4-token': 'tk' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json() }; };
  let listo = false; for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/health')).ok) { listo = true; break; } } catch {} await pause(50); } assert.ok(listo, log);

  const proyecto = (await api('/api/projects', { name: 'P', rutaPrincipal: path.join(dir, 'p'), proveedor: 'codex' })).data;
  const id = proyecto.arquitecto.id;
  db = new Store(path.join(dir, 'v4.db'));
  const conHilo = () => { db.updateAgent(id, { session_id: 'hilo-codex' }); db.workflow.saveSession(id, 'user', 'hilo-codex'); db.workflow.saveSession(id, 'canal-x', 'hilo-codex-2'); };
  const hilos = () => db.db.prepare('SELECT session_id FROM conversation_sessions WHERE agent_id=? ORDER BY conversation_id').all(id).map((r) => r.session_id);

  conHilo();
  assert.equal((await api('/api/agents/' + id, { model: 'gpt-5.5' }, 'PATCH')).status, 200);
  assert.equal(db.getAgent(id).session_id, 'hilo-codex', 'cambiar el modelo conserva la conversacion');

  assert.equal((await api('/api/agents/' + id, { proveedor: 'codex' }, 'PATCH')).status, 200);
  assert.equal(db.getAgent(id).session_id, 'hilo-codex', 'el mismo proveedor efectivo (el del proyecto) la conserva');

  assert.equal((await api('/api/agents/' + id, { proveedor: 'claude', model: 'opusplan' }, 'PATCH')).status, 200);
  assert.equal(db.getAgent(id).session_id, null);
  assert.deepEqual(hilos(), [null, null], 'todas sus conversaciones empiezan de cero');
  const ev = db.db.prepare("SELECT data FROM events WHERE kind='session.reset' AND agent_id=? ORDER BY id DESC").get(id);
  assert.match(ev.data, /codex → claude/);
});

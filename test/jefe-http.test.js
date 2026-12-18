'use strict';
// De punta a punta: Jefe Maestro (CLI de pruebas) usa programar_una_vez y parar_especialista contra el servidor real.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn) { for (let i = 0; i < 150; i += 1) { const r = await fn(); if (r) return r; await pause(100); } throw new Error('timeout'); }
async function freePort() { const s = net.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }

// En Windows el CLI de pruebas (un .js con shebang) no se puede lanzar: igual que test/workflow-http*, solo en Linux.
test('Jefe Maestro programa una vez, lista, cancela y para a un especialista (servidor real)', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(process.platform === 'linux' ? '/var/tmp' : os.tmpdir(), 'jefe-http-'));
  const port = await freePort();
  const app = path.resolve(__dirname, '..');
  const cli = path.join(dir, 'fake-workflow-provider.js');
  fs.copyFileSync(path.join(__dirname, 'fake-workflow-provider.js'), cli); fs.chmodSync(cli, 0o755);
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: cli,
    authToken: 'jefe-auth', bridgeToken: 'jefe-bridge', requireAuth: true, maxConcurrentTurns: 2, rtkBin: null }));
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (x) => { log += x; }); child.stderr.on('data', (x) => { log += x; });
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([new Promise((r) => child.once('close', r)), pause(3000)]); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, body) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-v4-token': 'jefe-auth' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  await waitFor(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }).catch((e) => { throw new Error(e.message + log); });

  const pr = await api('/api/projects', { name: 'Jefe tools', rutaPrincipal: path.join(dir, 'source') });
  assert.equal(pr.status, 201, JSON.stringify(pr.data));
  const salida = path.join(dir, 'jefe-salida.json');
  const db0 = () => new (require('node:sqlite').DatabaseSync)(path.join(dir, 'v4.db'), { readOnly: true });
  const msg = await api(`/api/agents/${pr.data.arquitecto.id}/messages`, { text: `prueba de herramientas JEFE_TOOLS_TEST:${salida}` });
  assert.equal(msg.status, 202, JSON.stringify(msg));
  await waitFor(() => fs.existsSync(salida)).catch((e) => { throw new Error(e.message + ' — log: ' + log.slice(-1500) + ' — mensajes: ' + JSON.stringify(db0().prepare('SELECT role, body FROM messages ORDER BY id DESC LIMIT 6').all())); });
  const r = JSON.parse(fs.readFileSync(salida, 'utf8'));

  assert.equal(r.crea, 'created');
  assert.equal(r.programa.ok, true, JSON.stringify(r.programa));
  assert.equal(r.programa.especialista, 'Vigilante');
  assert.equal(r.lista.length, 1);
  assert.equal(r.lista[0].id, r.programa.id);
  assert.deepEqual(r.cancela, { ok: true, cancelada: r.programa.id });
  assert.equal(r.listaVacia.length, 0);
  assert.match(r.paraSinMotivo.error, /motivo/);
  assert.equal(r.para.ok, true, JSON.stringify(r.para));
  assert.equal(r.para.especialista, 'Vigilante');
  assert.match(r.paraAMiMismo.error, /pararte a ti mismo/);

  // Rastro: evento, mensaje al especialista y la programada desapareció del panel.
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'v4.db'), { readOnly: true });
  const ev = db.prepare("SELECT data FROM events WHERE kind='agente.parado_por_jefe'").all();
  assert.equal(ev.length, 1);
  assert.match(JSON.parse(ev[0].data).motivo, /lo paro a proposito/);
  const vig = db.prepare("SELECT id FROM agents WHERE name='Vigilante'").get();
  assert.match(db.prepare("SELECT body FROM messages WHERE agent_id=? AND role='system' ORDER BY id DESC LIMIT 1").get(vig.id).body, /Jefe Maestro detuvo tu trabajo/);
  db.close();
  const panel = await api(`/api/programadas?projectId=${pr.data.id}`);
  assert.equal(panel.data.programadas.length, 0);
});

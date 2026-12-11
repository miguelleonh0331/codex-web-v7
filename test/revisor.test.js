'use strict';
// Fase 4 de docs/PLAN_PRODUCTIVIDAD.md: especialista revisor.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const g = require('../src/git');
const { Store } = require('../src/db');
const { Revisor, parsear } = require('../src/revisor');
const claude = require('../src/proveedores/claude');
const codex = require('../src/proveedores/codex');

async function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'revisor-')));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'a.js'), 'const x = 1;\n');
  await g.iniciar(repo);
  const store = new Store(path.join(dir, 'test.db'));
  // El proyecto exige una ruta de Linux; la real (Windows en local) se pone despues.
  store.createProject({ id: 'p', name: 'p', proveedor: 'claude', sessionDir: dir + '/s', rutaPrincipal: '/revisor-test-ruta' });
  store.db.prepare("UPDATE projects SET ruta_principal=? WHERE id='p'").run(repo);
  const agente = (id, chief = false) => store.createAgent({ id, projectId: 'p', name: id, instructions: 'test', home: dir, workspace: dir, esArquitecto: chief });
  const chief = agente('chief', true), autor = agente('autor'), rev = agente('rev');
  const revisor = new Revisor(store, { zonaHoraria: 'UTC' });
  t.after(() => { try { store.db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  // Un turno del autor que cambia a.js; devuelve el id de su punto.
  const turno = async (texto, { taskId = null } = {}) => {
    const A = await g.foto(repo);
    fs.writeFileSync(path.join(repo, 'a.js'), texto);
    const B = await g.foto(repo);
    const turnId = store.enqueueTurn({ agentId: 'autor', prompt: 'x', origin: 'user', taskId });
    const id = store.registrarPunto({ projectId: 'p', turnId, agentId: 'autor', tipo: 'turno', antes: A.commit, despues: B.commit,
      archivos: await g.cambiosEntre(repo, A.commit, B.commit) });
    return { punto: id, turn: store.getTurn(turnId) };
  };
  // Termina el turno de revision en cola con ese texto.
  const responde = (revision, texto, status = 'done') => {
    const r = store.db.prepare('SELECT turn_id FROM revisiones WHERE id=?').get(revision);
    store.markTurnRunning(r.turn_id);
    store.finishTurn(r.turn_id, { status, result: texto, error: status === 'done' ? null : texto });
  };
  return { dir, repo, store, revisor, chief, autor, rev, turno, responde };
}

test('Revisor: lee el JSON pedido (con o sin bloque de código) y rechaza lo demás', () => {
  const j = { resumen: 'Bien', hallazgos: [{ gravedad: 'High', archivo: './src/a.js', linea: '7', explicacion: 'falta un return' }, { gravedad: 'raro', file: 'b.js', explicacion: 'x' }, { gravedad: 'baja' }] };
  const r = parsear('Te cuento:\n```json\n' + JSON.stringify(j) + '\n```\nSaludos');
  assert.equal(r.resumen, 'Bien');
  assert.deepEqual(r.hallazgos[0], { gravedad: 'alta', ruta: 'src/a.js', linea: 7, texto: 'falta un return' });
  assert.equal(r.hallazgos[1].gravedad, 'media', 'una gravedad desconocida cuenta como media');
  assert.equal(r.hallazgos[1].linea, null);
  assert.equal(r.hallazgos.length, 2, 'un hallazgo sin explicación se descarta');
  assert.deepEqual(parsear('sin json {"hallazgos": []} al final').hallazgos, []);
  assert.equal(parsear('No he podido revisarlo.'), null);
  assert.equal(parsear('{"resumen": "sin lista"}'), null);
  assert.equal(parsear('{roto'), null);
});

test('Revisor: Claude va en modo plan y Codex en solo lectura durante la revisión', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revisor-prov-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { appDir: path.resolve(__dirname, '..'), dataDir: dir, port: 1, bridgeToken: 'x', sessionDir: dir + '/s', sessionDirCodex: dir + '/s', claudeBin: '/bin/true' };
  const agente = { id: 'r', name: 'r', workspace: dir, home: dir };
  const c = claude.preparar(cfg, agente, { id: 1, prompt: 'hola', modo: 'revision' }, 'sistema').args;
  assert.equal(c[c.indexOf('--permission-mode') + 1], 'plan');
  const x = codex.preparar(cfg, agente, { id: 1, prompt: 'hola', modo: 'revision' }, 'sistema').args;
  assert.ok(x.includes('sandbox_mode="read-only"'));
  assert.ok(!x.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('Revisor: pedir, recibir hallazgos, enviarlos al autor e ignorar', async (t) => {
  const { store, revisor, turno, responde } = await fixture(t);
  const { punto } = await turno('const x = 1\nreturn x;\n');
  await assert.rejects(revisor.pedir('p', punto), /elige primero quién revisa/);
  assert.throws(() => revisor.configurar('p', { revisorId: 'no-existe' }), /no es de este proyecto/);
  assert.throws(() => revisor.configurar('p', { modo: 'siempre' }), /modo/);
  assert.deepEqual(revisor.configurar('p', { revisorId: 'rev', modo: 'mano' }), { revisorId: 'rev', revisor: { id: 'rev', name: 'rev' }, modo: 'mano' });

  const r = await revisor.pedir('p', punto);
  assert.equal(r.estado, 'en_cola');
  assert.deepEqual(await revisor.pedir('p', punto), r, 'una revisión en cola no se duplica');
  const turnoRev = store.getTurn(store.db.prepare('SELECT turn_id FROM revisiones WHERE id=?').get(r.revision).turn_id);
  assert.equal(turnoRev.modo, 'revision');
  assert.equal(turnoRev.agent_id, 'rev');
  assert.match(turnoRev.prompt, /FORMATO DE RESPUESTA DEL REVISOR/);
  assert.match(turnoRev.prompt, /^\+return x;$/m, 'recibe las diferencias');
  assert.match(turnoRev.prompt, /- a\.js \(cambiado\)/, 'y la lista de archivos tocados');
  assert.equal(revisor.resumen('p').get(punto).estado, 'en_cola');

  responde(r.revision, '```json\n' + JSON.stringify({ resumen: 'Un fallo', hallazgos: [
    { gravedad: 'alta', archivo: 'a.js', linea: 2, explicacion: 'return fuera de una función' },
    { gravedad: 'baja', archivo: 'a.js', linea: 1, explicacion: 'falta punto y coma' }] }) + '\n```');
  const e = revisor.estadoDe(punto);
  assert.equal(e.revision.estado, 'hecha');
  assert.equal(e.revision.resumen, 'Un fallo');
  assert.equal(e.hallazgos.length, 2);
  assert.deepEqual(revisor.resumen('p').get(punto), { estado: 'hecha', pendientes: 2, altas: 1 });
  const aviso = store.listMessages('chief').pop();
  assert.match(aviso.body, /rev revisó el turno #\d+: 2 hallazgos \(1 grave\)/);

  const env = revisor.enviar('p', [e.hallazgos[0].id]);
  assert.equal(env.autor, 'autor');
  const tarea = store.workflow.get(env.task_id, 'p');
  assert.equal(tarea.owner_id, 'autor');
  assert.match(tarea.instructions, /\[ALTA\] a\.js:2 — return fuera de una función/);
  assert.equal(revisor.ignorar('p', [e.hallazgos[1].id]).n, 1);
  assert.deepEqual(revisor.estadoDe(punto).hallazgos.map((h) => h.estado), ['enviado', 'ignorado']);
  assert.throws(() => revisor.enviar('p', [e.hallazgos[0].id]), /no hay hallazgos pendientes/, 'no se envía dos veces');
  assert.equal(revisor.resumen('p').get(punto).pendientes, 0);
});

test('Revisor: automático tras cada turno, pero una sola ronda (la corrección no se revisa sola)', async (t) => {
  const { store, revisor, turno, responde } = await fixture(t);
  const primero = await turno('const x = 2;\n');
  assert.equal(await revisor.alCrearPunto(primero.punto, primero.turn), null, 'en modo «a mano» no revisa solo');
  revisor.configurar('p', { revisorId: 'rev', modo: 'auto' });
  const auto = await revisor.alCrearPunto(primero.punto, primero.turn);
  assert.equal(auto.estado, 'en_cola');
  assert.equal(store.db.prepare('SELECT automatica FROM revisiones WHERE id=?').get(auto.revision).automatica, 1);
  responde(auto.revision, JSON.stringify({ resumen: 'x', hallazgos: [{ gravedad: 'media', archivo: 'a.js', linea: 1, explicacion: 'y' }] }));
  const { task_id } = revisor.enviar('p', revisor.estadoDe(primero.punto).hallazgos.map((h) => h.id));
  const correccion = await turno('const x = 3;\n', { taskId: task_id });
  assert.equal(await revisor.alCrearPunto(correccion.punto, correccion.turn), null);
  assert.equal(revisor.estadoDe(correccion.punto).revision, null, 'la corrección de unos hallazgos no se revisa sola');
  const otro = await turno('const x = 4;\n');
  assert.equal((await revisor.alCrearPunto(otro.punto, otro.turn)).estado, 'en_cola', 'un turno normal sí');
  const plan = { ...otro.turn, modo: 'plan' };
  assert.equal(await revisor.alCrearPunto(otro.punto, plan), null, 'ni los turnos de plan ni los de revisión disparan otra');
});

test('Revisor: respuesta mal formada, fallo, sin cupo y autor = revisor no rompen nada', async (t) => {
  const { store, revisor, turno, responde } = await fixture(t);
  revisor.configurar('p', { revisorId: 'rev' });
  const a = await turno('uno\n');
  const r1 = await revisor.pedir('p', a.punto);
  responde(r1.revision, 'No he podido revisarlo bien.');
  const e1 = revisor.estadoDe(a.punto);
  assert.equal(e1.revision.estado, 'mal_formada');
  assert.equal(e1.revision.texto, 'No he podido revisarlo bien.', 'el texto se guarda tal cual para enseñarlo');
  assert.equal(e1.hallazgos.length, 0);

  const r2 = await revisor.pedir('p', a.punto);
  responde(r2.revision, 'se cayó el CLI', 'error');
  assert.equal(revisor.estadoDe(a.punto).revision.estado, 'error');
  assert.match(revisor.estadoDe(a.punto).revision.motivo, /se cayó el CLI/);

  store.updateProject('p', { tope_gasto: 1 });
  revisor.store.gastoDelDia = () => ({ total: 5, turnos: 3 });
  const r3 = await revisor.pedir('p', a.punto);
  assert.equal(r3.estado, 'sin_cupo');
  assert.match(r3.motivo, /tope de gasto de hoy \(1 \$\)/);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM turns WHERE modo='revision'").get().n, 2, 'sin cupo no se lanza ningún turno');

  delete revisor.store.gastoDelDia;
  store.updateProject('p', { tope_gasto: null });
  revisor.configurar('p', { revisorId: 'autor' });
  const r4 = await revisor.pedir('p', a.punto);
  assert.equal(r4.estado, 'omitida');
  assert.match(r4.motivo, /no se revisa a sí mismo/);
});

// De punta a punta con el servidor, la jaula y el CLI falso: solo Linux.
test('Revisor: de punta a punta, marca el fallo, no puede escribir y la corrección no se revisa sola', { skip: process.platform === 'win32' }, async (t) => {
  const jaula = require('../src/jaula');
  if (!jaula.disponible()) return t.skip('sin jaula en esta máquina');
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, n = 300) => { for (let i = 0; i < n; i++) { const r = await fn(); if (r) return r; await pause(100); } throw new Error('timeout'); };
  const dir = fs.mkdtempSync(path.join('/var/tmp', 'revisor-http-'));
  const s = net.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const port = s.address().port; await new Promise((r) => s.close(r));
  const app = path.resolve(__dirname, '..');
  const cli = path.join(dir, 'fake-workflow-provider.js');
  fs.copyFileSync(path.join(__dirname, 'fake-workflow-provider.js'), cli); fs.chmodSync(cli, 0o755);
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: cli,
    authToken: 'integration-auth', bridgeToken: 'integration-bridge', requireAuth: true, maxConcurrentTurns: 2, rtkBin: null }));
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (x) => { log += x; }); child.stderr.on('data', (x) => { log += x; });
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([new Promise((r) => child.once('close', r)), pause(3000)]); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, body) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-v4-token': 'integration-auth' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  await waitFor(async () => { try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; } }).catch((e) => { throw new Error(e.message + log); });

  const fuente = path.join(dir, 'source');
  fs.mkdirSync(path.join(fuente, 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(fuente, 'LEEME.md'), 'hola\n');
  const pr = await api('/api/projects', { name: 'Revisor', rutaPrincipal: fuente });
  const pid = pr.data.id, jefe = pr.data.arquitecto.id;
  assert.equal((await api('/api/historial/activar', { projectId: pid })).data.creado, true);
  const nuevo = await api('/api/agents', { projectId: pid, name: 'Revisor', instructions: 'Revisa los cambios de los demás.' });
  assert.equal(nuevo.status, 201, JSON.stringify(nuevo.data));
  const conf = await api('/api/revisor', { projectId: pid, revisorId: nuevo.data.id, modo: 'auto' });
  assert.equal(conf.data.modo, 'auto');
  assert.ok(conf.data.especialistas.some((a) => a.id === nuevo.data.id));

  const lista = async () => (await api(`/api/puntos?projectId=${pid}`)).data;
  const hallazgos = async (id) => (await api(`/api/puntos/hallazgos?projectId=${pid}&id=${id}`)).data;
  const archivo = path.join(fuente, 'contracts', 'malo.md');
  assert.equal((await api(`/api/agents/${jefe}/messages`, { text: `PUNTO_TEST:${archivo}=FALLO_EVIDENTE` })).status, 202);
  const p1 = await waitFor(async () => (await lista()).puntos.find((x) => x.tipo === 'turno')).catch((e) => { throw new Error(e.message + log); });
  const h1 = await waitFor(async () => { const h = await hallazgos(p1.id); return h.revision && h.revision.estado !== 'en_cola' && h; })
    .catch(async (e) => { throw new Error(e.message + JSON.stringify(await hallazgos(p1.id)) + log); });
  assert.equal(h1.revision.estado, 'hecha', JSON.stringify(h1.revision));
  assert.equal(h1.revision.automatica, 1);
  assert.match(h1.revision.resumen, /permission-mode: plan/);
  assert.doesNotMatch(h1.revision.resumen, /escritura: ESCRIBIO/, 'el revisor no puede escribir en el proyecto');
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'FALLO_EVIDENTE\n');
  assert.equal(h1.hallazgos.length, 1);
  assert.deepEqual([h1.hallazgos[0].gravedad, h1.hallazgos[0].ruta, h1.hallazgos[0].linea], ['alta', 'contracts/malo.md', 1]);
  assert.equal((await lista()).puntos.find((x) => x.id === p1.id).revisor.pendientes, 1, 'sale marcado en «Versiones» antes de que lo mires');

  const env = await api('/api/puntos/hallazgo', { projectId: pid, id: p1.id, accion: 'enviar', ids: [h1.hallazgos[0].id] });
  assert.equal(env.status, 200, JSON.stringify(env.data));
  // La corrección (el autor reescribe el archivo) deja su punto, pero no se revisa sola.
  const p2 = await waitFor(async () => { const l = await lista(); return !l.ocupado && l.puntos.find((x) => x.tipo === 'turno' && x.id !== p1.id); })
    .catch((e) => { throw new Error(e.message + log); });
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'corregido\n');
  await pause(1500);
  assert.equal((await hallazgos(p2.id)).revision, null, 'una ronda automática por turno');

  // Respuesta sin formato: se guarda y se enseña como texto.
  const otro = path.join(fuente, 'contracts', 'raro.md');
  assert.equal((await api(`/api/agents/${jefe}/messages`, { text: `PUNTO_TEST:${otro}=REVISOR_MAL` })).status, 202);
  const p3 = await waitFor(async () => (await lista()).puntos.find((x) => x.tipo === 'turno' && x.archivos.some((a) => a.ruta === 'contracts/raro.md')));
  const h3 = await waitFor(async () => { const h = await hallazgos(p3.id); return h.revision && h.revision.estado !== 'en_cola' && h; });
  assert.equal(h3.revision.estado, 'mal_formada');
  assert.match(h3.revision.texto, /No he podido revisarlo bien/);
});

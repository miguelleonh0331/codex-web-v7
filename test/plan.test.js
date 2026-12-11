'use strict';
// Fase 2 de docs/PLAN_PRODUCTIVIDAD.md: modo plan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Store } = require('../src/db');
const jaula = require('../src/jaula');
const claude = require('../src/proveedores/claude');
const codex = require('../src/proveedores/codex');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-test-'));
  const store = new Store(path.join(dir, 'test.db'));
  // Ruta de Linux fija: las pruebas de logica no la tocan y asi corren tambien en Windows.
  store.createProject({ id: 'p', name: 'p', proveedor: 'claude', sessionDir: dir + '/s', rutaPrincipal: '/plan-test-ruta' });
  const agent = (id, chief = false) => store.createAgent({ id, projectId: 'p', name: id, instructions: 'test', home: dir, workspace: dir, esArquitecto: chief });
  const chief = agent('chief', true), a = agent('a');
  t.after(() => { try { store.db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const wf = store.workflow;
  // Lanza el turno que tick() dejó en cola y lo termina con ese texto.
  const correr = (task, texto, status = 'done') => {
    const turno = store.getTurn(wf.get(task.id, 'p').turn_id);
    store.markTurnRunning(turno.id);
    store.finishTurn(turno.id, { status, result: texto, error: status === 'done' ? null : texto });
    return turno;
  };
  return { dir, store, wf, chief, a, correr };
}

test('Plan: una tarea con «plan primero» solo lanza turnos de plan hasta que se aprueba', (t) => {
  const { wf, chief, a, correr } = fixture(t);
  const task = wf.create(chief, { title: 'Migrar datos', instructions: 'Mueve la tabla', acceptance: 'Datos movidos', owner: a.id, planPrimero: true });
  wf.tick();
  const t1 = correr(task, '1. Leer\n2. Mover');
  assert.equal(t1.modo, 'plan');
  assert.match(t1.prompt, /MODO PLAN/);
  const enPlan = wf.get(task.id, 'p');
  assert.equal(enPlan.status, 'plan');
  assert.equal(enPlan.plan, '1. Leer\n2. Mover');
  const aviso = wf.notices('p').find((n) => n.kind === 'plan');
  assert.ok(aviso, 'el plan queda como aviso');
  assert.deepEqual(aviso.opciones, ['Aprobar y ejecutar', 'Cancelar']);
  wf.tick();
  assert.equal(wf.get(task.id, 'p').turn_id, t1.id, 'esperando decisión: tick no lanza nada');

  wf.decidirPlan('p', task.id, 'aprobar');
  assert.equal(wf.notices('p').filter((n) => n.kind === 'plan').length, 0);
  wf.tick();
  const t2 = correr(task, 'hecho');
  assert.equal(t2.modo, null, 'la ejecución ya no es de solo lectura');
  assert.match(t2.prompt, /PLAN APROBADO POR EL USUARIO[^\n]*\n1\. Leer\n2\. Mover/);
  assert.doesNotMatch(t2.prompt, /MODO PLAN/);
});

test('Plan: «Pedir cambios» rehace el plan con el anterior y el comentario; cancelar no ejecuta nada', (t) => {
  const { store, wf, chief, a, correr } = fixture(t);
  const task = wf.create(chief, { title: 'T', instructions: 'I', acceptance: 'A', owner: a.id, planPrimero: true });
  wf.tick();
  correr(task, 'Plan uno');
  assert.throws(() => wf.decidirPlan('p', task.id, 'cambios', '  '), /qué quieres cambiar/);
  wf.decidirPlan('p', task.id, 'cambios', 'Hazlo en dos fases');
  wf.tick();
  const t2 = correr(task, 'Plan dos');
  assert.equal(t2.modo, 'plan');
  assert.match(t2.prompt, /Tu plan anterior:\nPlan uno/);
  assert.match(t2.prompt, /El usuario pide estos cambios:\nHazlo en dos fases/);
  assert.equal(wf.get(task.id, 'p').plan, 'Plan dos');

  const turnosAntes = store.db.prepare('SELECT COUNT(*) n FROM turns').get().n;
  wf.decidirPlan('p', task.id, 'cancelar');
  wf.tick();
  assert.equal(wf.get(task.id, 'p').status, 'cancelled');
  assert.equal(wf.get(task.id, 'p').plan_estado, 'cancelado');
  // Era una subtarea de nadie: no despierta a Jefe Maestro ni lanza nada.
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM turns').get().n, turnosAntes);
  assert.throws(() => wf.decidirPlan('p', task.id, 'aprobar'), /ya no espera/);
});

test('Plan: un turno de plan que falla solo avisa; no despierta a Jefe Maestro con un turno normal', (t) => {
  const { store, wf, chief, correr } = fixture(t);
  const task = wf.create(chief, { title: 'T', instructions: 'I', acceptance: 'A', owner: chief.id, planPrimero: true });
  wf.tick();
  correr(task, 'sin jaula', 'error');
  assert.equal(wf.get(task.id, 'p').status, 'error');
  assert.ok(wf.notices('p').some((n) => n.kind === 'error' && n.title === 'No se pudo preparar el plan'));
  const pendientes = store.db.prepare("SELECT COUNT(*) n FROM turns WHERE status='pending'").get().n;
  assert.equal(pendientes, 0, 'nadie hace el trabajo sin un plan aprobado');
});

test('Plan: el aviso contestado desde LILIT o el panel se traduce a la decisión (cerrar a mano = cancelar)', (t) => {
  const { wf, chief, a, correr } = fixture(t);
  const hacer = () => { const k = wf.create(chief, { title: 'T', instructions: 'I', acceptance: 'A', owner: a.id, planPrimero: true }); wf.tick(); correr(k, 'P'); return k; };
  const aviso = (k) => wf.notices('p').find((n) => n.task_id === k.id && n.kind === 'plan');
  const k1 = hacer(); wf.resolveNotice('p', aviso(k1).id, 'Aprobar y ejecutar. Adelante');
  assert.equal(wf.get(k1.id, 'p').plan_estado, 'aprobado');
  const k2 = hacer(); wf.resolveNotice('p', aviso(k2).id, 'Cerrado manualmente desde el panel.');
  assert.equal(wf.get(k2.id, 'p').status, 'cancelled');
  const k3 = hacer(); wf.resolveNotice('p', aviso(k3).id, 'Usa una rama aparte');
  assert.equal(wf.get(k3.id, 'p').plan_estado, 'cambios');
  assert.equal(wf.get(k3.id, 'p').plan_comentario, 'Usa una rama aparte');
});

test('Plan: Claude va en --permission-mode plan y Codex con su sandbox de solo lectura', (t) => {
  const { dir, a } = fixture(t);
  const cfg = { appDir: path.resolve(__dirname, '..'), dataDir: dir, port: 1, bridgeToken: 'x', sessionDir: dir + '/s', sessionDirCodex: dir + '/s', claudeBin: '/bin/true' };
  const agente = { ...a, workspace: dir, home: dir };
  const conModo = (prov, modo) => prov.preparar(cfg, agente, { id: 1, prompt: 'hola', modo }, 'sistema').args;
  const c = conModo(claude, 'plan');
  assert.equal(c[c.indexOf('--permission-mode') + 1], 'plan');
  const cn = conModo(claude, null);
  assert.equal(cn[cn.indexOf('--permission-mode') + 1], 'bypassPermissions');
  const x = conModo(codex, 'plan');
  assert.ok(x.includes('sandbox_mode="read-only"'));
  assert.ok(!x.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(conModo(codex, null).includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('Plan: la jaula vuelve a montar de solo lectura cada carpeta del proyecto, antes de abrir las escribibles', { skip: process.platform === 'win32' }, () => {
  const r = jaula.encerrar(['/datos/agente'], '/bin/cli', ['-p', 'x'], { tmpDir: '/datos/agente/.tmp', soloLectura: ["/srv/pro'yecto"] });
  const guion = r.args[r.args.indexOf('-c') + 1];
  const ro = guion.indexOf(`mount --bind '/srv/pro'\\''yecto'`);
  assert.ok(ro > 0, 'la ruta va escapada');
  assert.match(guion, /remount,bind,ro\$\{o:\+,\$o\}/);
  assert.ok(ro < guion.indexOf("mount --bind '/datos/agente' '/datos/agente'"));
});

// De punta a punta, con el servidor y el CLI falso. Solo Linux con jaula:
// el modo plan se niega a correr sin ella (y en Windows no existe).
test('Plan: «Planear primero» no cambia ni un archivo hasta «Aprobar»; luego se ejecuta con el plan', { skip: process.platform === 'win32' || !jaula.disponible() }, async (t) => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn) => { for (let i = 0; i < 200; i++) { const r = await fn(); if (r) return r; await pause(100); } throw new Error('timeout'); };
  const dir = fs.mkdtempSync(path.join('/var/tmp', 'plan-http-'));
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
  fs.mkdirSync(fuente, { recursive: true });
  const pr = await api('/api/projects', { name: 'Plan', rutaPrincipal: fuente });
  assert.equal(pr.status, 201, JSON.stringify(pr.data));
  const pid = pr.data.id, jefe = pr.data.arquitecto.id;
  const archivo = path.join(fuente, 'contracts', 'plan-test.md');
  const estado = async () => (await api(`/api/workflow/state?projectId=${pid}`)).data;

  const msg = await api(`/api/agents/${jefe}/messages`, { text: `Crea el archivo PLAN_TEST_ESCRIBE:${archivo}`, planPrimero: true });
  assert.equal(msg.status, 202, JSON.stringify(msg.data));
  const tarea = await waitFor(async () => (await estado()).tasks.find((x) => x.id === msg.data.task_id && x.status === 'plan'))
    .catch(async (e) => { throw new Error(e.message + JSON.stringify(await estado()) + log); });
  assert.match(tarea.plan, /PLAN DE PRUEBA/);
  assert.match(tarea.plan, /permission-mode: plan/);
  assert.match(tarea.plan, /escritura: (EROFS|EACCES)/, 'la jaula impide escribir en el proyecto');
  assert.match(tarea.plan, /task_create: rechazado/);
  assert.match(tarea.plan, /mailbox: blocked/);
  assert.equal(fs.existsSync(archivo), false, 'el plan no deja nada en disco');
  const chat = (await api(`/api/agents/${jefe}/messages`)).data.messages;
  assert.ok(chat.some((m) => m.role === 'user' && m.meta && m.meta.plan_primero));
  assert.ok(chat.some((m) => m.role === 'assistant' && m.meta && m.meta.plan_task === tarea.id), 'el plan llega al chat con su tarjeta');
  await pause(600);
  assert.equal(fs.existsSync(archivo), false, 'sin aprobar no se ejecuta nada');

  const cambios = await api(`/api/workflow/plan?projectId=${pid}`, { taskId: tarea.id, accion: 'cambios', comentario: 'hazlo en dos pasos' });
  assert.equal(cambios.status, 200, JSON.stringify(cambios.data));
  const rehecho = await waitFor(async () => (await estado()).tasks.find((x) => x.id === tarea.id && x.status === 'plan' && /revision: hazlo en dos pasos/.test(x.plan || '')));
  assert.ok(rehecho);
  assert.equal(fs.existsSync(archivo), false);

  const ok = await api(`/api/workflow/plan?projectId=${pid}`, { taskId: tarea.id, accion: 'aprobar' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  await waitFor(async () => fs.existsSync(archivo)).catch(async (e) => { throw new Error(e.message + JSON.stringify(await estado()) + log); });
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'ejecutado con el plan aprobado\n');
});

'use strict';
// Fase 3 de docs/PLAN_PRODUCTIVIDAD.md: revisar los cambios de cada especialista.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const g = require('../src/git');
const { Store } = require('../src/db');

const tmp = (n = 'revision-') => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), n)));
const leer = (d, r) => fs.readFileSync(path.join(d, r), 'utf8');

test('Revisión: contenido antes/después de archivos nuevos, cambiados, borrados y binarios', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'a.txt'), 'uno\n');
  fs.writeFileSync(path.join(d, 'borrar.txt'), 'adiós\n');
  await g.iniciar(d);
  const A = await g.foto(d);
  fs.writeFileSync(path.join(d, 'a.txt'), 'uno\ndos\n');
  fs.rmSync(path.join(d, 'borrar.txt'));
  fs.writeFileSync(path.join(d, 'nuevo.txt'), 'hola\n');
  fs.writeFileSync(path.join(d, 'img.bin'), Buffer.from([0x89, 0x50, 0, 1, 2, 3]));
  const B = await g.foto(d);

  const m = await g.archivoEntre(d, A.commit, B.commit, 'a.txt');
  assert.equal(m.antes.texto, 'uno\n');
  assert.equal(m.despues.texto, 'uno\ndos\n');
  const n = await g.archivoEntre(d, A.commit, B.commit, 'nuevo.txt');
  assert.equal(n.antes.existe, false);
  assert.equal(n.despues.texto, 'hola\n');
  const b = await g.archivoEntre(d, A.commit, B.commit, 'borrar.txt');
  assert.equal(b.antes.texto, 'adiós\n');
  assert.equal(b.despues.existe, false);
  const bin = await g.archivoEntre(d, A.commit, B.commit, 'img.bin');
  assert.equal(bin.binario, true);
  assert.equal(bin.despues.texto, null);
  assert.equal(bin.despues.bytes, 6);
  await assert.rejects(g.archivoEntre(d, A.commit, B.commit, '../fuera.txt'), /fuera del proyecto/);

  const u = await g.diffUnificado(d, A.commit, B.commit);
  assert.match(u.texto, /^\+dos$/m);
  assert.match(u.texto, /^-adiós$/m);
  assert.match(u.texto, /^\+hola$/m);
  assert.equal(await g.idArchivo(d, A.commit, 'nuevo.txt'), null);
  assert.ok(await g.idArchivo(d, B.commit, 'nuevo.txt'));
});

test('Revisión: restaurar solo unas rutas deja el resto del proyecto como está', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'a.txt'), 'a1');
  fs.writeFileSync(path.join(d, 'b.txt'), 'b1');
  await g.iniciar(d);
  const A = await g.foto(d);
  fs.writeFileSync(path.join(d, 'a.txt'), 'a2');
  fs.writeFileSync(path.join(d, 'b.txt'), 'b2');
  fs.writeFileSync(path.join(d, 'c.txt'), 'c2');
  const r = await g.restaurar(d, A.commit, { solo: ['a.txt', 'c.txt'] });
  assert.deepEqual(r.escritos, ['a.txt']);
  assert.deepEqual(r.borrados, ['c.txt']);
  assert.equal(leer(d, 'a.txt'), 'a1');
  assert.equal(leer(d, 'b.txt'), 'b2', 'lo que no es del turno no se toca');
  assert.equal(fs.existsSync(path.join(d, 'c.txt')), false);
});

test('Revisión: aprobar y descartar cuentan para «turnos sin revisar»; las vueltas atrás no cuentan', () => {
  const dir = tmp();
  const store = new Store(path.join(dir, 'v4.db'));
  const a = store.registrarPunto({ projectId: 'p', tipo: 'turno', antes: 'x', despues: 'y' });
  const b = store.registrarPunto({ projectId: 'p', tipo: 'turno', antes: 'x', despues: 'y' });
  store.registrarPunto({ projectId: 'p', tipo: 'restauracion', antes: 'x', despues: 'y' });
  assert.equal(store.puntosSinRevisar('p'), 2);
  store.revisarPunto(a, 'aprobado');
  store.revisarPunto(b, 'descartado');
  assert.equal(store.puntosSinRevisar('p'), 0);
  assert.equal(store.getPunto(a).revision, 'aprobado');
  assert.ok(store.getPunto(a).revisado_at);
  store.revisarPunto(a, 'otra cosa');
  assert.equal(store.getPunto(a).revision, null, 'un valor desconocido lo deja sin revisar');
  assert.equal(store.puntosSinRevisar('p'), 1);
});

// De punta a punta con el servidor y el CLI falso: solo Linux (las rutas de
// proyecto del servidor son de Linux, como en puntos.test.js).
test('Revisión: comentarios al autor, descartar con conflicto y sin él', { skip: process.platform === 'win32' }, async (t) => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn) => { for (let i = 0; i < 200; i++) { const r = await fn(); if (r) return r; await pause(100); } throw new Error('timeout'); };
  const dir = fs.mkdtempSync(path.join('/var/tmp', 'revision-http-'));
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
  fs.writeFileSync(path.join(fuente, 'LEEME.md'), 'hola\n');
  const pr = await api('/api/projects', { name: 'Revisión', rutaPrincipal: fuente });
  const pid = pr.data.id, jefe = pr.data.arquitecto.id;
  assert.equal((await api('/api/historial/activar', { projectId: pid })).data.creado, true);
  const lista = async () => (await api(`/api/puntos?projectId=${pid}`)).data;
  const turno = async (texto, cuantos) => {
    assert.equal((await api(`/api/agents/${jefe}/messages`, { text: texto })).status, 202);
    await waitFor(async () => { const l = await lista(); return l.puntos.filter((x) => x.tipo === 'turno').length >= cuantos && !l.ocupado; })
      .catch((e) => { throw new Error(e.message + log); });
    return (await lista()).puntos.find((x) => x.tipo === 'turno');
  };
  const A = path.join(fuente, 'contracts', 'a.md');
  const B = path.join(fuente, 'contracts', 'b.md');
  const p1 = await turno(`PUNTO_TEST:${A}=uno`, 1);
  const p2 = await turno(`PUNTO_TEST:${A}=dos PUNTO_TEST:${B}=bee`, 2);
  assert.notEqual(p1.id, p2.id);
  assert.equal((await lista()).sinRevisar, 2);

  const arch = await api(`/api/puntos/archivo?projectId=${pid}&id=${p2.id}&ruta=contracts/a.md`);
  assert.equal(arch.data.antes.texto, 'uno\n');
  assert.equal(arch.data.despues.texto, 'dos\n');
  const uni = await api(`/api/puntos/unificado?projectId=${pid}&id=${p2.id}`);
  assert.match(uni.data.texto, /^\+bee$/m);

  const com = await api('/api/puntos/comentarios', { projectId: pid, id: p2.id,
    comentarios: [{ ruta: 'contracts/a.md', linea: 1, codigo: 'dos', texto: 'usa «tres» aquí' }, { ruta: 'x', linea: 1, texto: '  ' }] });
  assert.equal(com.status, 200, JSON.stringify(com.data));
  assert.equal(com.data.n, 1, 'los comentarios vacíos no se envían');
  assert.equal(com.data.autor, 'Jefe Maestro');
  const tarea = (await api(`/api/workflow/state?projectId=${pid}`)).data.tasks.find((x) => x.id === com.data.task_id);
  assert.match(tarea.instructions, /contracts\/a\.md:1 — usa «tres» aquí\n {4}> dos/);
  assert.equal(tarea.owner_id, jefe);

  // La tarea de los comentarios pone a trabajar a Jefe Maestro: mientras trabaja, descartar se niega.
  await waitFor(async () => (await api(`/api/workflow/state?projectId=${pid}`)).data.tasks.find((x) => x.id === com.data.task_id).status === 'done' && !(await lista()).ocupado)
    .catch(async (e) => { throw new Error(e.message + JSON.stringify((await api(`/api/workflow/state?projectId=${pid}`)).data.tasks.map((x) => x.status)) + log); });
  const conflicto = await api('/api/puntos/descartar', { projectId: pid, id: p1.id });
  assert.equal(conflicto.status, 409);
  assert.deepEqual(conflicto.data.conflictos, ['contracts/a.md']);
  assert.equal(fs.readFileSync(A, 'utf8'), 'dos\n', 'con conflicto no se toca nada');

  await waitFor(async () => !(await lista()).ocupado);
  const ok = await api('/api/puntos/descartar', { projectId: pid, id: p2.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(fs.readFileSync(A, 'utf8'), 'uno\n', 'vuelve a como lo dejó el turno anterior');
  assert.equal(fs.existsSync(B), false, 'lo que creó el turno descartado se borra');
  assert.equal(fs.readFileSync(path.join(fuente, 'LEEME.md'), 'utf8'), 'hola\n');
  const despues = await lista();
  assert.equal(despues.puntos.find((x) => x.id === p2.id).revision, 'descartado');
  const vuelta = despues.puntos.find((x) => x.tipo === 'restauracion');
  assert.equal(vuelta.detalle.cual, 'descarte');

  assert.equal((await api('/api/puntos/revisar', { projectId: pid, id: p1.id })).data.sinRevisar, 0);
  // Una vuelta atrás no se revisa.
  assert.equal((await api(`/api/puntos/archivo?projectId=${pid}&id=${vuelta.id}&ruta=contracts/a.md`)).status, 400);
});

test('Revisión: «Aprobar todos» marca los pendientes de ese proyecto, sin tocar los ya decididos ni otros proyectos', () => {
  const dir = tmp();
  const store = new Store(path.join(dir, 'v4.db'));
  const a = store.registrarPunto({ projectId: 'p', tipo: 'turno', antes: 'x', despues: 'y' });
  const b = store.registrarPunto({ projectId: 'p', tipo: 'turno', antes: 'x', despues: 'y' });
  const c = store.registrarPunto({ projectId: 'p', tipo: 'turno', antes: 'x', despues: 'y' });
  const vuelta = store.registrarPunto({ projectId: 'p', tipo: 'restauracion', antes: 'x', despues: 'y' });
  const otro = store.registrarPunto({ projectId: 'q', tipo: 'turno', antes: 'x', despues: 'y' });
  store.revisarPunto(c, 'descartado');
  assert.equal(store.aprobarPuntosPendientes('p'), 2);
  assert.equal(store.puntosSinRevisar('p'), 0);
  assert.equal(store.getPunto(a).revision, 'aprobado');
  assert.ok(store.getPunto(b).revisado_at);
  assert.equal(store.getPunto(c).revision, 'descartado', 'un descartado sigue descartado');
  assert.equal(store.getPunto(vuelta).revision, null, 'las vueltas atrás no se revisan');
  assert.equal(store.puntosSinRevisar('q'), 1, 'otro proyecto no cambia');
  assert.equal(store.getPunto(otro).revision, null);
  assert.equal(store.aprobarPuntosPendientes('p'), 0, 'sin pendientes no hace nada');
  store.db.close();
});

test('Revisión: POST /api/puntos/revisar-todos y el botón de «Versiones»', async (t) => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const dir = tmp('revisar-todos-');
  const s = net.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const port = s.address().port; await new Promise((r) => s.close(r));
  const app = path.resolve(__dirname, '..'), config = path.join(dir, 'config.json'); let log = '';
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: '/no-provider', requireAuth: true, authToken: 'tk', bridgeToken: 'tb', rtkBin: null }));
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (x) => (log += x)); child.stderr.on('data', (x) => (log += x));
  let db;
  t.after(async () => { if (child.exitCode === null) { const fin = new Promise((r) => child.once('close', r)); child.kill('SIGTERM'); await fin; } db?.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  const api = async (p, body, token = 'tk') => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-v4-token': token }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json().catch(() => null) }; };
  let listo = false; for (let i = 0; i < 200; i++) { try { if ((await fetch(base + '/api/health')).ok) { listo = true; break; } } catch {} await pause(50); } assert.ok(listo, log);

  const pid = (await api('/api/projects', { name: 'P', rutaPrincipal: path.join(dir, 'p') })).data.id;
  db = new Store(path.join(dir, 'v4.db'));
  for (let i = 0; i < 3; i++) db.registrarPunto({ projectId: pid, tipo: 'turno', antes: 'x', despues: 'y' });
  assert.equal((await api('/api/puntos/revisar-todos', { projectId: pid }, 'otro')).status, 401);
  assert.equal((await api('/api/puntos/revisar-todos', {})).status, 400);
  const r = await api('/api/puntos/revisar-todos', { projectId: pid });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data, { ok: true, aprobados: 3, sinRevisar: 0 });
  assert.equal((await api('/api/puntos/revisar-todos', { projectId: pid })).data.aprobados, 0);

  const js = fs.readFileSync(path.join(app, 'public/app.js'), 'utf8');
  assert.match(js, /class="vs-aprobar-todos"[^>]*>✓ Aprobar todos \(\$\{d\.sinRevisar\}\)/);
  assert.match(js, /api\('\/api\/puntos\/revisar-todos'/);
  assert.match(js, /confirm\(`¿Dar por revisados/);
});

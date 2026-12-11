'use strict';
// Fase 1 de docs/PLAN_PRODUCTIVIDAD.md: puntos de restauracion.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const g = require('../src/git');
const { Store } = require('../src/db');

const tmp = (n = 'puntos-') => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), n)));
const sh = (dir, ...args) => execFileSync('git', ['-c', `safe.directory=${dir}`, '-C', dir, ...args], { encoding: 'utf8' });
const leer = (d, r) => fs.readFileSync(path.join(d, r), 'utf8');

async function proyecto() {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'a.txt'), 'uno');
  fs.mkdirSync(path.join(d, 'sub'));
  fs.writeFileSync(path.join(d, 'sub', 'b.txt'), 'b');
  fs.writeFileSync(path.join(d, '.env'), 'SECRETO=1');
  await g.iniciar(d);
  return d;
}

test('Puntos: foto y vuelta atrás exactas, sin tocar rama, índice ni lo ignorado', async () => {
  const d = await proyecto();
  fs.writeFileSync(path.join(d, 'a.txt'), 'uno sin commit');   // cambio del usuario, no commiteado
  sh(d, 'add', 'a.txt');                                        // y además en su índice
  const antes = { indice: fs.readFileSync(path.join(d, '.git', 'index')), status: sh(d, 'status', '--porcelain'), head: sh(d, 'rev-parse', 'HEAD'), ramas: sh(d, 'branch') };

  const A = await g.foto(d, 'antes');
  fs.writeFileSync(path.join(d, 'a.txt'), 'roto');
  fs.rmSync(path.join(d, 'sub', 'b.txt'));
  fs.mkdirSync(path.join(d, 'nuevo', 'x'), { recursive: true });
  fs.writeFileSync(path.join(d, 'nuevo', 'x', 'c.txt'), 'c');
  fs.writeFileSync(path.join(d, '.env'), 'SECRETO=2');          // ignorado: no entra en la foto
  const B = await g.foto(d, 'despues');
  assert.notEqual(A.tree, B.tree);
  assert.deepEqual(await g.cambiosEntre(d, A.commit, B.commit),
    [{ estado: 'M', ruta: 'a.txt' }, { estado: 'A', ruta: 'nuevo/x/c.txt' }, { estado: 'D', ruta: 'sub/b.txt' }]);

  const r = await g.restaurar(d, A.commit);
  assert.deepEqual(r.escritos.sort(), ['a.txt', 'sub/b.txt']);
  assert.deepEqual(r.borrados, ['nuevo/x/c.txt']);
  assert.equal(leer(d, 'a.txt'), 'uno sin commit');
  assert.equal(leer(d, 'sub/b.txt'), 'b');
  assert.equal(fs.existsSync(path.join(d, 'nuevo')), false, 'las carpetas que quedan vacías se borran');
  assert.equal(leer(d, '.env'), 'SECRETO=2', 'lo ignorado no se toca');
  assert.deepEqual(fs.readFileSync(path.join(d, '.git', 'index')), antes.indice, 'el índice del usuario no cambia');
  assert.equal(sh(d, 'status', '--porcelain'), antes.status);
  assert.equal(sh(d, 'rev-parse', 'HEAD'), antes.head);
  assert.equal(sh(d, 'branch'), antes.ramas);
  assert.deepEqual(fs.readdirSync(path.join(d, '.git')).filter((n) => n.startsWith('codex-web-indice')), [], 'no quedan índices temporales');
});

test('Puntos: la vuelta atrás devuelve los bytes exactos (LF y CRLF), aunque git convierta finales de línea', async () => {
  const d = await proyecto();
  sh(d, 'config', 'core.autocrlf', 'true');   // como en un Windows corriente
  const lf = Buffer.from('linea uno\nlinea dos\n');
  const crlf = Buffer.from('linea uno\r\nlinea dos\r\n');
  fs.writeFileSync(path.join(d, 'lf.txt'), lf);
  fs.writeFileSync(path.join(d, 'crlf.txt'), crlf);
  const A = await g.foto(d);
  fs.writeFileSync(path.join(d, 'lf.txt'), 'otro');
  fs.rmSync(path.join(d, 'crlf.txt'));
  await g.restaurar(d, A.commit);
  assert.deepEqual(fs.readFileSync(path.join(d, 'lf.txt')), lf);
  assert.deepEqual(fs.readFileSync(path.join(d, 'crlf.txt')), crlf);
});

test('Puntos: un turno sin cambios da la misma foto (y no se registra)', async () => {
  const d = await proyecto();
  const A = await g.foto(d);
  const B = await g.foto(d);
  assert.equal(A.tree, B.tree, 'misma foto: el orquestador no registra punto');
  assert.deepEqual(await g.cambiosEntre(d, A.commit, B.commit), []);
});

test('Puntos: la vuelta atrás se deshace, y las refs protegen las fotos', async () => {
  const d = await proyecto();
  const A = await g.foto(d);
  fs.writeFileSync(path.join(d, 'a.txt'), 'dos');
  const previo = await g.foto(d);
  await g.restaurar(d, A.commit, { actual: previo.commit });
  assert.equal(leer(d, 'a.txt'), 'uno');
  await g.restaurar(d, previo.commit);   // deshacer
  assert.equal(leer(d, 'a.txt'), 'dos');

  await g.fijarPunto(d, 7, A.commit, previo.commit);
  assert.equal(sh(d, 'rev-parse', 'refs/codex-web/puntos/7-antes').trim(), A.commit);
  assert.equal(sh(d, 'rev-list', '--count', 'HEAD').trim(), '1', 'la rama no gana commits');
  await g.soltarPunto(d, 7);
  assert.equal(sh(d, 'for-each-ref', 'refs/codex-web').trim(), '');
  assert.equal(await g.esRepo(d), true);
  assert.equal(await g.esRepo(path.join(d, 'sub')), false);
});

test('Puntos: se guardan los de 14 días o los 200 más nuevos, lo que guarde más', () => {
  const dir = tmp();
  const store = new Store(path.join(dir, 'v4.db'));
  const viejo = new Date(Date.now() - 20 * 86400000).toISOString();
  const ids = [];
  for (let i = 0; i < 205; i++) ids.push(store.registrarPunto({ projectId: 'p', tipo: 'turno', antes: 'a', despues: 'b', archivos: [{ estado: 'M', ruta: 'x' }] }));
  // Los 205 tienen más de 14 días: sobran los 5 más viejos.
  store.db.prepare('UPDATE puntos SET created_at = ?').run(viejo);
  assert.deepEqual(store.puntosSobrantes('p'), ids.slice(0, 5));
  // Si los 10 más viejos fueran recientes, no sobraría ninguno de ellos.
  store.db.prepare('UPDATE puntos SET created_at = ? WHERE id <= ?').run(new Date().toISOString(), ids[9]);
  assert.deepEqual(store.puntosSobrantes('p'), []);
  const l = store.listarPuntos('p', 3);
  assert.equal(l.length, 3);
  assert.equal(l[0].id, ids[204]);
  assert.deepEqual(l[0].archivos, [{ estado: 'M', ruta: 'x' }]);
  store.borrarPunto(ids[204]);
  assert.equal(store.getPunto(ids[204]), null);
});

// De punta a punta, con el servidor y un CLI falso: solo en Linux (las rutas de
// proyecto del servidor son de Linux; en Windows falla igual que workflow-http).
test('Puntos: un turno que escribe deja su punto, y se puede volver atrás y deshacerlo', { skip: process.platform === 'win32' }, async (t) => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn) => { for (let i = 0; i < 150; i++) { const r = await fn(); if (r) return r; await pause(100); } throw new Error('timeout'); };
  const dir = fs.mkdtempSync(path.join('/var/tmp', 'puntos-http-'));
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
  const pr = await api('/api/projects', { name: 'Puntos', rutaPrincipal: fuente });
  assert.equal(pr.status, 201, JSON.stringify(pr.data));
  const pid = pr.data.id;
  assert.equal((await api(`/api/puntos?projectId=${pid}`)).data.historial, false);
  const act = await api('/api/historial/activar', { projectId: pid });
  assert.equal(act.data.creado, true, JSON.stringify(act.data));

  const archivo = path.join(fuente, 'contracts', 'punto-test.md');
  const msg = await api(`/api/agents/${pr.data.arquitecto.id}/messages`, { text: `PUNTO_TEST:${archivo}` });
  assert.equal(msg.status, 202, JSON.stringify(msg.data));
  const lista = await waitFor(async () => { const l = (await api(`/api/puntos?projectId=${pid}`)).data; return l.puntos.length ? l : false; })
    .catch((e) => { throw new Error(e.message + log); });
  const punto = lista.puntos[0];
  assert.equal(punto.tipo, 'turno');
  assert.equal(punto.agent_name, 'Jefe Maestro');
  assert.ok(punto.archivos.some((a) => a.estado === 'A' && a.ruta === 'contracts/punto-test.md'), JSON.stringify(punto.archivos));
  assert.equal(fs.existsSync(archivo), true);
  await waitFor(async () => !(await api(`/api/puntos?projectId=${pid}`)).data.ocupado);

  const vista = await api('/api/puntos/vista', { projectId: pid, id: punto.id, cual: 'antes' });
  assert.ok(vista.data.archivos.some((a) => a.estado === 'D' && a.ruta === 'contracts/punto-test.md'), JSON.stringify(vista.data));
  const volver = await api('/api/puntos/volver', { projectId: pid, id: punto.id, cual: 'antes' });
  assert.equal(volver.status, 200, JSON.stringify(volver.data));
  assert.equal(fs.existsSync(archivo), false, 'volver a antes del turno borra lo que creó');
  assert.equal(fs.readFileSync(path.join(fuente, 'LEEME.md'), 'utf8'), 'hola\n');

  const vuelta = (await api(`/api/puntos?projectId=${pid}`)).data.puntos[0];
  assert.equal(vuelta.tipo, 'restauracion');
  const deshacer = await api('/api/puntos/volver', { projectId: pid, id: vuelta.id, cual: 'antes' });
  assert.equal(deshacer.status, 200, JSON.stringify(deshacer.data));
  assert.equal(fs.readFileSync(archivo, 'utf8'), 'escrito por el turno\n', 'deshacer la vuelta atrás lo recupera');

  // Un punto de otro proyecto no se puede usar.
  assert.equal((await api('/api/puntos/volver', { projectId: 'otro', id: punto.id })).status, 400);
});

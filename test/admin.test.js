'use strict';
// Clave de administrador: cuentas y modo Sistema solo con la clave. Las claves de aqui son de prueba.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const admin = require('../src/admin');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const CLAVE = 'clave-de-prueba-1';

const dirTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'admin-'));
const reqConCookie = (c) => ({ headers: { cookie: c || '' } });
const cookieDe = (setCookie) => setCookie.split(';')[0];

test('sin clave configurada todo esta permitido (proteccion apagada)', () => {
  const dir = dirTmp();
  const a = admin.crear({ dataDir: dir });
  assert.equal(a.configurada(), false);
  assert.equal(a.permitido(reqConCookie()), true);
  assert.equal(a.entrar('lo-que-sea').ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('la clave se guarda solo como hash, se comprueba y abre una sesion', () => {
  const dir = dirTmp();
  const a = admin.crear({ dataDir: dir });
  a.fijarClave(CLAVE);
  const crudo = fs.readFileSync(a.archivo, 'utf8');
  assert.ok(!crudo.includes(CLAVE), 'la clave no esta en el archivo');
  assert.match(crudo, /"hash"/);
  assert.equal(a.permitido(reqConCookie()), false, 'sin sesion no se pasa');
  assert.equal(a.entrar('otra-clave-distinta').ok, false);
  const r = a.entrar(CLAVE);
  assert.ok(r.ok && /^[0-9a-f]{64}$/.test(r.token));
  assert.equal(a.permitido(reqConCookie(`v4admin=${r.token}`)), true);
  assert.equal(a.permitido(reqConCookie('v4admin=inventado')), false);
  a.salir(reqConCookie(`v4admin=${r.token}`));
  assert.equal(a.permitido(reqConCookie(`v4admin=${r.token}`)), false, 'salir cierra la sesion');
  assert.match(a.cookie('x', false), /HttpOnly; SameSite=Strict/);
  assert.match(a.cookie('x', true), /; Secure/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('la sesion caduca por inactividad y cambiar la clave cierra las abiertas', () => {
  const dir = dirTmp();
  let t = 1_000_000;
  const a = admin.crear({ dataDir: dir }, { ahora: () => t, inactividadMs: 60_000 });
  a.fijarClave(CLAVE);
  const { token } = a.entrar(CLAVE);
  const rq = reqConCookie(`v4admin=${token}`);
  t += 50_000; assert.equal(a.permitido(rq), true, 'usarla la renueva');
  t += 50_000; assert.equal(a.permitido(rq), true);
  t += 61_000; assert.equal(a.permitido(rq), false, 'caduca sin uso');
  const otra = a.entrar(CLAVE).token;
  a.fijarClave('otra-clave-distinta-2');
  assert.equal(a.permitido(reqConCookie(`v4admin=${otra}`)), false);
  assert.throws(() => a.fijarClave('corta'), /al menos 8/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cinco fallos seguidos bloquean un rato, aunque luego se acierte', () => {
  const dir = dirTmp();
  let t = 5_000_000;
  const a = admin.crear({ dataDir: dir }, { ahora: () => t });
  a.fijarClave(CLAVE);
  for (let i = 0; i < 5; i++) assert.equal(a.entrar('mal-mal-mal').ok, false);
  const bloqueado = a.entrar(CLAVE);
  assert.equal(bloqueado.ok, false);
  assert.equal(bloqueado.motivo, 'demasiados intentos');
  assert.ok(bloqueado.espera > 0);
  t += 31_000;
  assert.equal(a.entrar(CLAVE).ok, true, 'pasado el castigo, la clave buena entra');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('el script admin-clave.js pone, consulta y quita la clave sin mostrarla', () => {
  const dir = dirTmp();
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ dataDir: dir, authToken: 'tk', bridgeToken: 'tb', claudeBin: '/x', rtkBin: null }));
  const correr = (args, env = {}) => spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'admin-clave.js'), ...args], { env: { ...process.env, V4_CONFIG: config, ...env }, encoding: 'utf8' });
  assert.match(correr(['--estado']).stdout, /Sin clave/);
  const r = correr([], { V4_ADMIN_CLAVE: CLAVE });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes(CLAVE) && !r.stderr.includes(CLAVE));
  assert.match(correr(['--estado']).stdout, /puesta/);
  assert.ok(fs.existsSync(path.join(dir, 'secretos', 'admin.json')));
  correr(['--quitar']);
  assert.match(correr(['--estado']).stdout, /Sin clave/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('HTTP: cuentas, equipo, Sistema y su consola exigen la clave; lo demas sigue igual', async (t) => {
  const dir = dirTmp();
  const sock = net.createServer(); await new Promise((r) => sock.listen(0, '127.0.0.1', r)); const port = sock.address().port; await new Promise((r) => sock.close(r));
  const app = path.resolve(__dirname, '..'), config = path.join(dir, 'config.json'); let log = '';
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: '/no-provider', requireAuth: true, authToken: 'tk', bridgeToken: 'tb', rtkBin: null }));
  admin.crear({ dataDir: dir }).fijarClave(CLAVE);
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (x) => (log += x)); child.stderr.on('data', (x) => (log += x));
  t.after(async () => { if (child.exitCode === null) { const fin = new Promise((r) => child.once('close', r)); child.kill('SIGTERM'); await fin; } fs.rmSync(dir, { recursive: true, force: true }); });
  let listo = false; for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) { listo = true; break; } } catch {} await pause(50); } assert.ok(listo, log);

  const base = `http://127.0.0.1:${port}`;
  const llamar = (ruta, { metodo = 'GET', cuerpo, cookie } = {}) => fetch(base + ruta, {
    method: metodo, headers: { 'content-type': 'application/json', 'x-v4-token': 'tk', ...(cookie ? { cookie } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });

  // sin sesion de administrador
  for (const [ruta, metodo] of [['/api/cuentas', 'GET'], ['/api/cuentas', 'POST'], ['/api/cuentas/baul/exportar', 'POST'], ['/api/cuentas/x', 'DELETE'], ['/api/equipo', 'GET'], ['/api/equipo/miembros', 'POST'], ['/api/sistema/opciones', 'GET'], ['/api/sistema/chats', 'POST']]) {
    const r = await llamar(ruta, { metodo, cuerpo: metodo === 'POST' ? {} : undefined });
    assert.equal(r.status, 403, `${metodo} ${ruta}`);
    assert.equal((await r.json()).codigo, 'admin');
  }
  assert.deepEqual(await (await llamar('/api/admin')).json(), { configurada: true, desbloqueado: false });
  assert.equal((await llamar('/api/health')).status, 200, 'lo demas no cambia');
  assert.equal((await fetch(base + '/api/cuentas')).status, 401, 'sin token sigue siendo 401');

  // clave mala
  const mala = await llamar('/api/admin/entrar', { metodo: 'POST', cuerpo: { clave: 'no-es-esta-clave' } });
  assert.equal(mala.status, 403);
  assert.ok(!mala.headers.get('set-cookie'));

  // clave buena: cookie HttpOnly
  const buena = await llamar('/api/admin/entrar', { metodo: 'POST', cuerpo: { clave: CLAVE } });
  assert.equal(buena.status, 200);
  const sc = buena.headers.get('set-cookie');
  assert.match(sc, /^v4admin=[0-9a-f]{64}; Path=\/api; HttpOnly; SameSite=Strict/);
  const cookie = cookieDe(sc);

  assert.equal((await llamar('/api/cuentas', { cookie })).status, 200);
  assert.equal((await llamar('/api/equipo', { cookie })).status, 200);
  assert.equal((await llamar('/api/sistema/opciones', { cookie })).status, 200);
  assert.deepEqual(await (await llamar('/api/admin', { cookie })).json(), { configurada: true, desbloqueado: true });
  assert.notEqual((await llamar('/api/cuentas', { cookie: 'v4admin=' + 'a'.repeat(64) })).status, 200, 'cookie inventada');

  // consola del modo Sistema (sin proyecto): sin sesion 403, con sesion 101
  const intento = (cabeceras = {}) => new Promise((ok) => {
    const rq = http.request({ host: '127.0.0.1', port, path: '/api/terminal?projectId=&cols=80&rows=24', headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      Origin: base, Host: `127.0.0.1:${port}`, ...cabeceras } });
    rq.on('upgrade', (res, s) => { s.destroy(); ok(res.statusCode); });
    rq.on('response', (res) => { res.resume(); ok(res.statusCode); });
    rq.on('error', () => ok('error'));
    rq.end();
  });
  assert.equal(await intento({ Cookie: 'v4token=tk' }), 403, 'consola de Sistema sin clave');
  assert.equal(await intento({ Cookie: `v4token=tk; ${cookie}` }), 101, 'consola de Sistema con clave');
  const ventana = await llamar('/api/terminal/ventana', { metodo: 'POST', cuerpo: { comando: 'echo hola', projectId: '' } });
  assert.equal(ventana.status === 403 && (await ventana.json()).codigo === 'admin' || ventana.status === 403, true, 'ventana del shell de Sistema sin clave');

  // salir cierra la sesion
  const sal = await llamar('/api/admin/salir', { metodo: 'POST', cuerpo: {}, cookie });
  assert.equal(sal.status, 200);
  assert.equal((await llamar('/api/cuentas', { cookie })).status, 403);
});

test('la clave no esta en el codigo ni en lo que se sube', () => {
  const raiz = path.join(__dirname, '..');
  for (const f of ['src/admin.js', 'src/admin-clave.js', 'src/server.js', 'public/admin.js', 'public/orquestador.js', 'public/sistema.js', 'docs/CHANGELOG_AGENT.md', 'CLAUDE.md']) {
    const txt = fs.readFileSync(path.join(raiz, f), 'utf8');
    assert.ok(!/admin[^\n]{0,40}(clave|password)\s*[:=]\s*['"][^'"]{8,}['"]/i.test(txt), `${f} parece llevar una clave escrita`);
  }
});

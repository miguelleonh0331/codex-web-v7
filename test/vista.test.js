'use strict';
// Fase 6 de docs/PLAN_PRODUCTIVIDAD.md: vista previa en el navegador y modo diseño.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Store } = require('../src/db');
const { Vista, leerPuerto, reescribirJs, reescribirCss } = require('../src/vista');

const escuchar = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const cerrar = (srv) => new Promise((r) => srv.close(() => r()));
const puertoLibre = async () => { const s = net.createServer(); const p = await escuchar(s); await cerrar(s); return p; };

/** Un «servidor de desarrollo» de mentira, como el de Vite. */
function servidorDesarrollo() {
  const vistas = [];
  const srv = http.createServer((req, res) => {
    vistas.push({ url: req.url, headers: req.headers });
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'set-cookie': 'sesion=dev' });
      return res.end('<!doctype html><html><head><link rel="stylesheet" href="/estilo.css"><script type="module">import "/src/main.js";</script></head>'
        + '<body><a href="/otra">otra</a><img src="//cdn.ejemplo/x.png"><button id="comprar" class="btn grande">Comprar</button>'
        + '<script type="module" src="/src/main.js"></script></body></html>');
    }
    if (req.url === '/src/main.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end('import util from "/src/util.js";\nconst x = import("/src/perezoso.js");\nfetch("/api/datos");'); }
    if (req.url === '/estilo.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end('body{background:url(/img/fondo.png)}@import "/otro.css";'); }
    if (req.url === '/img.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from([137, 80, 78, 71])); }
    if (req.url === '/redir') { res.writeHead(302, { location: '/otra' }); return res.end(); }
    if (req.url.startsWith('/api/datos')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ desarrollo: true, cookie: req.headers.cookie || null, token: req.headers['x-v4-token'] || null })); }
    res.writeHead(404); res.end('no');
  });
  return { srv, vistas };
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-'));
  const store = new Store(path.join(dir, 'test.db'));
  store.createProject({ id: 'p', name: 'p', proveedor: 'claude', sessionDir: dir + '/s', rutaPrincipal: '/vista-test' });
  store.createProject({ id: 'q', name: 'q', proveedor: 'claude', sessionDir: dir + '/s2', rutaPrincipal: '/vista-test-2' });
  const dev = servidorDesarrollo();
  const puertoDev = await escuchar(dev.srv);
  // La «app»: lo que no es de la vista previa contesta APP, como haria la API.
  const cfg = { port: 3213, authToken: 'secreto' };
  const vista = new Vista(store, cfg);
  const app = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const v = vista.reconocer(req, url);
    if (v && v.error) { res.writeHead(v.error); return res.end('error'); }
    if (v && v.redirigir) { res.writeHead(302, { location: v.redirigir }); return res.end(); }
    if (v) return vista.servir(req, res, v);
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('APP');
  });
  const puertoApp = await escuchar(app);
  t.after(async () => { await cerrar(app); await cerrar(dev.srv); try { store.db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${puertoApp}`;
  const pedir = async (ruta, headers = {}) => {
    const r = await fetch(base + ruta, { headers, redirect: 'manual' });
    return { status: r.status, headers: r.headers, texto: await r.text() };
  };
  return { store, vista, dev, puertoDev, base, pedir, cfg };
}

test('Vista previa: solo puertos de esta máquina, y nunca el de la app', () => {
  assert.equal(leerPuerto('5173', 3213), 5173);
  assert.equal(leerPuerto('localhost:5173', 3213), 5173);
  assert.equal(leerPuerto('http://127.0.0.1:8080/', 3213), 8080);
  assert.equal(leerPuerto('[::1]:4000', 3213), 4000);
  assert.equal(leerPuerto('', 3213), null);
  assert.throws(() => leerPuerto('ejemplo.com:5173', 3213), /solo puertos de esta máquina/);
  assert.throws(() => leerPuerto('10.0.0.5:5173', 3213), /solo puertos de esta máquina/);
  assert.throws(() => leerPuerto('80', 3213), /entre 1024 y 65535/);
  assert.throws(() => leerPuerto('3213', 3213), /puerto de esta aplicación/);
  assert.throws(() => leerPuerto('abc', 3213), /número/);
});

test('Vista previa: proxy al puerto declarado, aislado (sandbox), con las rutas reescritas y el script del modo diseño', async (t) => {
  const { store, vista, dev, puertoDev, pedir, base: base0 } = await fixture(t);
  vista.configurar(store.getProject('p'), { puerto: `localhost:${puertoDev}`, comando: 'npm run dev' });
  assert.throws(() => vista.configurar(store.getProject('p'), { puerto: '3213' }), /puerto de esta aplicación/);
  assert.throws(() => vista.configurar(store.getProject('p'), { puerto: '5173', comando: 'a\nrm -rf /' }), /una sola línea/);
  const pre = vista.prefijo('p');
  const base = pre.slice(0, -1);
  assert.match(pre, /^\/vista\/p\/[0-9a-f]{20}\/$/);

  const r = await pedir(pre, { cookie: 'v4token=secreto', 'x-v4-token': 'secreto' });
  assert.equal(r.status, 200);
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /sandbox allow-scripts/);
  assert.doesNotMatch(csp, /allow-same-origin/, 'la web del proyecto corre en un origen opaco');
  assert.equal(r.headers.get('x-frame-options'), null);
  assert.equal(r.headers.get('set-cookie'), null, 'las cookies del servidor de desarrollo no llegan a la app');
  assert.equal(r.headers.get('referrer-policy'), 'unsafe-url');
  assert.equal(r.headers.get('access-control-allow-origin'), '*', 'desde su origen opaco, la página necesita CORS para sus módulos y fetch');
  // Consulta previa de un fetch con cabeceras propias: se contesta aquí, sin molestar al servidor del proyecto.
  const previa = await fetch(base0 + `${pre}api/datos`, { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
  assert.equal(previa.status, 204);
  assert.equal(previa.headers.get('access-control-allow-origin'), '*');
  assert.equal(previa.headers.get('access-control-allow-headers'), 'content-type');
  assert.equal((await pedir('/api/datos')).headers.get('access-control-allow-origin'), null, 'la API de la app no lleva CORS');
  assert.ok(r.texto.includes(`<script src="${pre}__v4/diseno.js" data-v4-diseno></script>`), 'script del modo diseño inyectado');
  assert.ok(r.texto.includes(`src="${base}/src/main.js"`));
  assert.ok(r.texto.includes(`href="${base}/estilo.css"`));
  assert.ok(r.texto.includes(`href="${base}/otra"`));
  assert.ok(r.texto.includes(`import "${base}/src/main.js"`), 'también en los módulos en línea');
  assert.ok(r.texto.includes('src="//cdn.ejemplo/x.png"'), 'lo de otro dominio no se toca');
  const vista1 = dev.vistas.find((x) => x.url === '/');
  assert.equal(vista1.headers.cookie, undefined, 'la cookie de la app no viaja al servidor del proyecto');
  assert.equal(vista1.headers['x-v4-token'], undefined);

  const js = await pedir(`${pre}src/main.js`);
  assert.ok(js.texto.includes(`from "${base}/src/util.js"`));
  assert.ok(js.texto.includes(`import("${base}/src/perezoso.js")`));
  assert.ok(!js.texto.includes('diseno.js'), 'el script solo va en las páginas');
  const css = await pedir(`${pre}estilo.css`);
  assert.ok(css.texto.includes(`url(${base}/img/fondo.png)`));
  assert.ok(css.texto.includes(`@import "${base}/otro.css"`));
  const png = await pedir(`${pre}img.png`);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.match(png.headers.get('content-security-policy'), /sandbox/);
  const red = await pedir(`${pre}redir`);
  assert.equal(red.status, 302);
  assert.equal(red.headers.get('location'), `${base}/otra`);
  assert.equal((await pedir(base)).headers.get('location'), pre);
  const guion = await pedir(`${pre}__v4/diseno.js`);
  assert.equal(guion.status, 200);
  assert.match(guion.texto, /v4: 'seleccion'/);
  assert.equal(guion.headers.get('content-type'), 'text/javascript; charset=utf-8');
});

test('Vista previa: llave, proyecto sin puerto, servidor parado y el Referer', async (t) => {
  const { store, vista, puertoDev, pedir, base } = await fixture(t);
  vista.configurar(store.getProject('p'), { puerto: String(puertoDev) });
  const pre = vista.prefijo('p');
  // Llave de otro proyecto, o inventada: rechazada.
  assert.equal((await pedir(`/vista/p/${vista.llave('q')}/`)).status, 403);
  assert.equal((await pedir('/vista/p/0123456789abcdef0123/')).status, 403);
  assert.equal((await pedir('/vista/p/')).status, 403);
  // Proyecto sin puerto declarado.
  const sin = await pedir(vista.prefijo('q'));
  assert.equal(sin.status, 404);
  assert.match(sin.texto, /no tiene declarado el puerto/);

  const host = new URL(base).host;
  const desdeVista = await pedir('/api/datos?x=1', { referer: `http://${host}${pre}pagina`, cookie: 'v4token=secreto' });
  assert.deepEqual(JSON.parse(desdeVista.texto), { desarrollo: true, cookie: null, token: null }, 'por el Referer va al servidor del proyecto, sin la cookie');
  assert.equal((await pedir('/api/datos')).texto, 'APP', 'sin Referer de la vista, es de la app');
  assert.equal((await pedir('/api/datos', { referer: `http://${host}/vista/p/0123456789abcdef0123/` })).texto, 'APP', 'con una llave falsa, tampoco');
  assert.equal((await pedir('/api/datos', { referer: `http://otro:1${pre}` })).texto, 'APP', 'ni desde otro host');

  // Servidor de desarrollo parado: aviso con «Arrancar».
  const libre = await puertoLibre();
  vista.configurar(store.getProject('p'), { puerto: String(libre), comando: 'npm run dev' });
  const parado = await pedir(pre);
  assert.equal(parado.status, 502);
  assert.match(parado.texto, /arranca el servidor de desarrollo con «Arrancar»/);
  assert.equal(await vista.vivo(libre), false);
  assert.equal(await vista.vivo(puertoDev), true);
});

test('Vista previa: el script del modo diseño solo va en la vista previa', () => {
  const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(!index.includes('vista-diseno'), 'la app no lo carga');
  const guion = fs.readFileSync(path.join(__dirname, '..', 'public', 'vista-diseno.js'), 'utf8');
  assert.match(guion, /if \(window\.top === window\) return;/, 'el modo diseño solo dentro del marco del editor');
  assert.match(guion, /window\.fetch = function/, 'pone el prefijo a los fetch de la página (desde un origen opaco no hay Referer)');
  // La reescritura no vuelve a poner el prefijo a lo que ya lo lleva.
  assert.equal(reescribirJs('import a from "/vista/p/x/a.js"', '/vista/p/x/'), 'import a from "/vista/p/x/a.js"');
  assert.equal(reescribirCss('a{b:url("/i.png")}', '/vista/p/k/'), 'a{b:url("/vista/p/k/i.png")}');
});

test('Vista previa: de punta a punta por HTTP, la selección llega al chat como adjunto', { skip: process.platform === 'win32' }, async (t) => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, n = 300) => { for (let i = 0; i < n; i++) { const r = await fn(); if (r) return r; await pause(100); } throw new Error('timeout'); };
  const dir = fs.mkdtempSync(path.join('/var/tmp', 'vista-http-'));
  const port = await puertoLibre();
  const dev = servidorDesarrollo();
  const puertoDev = await escuchar(dev.srv);
  const app = path.resolve(__dirname, '..');
  const cli = path.join(dir, 'fake-workflow-provider.js');
  fs.copyFileSync(path.join(__dirname, 'fake-workflow-provider.js'), cli); fs.chmodSync(cli, 0o755);
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: cli,
    authToken: 'integration-auth', bridgeToken: 'integration-bridge', requireAuth: true, maxConcurrentTurns: 2, rtkBin: null, sinRelojProgramadas: true }));
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (x) => { log += x; }); child.stderr.on('data', (x) => { log += x; });
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([new Promise((r) => child.once('close', r)), pause(3000)]); await cerrar(dev.srv); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, body, headers = {}) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-v4-token': 'integration-auth', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  await waitFor(async () => { try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; } }).catch((e) => { throw new Error(e.message + log); });
  const fuente = path.join(dir, 'source');
  fs.mkdirSync(fuente, { recursive: true });
  const pr = await api('/api/projects', { name: 'Vista', rutaPrincipal: fuente });
  const pid = pr.data.id, jefe = pr.data.arquitecto.id;

  assert.equal((await api('/api/vista', { projectId: pid, puerto: String(port) })).status, 400, 'el puerto de la app, rechazado');
  assert.equal((await api('/api/vista', { projectId: pid, puerto: 'ejemplo.com:80' })).status, 400, 'otro host, rechazado');
  const conf = await api('/api/vista', { projectId: pid, puerto: `localhost:${puertoDev}`, comando: 'npm run dev' });
  assert.equal(conf.status, 200, JSON.stringify(conf.data));
  assert.equal(conf.data.vivo, true);
  assert.match(conf.data.marca, /^[pt]\d+$/);

  // Sin token en la ruta ni cookie: la llave basta, y sin ella no se entra.
  const pagina = await fetch(base + conf.data.prefijo);
  assert.equal(pagina.status, 200);
  assert.match(pagina.headers.get('content-security-policy'), /sandbox allow-scripts/);
  assert.ok((await pagina.text()).includes('__v4/diseno.js'));
  assert.equal((await fetch(`${base}/vista/${pid}/0123456789abcdef0123/`)).status, 403);
  // La app principal no lleva el script.
  assert.ok(!(await (await fetch(`${base}/?token=integration-auth`)).text()).includes('diseno.js'));
  // Un documento aislado (Origin: null) no habla con la API de la app.
  assert.equal((await api('/api/projects', null, { origin: 'null' })).status, 403);

  // La selección: el adjunto con el elemento y la petición llegan al chat y al turno.
  const doc = '# Elemento señalado en la vista previa\n\n- Selector: `#comprar`\n\n```html\n<button id="comprar" class="btn grande">Comprar</button>\n```\n';
  const sub = await fetch(`${base}/api/agents/${jefe}/attachments`, { method: 'POST', headers: { 'x-v4-token': 'integration-auth', 'x-v4-filename': encodeURIComponent('elemento-button-comprar.md') }, body: doc });
  const adj = await sub.json();
  assert.equal(sub.status, 201, JSON.stringify(adj));
  assert.equal(fs.readFileSync(adj.ruta, 'utf8'), doc);
  const env = await api(`/api/agents/${jefe}/messages`, { text: 'hazlo más grande (el elemento va adjunto: #comprar)', attachments: [{ nombre: adj.nombre, ruta: adj.ruta, url: adj.url, bytes: adj.bytes }] });
  assert.equal(env.status, 202, JSON.stringify(env.data));
  const msgs = (await api(`/api/agents/${jefe}/messages`)).data.messages;
  const m = msgs.find((x) => x.role === 'user' && /hazlo más grande/.test(x.body));
  assert.ok(m, 'la petición está en el chat');
  assert.equal(m.meta.attachments[0].nombre, adj.nombre);
  assert.match(adj.nombre, /elemento-button-comprar\.md$/);
  const tarea = (await api(`/api/workflow/state?projectId=${pid}`)).data.tasks.find((x) => /hazlo más grande/.test(x.title));
  assert.ok(tarea, 'llega como trabajo de Jefe Maestro');
  assert.ok(tarea.instructions.includes(adj.ruta), 'con la ruta del adjunto para que lo abra');
});

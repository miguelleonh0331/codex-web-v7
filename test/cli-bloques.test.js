'use strict';
// Bloques de codigo con ▶ Ejecutar / ⌨ Pegar / ↗ Ventana y CLI en la pagina Sistema.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http'), crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const raiz = path.resolve(__dirname, '..');
const leer = (f) => fs.readFileSync(path.join(raiz, f), 'utf8');

const Bloques = require('../public/bloques.js');
const terminal = require('../src/terminal.js');

const EJEMPLO = 'En **CMD**, ejecuta:\n\n```cmd\npython "C:\\Users\\migue\\.codex\\skills\\zynertools\\tools\\register.py"\n```\n\nCuando pida el alias, escribe `contabo44`. Completa los demás datos.';

test('partir: separa el texto del bloque y conserva el lenguaje y el comando', () => {
  const t = Bloques.partir(EJEMPLO);
  assert.deepEqual(t.map((x) => x.tipo), ['texto', 'codigo', 'texto']);
  assert.equal(t[1].idioma, 'cmd');
  assert.equal(t[1].texto, 'python "C:\\Users\\migue\\.codex\\skills\\zynertools\\tools\\register.py"');
  assert.equal(t[0].texto, 'En **CMD**, ejecuta:\n');
  assert.ok(t[2].texto.startsWith('\nCuando pida'));
});

test('partir: sin lenguaje, con varias lineas y con un bloque aun sin cerrar', () => {
  const sin = Bloques.partir('```\nls -la\ncd /tmp\n```');
  assert.equal(sin.length, 1);
  assert.equal(sin[0].idioma, '');
  assert.equal(sin[0].texto, 'ls -la\ncd /tmp');
  const abierto = Bloques.partir('mira:\n```sh\npython3 "/root/x.sh"');
  assert.equal(abierto.at(-1).tipo, 'codigo');
  assert.equal(abierto.at(-1).idioma, 'sh');
  assert.equal(abierto.at(-1).texto, 'python3 "/root/x.sh"');
  assert.deepEqual(Bloques.partir(''), []);
  assert.deepEqual(Bloques.partir(null), []);
});

test('enLinea: negrita y codigo en linea', () => {
  const s = Bloques.enLinea('En **CMD**, escribe `contabo44` ya');
  assert.deepEqual(s.map((x) => [x.tipo, x.texto]), [['texto', 'En '], ['negrita', 'CMD'], ['texto', ', escribe '], ['codigo', 'contabo44'], ['texto', ' ya']]);
  assert.deepEqual(Bloques.enLinea('sin formato'), [{ tipo: 'texto', texto: 'sin formato' }]);
});

test('comandoParaCli: quita el prompt «$ », los saltos finales y respeta lo demas', () => {
  assert.equal(Bloques.comandoParaCli('$ ls -la\n$ pwd\n\n'), 'ls -la\npwd');
  assert.equal(Bloques.comandoParaCli('echo "$ no es prompt"'), 'echo "$ no es prompt"');
  assert.equal(Bloques.comandoParaCli('$ ls\nsalida de ejemplo'), '$ ls\nsalida de ejemplo');
  assert.equal(Bloques.comandoParaCli('a\r\nb\r\n'), 'a\nb');
  assert.equal(Bloques.comandoParaCli(''), '');
});

test('la pagina Sistema carga el CLI y los bloques', () => {
  const html = leer('public/sistema.html');
  assert.match(html, /<body data-cli="sistema">/);
  assert.match(html, /id="cli-open"/);
  assert.ok(html.indexOf('/bloques.js') < html.indexOf('/sistema.js'), 'bloques.js antes de sistema.js');
  assert.ok(html.indexOf('/sistema.js') < html.indexOf('/cli.js'), 'cli.js despues de sistema.js (usa su TOKEN)');
  assert.match(html, /body\.con-cli\{[^}]*padding-top/);
  assert.match(html, /\.cli-panel\{position:fixed/);
  const js = leer('public/sistema.js');
  assert.match(js, /window\.prepararTerminal\s*=/);
  assert.match(js, /contenidoMensaje\(it\.m\)/);
  assert.match(js, /cliEjecutar/);
});

test('la pagina principal y el service worker conocen bloques.js y los botones', () => {
  const idx = leer('public/index.html');
  assert.ok(idx.indexOf('/bloques.js') > 0 && idx.indexOf('/bloques.js') < idx.indexOf('/cli.js'));
  const sw = leer('public/sw.js');
  assert.match(sw, /'\/bloques\.js'/);
  const app = leer('public/app.js');
  for (const c of ['ejecutar-cli', 'pegar-cli', 'ventana-cli']) assert.ok(app.includes(`class="${c}"`), c);
  assert.match(app, /window\.cliEjecutar\(codigo/);
});

test('abrirVentana: escribe un .cmd con el comando y lanza start; sin Windows o sin comando, rechaza', () => {
  let lanzado = null;
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'ventana-'));
  const r = terminal.abrirVentana('python "C:\\x\\register.py"\r\necho listo\r\n', carpeta, { plataforma: 'win32', lanzar: (d) => { lanzado = d; } });
  const cuerpo = fs.readFileSync(r.archivo, 'utf8');
  assert.ok(cuerpo.includes('cd /d "' + carpeta + '"'));
  assert.ok(cuerpo.includes('python "C:\\x\\register.py"\r\necho listo\r\n'));
  assert.ok(cuerpo.startsWith('@echo off\r\n@chcp 65001>nul'));
  assert.match(lanzado.linea, /^start "codex-web" \/D ".*" cmd \/d \/k ".*consola-.*\.cmd"$/);
  assert.equal(r.carpeta, carpeta);
  fs.rmSync(r.archivo, { force: true }); fs.rmSync(carpeta, { recursive: true, force: true });

  assert.throws(() => terminal.abrirVentana('dir', carpeta, { plataforma: 'linux' }), (e) => e.codigo === 501);
  assert.throws(() => terminal.abrirVentana('   \n', carpeta, { plataforma: 'win32', lanzar() {} }), (e) => e.codigo === 400);
  assert.throws(() => terminal.abrirVentana('x'.repeat(20001), carpeta, { plataforma: 'win32', lanzar() {} }), (e) => e.codigo === 413);
  // Una carpeta con comillas no se mete en el .cmd: se usa la del usuario.
  const r2 = terminal.abrirVentana('dir', 'C:\\a"&calc&"b', { plataforma: 'win32', lanzar() {} });
  assert.equal(r2.carpeta, os.homedir());
  fs.rmSync(r2.archivo, { force: true });
});

/** Cliente WebSocket minimo: manda texto enmascarado y junta lo que el servidor devuelve. */
function conectarTerminal(port, query = '') {
  return new Promise((ok, mal) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/terminal?cols=100&rows=30' + query, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
      Origin: `http://127.0.0.1:${port}`, Host: `127.0.0.1:${port}` } });
    req.on('upgrade', (res, socket) => {
      const c = { salida: '', mensajes: [], socket };
      const leerTramas = terminal.lector((op, datos) => {
        if (op === 2) c.salida += datos.toString('utf8');
        if (op === 1) { try { c.mensajes.push(JSON.parse(datos.toString('utf8'))); } catch { /* no era JSON */ } }
      });
      socket.on('data', leerTramas);
      socket.on('error', () => { /* al cerrar el servidor puede llegar un reset */ });
      c.enviar = (texto) => {
        const datos = Buffer.from(JSON.stringify({ t: 'd', d: texto }));
        const mascara = crypto.randomBytes(4);
        const cab = datos.length < 126 ? Buffer.from([0x81, 0x80 | datos.length]) : Buffer.from([0x81, 0x80 | 126, datos.length >> 8, datos.length & 255]);
        const cifrado = Buffer.from(datos.map((b, i) => b ^ mascara[i & 3]));
        socket.write(Buffer.concat([cab, mascara, cifrado]));
      };
      ok(c);
    });
    req.on('response', (res) => { res.resume(); mal(new Error(`HTTP ${res.statusCode}`)); });
    req.on('error', mal);
    req.end();
  });
}

test('servidor: el CLI recibe lineas como las manda ▶ (con Enter) y la ventana exige origen propio', async (t) => {
  const python = process.platform === 'win32' ? { status: 0 } : spawnSync('python3', ['-c', 'import pty']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-bloques-'));
  const sock = net.createServer(); await new Promise((r) => sock.listen(0, '127.0.0.1', r)); const port = sock.address().port; await new Promise((r) => sock.close(r));
  const config = path.join(dir, 'config.json'); let log = '';
  fs.writeFileSync(config, JSON.stringify({ appDir: raiz, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: '/no-provider', requireAuth: false, authToken: 'tk', bridgeToken: 'tb', rtkBin: null }));
  const child = spawn(process.execPath, [path.join(raiz, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (x) => (log += x)); child.stderr.on('data', (x) => (log += x));
  t.after(async () => { if (child.exitCode === null) { const fin = new Promise((r) => child.once('close', r)); child.kill('SIGTERM'); await fin; } fs.rmSync(dir, { recursive: true, force: true }); });
  let listo = false; for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) { listo = true; break; } } catch { /* aun no */ } await pause(50); } assert.ok(listo, log);

  const salud = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
  assert.equal(salud.plataforma, process.platform, 'cli.js decide con esto si ofrece «↗ Ventana»');

  const post = (cabeceras, cuerpo) => fetch(`http://127.0.0.1:${port}/api/terminal/ventana`, { method: 'POST', headers: { 'content-type': 'application/json', ...cabeceras }, body: JSON.stringify(cuerpo) });
  assert.equal((await post({}, { comando: 'echo hola' })).status, 403, 'sin Origin: otra web podria mandar esto');
  assert.equal((await post({ Origin: 'https://otra-web.example' }, { comando: 'echo hola' })).status, 403, 'Origin ajeno');
  const vacio = await post({ Origin: `http://127.0.0.1:${port}` }, { comando: '  ' });
  assert.ok([400, 501].includes(vacio.status), `sin comando no se abre nada (HTTP ${vacio.status})`);

  if (python.status !== 0) { t.diagnostic('sin python3/pty: se omite el recorrido del shell'); return; }
  const c = await conectarTerminal(port, '&projectId=');     // sin proyecto: carpeta del usuario, como en Sistema
  t.after(() => c.socket.destroy());
  for (let i = 0; i < 60 && !c.mensajes.some((m) => m.t === 'hola'); i++) await pause(50);
  const hola = c.mensajes.find((m) => m.t === 'hola');
  assert.ok(hola, 'el servidor saluda');
  assert.equal(path.resolve(hola.carpeta), path.resolve(os.homedir()), 'sin proyecto arranca en la carpeta del usuario');
  await pause(process.platform === 'win32' ? 300 : 700);
  // Dos lineas, un Enter cada una: lo que manda cliEjecutar con un bloque de varias lineas.
  c.enviar('echo uno-cli-prueba\recho dos-cli-prueba\r');
  for (let i = 0; i < 100 && !/dos-cli-prueba[\s\S]*dos-cli-prueba/.test(c.salida); i++) await pause(100);
  assert.match(c.salida, /uno-cli-prueba/);
  assert.match(c.salida, /dos-cli-prueba/);
});

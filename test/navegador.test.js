'use strict';
/**
 * Navegador del chat de sistema: protocolo MCP y, si hay Chrome o Edge en el
 * equipo, un recorrido real (sin ventana, --headless=new) por una pagina de
 * prueba: abrir, ver, escribir, elegir, clic, captura, pestanas y atras.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const nav = require('../src/navegador');

const MCP = path.join(__dirname, '..', 'src', 'bridge', 'mcp-navegador.js');
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

/** Cliente MCP minimo sobre stdio. */
function cliente(env) {
  const hijo = spawn(process.execPath, [MCP], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  let n = 0, buf = '';
  const pend = new Map();
  hijo.stdout.setEncoding('utf8');
  hijo.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    }
  });
  const pedir = (method, params) => new Promise((r) => { const id = ++n; pend.set(id, r); hijo.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const usar = async (name, args = {}) => {
    const m = await pedir('tools/call', { name, arguments: args });
    const texto = m.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (m.result.isError) throw new Error(texto);
    return { texto, contenido: m.result.content };
  };
  return { pedir, usar, cerrar: () => hijo.stdin.end() };
}

test('MCP del navegador: initialize y lista de herramientas', async (t) => {
  const c = cliente({ V4_NAVEGADOR_BIN: '', V4_NAVEGADOR_PERFIL: path.join(os.tmpdir(), 'sin-perfil') });
  t.after(() => c.cerrar());
  const ini = await c.pedir('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(ini.result.serverInfo.name, 'codex-web-navegador');
  const { result } = await c.pedir('tools/list', {});
  const nombres = result.tools.map((x) => x.name);
  for (const n of ['abrir', 'ver', 'clic', 'escribir', 'tecla', 'desplazar', 'seleccionar', 'captura', 'pestanas', 'atras', 'esperar']) {
    assert.ok(nombres.includes('navegador_' + n), 'falta navegador_' + n);
  }
  // Sin Chrome: error claro, no un cuelgue.
  await assert.rejects(c.usar('navegador_ver'), /No se encontro Chrome/);
});

test('Modo iniciar sesion: cierra el Chrome controlado, abre el perfil sin puerto y el agente espera a que se cierre', { skip: !nav.rutaNavegador({}) && 'no hay Chrome ni Edge' }, async (t) => {
  const bin = nav.rutaNavegador({});
  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), 'nav-sesion-'));
  const antes = process.env.V4_NAVEGADOR_ARGS;
  process.env.V4_NAVEGADOR_ARGS = '--headless=new';
  let pid = null;
  t.after(async () => {
    if (antes === undefined) delete process.env.V4_NAVEGADOR_ARGS; else process.env.V4_NAVEGADOR_ARGS = antes;
    if (pid) try { process.kill(pid); } catch { /* ya cerrado */ }
    const p = await nav.puerto(perfil);
    if (p) { const v = await nav.getJson(`http://127.0.0.1:${p}/json/version`); const b = await nav.conectar(v.webSocketDebuggerUrl, 3000); await b.send('Browser.close').catch(() => {}); b.close(); }
    for (let i = 0; i < 40 && nav.perfilEnUso(perfil); i++) await pausa(250);
    await pausa(500);
    fs.rmSync(perfil, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  });

  assert.equal(await nav.estado(perfil), 'cerrado');
  await nav.asegurar({ bin, perfil });
  assert.equal(await nav.estado(perfil), 'controlado');

  const r = await nav.abrirParaSesion({ bin, perfil, url: 'about:blank' });
  pid = r.pid;
  assert.equal(r.cerroControlado, true);
  await pausa(2000);
  assert.equal(await nav.estado(perfil), 'sesion');
  assert.equal(await nav.puerto(perfil), null, 'sin puerto de depuracion');
  await assert.rejects(nav.asegurar({ bin, perfil }), /modo «iniciar sesion»/);
  assert.equal((await nav.abrirParaSesion({ bin, perfil })).yaAbierto, true);

  // El usuario cierra la ventana: el agente vuelve a tener control.
  process.kill(pid); pid = null;
  for (let i = 0; i < 40 && nav.perfilEnUso(perfil); i++) await pausa(250);
  assert.equal(await nav.estado(perfil), 'cerrado');
  assert.ok(await nav.asegurar({ bin, perfil }));
});

const PAGINA = `<!doctype html><meta charset="utf-8"><title>Prueba navegador</title>
<h1>Hola desde la prueba</h1>
<label>Nombre <input id="nombre" placeholder="tu nombre"></label>
<input type="password" id="clave" value="secreto-no-se-ve">
<select id="color"><option value="r">Rojo</option><option value="v">Verde</option></select>
<button id="saludar" onclick="document.getElementById('salida').textContent = 'Saludos, ' + document.getElementById('nombre').value + ' (' + document.getElementById('color').value + ')'">Saludar</button>
<p id="salida"></p>
<a href="/otra">Ir a otra</a>`;

test('Navegador real: abrir, ver, escribir, elegir, clic, captura, pestanas y atras', { skip: !nav.rutaNavegador({}) && 'no hay Chrome ni Edge' }, async (t) => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/otra' ? '<!doctype html><title>Otra</title><p>Pagina dos</p>' : PAGINA);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), 'nav-perfil-'));
  const c = cliente({ V4_NAVEGADOR_BIN: nav.rutaNavegador({}), V4_NAVEGADOR_PERFIL: perfil, V4_NAVEGADOR_ARGS: '--headless=new --window-size=1200,800' });
  t.after(async () => {
    c.cerrar();
    srv.close();
    srv.closeAllConnections();
    // Cierra el Chrome de la prueba por su propio protocolo y borra su perfil.
    const p = await nav.puerto(perfil);
    if (p) {
      const v = await nav.getJson(`http://127.0.0.1:${p}/json/version`).catch(() => null);
      if (v) { const b = await nav.conectar(v.webSocketDebuggerUrl, 3000); await b.send('Browser.close').catch(() => {}); b.close(); }
    }
    for (let i = 0; i < 40 && nav.perfilEnUso(perfil); i++) await pausa(250);
    await pausa(500);
    fs.rmSync(perfil, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  });

  assert.match((await c.usar('navegador_abrir', { url: base + '/' })).texto, /Prueba navegador/);
  const ver = (await c.usar('navegador_ver')).texto;
  assert.match(ver, /Hola desde la prueba/);
  assert.match(ver, /campo\[password\] .*\(contraseña\)/);
  assert.ok(!ver.includes('secreto-no-se-ve'), 'una contraseña nunca se lee');
  const ref = (re) => Number(ver.split('\n').find((l) => re.test(l)).match(/^\[(\d+)\]/)[1]);

  await c.usar('navegador_escribir', { ref: ref(/campo\[text\]/), texto: 'Miguel' });
  await c.usar('navegador_seleccionar', { ref: ref(/^\[\d+\] lista/), opcion: 'verde' });
  await c.usar('navegador_clic', { texto: 'Saludar' });
  assert.match((await c.usar('navegador_esperar', { texto: 'Saludos, Miguel (v)' })).texto, /Ya aparece/);

  const cap = await c.usar('navegador_captura');
  const img = cap.contenido.find((x) => x.type === 'image');
  assert.equal(img.mimeType, 'image/jpeg');
  assert.ok(Buffer.from(img.data, 'base64').length > 1000);

  await c.usar('navegador_clic', { ref: ref(/enlace «Ir a otra»/) });
  assert.match((await c.usar('navegador_ver')).texto, /Pagina dos/);
  assert.match((await c.usar('navegador_atras')).texto, /Prueba navegador/);

  assert.match((await c.usar('navegador_pestanas', { accion: 'nueva', url: base + '/otra' })).texto, /2\. /);
  const lista = (await c.usar('navegador_pestanas', { accion: 'cerrar', numero: 1 })).texto;
  assert.doesNotMatch(lista, /2\. /);
  await c.usar('navegador_tecla', { tecla: 'ctrl+a' });
  await assert.rejects(c.usar('navegador_clic', { ref: 999 }), /navegador_ver/);
});

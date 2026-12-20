'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { Store } = require('../src/db');

const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
const leer = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('Store: guarda, actualiza, vacio lo borra y recorta a 100 KB', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'borradores-'));
  const st = new Store(path.join(dir, 'v4.db'));
  t.after(() => { st.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(st.borrador('agente:a1'), { texto: '', actualizado: null });
  assert.equal(st.guardarBorrador('agente:a1', 'hola').texto, 'hola');
  assert.equal(st.guardarBorrador('agente:a1', 'hola mundo').texto, 'hola mundo');
  assert.ok(st.borrador('agente:a1').actualizado);
  assert.equal(st.borrador('sistema:a1').texto, '', 'cada chat el suyo');
  st.guardarBorrador('agente:a1', '   \n ');
  assert.deepEqual(st.borrador('agente:a1'), { texto: '', actualizado: null }, 'solo espacios = sin borrador');
  assert.equal(st.guardarBorrador('agente:a1', 'x'.repeat(200000)).texto.length, Store.MAX_BORRADOR);
});

test('HTTP: borrador del especialista y del chat de Sistema; enviar lo borra', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'borradores-http-'));
  const sock = net.createServer(); await new Promise((r) => sock.listen(0, '127.0.0.1', r)); const port = sock.address().port; await new Promise((r) => sock.close(r));
  const app = path.resolve(__dirname, '..'), config = path.join(dir, 'config.json'); let log = '';
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: '/no-provider', codexBin: '/no-provider', requireAuth: true, authToken: 'tk', bridgeToken: 'tb', rtkBin: null }));
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (x) => (log += x)); child.stderr.on('data', (x) => (log += x));
  t.after(async () => { if (child.exitCode === null) { const fin = new Promise((r) => child.once('close', r)); child.kill('SIGTERM'); await fin; } fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  const api = async (p, body, method) => { const r = await fetch(base + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', 'x-v4-token': 'tk' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json().catch(() => null) }; };
  let listo = false; for (let i = 0; i < 200; i++) { try { if ((await fetch(base + '/api/health')).ok) { listo = true; break; } } catch {} await pausa(50); } assert.ok(listo, log);

  const id = (await api('/api/projects', { name: 'P', rutaPrincipal: path.join(dir, 'p'), proveedor: 'claude' })).data.arquitecto.id;
  const ruta = `/api/agents/${id}/borrador`;
  assert.deepEqual((await api(ruta)).data, { texto: '', actualizado: null });
  const g = await api(ruta, { texto: 'revisa el login' }, 'PUT');
  assert.equal(g.status, 200);
  assert.equal(g.data.texto, 'revisa el login');
  assert.equal((await api(ruta)).data.texto, 'revisa el login', 'otro dispositivo lo ve');
  assert.equal((await api('/api/agents/no-existe/borrador')).status, 404);
  assert.equal((await fetch(base + ruta)).status, 401, 'con el mismo acceso que el resto de la API');
  assert.equal((await api(`/api/agents/${id}/messages`, { text: 'revisa el login' })).status, 202);
  assert.equal((await api(ruta)).data.texto, '', 'enviado: el borrador desaparece');

  const chat = (await api('/api/sistema/chats', { proveedor: 'claude', titulo: 'b' })).data;
  const rs = `/api/sistema/chats/${chat.id}/borrador`;
  assert.equal((await api(rs, { texto: 'mira el disco' }, 'PUT')).data.texto, 'mira el disco');
  assert.equal((await api(rs)).data.texto, 'mira el disco');
  assert.equal((await api(`/api/sistema/chats/sis-no-existe/borrador`)).status, 404);
  assert.equal((await api(rs, { texto: '' }, 'PUT')).data.texto, '');
});

// --------------------------------------------- borradores.js en el navegador

function navegador(servidor) {
  const oyentes = {}, oyentesCampo = {};
  const peticiones = [];
  const documento = { hidden: false, addEventListener: (tipo, fn) => { oyentes[tipo] = fn; } };
  const ventana = { addEventListener: (tipo, fn) => { oyentes['w:' + tipo] = fn; } };
  const campo = { value: '', addEventListener: (tipo, fn) => { oyentesCampo[tipo] = fn; } };
  const fetch = async (ruta, op = {}) => {
    peticiones.push({ ruta, metodo: op.method || 'GET', cuerpo: op.body ? JSON.parse(op.body) : null, keepalive: !!op.keepalive });
    if ((op.method || 'GET') === 'PUT') servidor[ruta] = JSON.parse(op.body).texto;
    return { ok: true, json: async () => ({ texto: servidor[ruta] || '' }) };
  };
  const ctx = vm.createContext({ window: ventana, document: documento, fetch, setTimeout, clearTimeout, JSON });
  vm.runInContext(leer('public/borradores.js'), ctx);
  return { ctx, campo, peticiones, documento, escribir: (v) => { campo.value = v; oyentesCampo.input(); },
    enfocarCampo: () => oyentesCampo.focus(), enfocarVentana: () => oyentes['w:focus'](),
    volver: () => { documento.hidden = false; return oyentes.visibilitychange(); },
    irse: () => { documento.hidden = true; return oyentes.visibilitychange(); } };
}

test('borradores.js: carga el del chat, guarda al escribir, no pisa lo tuyo y sigue a otro dispositivo', async () => {
  const servidor = { '/b/A': 'hola' };
  const n = navegador(servidor);
  let chat = 'A', cargas = 0;
  const b = n.ctx.window.BORRADOR({ campo: n.campo, url: () => (chat ? '/b/' + chat : null), alCargar: () => cargas++ });

  await b.abrir();
  assert.equal(n.campo.value, 'hola', 'al abrir trae lo que habia');
  assert.ok(cargas > 0);

  n.escribir('hola mundo');
  assert.equal(servidor['/b/A'], 'hola', 'espera a que dejes de escribir');
  await pausa(800);
  assert.equal(servidor['/b/A'], 'hola mundo');

  // Escribir y cambiar de chat enseguida: lo del anterior se guarda igual.
  n.escribir('hola mundo!');
  chat = 'B';
  await b.abrir();
  assert.equal(servidor['/b/A'], 'hola mundo!');
  assert.equal(n.campo.value, '', 'B no tiene borrador');

  chat = 'A';
  await b.abrir();
  assert.equal(n.campo.value, 'hola mundo!');

  // Otro dispositivo lo cambia: al volver a la pestana se ve, si no lo tocaste.
  servidor['/b/A'] = 'desde el movil';
  await n.volver();
  assert.equal(n.campo.value, 'desde el movil');
  // Dos ventanas a la vista: al enfocar la ventana o pulsar en el cuadro.
  servidor['/b/A'] = 'desde la otra ventana';
  await n.enfocarVentana();
  assert.equal(n.campo.value, 'desde la otra ventana');
  servidor['/b/A'] = 'y otra vez';
  await n.enfocarCampo();
  assert.equal(n.campo.value, 'y otra vez');
  n.campo.value = 'lo mio sin guardar';
  servidor['/b/A'] = 'otra vez el movil';
  await n.volver();
  await n.enfocarCampo();
  assert.equal(n.campo.value, 'lo mio sin guardar', 'nunca pisa lo que estas escribiendo');

  // Al irse de la pagina se guarda ya, con keepalive.
  await n.irse();
  assert.equal(servidor['/b/A'], 'lo mio sin guardar');
  assert.ok(n.peticiones.at(-1).keepalive);

  // Enviado: el cuadro vacio y el borrador borrado.
  n.campo.value = '';
  b.enviado();
  await pausa(10);
  assert.equal(servidor['/b/A'], '');
});

test('borradores.js: lo escrito sin chat pasa a ser el borrador del chat que se crea', async () => {
  const servidor = {};
  const n = navegador(servidor);
  let chat = null;
  const b = n.ctx.window.BORRADOR({ campo: n.campo, url: () => (chat ? '/b/' + chat : null) });
  await b.abrir();
  n.escribir('reinicia apache');
  await pausa(800);
  assert.equal(n.peticiones.filter((p) => p.metodo === 'PUT').length, 0, 'sin chat no se guarda');
  chat = 'nuevo';
  await b.abrir();
  assert.equal(n.campo.value, 'reinicia apache', 'no se borra al crearse el chat');
  await pausa(800);
  assert.equal(servidor['/b/nuevo'], 'reinicia apache');
});

test('paginas: las dos cargan borradores.js antes de su script y va en la cache', () => {
  const idx = leer('public/index.html'), sis = leer('public/sistema.html');
  assert.ok(idx.indexOf('src="/borradores.js"') > 0 && idx.indexOf('src="/borradores.js"') < idx.indexOf('src="/app.js"'));
  assert.ok(sis.indexOf('src="/borradores.js"') > 0 && sis.indexOf('src="/borradores.js"') < sis.indexOf('src="/sistema.js"'));
  assert.match(leer('public/sw.js'), /'\/borradores\.js'/);
  const app = leer('public/app.js');
  assert.match(app, /selected = id;\n  borradorTexto\(\)\.abrir\(\);/);
  assert.match(app, /borradorTexto\(\)\.enviado\(\);\n  if \(submitted\.chief_id/);
  const sjs = leer('public/sistema.js');
  assert.match(sjs, /async function refrescar\(completo = false\) \{\n  borradorTexto\(\)\.abrir\(\);/);
  assert.match(sjs, /\$\('#texto'\)\.value = '';\n    borradorTexto\(\)\.enviado\(\);/);
});

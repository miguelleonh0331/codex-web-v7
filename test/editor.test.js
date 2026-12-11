'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const editor = require('../src/editor');
const terminal = require('../src/terminal');

function proyectoTmp() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'v4-editor-'));
  const raiz = path.join(base, 'proyecto');
  fs.mkdirSync(path.join(raiz, 'src'), { recursive: true });
  fs.writeFileSync(path.join(raiz, 'src', 'a.js'), 'const hola = 1;\n');
  fs.writeFileSync(path.join(raiz, 'leeme.md'), '# Hola\n');
  fs.writeFileSync(path.join(base, 'secreto.txt'), 'fuera');
  return { base, raiz: editor.raizDe({ ruta_principal: raiz }) };
}

test('Editor: lista, lee y no sale de la carpeta del proyecto', () => {
  const { base, raiz } = proyectoTmp();
  const l = editor.listar(raiz, '');
  assert.deepEqual(l.entradas.map((e) => e.nombre), ['src', 'leeme.md'], 'carpetas primero');
  assert.equal(editor.leer(raiz, 'src/a.js').contenido, 'const hola = 1;\n');
  for (const mala of ['../secreto.txt', 'src/../../secreto.txt', path.join(base, 'secreto.txt')]) {
    assert.throws(() => editor.leer(raiz, mala), (e) => e.http === 403 || e.http === 404, mala);
  }
  assert.throws(() => editor.guardar(raiz, '../nuevo.txt', 'x'), (e) => e.http === 403);
  assert.throws(() => editor.borrar(raiz, ''), /No se puede borrar/);
});

test('Editor: un enlace simbólico que apunta fuera no deja leer', { skip: process.platform === 'win32' }, () => {
  const { base, raiz } = proyectoTmp();
  fs.symlinkSync(path.join(base, 'secreto.txt'), path.join(raiz, 'atajo.txt'));
  assert.throws(() => editor.leer(raiz, 'atajo.txt'), (e) => e.http === 403);
  fs.symlinkSync(base, path.join(raiz, 'arriba'));
  assert.throws(() => editor.guardar(raiz, 'arriba/x.txt', 'x'), (e) => e.http === 403);
});

test('Editor: guardar detecta que el archivo cambió en el disco', () => {
  const { raiz } = proyectoTmp();
  const a = editor.leer(raiz, 'src/a.js');
  const g = editor.guardar(raiz, 'src/a.js', 'const hola = 2;\n', { mtimeEsperado: a.mtime });
  assert.equal(fs.readFileSync(path.join(raiz, 'src', 'a.js'), 'utf8'), 'const hola = 2;\n');
  // Un especialista lo cambia por detras.
  const f = path.join(raiz, 'src', 'a.js');
  fs.writeFileSync(f, 'const hola = 3;\n');
  fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  assert.throws(() => editor.guardar(raiz, 'src/a.js', 'mio', { mtimeEsperado: g.mtime }), (e) => e.http === 409);
  editor.guardar(raiz, 'src/a.js', 'mio', { mtimeEsperado: g.mtime, forzar: true });
  assert.equal(fs.readFileSync(f, 'utf8'), 'mio');
});

test('Editor: crear, renombrar, borrar, binarios y búsqueda', () => {
  const { raiz } = proyectoTmp();
  editor.crear(raiz, 'docs', { carpeta: true });
  editor.crear(raiz, 'docs/nota.txt');
  assert.throws(() => editor.crear(raiz, 'docs/nota.txt'), (e) => e.http === 409);
  editor.renombrar(raiz, 'docs/nota.txt', 'docs/nota2.txt');
  assert.ok(fs.existsSync(path.join(raiz, 'docs', 'nota2.txt')));
  editor.borrar(raiz, 'docs');
  assert.ok(!fs.existsSync(path.join(raiz, 'docs')));
  fs.writeFileSync(path.join(raiz, 'img.bin'), Buffer.from([1, 0, 2, 3]));
  assert.equal(editor.leer(raiz, 'img.bin').binario, true);
  fs.mkdirSync(path.join(raiz, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(raiz, 'node_modules', 'x', 'i.js'), 'const hola = 9;');
  const b = editor.buscar(raiz, 'HOLA');
  assert.ok(b.resultados.some((r) => r.ruta === 'src/a.js'), 'encuentra en src');
  assert.ok(!b.resultados.some((r) => r.ruta.startsWith('node_modules')), 'salta node_modules');
});

test('Terminal: tramas WebSocket ida y vuelta, y solo desde la propia página', () => {
  // Trama de cliente enmascarada con "hola".
  const datos = Buffer.from('{"t":"d","d":"ls\\r"}');
  const mask = Buffer.from([1, 2, 3, 4]);
  const cuerpo = Buffer.from(datos.map((b, i) => b ^ mask[i & 3]));
  const trama = Buffer.concat([Buffer.from([0x81, 0x80 | datos.length]), mask, cuerpo]);
  const vistos = [];
  const leer = terminal.lector((op, d) => vistos.push([op, d.toString()]));
  leer(trama.subarray(0, 5));
  leer(trama.subarray(5));
  assert.deepEqual(vistos, [[1, '{"t":"d","d":"ls\\r"}']]);
  const grande = terminal.trama(2, Buffer.alloc(70000, 7));
  assert.equal(grande[1], 127);
  assert.equal(terminal.trama(1, 'x').length, 3);

  const req = (origin, host, xfh) => ({ headers: { origin, host, ...(xfh ? { 'x-forwarded-host': xfh } : {}) } });
  assert.equal(terminal.origenValido(req('http://127.0.0.1:3213', '127.0.0.1:3213')), true);
  assert.equal(terminal.origenValido(req('https://zynervox.ts.net:8446', '127.0.0.1:3213', 'zynervox.ts.net:8446')), true);
  assert.equal(terminal.origenValido(req('https://zynervox.ts.net:8446', 'zynervox.ts.net')), true, 'proxy que quita el puerto');
  assert.equal(terminal.origenValido(req('https://malo.example', '127.0.0.1:3213')), false, 'otra web');
  assert.equal(terminal.origenValido(req(undefined, '127.0.0.1:3213')), false, 'sin Origin');
});

test('Terminal: el puente abre un shell real en la carpeta y responde', { skip: process.platform === 'win32' }, async () => {
  const { raiz } = proyectoTmp();
  const p = spawn('python3', [path.join(__dirname, '..', 'src', 'pty-puente.py'), raiz, '100', '30'], {
    env: { ...process.env, SHELL: '/bin/bash' }, stdio: ['pipe', 'pipe', 'pipe', 'pipe']
  });
  let salida = '';
  p.stdout.on('data', (d) => { salida += d; });
  const hasta = (re, ms = 8000) => new Promise((ok, mal) => {
    const t0 = Date.now();
    const mira = () => (re.test(salida) ? ok() : Date.now() - t0 > ms ? mal(new Error(`no llego ${re}: ${salida.slice(-300)}`)) : setTimeout(mira, 50));
    mira();
  });
  p.stdin.write('echo "res=$((6*7))"; pwd; stty size\n');
  await hasta(/res=42/);
  await hasta(new RegExp(path.basename(raiz)));
  await hasta(/30 100/);
  p.stdio[3].write('{"cols":120,"rows":40}\n');
  await new Promise((r) => setTimeout(r, 200));
  p.stdin.write('stty size\n');
  await hasta(/40 120/);
  const fin = new Promise((r) => p.on('exit', r));
  p.stdin.end();
  await fin;
});

test('Terminal: la clave del saludo WebSocket es la del RFC 6455', () => {
  // Ejemplo del propio RFC: clave "dGhlIHNhbXBsZSBub25jZQ==" -> "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=".
  assert.equal(terminal.claveAceptar('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

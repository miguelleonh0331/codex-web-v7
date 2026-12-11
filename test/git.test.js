'use strict';
// Fase 0 de docs/PLAN_PRODUCTIVIDAD.md: historial git por proyecto.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const g = require('../src/git');

const tmp = (n = 'git-') => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), n)));
const sh = (dir, ...args) => execFileSync('git', ['-c', `safe.directory=${dir}`, '-C', dir, ...args], { encoding: 'utf8' }).trim();

test('Historial: una carpeta sin git se activa con rama main, .gitignore y un commit de la app', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hola</h1>');
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'pesado.js'), 'x');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRETO=1');

  assert.deepEqual(await g.estado(dir), { repo: false });
  const r = await g.iniciar(dir);
  assert.equal(r.creado, true);
  assert.equal(r.estado.repo, true);
  assert.equal(r.estado.rama, 'main');
  assert.equal(r.estado.cambios, 0);
  assert.equal(r.estado.propio, true);
  assert.equal(sh(dir, 'log', '-1', '--format=%an <%ae>'), 'codex-web-v7 <app@codex-web-v7.local>');
  const guardados = sh(dir, 'ls-files').split('\n');
  assert.deepEqual(guardados.sort(), ['.gitignore', 'index.html']);   // ni .env ni node_modules
});

test('Historial: un repositorio que ya existía no se toca (rama, índice, commits)', async () => {
  const dir = tmp();
  sh(dir, 'init', '-q');
  sh(dir, 'symbolic-ref', 'HEAD', 'refs/heads/trabajo');
  fs.writeFileSync(path.join(dir, 'a.txt'), '1');
  sh(dir, 'add', 'a.txt');
  execFileSync('git', ['-c', `safe.directory=${dir}`, '-C', dir, '-c', 'user.name=Yo', '-c', 'user.email=yo@x', 'commit', '-q', '-m', 'mío'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(dir, 'b.txt'), 'en el índice');
  sh(dir, 'add', 'b.txt');
  const antes = { head: sh(dir, 'rev-parse', 'HEAD'), indice: sh(dir, 'diff', '--cached', '--name-only'), rama: sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD') };

  const r = await g.iniciar(dir);
  assert.equal(r.creado, false);
  assert.match(r.motivo, /ya era un repositorio/);
  assert.equal(r.estado.propio, false);
  assert.equal(r.estado.rama, 'trabajo');
  assert.deepEqual({ head: sh(dir, 'rev-parse', 'HEAD'), indice: sh(dir, 'diff', '--cached', '--name-only'), rama: sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD') }, antes);
  assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false, 'no se añade .gitignore a un repo ajeno');
});

test('Historial: dentro de otro repositorio no se crea uno anidado', async () => {
  const padre = tmp();
  sh(padre, 'init', '-q');
  const hijo = path.join(padre, 'proyecto');
  fs.mkdirSync(hijo);
  const e = await g.estado(hijo);
  assert.equal(e.repo, false);
  assert.ok(e.dentroDe);
  const r = await g.iniciar(hijo);
  assert.equal(r.creado, false);
  assert.equal(fs.existsSync(path.join(hijo, '.git')), false);
});

test('Historial: rutas con espacios, comillas y $ funcionan sin inyectar nada', async () => {
  const base = tmp();
  // Windows no admite " en un nombre de carpeta; Linux (zynervox) si.
  const comilla = process.platform === 'win32' ? "'" : '"';
  const dir = path.join(base, `mi proyecto ${comilla}raro${comilla} $(echo pwned) ; ls`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'x.txt'), 'x');
  const r = await g.iniciar(dir);
  assert.equal(r.creado, true);
  assert.equal(fs.existsSync(path.join(base, 'pwned')), false);
  assert.equal(r.estado.cambios, 0);
});

test('Historial: rutas inválidas se rechazan y lo grande pide confirmación', async () => {
  await assert.rejects(g.estado('relativa/no'), /absoluta/);
  await assert.rejects(g.iniciar(path.join(tmp(), 'no-existe')), /no existe/);
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'grande.bin'), Buffer.alloc(4096));
  const r = await g.iniciar(dir, { limite: 1024 });
  assert.equal(r.creado, false);
  assert.equal(r.grande, true);
  assert.equal(fs.existsSync(path.join(dir, '.git')), false, 'sin confirmar no se crea nada');
  const r2 = await g.iniciar(dir, { limite: 1024, forzar: true });
  assert.equal(r2.creado, true);
});

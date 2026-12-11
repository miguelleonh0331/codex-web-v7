'use strict';
/** Pestaña «Avance»: seguimiento de comandos largos, % real o estimado, atascos. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const avance = require('../src/avance');
const medir = require('../src/medir-procesos');

test('Clasifica comandos y saca una firma estable', () => {
  const casos = {
    'cd /srv/app && npm ci': 'instalacion',
    'pip install -r requirements.txt': 'instalacion',
    'cargo build --release': 'compilacion',
    'npm run build 2>&1 | tail': 'compilacion',
    'docker build -t x .': 'compilacion',
    'node --test test/*.test.js': 'pruebas',
    'curl -L -o modelo.bin https://ejemplo.test/modelo.bin?x=1': 'descarga',
    'git clone https://github.com/a/b': 'descarga',
    'rsync -a origen/ destino/': 'copia',
    'tar czf copia.tgz carpeta': 'copia',
    'ls -la; cat README.md': 'otro',
    'git add archivo.txt': 'otro',
    'npm start': 'otro'
  };
  for (const [orden, tipo] of Object.entries(casos)) assert.equal(avance.tipoDe(orden), tipo, orden);
  assert.equal(avance.firmaDe('cd /srv && sudo timeout 600 npm run build'), 'compilacion:npm run');
  assert.equal(avance.firmaDe('curl -L -o x https://ejemplo.test/a.bin?t=9'), 'descarga:curl x https://ejemplo.test/a.bin');
});

test('Sigue comandos de Claude y Codex, aprende lo que tardan y estima', () => {
  avance._reiniciar();
  const ag = 'ag-1';
  let t = 1_000_000;
  avance.empezarTurno(ag, 'turno-1', 'proj-1');
  // Claude: tool_use ... tool_result
  avance.anotar(ag, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm run build' } }] } }, t);
  let v = avance.vista([{ id: ag, name: 'Front' }], null, t + 5000);
  assert.equal(v.comandos.length, 1);
  assert.equal(v.comandos[0].tipo, 'compilacion');
  assert.equal(v.comandos[0].pct, undefined, 'primera vez: sin % ');
  avance.anotar(ag, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }, t + 60000);
  v = avance.vista([{ id: ag, name: 'Front' }], null, t + 60000);
  assert.equal(v.comandos.length, 0);
  assert.equal(v.recientes[0].ms, 60000);
  assert.equal(v.recientes[0].ok, true);

  // Segunda vez: ya sabe que suele tardar 60 s.
  t += 100000;
  avance.anotar(ag, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'npm run build' } }] } }, t);
  v = avance.vista([{ id: ag, name: 'Front' }], null, t + 30000);
  assert.equal(v.comandos[0].habitual, 60000);
  assert.equal(v.comandos[0].pct, 50);
  assert.equal(v.comandos[0].pctTipo, 'estimado');
  assert.equal(v.comandos[0].faltan, 30000);
  assert.equal(v.comandos[0].estado, 'avanzando');
  v = avance.vista([{ id: ag, name: 'Front' }], null, t + 100000);
  assert.equal(v.comandos[0].pct, 95, 'la estimacion nunca llega sola al 100');
  assert.equal(v.comandos[0].estado, 'lento');

  // Fin de turno: lo abierto se cierra como cortado y no se aprende.
  avance.anotar(ag, { type: 'result', is_error: true }, t + 110000);
  v = avance.vista([{ id: ag, name: 'Front' }], null, t + 110000);
  assert.equal(v.comandos.length, 0);
  assert.equal(v.recientes[0].cortado, true);

  // Codex: item.started / item.completed con exit_code.
  avance.anotar(ag, { type: 'item.started', item: { id: 'it1', type: 'command_execution', command: 'curl -O https://ejemplo.test/x.zip' } }, t + 200000);
  avance.anotar(ag, { type: 'item.completed', item: { id: 'it1', type: 'command_execution', command: 'curl -O https://ejemplo.test/x.zip', exit_code: 6 } }, t + 210000);
  v = avance.vista([{ id: ag, name: 'Front' }], null, t + 210000);
  assert.equal(v.recientes[0].tipo, 'descarga');
  assert.equal(v.recientes[0].ok, false);
});

test('Con medicion: % real por archivo, actividad y atasco', () => {
  const c = { inicio: 0, previa: null, activo: 0 };
  const base = { procesos: 2, ticks: 100, io: { lee: 0, escribe: 0 }, rss: 50e6, escritura: null, nombres: ['cp'],
    lectura: { nombre: 'disco.img', pos: 250e6, tam: 1000e6 } };
  let r = avance.evaluar(c, base, null, 10000);
  assert.equal(r.pct, 25);
  assert.equal(r.pctTipo, 'real');
  assert.equal(r.faltan, 30000);
  r = avance.evaluar(c, { ...base, ticks: 300, io: { lee: 50e6, escribe: 50e6 }, lectura: { ...base.lectura, pos: 500e6 } }, null, 12000);
  assert.equal(r.cpu, 100);
  assert.equal(r.io, 50e6);
  assert.equal(r.estado, 'avanzando');
  // Nada se mueve durante mas del umbral: parece atascado.
  const quieto = { ...base, ticks: 300, io: { lee: 50e6, escribe: 50e6 }, lectura: { ...base.lectura, pos: 500e6 } };
  avance.evaluar(c, quieto, null, 60000);
  r = avance.evaluar(c, quieto, null, 12000 + avance.ATASCO_MS + 1000);
  assert.equal(r.estado, 'atascado');
  assert.ok(r.sinActividad >= avance.ATASCO_MS);
});

test('Mide de verdad un proceso que lee un archivo (solo Linux)', { skip: !medir.disponible() }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avance-'));
  const archivo = path.join(dir, 'grande.bin');
  fs.writeFileSync(archivo, Buffer.alloc(5 * 1024 * 1024, 1));
  const desde = Date.now();
  const hijo = spawn(process.execPath, ['-e',
    `const fs=require('fs');const fd=fs.openSync(${JSON.stringify(archivo)},'r');fs.readSync(fd,Buffer.alloc(2*1024*1024),0,2*1024*1024,null);setTimeout(()=>{},5000);`]);
  t.after(() => { hijo.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((r) => setTimeout(r, 700));
  const m = medir.muestra(process.pid, desde);
  assert.ok(m.procesos >= 1);
  assert.ok(m.lectura, 've el archivo abierto');
  assert.equal(m.lectura.nombre, 'grande.bin');
  assert.equal(m.lectura.tam, 5 * 1024 * 1024);
  assert.equal(m.lectura.pos, 2 * 1024 * 1024);
  // Un proceso nacido ANTES del comando no cuenta como parte de el.
  assert.equal(medir.muestra(process.pid, Date.now() + 60000).procesos, 0);
});

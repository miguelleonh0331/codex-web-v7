'use strict';
// La consola de Windows es real (ConPTY): se puede corregir lo escrito, cortar
// con Ctrl+C y abrir programas que piden una consola. Solo corre en Windows.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http'), net = require('node:net'), os = require('node:os');
const terminal = require('../src/terminal');
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

/** Trama de cliente con la mascara a cero, que es valida y no cambia los datos. */
function trama(objeto) {
  const d = Buffer.from(JSON.stringify(objeto));
  return Buffer.concat([Buffer.from([0x81, 0x80 | d.length, 0, 0, 0, 0]), d]);
}

test('Windows: consola real con borrar, Ctrl+C, tamaño y cierre', { skip: process.platform !== 'win32', timeout: 60000 }, async (t) => {
  const servidor = http.createServer();
  servidor.on('upgrade', (req, s) => terminal.upgrade(req, s, { carpetaDe: () => os.homedir() }));
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  const { port } = servidor.address(), host = `127.0.0.1:${port}`;
  const s = net.connect(port, '127.0.0.1');
  t.after(() => { terminal.cerrarTodos(); s.destroy(); servidor.close(); });
  s.on('error', () => { /* se corta a proposito */ });

  let salida = '', cabecera = Buffer.alloc(0), listo = false;
  const leer = terminal.lector((op, d) => { if (op === 2) salida += d; });
  s.on('data', (d) => {
    if (listo) { leer(d); return; }
    cabecera = Buffer.concat([cabecera, d]);
    const i = cabecera.indexOf('\r\n\r\n');
    if (i >= 0) { listo = true; leer(cabecera.subarray(i + 4)); }
  });
  s.write(`GET /api/terminal?cols=100&rows=30 HTTP/1.1\r\nHost: ${host}\r\nOrigin: http://${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);

  // Lo que muestra la pantalla, sin las secuencias de color y cursor.
  const texto = () => salida.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?>=]*[a-zA-Z]/g, '');
  const hasta = async (patron, que) => {
    for (let i = 0; i < 150; i += 1) { if (patron.test(texto())) return; await pausa(100); }
    assert.fail(`${que}: ${JSON.stringify(texto().slice(-400))}`);
  };
  const teclas = (d) => s.write(trama({ t: 'd', d }));

  await hasta(/>/, 'no salio el prompt');
  teclas('set /a 40+3'); teclas('\x7f'); teclas('2\r');
  await hasta(/42/, 'borrar una letra no la quito del comando');

  salida = '';
  teclas('ping -n 60 127.0.0.1\r');
  await hasta(/127\.0\.0\.1[^]*127\.0\.0\.1[^]*127\.0\.0\.1/, 'ping no arranco');
  await pausa(500);
  teclas('\x03');
  await hasta(/\^C/, 'Ctrl+C no corto el programa');

  s.write(trama({ t: 'r', cols: 77, rows: 20 }));
  await pausa(300);
  salida = '';
  teclas('mode con\r');
  await hasta(/\b77\b/, 'no cambio de tamaño');

  assert.equal(terminal.abiertos.size, 1);
  const { proc } = [...terminal.abiertos][0].t;
  s.destroy();
  for (let i = 0; i < 80 && proc.exitCode === null && proc.signalCode === null; i += 1) await pausa(100);
  assert.equal(terminal.abiertos.size, 0, 'la consola se libera al cortarse la conexion');
  assert.ok(proc.exitCode !== null || proc.signalCode !== null, 'el puente termina');
});

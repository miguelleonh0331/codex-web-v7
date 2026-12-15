'use strict';
// El terminal (editor y CLI) es un shell: exige el mismo token que la API.
// Antes solo comprobaba Origin, que un cliente que no sea navegador falsea.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { spawn } = require('node:child_process');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('HTTP: /api/terminal rechaza sin token aunque el Origin sea el propio', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-auth-'));
  const sock = net.createServer(); await new Promise((r) => sock.listen(0, '127.0.0.1', r)); const port = sock.address().port; await new Promise((r) => sock.close(r));
  const app = path.resolve(__dirname, '..'), config = path.join(dir, 'config.json'); let log = '';
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: '/no-provider', requireAuth: true, authToken: 'tk', bridgeToken: 'tb', rtkBin: null }));
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (x) => (log += x)); child.stderr.on('data', (x) => (log += x));
  t.after(async () => { if (child.exitCode === null) { const fin = new Promise((r) => child.once('close', r)); child.kill('SIGTERM'); await fin; } fs.rmSync(dir, { recursive: true, force: true }); });
  let listo = false; for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) { listo = true; break; } } catch {} await pause(50); } assert.ok(listo, log);

  const intento = (cabeceras = {}, q = '') => new Promise((ok) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/terminal?cols=80&rows=24' + q, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      Origin: `http://127.0.0.1:${port}`, Host: `127.0.0.1:${port}`, ...cabeceras } });
    req.on('upgrade', (res, s) => { s.destroy(); ok(res.statusCode); });
    req.on('response', (res) => { res.resume(); ok(res.statusCode); });
    req.on('error', () => ok('error'));
    req.end();
  });
  assert.equal(await intento(), 401, 'sin token');
  assert.equal(await intento({ Cookie: 'v4token=malo' }), 401, 'token falso');
  assert.equal(await intento({ 'x-v4-token': 'tk', Origin: 'https://otra-web.example' }), 403, 'con token pero desde otra web');
  assert.equal(await intento({ Cookie: 'v4token=tk' }), 101, 'cookie con el token, como manda el navegador');
});

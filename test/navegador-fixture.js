'use strict';
const http = require('node:http');
const crypto = require('node:crypto');

function crearFixture() {
  const server = http.createServer((req, res) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store');
    const login = (req.headers.cookie || '').includes('sesion_fixture=ok');
    if (req.url === '/login' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const values = new URLSearchParams(body);
        if (values.get('usuario') !== 'demo' || values.get('clave') !== 'prueba') { res.writeHead(401); res.end('Login incorrecto'); return; }
        res.writeHead(303, { 'Set-Cookie': 'sesion_fixture=ok; HttpOnly; SameSite=Lax; Path=/', Location: '/' });
        res.end();
      });
      return;
    }
    if (req.url === '/api/motor') {
      res.writeHead(login ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ estado: login ? 'motor de prueba listo' : 'sin sesión' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Aplicación de prueba</title>
      <style>body{font:20px sans-serif;padding:35px;background:#eef5ff}input,button{display:block;font:20px sans-serif;margin:12px 0;padding:12px;width:280px}</style>
      ${login ? `<h1>Sesión iniciada</h1><p id="motor">Conectando backend…</p><p id="socket">Conectando WebSocket…</p>
        <button id="probar" onclick="document.getElementById('resultado').textContent='Acción recibida'">Probar interacción</button><p id="resultado"></p>
        <button onclick="confirm('¿Continuar prueba?') && (document.getElementById('resultado').textContent='Confirmado')">Confirmar</button>
        <script>fetch('/api/motor').then(r=>r.json()).then(d=>document.getElementById('motor').textContent=d.estado);
        const ws=new WebSocket('ws://'+location.host+'/socket');ws.onmessage=e=>document.getElementById('socket').textContent=e.data;</script>`
      : `<h1>Login de prueba</h1><form action="/login" method="post"><label>Usuario<input name="usuario" autocomplete="off"></label><label>Clave<input name="clave" type="password" autocomplete="off"></label><button>Entrar</button></form>`}`);
  });
  server.on('upgrade', (req, socket) => {
    const key = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    const message = Buffer.from('WebSocket conectado');
    socket.write(Buffer.concat([Buffer.from([0x81, message.length]), message]));
    socket.on('error', () => {});
    socket.on('data', data => { if ((data[0] & 0x0f) === 8) { socket.end(Buffer.from([0x88, 0x00])); } });
  });
  return server;
}

if (require.main === module) crearFixture().listen(Number(process.argv[2] || 8766), '127.0.0.1', () => console.log('Fixture lista'));
module.exports = { crearFixture };

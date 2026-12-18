'use strict';
/**
 * Terminal interactivo del modo editor, por WebSocket (/api/terminal).
 *
 * Es LIBRE por decision del usuario: un shell con los permisos del servicio,
 * que arranca en la carpeta del proyecto pero no esta encerrado en ella. Por
 * eso, ademas de vivir solo en la red privada, se exige que la peticion venga
 * de la propia pagina (cabecera Origin = Host): sin esa comprobacion cualquier
 * web que el usuario visite podria abrir un WebSocket hacia aqui y teclear.
 *
 * En Linux la pseudo-terminal la abre pty-puente.py (sin modulos nativos);
 * en Windows (solo desarrollo) se usa cmd.exe con tuberias y eco local.
 *
 * Protocolo: el navegador manda texto JSON {t:'d', d:'teclas'} o
 * {t:'r', cols, rows}; el servidor manda la salida en tramas binarias y,
 * al terminar el shell, {t:'fin', codigo} en texto.
 */
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');

const MAX_TERMINALES = 6;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const abiertos = new Set();

// ------------------------------------------------------------ WebSocket

const claveAceptar = (k) => crypto.createHash('sha1').update(k + GUID).digest('base64');

function trama(opcode, payload) {
  const datos = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const n = datos.length;
  let cab;
  if (n < 126) { cab = Buffer.alloc(2); cab[1] = n; }
  else if (n < 65536) { cab = Buffer.alloc(4); cab[1] = 126; cab.writeUInt16BE(n, 2); }
  else { cab = Buffer.alloc(10); cab[1] = 127; cab.writeBigUInt64BE(BigInt(n), 2); }
  cab[0] = 0x80 | opcode;
  return Buffer.concat([cab, datos]);
}

/** Lector de tramas del cliente (siempre enmascaradas). Llama a alMensaje(opcode, buffer). */
function lector(alMensaje) {
  let buf = Buffer.alloc(0);
  let partes = [];
  let opInicial = 0;
  return (trozo) => {
    buf = Buffer.concat([buf, trozo]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const op = buf[0] & 0x0f;
      const conMascara = (buf[1] & 0x80) !== 0;
      let n = buf[1] & 0x7f;
      let p = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); p = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); p = 10; }
      if (n > 8 * 1024 * 1024) throw new Error('trama demasiado grande');
      const m = conMascara ? 4 : 0;
      if (buf.length < p + m + n) return;
      const datos = Buffer.from(buf.subarray(p + m, p + m + n));
      if (conMascara) {
        const mask = buf.subarray(p, p + 4);
        for (let i = 0; i < datos.length; i += 1) datos[i] ^= mask[i & 3];
      }
      buf = buf.subarray(p + m + n);
      if (op >= 8) { alMensaje(op, datos); continue; }          // control: nunca fragmentado
      if (op !== 0) { opInicial = op; partes = []; }
      partes.push(datos);
      if (fin) { alMensaje(opInicial, Buffer.concat(partes)); partes = []; }
    }
  };
}

/** La pagina que abre el terminal tiene que ser esta misma aplicacion. */
function origenValido(req) {
  const origen = req.headers.origin;
  if (!origen) return false;
  let host;
  try { host = new URL(origen).host.toLowerCase(); } catch { return false; }
  const propios = [req.headers.host, req.headers['x-forwarded-host']]
    .filter(Boolean).flatMap((h) => String(h).split(',')).map((h) => h.trim().toLowerCase());
  // Tras un proxy https (tailscale serve) el Host puede llegar sin el puerto.
  return propios.some((h) => h === host || h === host.replace(/:\d+$/, '') || h.replace(/:\d+$/, '') === host.replace(/:\d+$/, ''));
}

// ------------------------------------------------------------ procesos

function lanzar(carpeta, cols, rows) {
  if (process.platform === 'win32') {
    // PYTHONUNBUFFERED: con tuberias Python guarda su salida en un buffer y los
    // mensajes de input() no se verian hasta el siguiente salto de linea.
    const p = spawn(process.env.ComSpec || 'cmd.exe', ['/Q'], {
      cwd: carpeta, windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: '1' }
    });
    return { proc: p, salida: p.stdout, errores: p.stderr, sinPty: true, redimensionar() {} };
  }
  const p = spawn('python3', [path.join(__dirname, 'pty-puente.py'), carpeta, String(cols), String(rows)], {
    cwd: carpeta,
    env: { ...process.env, HOME: process.env.HOME || os.homedir() },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe']
  });
  return {
    proc: p,
    salida: p.stdout,
    errores: p.stderr,
    sinPty: false,
    redimensionar(c, r) { try { p.stdio[3].write(`${JSON.stringify({ cols: c, rows: r })}\n`); } catch { /* cerrado */ } }
  };
}

/**
 * Atiende un 'upgrade' de http. Devuelve false si no es para el terminal
 * (para que otro lo atienda o se cierre).
 */
function upgrade(req, socket, { carpetaDe }) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/api/terminal') return false;
  const rechazar = (codigo, texto) => {
    socket.end(`HTTP/1.1 ${codigo} ${texto}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    return true;
  };
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key']) return rechazar(400, 'Bad Request');
  if (!origenValido(req)) {
    console.warn(`[terminal] rechazado por origen: origin=${req.headers.origin || '-'} host=${req.headers.host || '-'} xfh=${req.headers['x-forwarded-host'] || '-'}`);
    return rechazar(403, 'Forbidden');
  }
  if (abiertos.size >= MAX_TERMINALES) return rechazar(429, 'Too Many Requests');

  let carpeta = null;
  try { carpeta = carpetaDe(url.searchParams.get('projectId')); } catch { carpeta = null; }
  if (!carpeta || !fs.existsSync(carpeta)) carpeta = os.homedir();
  const cols = Math.max(20, Math.min(500, Number(url.searchParams.get('cols')) || 100));
  const rows = Math.max(5, Math.min(200, Number(url.searchParams.get('rows')) || 30));

  const acepta = claveAceptar(req.headers['sec-websocket-key']);
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acepta}\r\n\r\n`);
  socket.setNoDelay(true);

  let t;
  try { t = lanzar(carpeta, cols, rows); } catch (e) {
    socket.end(trama(1, JSON.stringify({ t: 'fin', error: e.message })));
    return true;
  }
  const sesion = { t, socket };
  abiertos.add(sesion);
  let cerrado = false;
  let latido = null;

  const enviar = (op, datos) => { if (!cerrado && socket.writable) return socket.write(trama(op, datos)); return true; };
  const alSalir = (d) => {
    if (!enviar(2, d)) { t.salida.pause(); socket.once('drain', () => t.salida.resume()); }
  };
  enviar(1, JSON.stringify({ t: 'hola', carpeta, sinPty: t.sinPty }));
  t.salida.on('data', alSalir);
  t.errores.on('data', (d) => {
    if (t.sinPty) alSalir(d);
    else console.warn('[terminal]', String(d).trim().slice(0, 300));
  });

  const cerrar = () => {
    if (cerrado) return;
    cerrado = true;
    abiertos.delete(sesion);
    clearInterval(latido);
    try { t.proc.stdin.end(); } catch { /* ya cerrado */ }
    // pty-puente cuelga el shell al cerrarse su entrada; si no, a la fuerza.
    setTimeout(() => { try { t.proc.kill('SIGKILL'); } catch { /* ya salio */ } }, 3000).unref();
    try { socket.end(trama(8, Buffer.alloc(0))); } catch { /* da igual */ }
    setTimeout(() => socket.destroy(), 1000).unref();
  };
  t.proc.on('exit', (codigo) => {
    enviar(1, JSON.stringify({ t: 'fin', codigo }));
    cerrar();
  });
  t.proc.on('error', (e) => {
    enviar(1, JSON.stringify({ t: 'fin', error: e.message }));
    cerrar();
  });

  const leer = lector((op, datos) => {
    if (op === 8) return cerrar();
    if (op === 9) return enviar(10, datos);
    if (op !== 1) return;
    let o;
    try { o = JSON.parse(datos.toString('utf8')); } catch { return; }
    if (o.t === 'd' && typeof o.d === 'string') {
      let teclas = o.d;
      if (t.sinPty) {
        // Sin pty nadie hace eco ni traduce el Enter: lo hacemos aqui.
        enviar(2, Buffer.from(teclas.replace(/\r/g, '\r\n').replace(/\x7f/g, '\b \b')));
        teclas = teclas.replace(/\r/g, '\r\n');
      }
      try { t.proc.stdin.write(teclas); } catch { /* cerrado */ }
    } else if (o.t === 'r') {
      t.redimensionar(Math.max(20, Math.min(500, o.cols | 0)), Math.max(5, Math.min(200, o.rows | 0)));
    }
  });
  socket.on('data', (d) => { try { leer(d); } catch { cerrar(); } });
  socket.on('close', cerrar);
  socket.on('error', cerrar);
  // Un proxy puede cortar conexiones mudas: un ping cada 25 s las mantiene.
  latido = setInterval(() => enviar(9, Buffer.alloc(0)), 25000);
  latido.unref();
  return true;
}

// ------------------------------------------- ventana de consola (Windows)

const MAX_COMANDO = 20000;

/**
 * Windows no da una consola real al terminal de la app (cmd.exe con tuberias),
 * asi que un programa que pide una contrasena con getpass o que dibuja la
 * pantalla no funciona dentro. Para esos casos se abre una ventana de consola
 * normal del propio Windows con el comando ya escrito, en la carpeta indicada.
 * El comando va en un .cmd temporal: asi no hay que escapar comillas en la
 * linea de arranque. Solo disponible si el servidor corre en Windows.
 *
 * `lanzar` se puede sustituir (las pruebas no abren ventanas de verdad).
 */
function abrirVentana(comando, carpeta, { lanzar: lanzador = null, plataforma = process.platform } = {}) {
  const fallo = (codigo, texto) => Object.assign(new Error(texto), { codigo });
  if (plataforma !== 'win32') throw fallo(501, 'la ventana de consola solo existe cuando el servidor corre en Windows');
  const texto = String(comando == null ? '' : comando).replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
  if (!texto) throw fallo(400, 'no hay ningun comando que ejecutar');
  if (texto.length > MAX_COMANDO) throw fallo(413, 'el comando es demasiado largo');
  let dir = carpeta && fs.existsSync(carpeta) ? carpeta : os.homedir();
  if (/["\r\n]/.test(dir)) dir = os.homedir();

  const base = path.join(os.tmpdir(), 'codex-web-consola');
  fs.mkdirSync(base, { recursive: true });
  const ayer = Date.now() - 86400000;
  for (const f of fs.readdirSync(base)) {
    try { const ruta = path.join(base, f); if (fs.statSync(ruta).mtimeMs < ayer) fs.unlinkSync(ruta); } catch { /* otro proceso lo uso */ }
  }
  const archivo = path.join(base, `consola-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.cmd`);
  const cuerpo = ['@echo off', '@chcp 65001>nul', `cd /d "${dir}"`, 'title codex-web', ...texto.split('\n')].join('\r\n') + '\r\n';
  fs.writeFileSync(archivo, cuerpo, 'utf8');

  const linea = `start "codex-web" /D "${dir}" cmd /d /k "${archivo}"`;
  if (lanzador) lanzador({ archivo, linea, carpeta: dir });
  else {
    const p = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', linea], {
      windowsVerbatimArguments: true, detached: true, stdio: 'ignore', windowsHide: true
    });
    p.on('error', () => { /* sin cmd no hay nada que hacer */ });
    p.unref();
  }
  return { archivo, carpeta: dir };
}

function cerrarTodos() {
  for (const s of [...abiertos]) {
    try { s.t.proc.kill('SIGHUP'); } catch { /* ya salio */ }
    try { s.socket.destroy(); } catch { /* da igual */ }
  }
  abiertos.clear();
}

module.exports = { upgrade, origenValido, trama, lector, claveAceptar, cerrarTodos, abiertos, abrirVentana };

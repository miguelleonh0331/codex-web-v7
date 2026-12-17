'use strict';
/**
 * Navegador del chat de sistema: un Chrome (o Edge) propio, con un perfil
 * persistente solo suyo (datos/navegador/perfil). El usuario inicia sesion
 * una vez en cada sitio y las cookies quedan; el agente lo maneja por el
 * protocolo de depuracion de Chrome (CDP) a traves de src/bridge/mcp-navegador.js.
 *
 * - Es una ventana normal en el escritorio: el usuario la ve y la usa a la vez.
 * - Es un Chrome aparte del personal (otra carpeta de perfil): pueden estar
 *   abiertos los dos.
 * - El puerto de depuracion es aleatorio (--remote-debugging-port=0) y solo
 *   escucha en 127.0.0.1; Chrome lo deja escrito en <perfil>/DevToolsActivePort.
 * - Sin dependencias: WebSocket y fetch son los de Node 22.
 *
 * Lo usan el servidor (boton «Navegador» de Sistema) y el proceso MCP de cada
 * turno; los dos llegan al mismo Chrome porque comparten carpeta de perfil.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ejecutable de Chrome o Edge: config.navegadorBin o el primero instalado. */
function rutaNavegador(cfg = {}) {
  if (cfg.navegadorBin) return fs.existsSync(cfg.navegadorBin) ? cfg.navegadorBin : null;
  const e = process.env;
  const candidatos = process.platform === 'win32' ? [
    `${e.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
    `${e['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${e.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    `${e['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${e.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`
  ] : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidatos.find((c) => c && !c.startsWith('undefined') && fs.existsSync(c)) || null;
}

function dirPerfil(cfg = {}) {
  return cfg.navegadorPerfil || path.join(cfg.dataDir || '.', 'navegador', 'perfil');
}

/**
 * Hay navegador si hay Chrome/Edge y no se ha desactivado (config.navegador
 * false). En Windows va solo; en un servidor sin pantalla hay que pedirlo
 * expresamente (config.navegador true).
 */
function disponible(cfg = {}) {
  if (cfg.navegador === false) return false;
  if (process.platform !== 'win32' && cfg.navegador !== true) return false;
  return !!rutaNavegador(cfg);
}

async function getJson(url, ms = 2000, metodo = 'GET') {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { method: metodo, signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status} en ${url}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

/** Puerto de depuracion del Chrome de este perfil, si esta abierto y responde. */
async function puerto(perfil) {
  let p;
  try { p = Number(fs.readFileSync(path.join(perfil, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]); } catch { return null; }
  if (!p) return null;
  try { await getJson(`http://127.0.0.1:${p}/json/version`, 1500); return p; } catch { return null; }
}

/**
 * ¿Hay un Chrome abierto con este perfil? Mientras corre, Chrome tiene
 * bloqueado <perfil>/lockfile (Windows) o mantiene SingletonLock (Linux).
 */
function perfilEnUso(perfil) {
  if (process.platform !== 'win32') {
    try { fs.lstatSync(path.join(perfil, 'SingletonLock')); return true; } catch { return false; }
  }
  try { fs.unlinkSync(path.join(perfil, 'lockfile')); return false; } catch (e) { return e.code === 'EBUSY' || e.code === 'EPERM'; }
}

const MSG_SESION = 'El navegador esta abierto en modo «iniciar sesion» (sin control). Cuando el usuario termine de iniciar sesion y cierre esa ventana, vuelve a intentarlo.';

/** Abre el Chrome del perfil si no lo esta y devuelve su puerto. */
async function asegurar({ bin, perfil, url, extra = (process.env.V4_NAVEGADOR_ARGS || '').split(' ').filter(Boolean) } = {}) {
  const ya = await puerto(perfil);
  if (ya) return ya;
  if (!bin || !fs.existsSync(bin)) throw new Error('No se encontro Chrome ni Edge en este equipo.');
  // Abierto sin puerto = el modo «iniciar sesion»: otro arranque solo le
  // pasaria la orden a ese Chrome y nunca daria control.
  // Recien cerrada esa ventana, Chrome tarda unos segundos en soltar el perfil.
  for (let i = 0; i < 24 && perfilEnUso(perfil); i++) await pausa(250);
  if (perfilEnUso(perfil)) throw Object.assign(new Error(MSG_SESION), { http: 409 });
  fs.mkdirSync(perfil, { recursive: true });
  try { fs.unlinkSync(path.join(perfil, 'DevToolsActivePort')); } catch { /* no estaba */ }
  const hijo = spawn(bin, [
    `--user-data-dir=${perfil}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check',
    // Solo para pruebas (V4_NAVEGADOR_ARGS, p. ej. --headless=new): sin ventana.
    ...extra,
    ...(url ? [url] : [])
  ], { detached: true, stdio: 'ignore' });
  hijo.on('error', () => {});
  hijo.unref();
  for (let i = 0; i < 60; i++) {
    await pausa(250);
    const p = await puerto(perfil);
    if (p) return p;
  }
  throw new Error('Chrome no abrio su puerto de depuracion en 15 s.');
}

/** Sesion CDP sobre un WebSocket: send(metodo, params) -> result. */
async function conectar(wsUrl, msPorOrden = 30000) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, mal) => {
    ws.onopen = ok;
    ws.onerror = () => mal(new Error('no se pudo conectar con el navegador'));
  });
  let n = 0;
  const pend = new Map();
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    const p = m.id && pend.get(m.id);
    if (!p) return;
    pend.delete(m.id); clearTimeout(p.t);
    if (m.error) p.mal(new Error(m.error.message || 'error del navegador'));
    else p.ok(m.result || {});
  };
  ws.onclose = () => { for (const p of pend.values()) { clearTimeout(p.t); p.mal(new Error('el navegador cerro la conexion')); } pend.clear(); };
  return {
    send(method, params = {}) {
      return new Promise((ok, mal) => {
        const id = ++n;
        const t = setTimeout(() => { pend.delete(id); mal(new Error(`el navegador no respondio a ${method}`)); }, msPorOrden);
        pend.set(id, { ok, mal, t });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { try { ws.close(); } catch { /* ya cerrado */ } }
  };
}

/** Pestanas normales, la mas reciente primero (Chrome las ordena asi). */
async function pestanas(p) {
  const l = await getJson(`http://127.0.0.1:${p}/json/list`);
  return l.filter((t) => t.type === 'page' && !/^(devtools|chrome-extension):/.test(t.url));
}

async function nuevaPestana(p, url = 'about:blank') {
  return getJson(`http://127.0.0.1:${p}/json/new?${encodeURIComponent(url)}`, 5000, 'PUT');
}

/** Trae la ventana al frente (y la restaura si estaba minimizada). */
async function alFrente(p) {
  let [t] = await pestanas(p);
  if (!t) t = await nuevaPestana(p);
  const v = await getJson(`http://127.0.0.1:${p}/json/version`);
  const b = await conectar(v.webSocketDebuggerUrl, 5000);
  try {
    // Windows no deja que una ventana se ponga delante por su cuenta, pero si
    // al restaurarla: se minimiza y se devuelve a su estado (normal o maximizada).
    const { windowId, bounds } = await b.send('Browser.getWindowForTarget', { targetId: t.id });
    const estado = bounds && bounds.windowState === 'maximized' ? 'maximized' : 'normal';
    if (bounds && bounds.windowState !== 'minimized') {
      await b.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      await pausa(150);
    }
    await b.send('Browser.setWindowBounds', { windowId, bounds: { windowState: estado } });
  } catch { /* sin control de ventana: basta con activar la pestana */ } finally { b.close(); }
  await fetch(`http://127.0.0.1:${p}/json/activate/${t.id}`).catch(() => {});
  const s = await conectar(t.webSocketDebuggerUrl, 5000);
  try { await s.send('Page.bringToFront'); } finally { s.close(); }
}

/**
 * Modo «iniciar sesion»: Google (y otros) no dejan iniciar sesion en un
 * Chrome con el puerto de depuracion abierto («el navegador no es seguro»).
 * Se cierra el Chrome controlado, si lo hay, y se abre el mismo perfil como un
 * Chrome normal, sin puerto. El usuario inicia sesion y lo cierra; las cookies
 * quedan en el perfil y el agente lo vuelve a abrir con control.
 */
async function abrirParaSesion({ bin, perfil, url = 'https://accounts.google.com/' } = {}) {
  if (!bin || !fs.existsSync(bin)) throw new Error('No se encontro Chrome ni Edge en este equipo.');
  const p = await puerto(perfil);
  if (p) {
    const v = await getJson(`http://127.0.0.1:${p}/json/version`);
    const b = await conectar(v.webSocketDebuggerUrl, 5000);
    await b.send('Browser.close').catch(() => {});
    b.close();
  } else if (perfilEnUso(perfil)) {
    return { yaAbierto: true }; // ya esta en modo sesion: el usuario lo tiene delante
  }
  for (let i = 0; i < 40 && perfilEnUso(perfil); i++) await pausa(250);
  if (perfilEnUso(perfil)) throw new Error('El navegador no termino de cerrarse; vuelve a intentarlo en unos segundos.');
  fs.mkdirSync(perfil, { recursive: true });
  try { fs.unlinkSync(path.join(perfil, 'DevToolsActivePort')); } catch { /* no estaba */ }
  const extra = (process.env.V4_NAVEGADOR_ARGS || '').split(' ').filter(Boolean); // solo pruebas
  const hijo = spawn(bin, [`--user-data-dir=${perfil}`, '--no-first-run', '--no-default-browser-check', ...extra, url], { detached: true, stdio: 'ignore' });
  hijo.on('error', () => {});
  hijo.unref();
  return { yaAbierto: false, cerroControlado: !!p, pid: hijo.pid };
}

/** Estado del navegador: cerrado, controlado (el agente puede usarlo) o sesion. */
async function estado(perfil) {
  if (await puerto(perfil)) return 'controlado';
  return perfilEnUso(perfil) ? 'sesion' : 'cerrado';
}

/** Como se arranca el proceso MCP del navegador para un turno. */
function configMcp(cfg) {
  return {
    command: process.execPath,
    args: [path.join(cfg.appDir || path.resolve(__dirname, '..'), 'src', 'bridge', 'mcp-navegador.js')],
    env: { V4_NAVEGADOR_BIN: rutaNavegador(cfg) || '', V4_NAVEGADOR_PERFIL: dirPerfil(cfg) }
  };
}

module.exports = { rutaNavegador, dirPerfil, disponible, puerto, perfilEnUso, abrirParaSesion, estado, asegurar, conectar, pestanas, nuevaPestana, alFrente, configMcp, getJson };

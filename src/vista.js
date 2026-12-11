'use strict';
/**
 * Vista previa de la web del proyecto (fase 6 de docs/PLAN_PRODUCTIVIDAD.md).
 *
 * Cada proyecto declara el puerto de su servidor de desarrollo (solo de esta
 * maquina: 127.0.0.1) y el comando para arrancarlo. La app lo sirve a traves
 * de si misma en /vista/<proyecto>/<llave>/: nada se abre fuera y no hay un
 * puerto nuevo que proteger.
 *
 * Aislamiento: todo lo que sale por aqui lleva la cabecera
 * «Content-Security-Policy: sandbox …» sin allow-same-origin, asi que la web
 * del proyecto corre en un origen opaco aunque se sirva desde el nuestro: no
 * ve las cookies ni el almacenamiento de la app, no toca su pagina y no puede
 * leer su API. La llave de la ruta (derivada del token) hace de credencial,
 * porque desde un origen opaco el navegador no manda cookies.
 *
 * El HTML se reescribe lo justo para que las rutas absolutas («/src/main.js»)
 * vuelvan a pasar por el prefijo, y se le inyecta el script del modo diseño.
 * Lo que se escape a la reescritura (un fetch('/api/x') de la propia web) se
 * reconoce por el Referer y tambien va a su servidor, no a la API de la app.
 */
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOPE_REESCRIBIR = 20 * 1024 * 1024;
const SANDBOX = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads';
const SCRIPT_DISENO = path.join(__dirname, '..', 'public', 'vista-diseno.js');

/**
 * Lee lo que el usuario escribe como puerto: «5173», «localhost:5173»,
 * «http://127.0.0.1:5173/». Solo puertos de esta maquina y nunca el de la app.
 */
function leerPuerto(valor, puertoApp) {
  if (valor === null || valor === undefined || String(valor).trim() === '') return null;
  let s = String(valor).trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  let host = 'localhost';
  const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(s);
  if (m) { host = m[1].toLowerCase(); s = m[2]; }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) throw new Error('solo puertos de esta máquina (localhost)');
  if (!/^\d+$/.test(s)) throw new Error('el puerto debe ser un número, por ejemplo 5173');
  const n = Number(s);
  if (n < 1024 || n > 65535) throw new Error('el puerto debe estar entre 1024 y 65535');
  if (Number(puertoApp) === n) throw new Error('ese es el puerto de esta aplicación, no el de la web del proyecto');
  return n;
}

class Vista {
  constructor(store, cfg) {
    this.store = store;
    this.cfg = cfg;
    this.secreto = String(cfg.authToken || cfg.bridgeToken || crypto.randomBytes(16).toString('hex'));
  }

  llave(projectId) {
    return crypto.createHmac('sha256', this.secreto).update(`vista:${projectId}`).digest('hex').slice(0, 20);
  }

  prefijo(projectId) { return `/vista/${encodeURIComponent(projectId)}/${this.llave(projectId)}/`; }

  config(proyecto) {
    return { puerto: proyecto.vista_puerto || null, comando: proyecto.vista_comando || '', prefijo: this.prefijo(proyecto.id) };
  }

  configurar(proyecto, { puerto, comando }) {
    const p = leerPuerto(puerto, this.cfg.port);
    const c = String(comando || '').trim();
    if (c.length > 500) throw new Error('el comando es demasiado largo');
    if (/[\r\n]/.test(c)) throw new Error('el comando debe ir en una sola línea');
    this.store.updateProject(proyecto.id, { vista_puerto: p, vista_comando: c || null });
    return this.config(this.store.getProject(proyecto.id));
  }

  /** ¿Responde algo en el puerto? */
  vivo(puerto, ms = 800) {
    return new Promise((ok) => {
      if (!puerto) return ok(false);
      const s = net.connect({ host: '127.0.0.1', port: puerto });
      const fin = (v) => { s.destroy(); ok(v); };
      s.setTimeout(ms, () => fin(false));
      s.once('connect', () => fin(true));
      s.once('error', () => fin(false));
    });
  }

  /**
   * ¿Es una peticion de la vista previa? Por la ruta (/vista/<p>/<llave>/…)
   * o, si se escapo a la reescritura, por el Referer. Devuelve
   * { proyecto, ruta } o null; { error } si la llave no vale.
   */
  reconocer(req, url) {
    const m = /^\/vista\/([^/]+)\/([0-9a-f]{20})(\/.*)?$/.exec(url.pathname);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (!crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(this.llave(id)))) return { error: 403 };
      const proyecto = this.store.getProject(id);
      if (!proyecto) return { error: 404 };
      if (!m[3]) return { redirigir: `${url.pathname}/${url.search}` };
      return { proyecto, ruta: m[3] + url.search };
    }
    if (url.pathname.startsWith('/vista/')) return { error: 403 };
    const ref = req.headers.referer;
    if (!ref) return null;
    let r;
    try { r = new URL(ref); } catch { return null; }
    if (r.host !== req.headers.host) return null;
    const mr = /^\/vista\/([^/]+)\/([0-9a-f]{20})\//.exec(r.pathname);
    if (!mr) return null;
    const id = decodeURIComponent(mr[1]);
    if (mr[2] !== this.llave(id)) return null;
    const proyecto = this.store.getProject(id);
    return proyecto ? { proyecto, ruta: url.pathname + url.search } : null;
  }

  /** Sirve una peticion reconocida: el script del modo diseño o el servidor del proyecto. */
  servir(req, res, { proyecto, ruta }) {
    const prefijo = this.prefijo(proyecto.id);
    if (ruta.split('?')[0] === '/__v4/diseno.js') {
      return fs.readFile(SCRIPT_DISENO, (err, data) => {
        if (err) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': SANDBOX, 'access-control-allow-origin': '*' });
        res.end(data);
      });
    }
    const puerto = proyecto.vista_puerto;
    // Consulta previa de CORS (fetch con cabeceras propias desde el origen opaco): se contesta aqui.
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': String(req.headers['access-control-request-headers'] || '*'), 'access-control-max-age': '600' });
      return res.end();
    }
    if (!puerto) return this.aviso(res, 404, 'Este proyecto no tiene declarado el puerto de su vista previa.');
    const cabeceras = { ...req.headers, host: `127.0.0.1:${puerto}`, 'accept-encoding': 'identity' };
    // Lo de la app no viaja al servidor del proyecto.
    for (const k of ['cookie', 'x-v4-token', 'authorization', 'referer', 'origin', 'connection', 'keep-alive']) delete cabeceras[k];
    const pet = http.request({ host: '127.0.0.1', port: puerto, method: req.method, path: ruta, headers: cabeceras }, (r) => {
      const tipo = String(r.headers['content-type'] || '');
      const salida = { ...r.headers };
      for (const k of ['x-frame-options', 'content-length', 'set-cookie', 'strict-transport-security', 'transfer-encoding', 'connection', 'keep-alive']) delete salida[k];
      salida['content-security-policy'] = [].concat(r.headers['content-security-policy'] || [], SANDBOX);
      salida['referrer-policy'] = 'unsafe-url';      // para reconocer lo que se escape a la reescritura
      salida['cache-control'] = 'no-store';
      // Desde su origen opaco, cada peticion de la pagina es «cruzada»: sin esto
      // no cargarian sus modulos ni sus fetch. Solo aqui, nunca en la API de la app.
      salida['access-control-allow-origin'] = '*';
      delete salida['access-control-allow-credentials'];
      if (salida.location) salida.location = this.reescribirUrl(String(salida.location), puerto, prefijo);
      const reescribir = /text\/html|javascript|text\/css/i.test(tipo) && req.method !== 'HEAD';
      if (!reescribir) {
        if (r.headers['content-length']) salida['content-length'] = r.headers['content-length'];
        res.writeHead(r.statusCode, salida);
        return r.pipe(res);
      }
      const trozos = []; let total = 0; let roto = false;
      r.on('data', (c) => { total += c.length; if (total > TOPE_REESCRIBIR) { roto = true; r.destroy(); } else trozos.push(c); });
      r.on('end', () => {
        if (roto) return;
        let cuerpo = Buffer.concat(trozos).toString('utf8');
        if (/text\/html/i.test(tipo)) cuerpo = this.reescribirHtml(cuerpo, prefijo);
        else if (/javascript/i.test(tipo)) cuerpo = reescribirJs(cuerpo, prefijo);
        else cuerpo = reescribirCss(cuerpo, prefijo);
        const b = Buffer.from(cuerpo, 'utf8');
        salida['content-length'] = b.length;
        res.writeHead(r.statusCode, salida);
        res.end(b);
      });
      r.on('error', () => { if (!res.headersSent) this.aviso(res, 502, 'La respuesta del servidor de desarrollo se cortó.'); });
      r.on('close', () => { if (roto && !res.headersSent) this.aviso(res, 502, 'La respuesta es demasiado grande para la vista previa.'); });
    });
    pet.setTimeout(30000, () => pet.destroy(new Error('sin respuesta en 30 s')));
    pet.on('error', (e) => {
      if (res.headersSent) return res.destroy();
      const parado = /ECONNREFUSED/.test(e.code || e.message);
      this.aviso(res, 502, parado
        ? `No hay nada escuchando en el puerto ${puerto}: arranca el servidor de desarrollo con «Arrancar».`
        : `El servidor de desarrollo no respondió: ${e.message}`);
    });
    req.pipe(pet);
  }

  aviso(res, codigo, texto) {
    const esc = String(texto).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    res.writeHead(codigo, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': SANDBOX, 'access-control-allow-origin': '*' });
    res.end(`<!doctype html><meta charset="utf-8"><body style="font:15px system-ui;color:#c9d1d9;background:#0d1117;padding:2rem"><p>${esc}</p></body>`);
  }

  reescribirUrl(u, puerto, prefijo) {
    const m = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)(\/.*)?$/i.exec(u);
    if (m && Number(m[1]) === Number(puerto)) return prefijo.slice(0, -1) + (m[2] || '/');
    if (u.startsWith('/') && !u.startsWith('//') && !u.startsWith(prefijo)) return prefijo.slice(0, -1) + u;
    return u;
  }

  reescribirHtml(html, prefijo) {
    const base = prefijo.slice(0, -1);
    let out = html.replace(/(\s(?:src|href|action|poster)\s*=\s*)(["'])\/(?!\/|vista\/)/gi, (t, a, q) => `${a}${q}${base}/`);
    out = out.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (t, a, c, b) => (/\bsrc\s*=/.test(a) ? t : a + reescribirJs(c, prefijo) + b));
    out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (t, a, c, b) => a + reescribirCss(c, prefijo) + b);
    const etiqueta = `<script src="${prefijo}__v4/diseno.js" data-v4-diseno></script>`;
    if (/<head[^>]*>/i.test(out)) return out.replace(/<head[^>]*>/i, (h) => `${h}${etiqueta}`);
    if (/<html[^>]*>/i.test(out)) return out.replace(/<html[^>]*>/i, (h) => `${h}${etiqueta}`);
    return etiqueta + out;
  }
}

/** import "/x", from "/x", import("/x") → por el prefijo. */
function reescribirJs(js, prefijo) {
  const base = prefijo.slice(0, -1);
  return js.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])\/(?!\/|vista\/)/g, (t, a, q) => `${a}${q}${base}/`);
}

function reescribirCss(css, prefijo) {
  const base = prefijo.slice(0, -1);
  return css.replace(/(url\(\s*)(["']?)\/(?!\/|vista\/)/gi, (t, a, q) => `${a}${q}${base}/`)
    .replace(/(@import\s+)(["'])\/(?!\/|vista\/)/gi, (t, a, q) => `${a}${q}${base}/`);
}

module.exports = { Vista, leerPuerto, reescribirJs, reescribirCss, SANDBOX };

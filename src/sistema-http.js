'use strict';
/**
 * API del chat de sistema. Va detras de la autenticacion de usuario de
 * server.js (authOk), igual que el resto de la API: la instalacion decide si
 * exige token (requireAuth) o confia en la red privada.
 *
 *   GET    /api/sistema/opciones                 proveedores, modelos, esfuerzos, cuentas
 *   GET    /api/sistema/chats[?archivados=1]     lista de chats
 *   POST   /api/sistema/chats                    crear {titulo,proveedor,modelo,esfuerzo,cuentaId,autoCuenta}
 *   GET    /api/sistema/chats/:id[?desdeMensaje&desdeAccion]   estado para sondeo
 *   PATCH  /api/sistema/chats/:id                cambiar titulo/proveedor/modelo/esfuerzo/cuenta/archivar
 *   DELETE /api/sistema/chats/:id                borrarlo para siempre (409 si esta trabajando)
 *   POST   /api/sistema/chats/:id/mensaje        {texto, adjuntos:[nombre…]}
 *   POST   /api/sistema/chats/:id/adjuntos       archivo en crudo, cabecera x-v4-filename
 *   GET    /api/sistema/chats/:id/adjuntos/:nombre
 *   POST   /api/sistema/chats/:id/detener
 *   POST   /api/sistema/chats/:id/compactar      resume la conversacion (Claude /compact, Codex app-server)
 *   GET    /api/sistema/chats/:id/borrador       lo escrito sin enviar {texto, actualizado}
 *   PUT    /api/sistema/chats/:id/borrador       {texto}; vacio lo borra. Al enviar se borra solo
 *   GET    /api/sistema/chats/:id/turnos
 *   GET    /api/sistema/turnos/:id/salida        salida cruda del CLI (JSONL)
 *   GET    /api/sistema/registro[?dia=AAAA-MM-DD&limite=N]
 *   POST   /api/sistema/navegador/abrir          abre el Chrome de Sistema o lo trae al frente
 */
const fs = require('node:fs');
const path = require('node:path');

const MAX_ADJUNTO = 50 * 1048576;

/** Sin rutas ni caracteres raros: el nombre del navegador nunca se usa tal cual. */
function nombreSeguro(bruto) {
  const base = path.basename(String(bruto || 'archivo')).replace(/[\x00-\x1f]/g, '');
  const limpio = base.replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').trim();
  return (limpio || 'archivo').slice(0, 120);
}

function leerBinario(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const trozos = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) { reject(Object.assign(new Error(`el archivo supera ${Math.round(maxBytes / 1048576)} MB`), { http: 413 })); req.destroy(); return; }
      trozos.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(trozos)));
    req.on('error', reject);
  });
}

const TIPOS = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8' };
const tipoArchivo = (r) => TIPOS[path.extname(r).toLowerCase()] || 'application/octet-stream';

function crear(sistema) {
  return async function user({ req, res, url, readBody, json }) {
    const p = url.pathname;
    const m = req.method;
    if (!p.startsWith('/api/sistema/')) return false;
    const fallo = (e) => json(res, e.http || 400, { error: e.message });
    try {
      if (p === '/api/sistema/opciones' && m === 'GET') {
        json(res, 200, sistema.opciones());
        return true;
      }
      if (p === '/api/sistema/registro' && m === 'GET') {
        const dia = url.searchParams.get('dia') || undefined;
        const limite = Math.min(2000, Math.max(1, Number(url.searchParams.get('limite')) || 300));
        json(res, 200, { entradas: sistema.registro({ dia, limite }) });
        return true;
      }
      if (p === '/api/sistema/chats' && m === 'GET') {
        json(res, 200, { chats: sistema.listarChats({ archivados: url.searchParams.get('archivados') === '1' }) });
        return true;
      }
      if (p === '/api/sistema/chats' && m === 'POST') {
        const b = await readBody(req);
        json(res, 201, sistema.crearChat({
          titulo: b.titulo, proveedor: b.proveedor || undefined, modelo: b.modelo || null,
          esfuerzo: b.esfuerzo || null, cuentaId: b.cuentaId || undefined, autoCuenta: b.autoCuenta !== false
        }));
        return true;
      }
      if (p === '/api/sistema/navegador/abrir' && m === 'POST') {
        json(res, 200, await sistema.abrirNavegador());
        return true;
      }
      if (p === '/api/sistema/navegador/sesion' && m === 'POST') {
        const b = await readBody(req);
        json(res, 200, await sistema.navegadorSesion(b.url));
        return true;
      }
      if (p === '/api/sistema/navegador/estado' && m === 'GET') {
        json(res, 200, await sistema.estadoNavegador());
        return true;
      }
      let mm = p.match(/^\/api\/sistema\/turnos\/(\d+)\/salida$/);
      if (mm && m === 'GET') {
        const crudo = sistema.salidaCruda(Number(mm[1]));
        if (crudo === null) { json(res, 404, { error: 'turno no encontrado' }); return true; }
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
        res.end(crudo);
        return true;
      }
      // Adjuntos: el archivo llega en crudo (cabecera x-v4-filename), como en
      // el chat de los especialistas, y se guarda en la carpeta del chat.
      mm = p.match(/^\/api\/sistema\/chats\/([A-Za-z0-9-]+)\/adjuntos(?:\/([^/]+))?$/);
      if (mm && m === 'POST' && !mm[2]) {
        const nombre = nombreSeguro(decodeURIComponent(req.headers['x-v4-filename'] || 'archivo'));
        const datos = await leerBinario(req, MAX_ADJUNTO);
        json(res, 201, sistema.guardarAdjunto(mm[1], nombre, datos));
        return true;
      }
      if (mm && m === 'GET' && mm[2]) {
        const ruta = sistema.rutaAdjunto(mm[1], decodeURIComponent(mm[2]));
        if (!ruta) { json(res, 404, { error: 'adjunto no encontrado' }); return true; }
        res.writeHead(200, { 'content-type': tipoArchivo(ruta), 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' });
        fs.createReadStream(ruta).pipe(res);
        return true;
      }
      mm = p.match(/^\/api\/sistema\/chats\/([A-Za-z0-9-]+)(?:\/(mensaje|detener|turnos|compactar|borrador))?$/);
      if (!mm) { json(res, 404, { error: 'ruta de sistema desconocida' }); return true; }
      const [, id, accion] = mm;
      if (!sistema.getChat(id)) { json(res, 404, { error: 'chat no encontrado' }); return true; }
      if (!accion && m === 'GET') {
        json(res, 200, sistema.estado(id, {
          desdeMensaje: Number(url.searchParams.get('desdeMensaje')) || 0,
          desdeAccion: Number(url.searchParams.get('desdeAccion')) || 0
        }));
        return true;
      }
      if (!accion && m === 'PATCH') {
        const b = await readBody(req);
        json(res, 200, sistema.actualizarChat(id, b));
        return true;
      }
      if (!accion && m === 'DELETE') {
        json(res, 200, sistema.borrarChat(id));
        return true;
      }
      if (accion === 'mensaje' && m === 'POST') {
        const b = await readBody(req);
        json(res, 202, await sistema.enviar(id, b.texto, b.adjuntos));
        return true;
      }
      if (accion === 'borrador' && m === 'GET') {
        json(res, 200, sistema.store.borrador(`sistema:${id}`));
        return true;
      }
      if (accion === 'borrador' && m === 'PUT') {
        const b = await readBody(req);
        json(res, 200, sistema.store.guardarBorrador(`sistema:${id}`, b.texto));
        return true;
      }
      if (accion === 'compactar' && m === 'POST') {
        json(res, 202, await sistema.compactar(id));
        return true;
      }
      if (accion === 'detener' && m === 'POST') {
        json(res, 200, await sistema.detener(id));
        return true;
      }
      if (accion === 'turnos' && m === 'GET') {
        json(res, 200, { turnos: sistema.turnos(id) });
        return true;
      }
      json(res, 405, { error: 'metodo no admitido' });
      return true;
    } catch (e) {
      fallo(e);
      return true;
    }
  };
}

module.exports = { crear };

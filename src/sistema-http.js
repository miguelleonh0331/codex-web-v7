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
 *   POST   /api/sistema/chats/:id/mensaje        {texto}
 *   POST   /api/sistema/chats/:id/detener
 *   GET    /api/sistema/chats/:id/turnos
 *   GET    /api/sistema/turnos/:id/salida        salida cruda del CLI (JSONL)
 *   GET    /api/sistema/registro[?dia=AAAA-MM-DD&limite=N]
 */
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
      let mm = p.match(/^\/api\/sistema\/turnos\/(\d+)\/salida$/);
      if (mm && m === 'GET') {
        const crudo = sistema.salidaCruda(Number(mm[1]));
        if (crudo === null) { json(res, 404, { error: 'turno no encontrado' }); return true; }
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
        res.end(crudo);
        return true;
      }
      mm = p.match(/^\/api\/sistema\/chats\/([A-Za-z0-9-]+)(?:\/(mensaje|detener|turnos))?$/);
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
      if (accion === 'mensaje' && m === 'POST') {
        const b = await readBody(req);
        json(res, 202, await sistema.enviar(id, b.texto));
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

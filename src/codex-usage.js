'use strict';
/**
 * Consulta real de ventana de uso de Codex (ChatGPT), por proyecto.
 *
 * codex exec (lo que usan los turnos reales) nunca informa que modelo ni
 * que ventana de cuota esta usando: es un modo de una sola pasada, sin
 * telemetria de cuenta. codex app-server si la tiene: es un proceso aparte
 * que habla JSON-RPC por lineas NDJSON en stdio y expone account/read y
 * account/rateLimits/read. Protocolo validado a mano contra una cuenta
 * real el 2026-12-08 (ver docs/DECISIONS.md).
 *
 * Esta consulta es de solo lectura (refreshToken:false, nunca rota el
 * token) y usa el MISMO CODEX_HOME que los turnos reales del proyecto
 * -los lee, no los toca- asi que puede correr aunque haya un turno activo.
 */
const { spawn } = require('node:child_process');

const TIMEOUT_MS = 20000;

function consultarUso(codexBin, codexHome) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(codexBin, ['app-server'], {
        env: { ...process.env, CODEX_HOME: codexHome },
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (e) { reject(e); return; }

    let buffer = '';
    let nextId = 1;
    let settled = false;
    const pending = new Map();
    const timer = setTimeout(() => finish(new Error('codex app-server no respondio a tiempo.')), TIMEOUT_MS);

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ya pudo haber terminado */ }
      if (err) reject(err); else resolve(result);
    }
    function write(payload) {
      if (!settled && child.stdin.writable) child.stdin.write(JSON.stringify(payload) + '\n');
    }
    function request(method, params = {}) {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { res, rej });
        write({ jsonrpc: '2.0', id, method, params });
      });
    }

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || 'Error de Codex.'));
          else res(msg.result);
        }
        // Notificaciones del servidor (configWarning, account/updated, etc.)
        // se ignoran a proposito: esta consulta no necesita reaccionar a ellas.
      }
    });
    child.stderr.on('data', () => { /* avisos de sandbox del CLI, no forman parte del protocolo */ });
    child.on('error', (e) => finish(e));
    child.on('exit', () => finish(new Error('codex app-server se cerro antes de responder.')));

    (async () => {
      try {
        await request('initialize', {
          capabilities: {},
          clientInfo: { name: 'codex-web-v7', title: 'Codex Web v7 - consulta de cuota', version: '1.0.0' }
        });
        write({ jsonrpc: '2.0', method: 'initialized', params: {} });
        const [accountRes, limitsRes] = await Promise.all([
          request('account/read', { refreshToken: false }),
          request('account/rateLimits/read', {})
        ]);
        finish(null, {
          account: (accountRes && accountRes.account) || null,
          rateLimits: (limitsRes && limitsRes.rateLimits) || null
        });
      } catch (e) { finish(e); }
    })();
  });
}

/**
 * Guarda primary/secondary en limites_proyecto con los mismos nombres de
 * tipo que ya entiende /api/providers (five_hour / seven_day), para que la
 * barra del panel los pinte sin ningun cambio adicional.
 */
function guardarEnStore(store, projectId, rateLimits) {
  if (!rateLimits) return false;
  const vista = new Date().toISOString();
  let guardado = false;
  if (rateLimits.primary) {
    store.guardarLimite({
      rateLimitType: 'five_hour',
      utilization: typeof rateLimits.primary.usedPercent === 'number' ? rateLimits.primary.usedPercent / 100 : null,
      resetsAt: rateLimits.primary.resetsAt || null,
      status: rateLimits.rateLimitReachedType || null,
      isUsingOverage: !!rateLimits.spendControlReached
    }, projectId, 'codex');
    guardado = true;
  }
  if (rateLimits.secondary) {
    store.guardarLimite({
      rateLimitType: 'seven_day',
      utilization: typeof rateLimits.secondary.usedPercent === 'number' ? rateLimits.secondary.usedPercent / 100 : null,
      resetsAt: rateLimits.secondary.resetsAt || null,
      status: rateLimits.rateLimitReachedType || null,
      isUsingOverage: !!rateLimits.spendControlReached
    }, projectId, 'codex');
    guardado = true;
  }
  void vista;
  return guardado;
}

/** Misma forma que guardarEnStore, pero para una cuenta del pool (limites_cuenta en vez de limites_proyecto). */
function guardarEnStoreCuenta(store, cuentaId, rateLimits) {
  if (!rateLimits) return false;
  let guardado = false;
  if (rateLimits.primary) {
    store.guardarLimiteCuenta({
      rateLimitType: 'five_hour',
      utilization: typeof rateLimits.primary.usedPercent === 'number' ? rateLimits.primary.usedPercent / 100 : null,
      resetsAt: rateLimits.primary.resetsAt || null,
      status: rateLimits.rateLimitReachedType || null,
      isUsingOverage: !!rateLimits.spendControlReached
    }, cuentaId, 'codex');
    guardado = true;
  }
  if (rateLimits.secondary) {
    store.guardarLimiteCuenta({
      rateLimitType: 'seven_day',
      utilization: typeof rateLimits.secondary.usedPercent === 'number' ? rateLimits.secondary.usedPercent / 100 : null,
      resetsAt: rateLimits.secondary.resetsAt || null,
      status: rateLimits.rateLimitReachedType || null,
      isUsingOverage: !!rateLimits.spendControlReached
    }, cuentaId, 'codex');
    guardado = true;
  }
  return guardado;
}

/**
 * Recorre los proyectos activos con proveedor codex y actualiza su ventana
 * de uso real. Pensado para correr en un intervalo periodico, nunca dentro
 * de la ruta de un turno: una consulta colgada no debe retrasar nada real.
 */
// Una sola ronda a la vez: cada consulta puede tardar hasta TIMEOUT_MS y, con
// el reloj cada 2 minutos, una ronda lenta no debe solaparse con la siguiente.
let rondaEnCurso = false;

async function actualizarTodos(cfg, store) {
  if (rondaEnCurso) return { saltada: true };
  rondaEnCurso = true;
  try {
    await ronda(cfg, store);
  } finally {
    rondaEnCurso = false;
  }
  return { saltada: false };
}

async function ronda(cfg, store) {
  const proyectos = store.listProjects(); // ya excluye archivados por defecto
  for (const p of proyectos) {
    // No nos fiamos solo del proveedor "de piso" (projects.proveedor):
    // un especialista concreto puede estar usando codex de verdad aunque el
    // proyecto se creara con otro proveedor por defecto (ya paso con
    // joyeriasvargas). session_dir es compartido por todos los agentes del
    // proyecto, asi que intentar la consulta es barato y falla solo -nunca
    // tumba la ronda- si de verdad no hay sesion de Codex ahi.
    if (!p.session_dir) continue;
    try {
      const { rateLimits } = await consultarUso(cfg.codexBin || 'codex', p.session_dir);
      guardarEnStore(store, p.id, rateLimits);
    } catch (e) {
      // Fallo de un proyecto (sesion caducada, cuenta sin login, timeout) no
      // debe tumbar el resto de la ronda ni el servicio.
      store.event('codex_usage.error', null, { project_id: p.id, error: e.message });
    }
  }

  // Tambien las cuentas del pool que ya terminaron de conectarse (libres o
  // asignadas): asi el bano muestra su ventana real aunque no esten en uso
  // en este momento, que es justo cuando mas interesa saber si ya tienen
  // cupo para poder reasignarlas.
  // Sin las que usa otra instalación (baúl sincronizado): consultarlas con una copia
  // vieja podría renovar su acceso y dejar sin él al dueño.
  const cuentasCodex = store.listarCuentas().filter((c) => c.proveedor === 'codex' && c.estado !== 'conectando' && !c.remota);
  for (const c of cuentasCodex) {
    try {
      const { rateLimits } = await consultarUso(cfg.codexBin || 'codex', c.session_dir);
      guardarEnStoreCuenta(store, c.id, rateLimits);
    } catch (e) {
      store.event('codex_usage.error', null, { cuenta_id: c.id, error: e.message });
    }
  }
}

module.exports = { consultarUso, guardarEnStore, guardarEnStoreCuenta, actualizarTodos };

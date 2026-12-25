'use strict';
/**
 * Lo que costo SOLO un turno de Claude Code.
 *
 * Al continuar una conversacion, el CLI (desde la 2.1.277) informa del coste y
 * de los tokens por modelo de TODA ella, no del turno. Sumar eso en cada turno
 * infla el gasto y hace saltar antes los topes. Aqui se guarda el ultimo total
 * de cada conversacion (`sesion_consumo`) y se resta.
 *
 * Los CLI anteriores ya informaban de un solo turno: se distinguen por los
 * tokens de `usage`, que siempre son solo los del turno.
 */
const CAMPOS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'];

const tokens = (modelos) => Object.values(modelos).reduce((s, u) => s + CAMPOS.reduce((x, k) => x + u[k], 0), 0);

/** Lo que informo el CLI, reducido a numeros. null si no informo de nada. */
function totalDe(out) {
  if (!out || (typeof out.cost !== 'number' && !out.modelUsage)) return null;
  const modelos = {};
  for (const [m, u] of Object.entries(out.modelUsage || {})) {
    modelos[m] = Object.fromEntries([...CAMPOS, 'costUSD'].map((k) => [k, Number(u[k]) || 0]));
  }
  return { usd: Number(out.cost) || 0, modelos };
}

/** Lo ultimo que se supo de una conversacion, antes de lanzar el turno. */
function previo(store, sesion) {
  if (!sesion) return null;
  const f = store.db.prepare('SELECT datos FROM sesion_consumo WHERE sesion=?').get(sesion);
  if (f) return JSON.parse(f.datos);
  // Conversaciones de antes de esta tabla: su ultimo turno guardado.
  const r = store.db.prepare(`SELECT r.detalle FROM turn_runs r JOIN turns t ON t.id=r.turn_id
    WHERE t.session_id=? AND r.detalle IS NOT NULL ORDER BY r.id DESC LIMIT 1`).get(sesion);
  if (r) {
    const d = JSON.parse(r.detalle);
    return totalDe({ cost: d.cost_usd ?? undefined, modelUsage: d.modelUsage });
  }
  // Los chats de Sistema solo guardaban el coste.
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='sistema_turnos'").get()) return null;
  const c = store.db.prepare('SELECT coste_usd usd FROM sistema_turnos WHERE sesion_id=? AND coste_usd IS NOT NULL ORDER BY id DESC LIMIT 1').get(sesion);
  return c ? totalDe({ cost: c.usd }) : null;
}

function apuntar(store, out) {
  const total = totalDe(out);
  if (!total || !out.sessionId) return;
  // Un turno que falla al arrancar informa de cero: no borra lo ya sabido.
  if (!total.usd && !tokens(total.modelos)) return;
  store.db.prepare(`INSERT INTO sesion_consumo (sesion, datos, updated_at) VALUES (?,?,?)
    ON CONFLICT(sesion) DO UPDATE SET datos=excluded.datos, updated_at=excluded.updated_at`)
    .run(out.sessionId, JSON.stringify(total), new Date().toISOString());
}

function esAcumulado(out, total, antes) {
  if (!antes || total.usd < antes.usd - 1e-9) return false;
  for (const [m, a] of Object.entries(antes.modelos)) {
    if (!total.modelos[m] || CAMPOS.some((k) => total.modelos[m][k] < a[k])) return false;
  }
  const u = out.uso || {};
  const delTurno = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  return tokens(total.modelos) >= tokens(antes.modelos) + (Object.keys(total.modelos).length ? delTurno : 0);
}

/** { usd, modelos } de este turno, o null si el CLI no informo de nada. */
function delTurno(out, antes) {
  const total = totalDe(out);
  if (!total || !esAcumulado(out, total, antes)) return total;
  const modelos = {};
  for (const [m, u] of Object.entries(total.modelos)) {
    const a = antes.modelos[m];
    modelos[m] = a ? Object.fromEntries(Object.keys(u).map((k) => [k, Math.max(0, u[k] - a[k])])) : u;
  }
  return { usd: Math.max(0, total.usd - antes.usd), modelos };
}

/** Apunta el total de la conversacion y deja en `out` solo lo de este turno. */
function ajustar(store, out, antes) {
  const turno = delTurno(out, antes);
  if (!turno) return;
  apuntar(store, out);
  if (typeof out.cost === 'number') out.cost = turno.usd;
  if (!out.modelUsage) return;
  const uso = {};
  // Los modelos que este turno no uso no son suyos.
  for (const [m, u] of Object.entries(out.modelUsage)) if (tokens({ m: turno.modelos[m] }) > 0) uso[m] = { ...u, ...turno.modelos[m] };
  out.modelUsage = uso;
}

module.exports = { previo, ajustar, delTurno };

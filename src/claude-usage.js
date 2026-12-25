'use strict';
/**
 * Ventana de uso real de Claude (5 horas y 7 dias), por proyecto y por
 * cuenta del baul.
 *
 * Los turnos de Claude solo traen el % en su rate_limit_event cuando la
 * cuenta va cerca del limite; el resto del tiempo el widget decia "sin %".
 * Anthropic expone el mismo dato que pinta claude.ai en su pagina de uso:
 *
 *   GET https://api.anthropic.com/api/oauth/usage
 *   Authorization: Bearer <accessToken de .credentials.json>
 *   anthropic-beta: oauth-2025-04-20
 *
 * Respuesta: { five_hour: { utilization: 0..100, resets_at: ISO|null },
 *              seven_day: { ... }, ... }. Validado contra la cuenta real
 * de zynervox el 2026-12-11 (HTTP 200, 5 h 0 %, 7 dias 18 %).
 *
 * Reglas:
 * - Solo lectura. Nunca se renueva el token: lo renueva el propio Claude
 *   Code al trabajar, y dos renovaciones a la vez se pisan (ver session.js).
 *   Con el token caducado se salta y se queda el ultimo dato conocido.
 * - El token solo viaja a api.anthropic.com y nunca se guarda ni se registra.
 * - Una cuenta con varias copias de la sesion (proyecto + baul) se consulta
 *   una sola vez por ronda.
 * - Si Anthropic responde 429, esa cuenta descansa 10 minutos.
 */
const fs = require('node:fs');
const path = require('node:path');
const salud = require('./salud-cuentas');

const URL_USO = 'https://api.anthropic.com/api/oauth/usage';
const TIMEOUT_MS = 8000;
const PAUSA_429_MS = 10 * 60 * 1000;
const TIPOS = ['five_hour', 'seven_day'];

/** Token vigente de una carpeta de sesion de Claude, o null. */
function tokenDe(dir, ahora = Date.now()) {
  if (!dir) return null;
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8')).claudeAiOauth;
    if (!o || !o.accessToken) return null;
    // Un minuto de margen: un token a punto de caducar fallaria a medio camino.
    if (o.expiresAt && Number(o.expiresAt) < ahora + 60000) return null;
    return String(o.accessToken);
  } catch {
    return null;
  }
}

/** Pasa la respuesta de Anthropic a la forma que guarda el store. */
function aLimites(j) {
  const out = [];
  for (const tipo of TIPOS) {
    const v = j && j[tipo];
    if (!v || typeof v !== 'object') continue;
    const pct = typeof v.utilization === 'number' ? v.utilization : null;
    const ts = v.resets_at ? Date.parse(v.resets_at) : NaN;
    out.push({
      rateLimitType: tipo,
      utilization: pct === null ? null : Math.max(0, pct) / 100,
      resetsAt: Number.isFinite(ts) ? Math.floor(ts / 1000) : null,
      status: pct !== null && pct >= 100 ? 'rejected' : 'allowed',
      isUsingOverage: false
    });
  }
  return out;
}

async function consultar(token, fetchFn = fetch) {
  const r = await fetchFn(URL_USO, {
    headers: {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.1.34',
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!r.ok) {
    const e = new Error(`HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return aLimites(await r.json());
}

// Solo en memoria: token -> instante hasta el que esa cuenta no se consulta.
const pausadas = new Map();


/**
 * Una ronda: proyectos con sesion de Claude y cuentas de Claude del baul.
 * Pensado para un intervalo en segundo plano, nunca dentro de un turno.
 */
async function actualizarTodos(store, { fetchFn = fetch, ahora = Date.now() } = {}) {
  const destinos = [];
  for (const p of store.listProjects()) {
    if (p.session_dir) destinos.push({ dir: p.session_dir, guardar: (l) => store.guardarLimite(l, p.id, 'claude'), donde: { project_id: p.id } });
  }
  for (const c of store.listarCuentas()) {
    // La que usa otra instalación (baúl sincronizado) la consulta su dueño: aquí llegan sus límites.
    if (c.proveedor !== 'claude' || c.tipo === 'clave' || c.estado === 'conectando' || c.remota) continue;
    const v = salud.vigente(store, c);
    if (v) destinos.push({ dir: v.dir, cuenta: c.id, guardar: (l) => store.guardarLimiteCuenta(l, c.id, 'claude'), donde: { cuenta_id: c.id } });
  }

  const resultados = new Map();   // token -> Promise<limites>
  let consultas = 0;
  for (const d of destinos) {
    const token = tokenDe(d.dir, ahora);
    if (!token) continue;
    if ((pausadas.get(token) || 0) > ahora) continue;
    if (!resultados.has(token)) {
      consultas++;
      resultados.set(token, consultar(token, fetchFn).catch((e) => {
        if (e.status === 429) pausadas.set(token, ahora + PAUSA_429_MS);
        return { error: e.message, status: e.status };
      }));
    }
    const lim = await resultados.get(token);
    if (lim.error) {
      if (d.cuenta && lim.status === 401) { salud.apuntar(store, d.cuenta, 'caducada'); continue; }
      store.event('claude_usage.error', null, { ...d.donde, error: lim.error });
      continue;
    }
    for (const l of lim) d.guardar(l);
    if (d.cuenta) salud.apuntar(store, d.cuenta, 'funciona');
  }
  return { destinos: destinos.length, consultas };
}

module.exports = { tokenDe, aLimites, consultar, actualizarTodos, _pausadas: pausadas };

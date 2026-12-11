'use strict';

// USD / millón de tokens, Standard, consultado 2026-12-08. Sin equivalencias
// entre alias: un modelo desconocido queda sin valorar, nunca se cuenta gratis.
const TARIFAS = {
  'gpt-6.1-sol': [2, 10, 0.1, 2.5],
  'gpt-6.1-terra': [1, 5, 0.05, 1.25],
  'gpt-6-sol': [2, 10, 0.2, 2.5],
  // Confirmado con turno real (exit 0, respuesta correcta) el 2026-12-08;
  // precio igual al de gpt-6.1-sol en la misma tabla Standard consultada.
  'gpt-6.2-sol': [2, 10, 0.1, 2.5]
};
const FUENTE = 'https://developers.openai.com/api/docs/pricing?latest-pricing=standard&latest-pricing-expanded=true&site_locale=en';
const numero = n => Number.isFinite(n) && n >= 0 ? n : null;
const tiempo = s => s ? Date.parse(s) : NaN;

function valorar(fila) {
  const u = fila.uso;
  if (fila.proveedor === 'claude' && fila.modelUsage && Object.keys(fila.modelUsage).length) {
    return Object.entries(fila.modelUsage).map(([modelo, m]) => ({
      proveedor: 'claude', modelo, entrada: numero(m.inputTokens), salida: numero(m.outputTokens),
      cache: (numero(m.cacheReadInputTokens) || 0) + (numero(m.cacheCreationInputTokens) || 0),
      usd: numero(m.costUSD), fuente: 'proveedor'
    }));
  }
  const entrada = u ? numero(u.input_tokens) : numero(fila.tok_entrada);
  const salida = u ? numero(u.output_tokens) : numero(fila.tok_salida);
  const cacheRead = u ? numero(u.cache_read_input_tokens) || 0 : null;
  const cacheWrite = u ? numero(u.cache_creation_input_tokens) || 0 : null;
  const cache = u ? cacheRead + cacheWrite : numero(fila.tok_cache);
  let usd = numero(fila.cost_usd), fuente = usd === null ? null : 'proveedor';
  const tarifa = fila.proveedor === 'codex' && TARIFAS[fila.modelo];
  // El histórico no separa lectura/escritura de caché: no se le aplica una tarifa inventada.
  if (usd === null && tarifa && u && entrada !== null && salida !== null) {
    usd = (entrada * tarifa[0] + salida * tarifa[1] + cacheRead * tarifa[2] + cacheWrite * tarifa[3]) / 1e6;
    fuente = 'estimado';
  }
  return [{ proveedor: fila.proveedor || 'no informado', modelo: fila.modelo || 'no informado', entrada, salida, cache, usd, fuente }];
}

function intervalos(filas, ahora) {
  return filas.flatMap(f => {
    const inicio = tiempo(f.started_at), fin = f.ended_at ? tiempo(f.ended_at) : f.status === 'running' ? ahora : NaN;
    return Number.isFinite(inicio) && Number.isFinite(fin) && fin >= inicio ? [[inicio, Math.min(fin, ahora)]] : [];
  });
}
function duracionUnida(tramos) {
  let total = 0, inicio, fin;
  for (const [a, b] of [...tramos].sort((a, b) => a[0] - b[0])) {
    if (fin === undefined) { inicio = a; fin = b; }
    else if (a <= fin) fin = Math.max(fin, b);
    else { total += fin - inicio; inicio = a; fin = b; }
  }
  return total + (fin === undefined ? 0 : fin - inicio);
}
function resumir(filas, ahora) {
  const grupos = new Map();
  let sinTokens = 0, sinCoste = 0, informadoUsd = 0, estimadoUsd = 0;
  for (const fila of filas) {
    for (const v of valorar(fila)) {
      const key = v.proveedor + ':' + v.modelo;
      if (!grupos.has(key)) grupos.set(key, { proveedor: v.proveedor, modelo: v.modelo, entrada: 0, salida: 0, cache: 0, informadoUsd: 0, estimadoUsd: 0, sinTokens: 0, sinCoste: 0 });
      const g = grupos.get(key);
      g.entrada += v.entrada || 0; g.salida += v.salida || 0; g.cache += v.cache || 0;
      if (v.entrada === null || v.salida === null) { g.sinTokens++; sinTokens++; }
      if (v.usd === null) { g.sinCoste++; sinCoste++; }
      else if (v.fuente === 'estimado') { g.estimadoUsd += v.usd; estimadoUsd += v.usd; }
      else { g.informadoUsd += v.usd; informadoUsd += v.usd; }
    }
  }
  const tramos = intervalos(filas, ahora);
  const modelos = [...grupos.values()];
  return {
    intentos: filas.length, enCurso: filas.filter(f => f.status === 'running').length,
    ejecucionMs: duracionUnida(tramos), agentesMs: tramos.reduce((s, [a, b]) => s + b - a, 0),
    entrada: modelos.reduce((s, m) => s + m.entrada, 0), salida: modelos.reduce((s, m) => s + m.salida, 0),
    cache: modelos.reduce((s, m) => s + m.cache, 0),
    informadoUsd, estimadoUsd, totalUsd: informadoUsd + estimadoUsd, sinTokens, sinCoste, modelos
  };
}

function informe(store, projectId, ahora = Date.now()) {
  const tasks = store.workflow.list(projectId);
  const turns = store.db.prepare(`SELECT t.id,t.task_id,t.status,t.started_at,t.ended_at,t.proveedor,t.modelo,
    t.tok_entrada,t.tok_salida,t.tok_cache,t.cost_usd
    FROM turns t JOIN agents a ON a.id=t.agent_id WHERE a.project_id=?`).all(projectId);
  const runs = store.db.prepare(`SELECT r.*,t.task_id FROM turn_runs r JOIN turns t ON t.id=r.turn_id
    JOIN agents a ON a.id=t.agent_id WHERE a.project_id=?`).all(projectId);
  const conRuns = new Set(runs.map(r => r.turn_id));
  const filas = runs.map(r => ({ ...r, ...JSON.parse(r.detalle || '{}') }));
  const historicas = turns.filter(t => !conRuns.has(t.id) && (t.started_at || t.cost_usd !== null || t.tok_entrada !== null));
  filas.push(...historicas);
  const byId = new Map(tasks.map(t => [t.id, t]));
  function pertenece(id, raiz) {
    const vistos = new Set();
    while (id && !vistos.has(id)) { if (id === raiz) return true; vistos.add(id); id = byId.get(id)?.parent_id; }
    return false;
  }
  const trabajos = tasks.map(t => {
    const propias = filas.filter(f => pertenece(f.task_id, t.id));
    const inicios = propias.map(f => tiempo(f.started_at)).filter(Number.isFinite);
    const inicio = inicios.length ? Math.min(...inicios) : null;
    const cerrada = ['done', 'cancelled'].includes(t.status);
    const fin = cerrada ? t.updated_at : null;
    return { id: t.id, parent_id: t.parent_id, title: t.title, status: t.status,
      inicio: inicio === null ? null : new Date(inicio).toISOString(), fin,
      transcurridoMs: inicio === null ? 0 : Math.max(0, (cerrada ? tiempo(fin) : ahora) - inicio),
      ...resumir(propias, ahora) };
  });
  return { generadoEn: new Date(ahora).toISOString(), total: resumir(filas, ahora), trabajos,
    historicoParcial: historicas.length > 0, tarifas: { fecha: '2026-12-08', fuente: FUENTE },
    nota: 'USD equivalentes de API; no es una factura ni el precio de la membresía. Consumo pendiente mientras el proveedor no lo informe. Tiempos históricos y ejecuciones interrumpidas pueden ser parciales. Los trabajos incluyen sus subtareas; no sumar padres e hijos.' };
}
module.exports = { informe, resumir, valorar, duracionUnida, TARIFAS };

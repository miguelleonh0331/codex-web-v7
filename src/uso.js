'use strict';
/**
 * Uso de las cuentas de un proyecto, para el widget flotante.
 *
 * Un proyecto tiene un proveedor por defecto, pero cada especialista puede
 * usar otro (p. ej. un Jefe Maestro con Codex en un proyecto de Claude): se
 * devuelven todos los proveedores en uso. Para cada uno, la ventana mas
 * reciente entre la del proyecto (lo que vio su sesion) y la de la cuenta
 * del baul asignada (si la hay).
 *
 * Claude: el % lo lee cada 2 min src/claude-usage.js (pagina de uso de
 * Anthropic); los turnos solo lo traen cerca del limite. Codex: codex-usage.js.
 */
const ETIQUETAS = { five_hour: '5 horas', seven_day: '7 días' };

function etiqueta(tipo) {
  if (ETIQUETAS[tipo]) return ETIQUETAS[tipo];
  if (tipo.startsWith('seven_day_')) return `7 días (${tipo.slice(10).replace(/_/g, ' ')})`;
  return tipo;
}

function fila(l, ahora) {
  return {
    tipo: l.tipo,
    etiqueta: etiqueta(l.tipo),
    usado_pct: l.utilizacion === null || l.utilizacion === undefined ? null : Math.round(l.utilizacion * 100),
    reinicia_en: l.reinicia_en || null,
    faltan_seg: l.reinicia_en ? Math.max(0, l.reinicia_en - ahora) : null,
    estado: l.estado || null,
    sobreuso: !!l.sobreuso,
    visto_en: l.visto_en || null
  };
}

/** Une dos listas de ventanas quedandose, por tipo, con la vista mas reciente. */
function unir(a, b) {
  const por = new Map();
  for (const l of [...a, ...b]) {
    const prev = por.get(l.tipo);
    if (!prev || String(l.visto_en || '') > String(prev.visto_en || '')) por.set(l.tipo, l);
  }
  const orden = (t) => (t === 'five_hour' ? 0 : t === 'seven_day' ? 1 : 2);
  return [...por.values()].sort((x, y) => orden(x.tipo) - orden(y.tipo) || x.tipo.localeCompare(y.tipo));
}

function delProyecto(store, proyecto, agentId = null, ahora = Math.floor(Date.now() / 1000)) {
  const base = proyecto.proveedor === 'codex' ? 'codex' : 'claude';
  const agentes = store.listAgents(proyecto.id);
  const provDe = (a) => (a.proveedor === 'codex' || a.proveedor === 'claude' ? a.proveedor : base);
  const enUso = new Set([base, ...agentes.map(provDe)]);
  const cuentas = store.listarCuentas();
  const proveedores = [...enUso].map((prov) => {
    const cuenta = cuentas.find((c) => c.project_id === proyecto.id && c.proveedor === prov && c.estado === 'asignada') || null;
    const limites = unir(store.listarLimites(proyecto.id, prov), cuenta ? store.listarLimitesCuenta(cuenta.id, prov) : [])
      .map((l) => fila(l, ahora));
    return {
      proveedor: prov,
      cuenta: cuenta ? { etiqueta: cuenta.etiqueta, email: cuenta.cuenta_email, plan: cuenta.plan } : null,
      especialistas: agentes.filter((a) => provDe(a) === prov).map((a) => a.name),
      limites
    };
  });
  // El proveedor por defecto solo se enseña si alguien lo usa o hay datos.
  const utiles = proveedores.filter((p) => p.especialistas.length || p.limites.length || p.cuenta);
  if (utiles.length) proveedores.splice(0, proveedores.length, ...utiles);
  // El principal: el del especialista abierto; si no, el que tenga un % que
  // enseñar; si no, el que tenga algun dato; si no, el del proyecto.
  const abierto = agentId ? agentes.find((a) => a.id === agentId) : null;
  const conPct = (p) => p.limites.some((l) => l.usado_pct !== null);
  const principal = (abierto && proveedores.find((p) => p.proveedor === provDe(abierto)))
    || proveedores.find(conPct)
    || proveedores.find((p) => p.limites.length)
    || proveedores.find((p) => p.proveedor === base);
  // El principal primero; los campos de arriba son los suyos (compatibilidad).
  const lista = [principal, ...proveedores.filter((p) => p !== principal)];
  return { proveedor: principal.proveedor, cuenta: principal.cuenta, limites: principal.limites, proveedores: lista };
}

module.exports = { delProyecto, unir, etiqueta };

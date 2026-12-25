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
  const conocido = (x) => ['codex', 'claude', 'deepseek'].includes(x);
  const base = conocido(proyecto.proveedor) ? proyecto.proveedor : 'claude';
  const agentes = store.listAgents(proyecto.id);
  const provDe = (a) => (conocido(a.proveedor) ? a.proveedor : base);
  const enUso = new Set([base, ...agentes.map(provDe)]);
  const cuentas = store.listarCuentas();
  const proveedores = [...enUso].map((prov) => {
    const cuenta = cuentas.find((c) => c.project_id === proyecto.id && c.proveedor === prov && c.estado === 'asignada') || null;
    // Por API key no hay ventanas de uso: las que queden son de la cuenta anterior.
    const limites = cuenta && cuenta.tipo === 'clave' ? [] : unir(store.listarLimites(proyecto.id, prov), cuenta ? store.listarLimitesCuenta(cuenta.id, prov) : [])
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

/**
 * ¿Queda cupo para lanzar un turno de `agente` en `proyecto`? Los mismos
 * topes que la cola (gasto diario global y del proyecto) y la ventana de uso
 * de su proveedor. Devuelve { ok } o { ok: false, motivo }. Sin datos de uso
 * no se bloquea: mejor intentarlo que no hacer nada por no saber.
 */
function cupo(store, cfg, proyecto, agente) {
  const zona = cfg.zonaHoraria;
  const topeDia = Number(cfg.topeGastoDiario) || 0;
  if (topeDia > 0 && store.gastoDelDia(zona).total >= topeDia) return { ok: false, motivo: `se alcanzó el tope de gasto diario (${topeDia} $)` };
  const topeProyecto = Number(proyecto.tope_gasto) || 0;
  if (topeProyecto > 0 && store.gastoDelDia(zona, undefined, proyecto.id).total >= topeProyecto) {
    return { ok: false, motivo: `el proyecto alcanzó su tope de gasto de hoy (${topeProyecto} $)` };
  }
  try {
    const u = delProyecto(store, proyecto, agente.id);
    const prov = u.proveedores.find((x) => x.especialistas.includes(agente.name)) || u.proveedores[0];
    const lleno = ((prov && prov.limites) || []).find((l) => (l.faltan_seg === null || l.faltan_seg > 0)
      && (l.estado === 'rejected' || (l.usado_pct !== null && l.usado_pct >= 100)));
    if (lleno) {
      const quien = ({ codex: 'Codex', deepseek: 'DeepSeek' })[prov.proveedor] || 'Claude';
      const cuando = lleno.faltan_seg ? `; se reinicia en ${lleno.faltan_seg >= 3600 ? `${Math.round(lleno.faltan_seg / 3600)} h` : `${Math.ceil(lleno.faltan_seg / 60)} min`}` : '';
      return { ok: false, motivo: `${quien} sin cupo: la ventana de ${lleno.etiqueta} está al ${lleno.usado_pct ?? 100} %${cuando}` };
    }
  } catch { /* sin datos de uso: no se bloquea por eso */ }
  return { ok: true };
}

module.exports = { delProyecto, unir, etiqueta, cupo };

'use strict';
/**
 * Boton «Probar cuentas»: pregunta por cada sesion del baul sin gastar cuota ni
 * renovarla, y antes y despues se pone al dia con el equipo, para que la que
 * funciona sustituya a la caducada.
 */
const salud = require('./salud-cuentas');
const codexUsage = require('./codex-usage');
const claudeUsage = require('./claude-usage');

const A_LA_VEZ = 3;

async function probarTodas(cfg, store, equipo, { fetchFn = fetch } = {}) {
  await equipo.alDia();
  const deCodex = store.listarCuentas().filter((c) => c.proveedor === 'codex' && c.estado !== 'conectando' && !c.remota);
  const sinRespuesta = [];
  const obrero = async () => {
    for (let c = deCodex.shift(); c; c = deCodex.shift()) {
      const r = await codexUsage.deCuenta(cfg, store, c);
      if (r.error) sinRespuesta.push(c.etiqueta);
    }
  };
  await Promise.all([claudeUsage.actualizarTodos(store, { fetchFn }), ...Array.from({ length: A_LA_VEZ }, obrero)]);
  await equipo.alDia();
  const cuenta = { funciona: 0, caducada: 0, sin_comprobar: 0, fuera: 0 };
  for (const c of store.listarCuentas()) {
    if (c.remota) { cuenta.fuera += 1; continue; }
    const s = salud.deCuenta(store, c);
    if (s) cuenta[s.estado] += 1;
  }
  // Con quien se ha puesto al dia: sin nadie, solo se han mirado las copias de aqui.
  const miembros = store.listarEquipo().filter((m) => m.estado === 'activo');
  return { ...cuenta, sinRespuesta, alDiaCon: miembros.filter((m) => !m.error).map((m) => m.nombre), sinContacto: miembros.filter((m) => m.error).map((m) => m.nombre) };
}

module.exports = { probarTodas };

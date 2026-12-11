'use strict';
const test = require('node:test');
const assert = require('node:assert');
const uso = require('../src/uso');

// Almacen minimo con la forma de los datos reales de zynervox (2026-12-11):
// proyecto de Claude cuyo Jefe Maestro usa Codex.
function almacen({ cuentas = [], limProy = [], limCuenta = [], agentes }) {
  return {
    listAgents: () => agentes,
    listarCuentas: () => cuentas,
    listarLimites: (pid, prov) => limProy.filter((l) => l.project_id === pid && l.proveedor === prov),
    listarLimitesCuenta: (cid, prov) => limCuenta.filter((l) => l.cuenta_id === cid && l.proveedor === prov)
  };
}
const P = { id: 'p1', proveedor: 'claude' };

test('Uso: un especialista con otro proveedor se ve (y es el principal si tiene %)', () => {
  const s = almacen({
    agentes: [{ id: 'jm', name: 'Jefe Maestro', proveedor: 'codex' }],
    limProy: [
      { project_id: 'p1', proveedor: 'codex', tipo: 'seven_day', utilizacion: 0.38, reinicia_en: 2000, visto_en: '2026-12-11T13:31' },
      { project_id: 'p1', proveedor: 'codex', tipo: 'five_hour', utilizacion: 0, reinicia_en: 1500, visto_en: '2026-12-11T13:31' }
    ]
  });
  const d = uso.delProyecto(s, P, null, 1000);
  assert.equal(d.proveedor, 'codex');
  assert.deepEqual(d.limites.map((l) => [l.tipo, l.usado_pct]), [['five_hour', 0], ['seven_day', 38]]);
  assert.deepEqual(d.proveedores.map((p) => p.proveedor), ['codex'], 'claude no se usa y no tiene datos');
});

test('Uso: el especialista abierto manda; la cuenta asignada aporta su vista más reciente', () => {
  const s = almacen({
    agentes: [{ id: 'a', name: 'HTML', proveedor: null }, { id: 'b', name: 'Codex', proveedor: 'codex' }],
    cuentas: [{ id: 'c1', proveedor: 'codex', estado: 'asignada', project_id: 'p1', etiqueta: 'winchun', plan: 'plus' }],
    limProy: [
      { project_id: 'p1', proveedor: 'claude', tipo: 'five_hour', utilizacion: null, reinicia_en: 1500, estado: 'allowed', visto_en: '2026-12-11T13:00' },
      { project_id: 'p1', proveedor: 'codex', tipo: 'five_hour', utilizacion: 0.1, reinicia_en: 1500, visto_en: '2026-12-11T12:00' }
    ],
    limCuenta: [{ cuenta_id: 'c1', proveedor: 'codex', tipo: 'five_hour', utilizacion: 0.25, reinicia_en: 1600, visto_en: '2026-12-11T13:30' }]
  });
  const conClaude = uso.delProyecto(s, P, 'a', 1000);
  assert.equal(conClaude.proveedor, 'claude');
  assert.equal(conClaude.limites[0].usado_pct, null);
  const conCodex = uso.delProyecto(s, P, 'b', 1000);
  assert.equal(conCodex.proveedor, 'codex');
  assert.equal(conCodex.cuenta.etiqueta, 'winchun');
  assert.equal(conCodex.limites[0].usado_pct, 25, 'la vista de la cuenta es más reciente');
  // Sin especialista abierto: el que tiene % que enseñar.
  assert.equal(uso.delProyecto(s, P, null, 1000).proveedor, 'codex');
});

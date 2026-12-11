'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/db');
const { Workflow } = require('../src/workflow');
const { ParteLilit, tipoCambio, frasesDeCambios } = require('../src/lilit-parte');
const { ResumenesJefe } = require('../src/lilit-resumen');
const lilit = require('../src/lilit');

function entorno(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lilit-parte-'));
  const store = new Store(path.join(dir, 'v4.db'));
  new Workflow(store);
  const ts = new Date().toISOString();
  const proyecto = (id, nombre) => store.db.prepare(`INSERT INTO projects (id, name, session_dir, ruta_principal, created_at, updated_at)
    VALUES (?, ?, '/s', '/r', ?, ?)`).run(id, nombre, ts, ts);
  const agente = (id, pid, nombre, jefe = false) => store.db.prepare(`INSERT INTO agents
    (id, project_id, name, instructions, home, workspace, es_arquitecto, created_at, updated_at)
    VALUES (?, ?, ?, 'x', '/h', '/w', ?, ?, ?)`).run(id, pid, nombre, jefe ? 1 : 0, ts, ts);
  proyecto('p1', 'Tienda'); proyecto('p2', 'Blog');
  agente('jefe1', 'p1', 'Jefe Maestro', true); agente('back', 'p1', 'Backend');
  agente('jefe2', 'p2', 'Jefe Maestro', true); agente('redac', 'p2', 'Redactor');
  const tarea = (id, pid, owner, titulo, status, hace = 0) => {
    const f = new Date(Date.now() - hace).toISOString();
    store.db.prepare(`INSERT INTO work_tasks (id, project_id, owner_id, created_by, title, instructions, acceptance,
      status, created_at, updated_at) VALUES (?, ?, ?, 'jefe', ?, 'i', 'a', ?, ?, ?)`).run(id, pid, owner, titulo, status, f, f);
  };
  const estado = (id, status) => store.db.prepare('UPDATE work_tasks SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), id);
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, tarea, estado };
}

test('Tipos de cambio: solo cuenta lo que interesa al usuario', () => {
  assert.equal(tipoCambio('running', 'done'), 'terminada');
  assert.equal(tipoCambio('running', 'attention'), 'tuya');
  assert.equal(tipoCambio(undefined, 'pending'), 'nueva');
  assert.equal(tipoCambio('queued', 'running'), 'empezo');
  assert.equal(tipoCambio('running', 'validating'), null);
  assert.equal(tipoCambio('done', 'done'), null);
  assert.deepEqual(frasesDeCambios([
    { tipo: 'terminada', titulo: 'A' }, { tipo: 'terminada', titulo: 'B' }, { tipo: 'tuya', titulo: 'C' }
  ]), ['Necesita tu prueba: C.', 'Terminaron 2 tareas: A y B.']);
});

test('El parte es del proyecto pedido y no repite lo ya contado', (t) => {
  const { store, tarea, estado } = entorno(t);
  const parte = new ParteLilit({ store });
  tarea('t1', 'p1', 'back', 'Desplegar tienda', 'running');
  tarea('t2', 'p1', 'back', 'Probar pagos', 'attention');
  tarea('t3', 'p2', 'redac', 'Escribir articulo', 'running');
  tarea('vieja', 'p1', 'back', 'Tarea de la semana pasada', 'done', 7 * 24 * 3600 * 1000);

  const a = parte.parte('p1');
  assert.equal(a.proyecto, 'Tienda');
  // Primera vez: lo del ultimo dia, nada del otro proyecto ni lo viejo.
  assert.deepEqual(a.cambios.map((c) => c.id).sort(), ['t1', 't2']);
  assert.ok(a.novedades.some((f) => f.includes('Probar pagos')));
  assert.ok(!JSON.stringify(a.novedades).includes('Escribir articulo'));
  assert.ok(a.hayNovedades);
  // Checklist: pendiente de ti, en curso y hecho, solo de este proyecto.
  assert.deepEqual(a.checklist.tuyo.map((i) => i.id), ['t2']);
  assert.deepEqual(a.checklist.enCurso.map((i) => i.id), ['t1']);
  assert.deepEqual(a.checklist.hecho.map((i) => i.id), ['vieja']);
  assert.equal(a.checklist.enCurso[0].quien, 'Backend');
  // El otro proyecto solo aparece como cuenta.
  assert.deepEqual(a.otros.map((o) => [o.nombre, o.n, o.nuevo]), [['Blog', 1, true]]);

  parte.marcarVisto('p1', a.marca);
  const b = parte.parte('p1');
  assert.equal(b.cambios.length, 0);
  assert.equal(b.hayNovedades, false, 'sin cambios no hay noticias, ni la de Blog otra vez');
  assert.equal(b.otros[0].nuevo, false);
  assert.ok(b.vistoEn);
  assert.equal(b.checklist.tuyo[0].nuevo, false);

  estado('t1', 'done');
  const c = parte.parte('p1');
  assert.deepEqual(c.novedades, ['Terminó: Desplegar tienda.']);
  assert.equal(c.checklist.hecho[0].id, 't1');
  assert.equal(c.checklist.hecho[0].nuevo, true);

  // Un paso interno (validando) no es noticia.
  parte.marcarVisto('p1', c.marca);
  tarea('t4', 'p1', 'back', 'Revisar logs', 'validating');
  parte.marcarVisto('p1', parte.parte('p1').marca);
  estado('t4', 'review');
  assert.equal(parte.parte('p1').cambios.length, 0);
});

test('Avisos por proyecto: los de otro proyecto no salen y no se repiten', (t) => {
  const { store } = entorno(t);
  const ts = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  store.db.prepare(`INSERT INTO turns (agent_id, prompt, origin, status, created_at, started_at)
    VALUES ('redac', 'x', 'user', 'running', ?, ?)`).run(ts, ts);
  store.db.prepare(`INSERT INTO turns (agent_id, prompt, origin, status, created_at)
    VALUES ('back', 'x', 'user', 'esperando_cuota', ?)`).run(ts);

  assert.equal(lilit.auditar(store, {}, {}, { projectId: 'p1' }).filter((h) => h.tipo === 'atascado').length, 0);
  assert.equal(lilit.auditar(store, {}, {}, { projectId: 'p2' }).filter((h) => h.tipo === 'atascado').length, 1);
  assert.equal(lilit.auditar(store, {}, {}, { projectId: 'p2' }).filter((h) => h.tipo === 'cuota').length, 0);
  assert.equal(lilit.actividad(store, 'p1').esperandoCuota, 1);
  assert.equal(lilit.actividad(store, 'p2').esperandoCuota, 0);
  // Sin proyecto se sigue viendo todo, como antes.
  assert.equal(lilit.auditar(store, {}, {}).filter((h) => h.tipo === 'atascado').length, 1);

  const parte = new ParteLilit({ store });
  const a = parte.parte('p1');
  assert.deepEqual(a.hallazgosNuevos.map((h) => h.tipo), ['cuota']);
  parte.marcarVisto('p1', a.marca);
  assert.equal(parte.parte('p1').hallazgosNuevos.length, 0);
});

test('Un especialista que pide aprobacion entra en lo pendiente de ti', (t) => {
  const { store } = entorno(t);
  store.addMessage('back', 'assistant', 'Tengo el cambio listo, necesito tu aprobacion para subirlo.', { turn_id: 1 });
  const a = new ParteLilit({ store }).parte('p1');
  const item = a.checklist.tuyo.find((i) => i.estado === 'aprobacion');
  assert.ok(item);
  assert.equal(item.titulo, 'Backend espera tu respuesta');
  assert.equal(item.nuevo, true);
});

test('Resumenes de Jefe Maestro por proyecto', async (t) => {
  const { store } = entorno(t);
  const r = new ResumenesJefe({ cfg: {}, store, intervaloMs: 0, hayModelo: () => false }).iniciar();
  store.addMessage('jefe1', 'assistant', 'Tienda desplegada.', { turn_id: 1 });
  store.addMessage('jefe2', 'assistant', 'Articulo publicado.', { turn_id: 2 });
  await r.ronda();
  assert.equal(r.noOidos(10, 'p1').length, 1);
  assert.equal(r.noOidos(10).length, 2);
  assert.deepEqual(r.noOidosPorProyecto(), { p1: 1, p2: 1 });

  const parte = new ParteLilit({ store, resumenes: r });
  const a = parte.parte('p1');
  assert.equal(a.resumenes.length, 1);
  assert.match(a.resumenes[0].resumen, /Tienda/);
  assert.deepEqual(a.otros.map((o) => [o.nombre, o.n]), [['Blog', 1]]);
});

test('marcarVisto rechaza una marca vacia', (t) => {
  const { store } = entorno(t);
  assert.throws(() => new ParteLilit({ store }).marcarVisto('p1', null), /Falta la marca/);
});

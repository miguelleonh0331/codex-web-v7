'use strict';
/** Panel del proyecto: indicadores, skills y operaciones concedidas. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/db');
const { Workflow } = require('../src/workflow');
const { panel, operacionesDe, leerSkill } = require('../src/panel-proyecto');

function entorno(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-'));
  const store = new Store(path.join(dir, 'v4.db'));
  new Workflow(store);
  const ts = new Date().toISOString();
  const sesion = path.join(dir, 'sesion');
  store.db.prepare(`INSERT INTO projects (id, name, session_dir, ruta_principal, tope_gasto, created_at, updated_at)
    VALUES ('p1', 'Tienda', ?, ?, 10, ?, ?), ('p2', 'Blog', '/s', '/r', NULL, ?, ?)`).run(sesion, path.join(dir, 'ruta'), ts, ts, ts, ts);
  store.db.prepare(`INSERT INTO agents (id, project_id, name, instructions, home, workspace, es_arquitecto, created_at, updated_at)
    VALUES ('jefe1', 'p1', 'Jefe Maestro', 'x', '/h', '/w', 1, ?, ?), ('back', 'p1', 'Backend', 'x', '/h', '/w', 0, ?, ?),
           ('red', 'p2', 'Redactor', 'x', '/h', '/w', 0, ?, ?)`).run(ts, ts, ts, ts, ts, ts);
  const tarea = (id, pid, status, horas = 0, parent = null) => {
    const creada = new Date(Date.now() - (horas + 1) * 3600e3).toISOString();
    const cambio = new Date(Date.now() - horas * 3600e3).toISOString();
    store.db.prepare(`INSERT INTO work_tasks (id, project_id, parent_id, owner_id, created_by, title, instructions, acceptance,
      status, created_at, updated_at) VALUES (?, ?, ?, 'back', 'jefe', ?, 'i', 'a', ?, ?, ?)`)
      .run(id, pid, parent, `Tarea ${id}`, status, creada, cambio);
  };
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, dir, sesion, tarea };
}

test('Indicadores del proyecto: te esperan, tareas, éxito y gasto', (t) => {
  const { store, tarea } = entorno(t);
  tarea('a', 'p1', 'attention');
  tarea('b', 'p1', 'running');
  tarea('c', 'p1', 'done');
  tarea('d', 'p1', 'done');
  tarea('e', 'p1', 'error');
  tarea('sub', 'p1', 'done', 0, 'c');
  tarea('vieja', 'p1', 'done', 24 * 30);
  tarea('otro', 'p2', 'running');
  const turno = store.enqueueTurn({ agentId: 'back', prompt: 'x', origin: 'user' });
  store.markTurnRunning(turno, { proveedor: 'claude', modelo: 'm' });
  store.finishTurn(turno, { status: 'done', cost: 1.25 });

  const d = panel(store, { zonaHoraria: 'UTC' }, 'p1', { teEspera: (a) => a.id === 'back' });
  assert.equal(d.proyecto, 'Tienda');
  assert.deepEqual(d.jefe, { id: 'jefe1', nombre: 'Jefe Maestro' });
  assert.deepEqual(d.teEsperan, { total: 2, pruebas: 1, preguntas: 1 });
  assert.equal(d.tareas.abiertas, 2, 'attention y running, no las del otro proyecto');
  assert.equal(d.tareas.enMarcha, 1);
  assert.equal(d.tareas.hechasHoy, 3);
  assert.equal(d.tareas.falladasHoy, 1);
  // Exito sobre tareas principales de 7 dias: c y d bien, e mal.
  assert.equal(d.exito.cerradas, 3);
  assert.equal(d.exito.pct, 67);
  assert.equal(d.exito.mediaMin, 60);
  assert.equal(d.gasto.hoy, 1.25);
  assert.equal(d.gasto.semana, 1.25);
  assert.equal(d.gasto.tope, 10);
  assert.equal(d.gasto.dias.length, 7);
  assert.equal(d.cuota, null, 'sin limites registrados');
  assert.equal(panel(store, {}, 'nada'), null);
});

test('Skills: se leen de la sesión y del proyecto, sin duplicados', (t) => {
  const { store, dir, sesion } = entorno(t);
  const skill = (base, nombre, cuerpo) => {
    fs.mkdirSync(path.join(base, nombre), { recursive: true });
    fs.writeFileSync(path.join(base, nombre, 'SKILL.md'), cuerpo);
  };
  skill(path.join(sesion, 'skills'), 'desplegar', '---\nname: desplegar\ndescription: "Publica la web"\n---\n# x');
  skill(path.join(dir, 'ruta', '.claude', 'skills'), 'logs', '---\r\nname: revisar-logs\r\ndescription: Lee logs\r\n---\r\n');
  skill(path.join(dir, 'ruta', '.claude', 'skills'), 'repetida', '---\nname: desplegar\ndescription: otra\n---\n');
  fs.mkdirSync(path.join(sesion, 'skills', 'sin-skill-md'), { recursive: true });
  // Sincronizadas desde la cuenta de Claude: dos niveles mas abajo.
  skill(path.join(sesion, 'skills', 'synced', 'abc_123'), 'pdf', "---\nname: pdf\ndescription: 'Lee PDF y el ''texto'' de dentro'\n---\n");
  // Las carpetas ocultas son del CLI.
  skill(path.join(sesion, 'skills', '.system'), 'interna', '---\nname: interna\ndescription: no\n---\n');
  const d = panel(store, {}, 'p1');
  assert.deepEqual(d.skills.map((s) => [s.nombre, s.descripcion]),
    [['desplegar', 'Publica la web'], ['pdf', "Lee PDF y el 'texto' de dentro"], ['revisar-logs', 'Lee logs']]);
  assert.equal(leerSkill(path.join(dir, 'no-existe', 'SKILL.md')), null);
});

test('Operaciones: solo las concedidas en ese proyecto', (t) => {
  const { dir } = entorno(t);
  const f = path.join(dir, 'grants.json');
  fs.writeFileSync(f, JSON.stringify([
    { projectId: 'p1', agentId: 'back', taskId: 't', operations: ['status', 'publish'] },
    { projectId: 'p1', agentId: 'otro', taskId: 't', operations: ['status', 'start'] },
    { projectId: 'p2', agentId: 'red', taskId: 't', operations: ['install'] }
  ]));
  assert.deepEqual(operacionesDe('p1', f).sort(), ['publish', 'start', 'status']);
  assert.deepEqual(operacionesDe('p3', f), []);
  assert.deepEqual(operacionesDe('p1', path.join(dir, 'no-hay.json')), []);
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { construirTablero } = require('../public/board-datos');

const chief = { id: 'jefe', name: 'Jefe Maestro', es_arquitecto: 1, status: 'idle' };
const a = { id: 'a', name: 'Backend', status: 'idle' };
const b = { id: 'b', name: 'Frontend', status: 'idle' };

function tablero(parcial) {
  return construirTablero({
    agents: [chief, a, b], tasks: [], notices: [], mailbox: [], claims: [], esperando: [], umbralCompactar: 85,
    ...parcial
  });
}

test('un agente sin tareas abiertas queda en base', () => {
  const t = tablero({});
  const back = t.agentes.find(x => x.id === 'a');
  assert.equal(back.room, 'base');
  assert.equal(back.estado, 'idle');
  assert.equal(back.seated, true);
  assert.equal(t.salas.size, 0);
});

test('tarea en ejecucion manda al agente a la sala de trabajo', () => {
  const t = tablero({ tasks: [{ id: 't1', owner_id: 'a', parent_id: null, title: 'Construir API', status: 'running', dependencies: [] }] });
  const back = t.agentes.find(x => x.id === 'a');
  assert.equal(back.room, 'work');
  assert.equal(back.estado, 'running');
  assert.equal(back.tareaFoco.id, 't1');
  assert.ok(t.salas.has('work'));
});

test('bloqueo por dependencia nombra quien debe entregar y en que estado esta', () => {
  const t = tablero({
    tasks: [
      { id: 't1', owner_id: 'a', parent_id: null, title: 'Definir contrato', status: 'running', dependencies: [] },
      { id: 't2', owner_id: 'b', parent_id: null, title: 'Construir pantallas', status: 'blocked', dependencies: ['t1'] }
    ]
  });
  const front = t.agentes.find(x => x.id === 'b');
  assert.equal(front.room, 'archive');
  assert.equal(front.estado, 'waiting');
  assert.match(front.bloqueo, /Definir contrato/);
  assert.match(front.bloqueo, /Backend/);
});

test('un aviso attention pone al agente en atencion con la pregunta real, opciones incluidas', () => {
  const t = tablero({
    tasks: [{ id: 't1', owner_id: 'a', parent_id: null, title: 'Elegir método', status: 'attention', dependencies: [] }],
    notices: [{ id: 'n1', task_id: 't1', kind: 'attention', title: 'Necesita tu prueba', body: '¿Correo o enlace?', opciones: ['Correo', 'Enlace'] }]
  });
  const back = t.agentes.find(x => x.id === 'a');
  assert.equal(back.room, 'blocked');
  assert.equal(back.estado, 'human');
  assert.equal(back.pregunta.body, '¿Correo o enlace?');
  assert.deepEqual(back.pregunta.opciones, ['Correo', 'Enlace']);
});

test('cuota agotada manda a atencion y gana a cualquier tarea abierta (precedencia)', () => {
  const t = tablero({
    tasks: [{ id: 't1', owner_id: 'a', parent_id: null, title: 'Construir API', status: 'running', dependencies: [] }],
    esperando: [{ agente: 'a', proximo: '2026-12-01T20:00:00Z', reintentos: 2 }]
  });
  const back = t.agentes.find(x => x.id === 'a');
  assert.equal(back.estado, 'quota');
  assert.equal(back.room, 'blocked');
  assert.match(back.bloqueo, /reintento 3/);
});

test('mensaje en buzon sin recoger (queued) pone a los dos en reunion', () => {
  const t = tablero({
    mailbox: [{ id: 1, from_agent: 'a', to_agent: 'b', from_name: 'Backend', to_name: 'Frontend', body: 'contrato v1', status: 'queued' }]
  });
  const back = t.agentes.find(x => x.id === 'a'), front = t.agentes.find(x => x.id === 'b');
  assert.equal(back.estado, 'meeting'); assert.equal(back.room, 'sync');
  assert.equal(front.estado, 'meeting'); assert.equal(front.room, 'sync');
  assert.match(back.detalle, /contrato v1/);
});

test('un mensaje ya entregado no cuenta como reunion activa', () => {
  const t = tablero({
    mailbox: [{ id: 1, from_agent: 'a', to_agent: 'b', from_name: 'Backend', to_name: 'Frontend', body: 'listo', status: 'delivered' }]
  });
  assert.equal(t.agentes.find(x => x.id === 'a').estado, 'idle');
});

test('datos de otro proyecto no contaminan: mailbox, claims y esperando se acotan por id', () => {
  const t = tablero({
    mailbox: [{ id: 1, from_agent: 'extraño', to_agent: 'otro', status: 'queued', body: 'x' }],
    claims: [{ path: '/x', agent_id: 'extraño' }],
    esperando: [{ agente: 'extraño', proximo: null, reintentos: 0 }]
  });
  assert.equal(t.agentes.find(x => x.id === 'a').estado, 'idle');
  assert.equal(t.reservas.length, 0);
});

test('reservas de archivo del propio proyecto se listan en el agente', () => {
  const t = tablero({ claims: [{ path: '/srv/proyectos/x/api.js', agent_id: 'a', note: 'editando', created_at: 'hoy' }] });
  const back = t.agentes.find(x => x.id === 'a');
  assert.equal(back.reservas.length, 1);
  assert.equal(back.reservas[0].path, '/srv/proyectos/x/api.js');
});

test('contexto alto es una bandera, no cambia la sala por si sola', () => {
  const alto = { ...a, contexto: { usado: 180000, ventana: 200000, pct: 90 } };
  const t = construirTablero({ agents: [chief, alto, b], tasks: [], notices: [], mailbox: [], claims: [], esperando: [], umbralCompactar: 85 });
  const back = t.agentes.find(x => x.id === 'a');
  assert.equal(back.contextoAlto, true);
  assert.equal(back.room, 'base');
});

test('no se cierra solo porque todos esten en base: falta validar y hay un aviso', () => {
  const t = tablero({
    tasks: [{ id: 't1', owner_id: 'jefe', parent_id: null, title: 'Reservas', status: 'review', dependencies: [] }],
    notices: [{ id: 'n1', task_id: 't1', kind: 'error', title: 'x', body: 'y', opciones: [] }]
  });
  assert.equal(t.cierre.terminado, false);
  assert.ok(t.cierre.motivos.some(m => /review|coordinando/i.test(m) || /aviso/.test(m)));
});

test('cierre real: tarea raiz done, sin avisos, todos en base', () => {
  const t = tablero({ tasks: [{ id: 't1', owner_id: 'jefe', parent_id: null, title: 'Reservas', status: 'done', dependencies: [] }] });
  assert.equal(t.cierre.terminado, true);
  assert.deepEqual(t.cierre.motivos, []);
});

test('sin ningun encargo creado, nunca aparece terminado', () => {
  const t = tablero({});
  assert.equal(t.cierre.terminado, false);
  assert.match(t.cierre.motivos[0], /ningún encargo/);
});

test('es una funcion pura: la misma entrada da siempre la misma salida (sin importar cuantas veces se llame)', () => {
  const entrada = {
    agents: [chief, a, b],
    tasks: [{ id: 't1', owner_id: 'a', parent_id: null, title: 'X', status: 'running', dependencies: [] }],
    notices: [], mailbox: [], claims: [], esperando: [], umbralCompactar: 85
  };
  const uno = construirTablero(entrada);
  const dos = construirTablero(entrada);
  const tres = construirTablero(entrada);
  assert.deepEqual(JSON.parse(JSON.stringify(uno)), JSON.parse(JSON.stringify(dos)));
  assert.deepEqual(JSON.parse(JSON.stringify(dos)), JSON.parse(JSON.stringify(tres)));
});

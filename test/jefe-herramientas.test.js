'use strict';
// Herramientas de Jefe Maestro: programar una sola vez y parar a un especialista.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const { Programadas } = require('../src/programadas');
const workflowHttp = require('../src/workflow-http');
const { herramientasJefe, paradaPermitida, PARADAS_POR_HORA } = workflowHttp;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jefe-'));
  const store = new Store(path.join(dir, 'test.db'));
  store.createProject({ id: 'p', name: 'p', proveedor: 'claude', sessionDir: dir + '/s', rutaPrincipal: '/jefe-test' });
  store.createProject({ id: 'q', name: 'q', proveedor: 'claude', sessionDir: dir + '/s2', rutaPrincipal: '/jefe-test-2' });
  const agente = (id, projectId = 'p', chief = false) => store.createAgent({ id, projectId, name: id, instructions: 't', home: dir, workspace: dir, esArquitecto: chief });
  const chief = agente('chief', 'p', true); agente('qa'); agente('otro'); agente('ajeno', 'q'); agente('jefe-q', 'q', true);
  const reloj = { ms: Date.parse('2026-12-11T15:00:00Z') };
  const prog = new Programadas(store, { zonaHoraria: 'America/Lima' }, { ahora: () => reloj.ms });
  const llamadas = [];
  const orq = {
    detener: (id) => { llamadas.push(['detener', id]); return { en_curso: 1, en_cola: 2 }; },
    notificar: (tipo, a, extra) => { llamadas.push(['notificar', tipo, a.id, extra.motivo]); }
  };
  t.after(() => { try { store.db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const actor = store.getAgent('chief');
  const turn = { id: 1, origin: 'workflow', agent_id: 'chief' };
  const usa = (op, body, extra = {}) => herramientasJefe(op, { actor: extra.actor || actor, turn: extra.turn || turn, body, store, orq });
  return { store, prog, reloj, llamadas, usa, actor, turn, chief };
}

test('programar_una_vez: Jefe Maestro programa, lista y cancela; los demás no', (t) => {
  const { usa, store, prog } = fixture(t);
  const r = usa('programar_una_vez', { owner: 'qa', instrucciones: 'revisa el servicio nginx', enMinutos: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.especialista, 'qa');
  assert.equal(r.saleEn, '2026-12-11T15:10:00.000Z');
  assert.equal(prog.get(r.id).creada_por, 'chief');
  assert.deepEqual(usa('programar_lista', {}).map((x) => x.id), [r.id]);
  // Un especialista cualquiera no puede.
  const qa = store.getAgent('qa');
  assert.throws(() => usa('programar_una_vez', { owner: 'qa', instrucciones: 'x', enMinutos: 5 }, { actor: qa }), /solo de Jefe Maestro/);
  // Ni a un especialista de otro proyecto.
  assert.throws(() => usa('programar_una_vez', { owner: 'ajeno', instrucciones: 'x', enMinutos: 5 }), /no disponible/);
  // Cancelar.
  assert.deepEqual(usa('programar_cancelar', { id: r.id }), { ok: true, cancelada: r.id });
  assert.equal(usa('programar_lista', {}).length, 0);
  // No cancela las periódicas del usuario ni las de otro proyecto.
  const diaria = prog.crear('p', { agentId: 'qa', prompt: 'diaria', cuando: 'diaria', hora: '03:00' });
  assert.throws(() => usa('programar_cancelar', { id: diaria.id }), /una sola vez/);
  const ajena = prog.crear('q', { agentId: 'ajeno', prompt: 'ajena', cuando: 'una_vez', enMinutos: 5 });
  assert.throws(() => usa('programar_cancelar', { id: ajena.id }), /no es de este proyecto/);
  assert.throws(() => usa('operacion_rara', {}), /desconocida/);
});

test('programar_una_vez: un turno lanzado por una programada no encadena otras', (t) => {
  const { usa, prog } = fixture(t);
  assert.throws(() => usa('programar_una_vez', { owner: 'qa', instrucciones: 'x', enMinutos: 5 }, { turn: { id: 2, origin: 'programada', agent_id: 'chief' } }), /no puede programar otras/);
  assert.equal(prog.lista('p').length, 0);
});

test('parar_especialista: detiene, deja rastro, avisa y respeta los límites', (t) => {
  const { usa, store, llamadas, actor } = fixture(t);
  assert.throws(() => usa('parar_especialista', { especialista: 'qa', motivo: '' }), /motivo/);
  assert.throws(() => usa('parar_especialista', { especialista: 'chief', motivo: 'me paro yo' }), /pararte a ti mismo/);
  assert.throws(() => usa('parar_especialista', { especialista: 'ajeno', motivo: 'de otro proyecto' }), /no disponible/);
  assert.throws(() => usa('parar_especialista', { especialista: 'qa', motivo: 'colgado' }, { actor: store.getAgent('qa') }), /solo de Jefe Maestro/);

  const r = usa('parar_especialista', { especialista: 'qa', motivo: 'lleva 40 minutos colgado sin salida' });
  assert.equal(r.ok, true);
  assert.equal(r.turnoEnCursoParado, 1);
  assert.equal(r.tareasEnColaDescartadas, 2);
  assert.deepEqual(llamadas, [['detener', 'qa'], ['notificar', 'parado', 'qa', 'lleva 40 minutos colgado sin salida']]);
  const msg = store.db.prepare("SELECT body FROM messages WHERE agent_id='qa' AND role='system' ORDER BY id DESC LIMIT 1").get();
  assert.match(msg.body, /Jefe Maestro detuvo tu trabajo: lleva 40 minutos/);
  const ev = store.db.prepare("SELECT data FROM events WHERE kind='agente.parado_por_jefe'").get();
  assert.equal(JSON.parse(ev.data).por, actor.id);
  // Una parada también sin tocar la cola de los demás: solo se llamó con «qa».
  assert.equal(llamadas.filter((l) => l[0] === 'detener').length, 1);
});

test('parar_especialista: tope de paradas por hora y por proyecto', () => {
  const ahora = Date.now();
  for (let i = 0; i < PARADAS_POR_HORA; i += 1) assert.equal(paradaPermitida('tope-p', ahora), true);
  assert.equal(paradaPermitida('tope-p', ahora), false, 'la siguiente se rechaza');
  assert.equal(paradaPermitida('tope-otro', ahora), true, 'otro proyecto no se ve afectado');
  assert.equal(paradaPermitida('tope-p', ahora + 3600001), true, 'pasada la hora vuelve a valer');
});

test('el puente MCP anuncia las herramientas nuevas y las enruta al servidor', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'bridge', 'mcp-server.js'), 'utf8');
  for (const n of ['programar_una_vez', 'programar_lista', 'programar_cancelar', 'parar_especialista']) {
    assert.match(src, new RegExp(`name: '${n}'`), n);
    assert.match(src, new RegExp(`'${n}'[,\\]]`), `${n} enrutada`);
  }
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'runner.js'), 'utf8'), /parar_especialista/);
});

// La ruta /api/internal/workflow con un turno de verdad en marcha: el cableado completo, sin lanzar ningún CLI.
test('/api/internal/workflow enruta las herramientas nuevas con el turno activo y le pasa el orquestador', async (t) => {
  const { store, llamadas, prog } = fixture(t);
  const turnId = store.enqueueTurn({ agentId: 'chief', prompt: 'x', origin: 'user' });
  store.markTurnRunning(turnId);
  const orq = { detener: (id) => { llamadas.push(['detener', id]); return { en_curso: 0, en_cola: 0 }; }, notificar: (tipo, a) => llamadas.push(['notificar', tipo, a.id]) };
  const llama = async (cuerpo, agentId = 'chief') => {
    let respuesta = null;
    const json = (res, status, data) => { respuesta = { status, data }; };
    const ok = await workflowHttp.internal({ req: {}, res: {}, url: new URL('http://x/api/internal/workflow'),
      store, readBody: async () => ({ agentId, turnId, ...cuerpo }), json, orq });
    assert.equal(ok, true);
    return respuesta;
  };
  const a = await llama({ operation: 'programar_una_vez', owner: 'qa', instrucciones: 'revisa', enMinutos: 5 });
  assert.equal(a.status, 200, JSON.stringify(a));
  assert.equal(a.data.result.especialista, 'qa');
  assert.equal(prog.lista('p').length, 1);
  const b = await llama({ operation: 'parar_especialista', especialista: 'otro', motivo: 'ya no hace falta' });
  assert.equal(b.status, 200, JSON.stringify(b));
  assert.deepEqual(llamadas, [['detener', 'otro'], ['notificar', 'parado', 'otro']]);
  const c = await llama({ operation: 'parar_especialista', especialista: 'qa', motivo: '' });
  assert.equal(c.status, 400);
  assert.match(c.data.error, /motivo/);
  // Un turno en modo plan solo puede mirar: no programa ni para.
  store.db.prepare("UPDATE turns SET modo='plan' WHERE id=?").run(turnId);
  const d = await llama({ operation: 'programar_una_vez', owner: 'qa', instrucciones: 'x', enMinutos: 5 });
  assert.equal(d.status, 400);
  assert.match(d.data.error, /Modo plan/);
  const e = await llama({ operation: 'parar_especialista', especialista: 'qa', motivo: 'plan' });
  assert.equal(e.status, 400);
});

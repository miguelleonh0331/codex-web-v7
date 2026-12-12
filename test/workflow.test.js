'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const { pair } = require('../src/workflow');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-test-'));
  const dbPath = path.join(dir, 'test.db');
  const store = new Store(dbPath);
  for (const id of ['p','other']) store.createProject({ id, name: id, proveedor: 'claude', sessionDir: dir + '/' + id, rutaPrincipal: dir });
  const agent = (id, projectId, chief = false) => store.createAgent({ id, projectId, name: id, instructions: 'test', home: dir, workspace: dir, esArquitecto: chief });
  const chief = agent('chief','p',true), a = agent('a','p'), b = agent('b','p'), outsider = agent('outside','other',true);
  t.after(() => { try { store.db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const create = (owner, extra = {}) => store.workflow.create(chief, { title: 'Trabajo', acceptance: 'Prueba verificable', owner: owner.id, ...extra });
  const start = task => {
    const turn = store.enqueueTurn({ agentId: task.owner_id, prompt: task.title, origin: 'task', taskId: task.id });
    store.workflow.attach(task, turn); store.markTurnRunning(turn); return turn;
  };
  const complete = (owner, task, turn) => {
    store.workflow.update(owner, task.id, { action: 'complete', result: 'Resultado', evidence: 'assertions passed' }, turn);
    store.finishTurn(turn, { status: 'done', result: 'Resultado', sessionId: 'session-' + owner.id });
  };
  return { store, wf: store.workflow, chief, a, b, outsider, create, start, complete, dbPath };
}

test('separa mensajes y sesiones por pareja y conserva el chat del usuario', t => {
  const { store, wf, chief, a, b } = fixture(t);
  store.addMessage(chief.id, 'user', 'solo usuario');
  store.queueMail({ fromAgent: chief.id, toAgent: a.id, body: 'solo A', chainId: 'c', hop: 0 });
  store.queueMail({ fromAgent: chief.id, toAgent: b.id, body: 'solo B', chainId: 'c', hop: 0 });
  assert.deepEqual(wf.conversation(chief).map(m => m.body), ['solo usuario']);
  assert.deepEqual(wf.conversation(chief, pair(chief.id,a.id)).map(m => m.body), ['solo A']);
  store.addMessage(a.id, 'peer', 'solo A', { mailbox_id: 1 });
  store.addMessage(a.id, 'assistant', 'respuesta de A', { conversation_id: pair(chief.id,a.id) });
  assert.deepEqual(wf.conversation(chief, pair(chief.id,a.id)).map(m => m.body), ['solo A','respuesta de A']);
  assert.deepEqual(wf.conversation(a, pair(chief.id,a.id)).map(m => m.body), ['solo A','respuesta de A']);
  wf.saveSession(chief.id, 'user', 'user-session');
  wf.saveSession(chief.id, pair(chief.id,a.id), 'a-session');
  assert.equal(wf.session(chief.id,'user'), 'user-session');
  assert.equal(wf.session(chief.id,pair(chief.id,b.id)), null);
});

test('espera dependencias, entrega resultados y programa cada tarea una sola vez', t => {
  const { store, wf, a, b, create, complete } = fixture(t);
  const first = create(a), second = create(b, { dependencies: [first.id] });
  wf.tick(); wf.tick();
  assert.equal(wf.get(first.id,'p').attempt, 1);
  assert.equal(wf.get(second.id,'p').status, 'pending');
  const turn = wf.get(first.id,'p').turn_id; store.markTurnRunning(turn);
  complete(a, first, turn); wf.tick();
  const next = wf.get(second.id,'p');
  assert.equal(next.status, 'queued');
  assert.match(store.getTurn(next.turn_id).prompt, /assertions passed/);
});

test('rechaza dependencias, responsables y actualizaciones entre proyectos', t => {
  const { wf, chief, a, outsider, create, start } = fixture(t);
  const foreign = wf.create(outsider, { title: 'Ajena', owner: outsider.id, acceptance: 'test' });
  assert.throws(() => create(a, { dependencies: [foreign.id] }), /Dependencia/);
  assert.throws(() => create(outsider), /Responsable/);
  assert.throws(() => wf.create(a, { title: 'No soy jefe' }), /Jefe Maestro/);
  const task = create(a), turn = start(task);
  assert.throws(() => wf.update(outsider, task.id, { action: 'complete' }, turn), /alcance/);
  assert.throws(() => wf.update(chief, task.id, { action: 'complete' }, turn), /Turno/);
});

test('no anuncia 100 % con subtareas pendientes ni sin evidencia', t => {
  const { wf, chief, a, create, start, complete } = fixture(t);
  const root = create(chief), child = create(a, { parentId: root.id });
  const rootTurn = start(root);
  assert.throws(() => wf.update(chief, root.id, { action:'complete', result:'ok', evidence:'test' }, rootTurn), /subtareas/);
  complete(a, child, start(child));
  assert.throws(() => wf.update(chief, root.id, { action:'complete', result:'ok' }, rootTurn), /evidencia/);
  wf.update(chief, root.id, { action:'complete', result:'ok', evidence:'test' }, rootTurn);
  assert.notEqual(wf.get(root.id,'p').status, 'done');
  wf.store.finishTurn(rootTurn, { status:'done', result:'ok' });
  assert.equal(wf.get(root.id,'p').status, 'done');
  wf.store.finishTurn(rootTurn, { status:'done', result:'ok' });
  assert.equal(wf.get(root.id,'p').status, 'done');
  // Lo que termina bien no deja aviso (pedido del usuario, 2026-12-12).
  assert.equal(wf.notices('p').length, 0);
});

test('los avisos «completado al 100 %» antiguos ya no se muestran', t => {
  const { wf, chief, create } = fixture(t);
  const task = create(chief);
  wf.notice(task, 'completed', 'Trabajo completado al 100 %', 'viejo');
  wf.notice(task, 'error', 'Trabajo bloqueado', 'sigue saliendo');
  assert.deepEqual(wf.notices('p').map(n => n.kind), ['error']);
});

test('la petición humana persiste, exige respuesta y reanuda con su resultado', t => {
  const { wf, a, create, start, store } = fixture(t);
  const task = create(a), turn = start(task);
  wf.update(a, task.id, { action:'attention', result:'Llama y confirma si escuchas audio.' }, turn);
  store.finishTurn(turn, { status:'done', result:'Esperando llamada' });
  const notice = wf.notices('p')[0];
  assert.equal(wf.get(task.id,'p').status, 'attention');
  assert.throws(() => wf.resolveNotice('other',notice.id,'ok'), /disponible/);
  assert.throws(() => wf.resolveNotice('p',notice.id,''), /resultado/);
  wf.resolveNotice('p',notice.id,'Audio correcto'); wf.tick();
  assert.equal(wf.notices('p').length, 0);
  assert.match(store.getTurn(wf.get(task.id,'p').turn_id).prompt, /Audio correcto/);
});

test('el especialista suelta su hilo al cerrar la subtarea; Jefe Maestro conserva el suyo', t => {
  const { store, wf, chief, a, create, complete } = fixture(t);
  const root = create(chief), child = create(a, { parentId: root.id });
  // tick() reparte por el canal real del especialista con quien le delegó.
  wf.tick();
  const childTurn = wf.get(child.id, 'p').turn_id;
  store.markTurnRunning(childTurn);
  const canal = store.getTurn(childTurn).conversation_id;
  store.guardarContexto(a.id, { usado: 180000, ventana: 200000, modelo: 'sonnet' });
  complete(a, child, childTurn);

  assert.equal(wf.get(child.id, 'p').status, 'done');
  assert.equal(wf.session(a.id, canal), null, 'el hilo del especialista se libera al cerrar');
  assert.equal(store.getAgent(a.id).session_id, null);
  // Sin esto el compactador automático gastaría un turno compactando un hilo
  // que ya no existe, creyendo que sigue al 90 %.
  assert.equal(store.getAgent(a.id).ctx_usado, null, 'la medida del hilo viejo no sobrevive');

  const rootTurn = store.enqueueTurn({ agentId: chief.id, prompt: 'cierre', origin: 'task', taskId: root.id, conversationId: 'user' });
  wf.attach(root, rootTurn); store.markTurnRunning(rootTurn);
  complete(chief, root, rootTurn);
  assert.equal(wf.get(root.id, 'p').status, 'done');
  assert.equal(wf.session(chief.id, 'user'), 'session-chief', 'Jefe Maestro necesita continuidad entre subtareas');
});

test('no suelta el hilo si al especialista le queda trabajo vivo', t => {
  const { store, wf, chief, a, create, complete } = fixture(t);
  const root = create(chief), child = create(a, { parentId: root.id });
  wf.tick();
  const childTurn = wf.get(child.id, 'p').turn_id;
  store.markTurnRunning(childTurn);
  const canal = store.getTurn(childTurn).conversation_id;
  // Otro encargo ya en cola para el mismo especialista.
  store.enqueueTurn({ agentId: a.id, prompt: 'lo siguiente', origin: 'user', conversationId: canal });
  complete(a, child, childTurn);
  assert.equal(wf.session(a.id, canal), 'session-a', 'cortar aquí dejaría sin contexto a un turno ya encolado');
});

test('guarda el nivel de la tarea y descarta los que no conoce', t => {
  const { a, create } = fixture(t);
  assert.equal(create(a, { nivel: 'profundo' }).nivel, 'profundo');
  assert.equal(create(a, { nivel: 'rapido' }).nivel, 'rapido');
  assert.equal(create(a, { nivel: 'turbo' }).nivel, null, 'un nivel inventado no rompe la delegación');
  assert.equal(create(a).nivel, null);
});

test('cada nivel se traduce a un modelo y un esfuerzo que su proveedor admite', () => {
  for (const prov of [require('../src/proveedores/claude'), require('../src/proveedores/codex')]) {
    for (const [nombre, v] of Object.entries(prov.niveles || {})) {
      assert.ok(prov.modelos.includes(v.model), `${prov.nombre}/${nombre}: el modelo ${v.model} no está en su lista`);
      assert.ok(!v.effort || prov.esfuerzos.includes(v.effort), `${prov.nombre}/${nombre}: esfuerzo ${v.effort} no admitido`);
    }
  }
});

test('el nivel decide modelo y esfuerzo al abrir hilo, y no toca un hilo vivo', t => {
  const { store, a, create } = fixture(t);
  const { Orchestrator } = require('../src/orchestrator');
  // aplicarNivel solo necesita store y cfg: se invoca aislado para no montar
  // el orquestador entero con sus temporizadores.
  const orq = { store, cfg: {}, aplicarNivel: Orchestrator.prototype.aplicarNivel };
  const tarea = create(a, { nivel: 'profundo' });
  const turno = store.enqueueTurn({ agentId: a.id, prompt: 'x', origin: 'task', taskId: tarea.id });

  const abriendo = { ...store.getAgent(a.id), session_id: null };
  orq.aplicarNivel(abriendo, store.getTurn(turno));
  assert.equal(abriendo.model, 'opus');
  assert.equal(abriendo.effort, 'high');

  // Cambiar de modelo a mitad de conversación tira la caché de prompt entera:
  // un hilo vivo se queda con el modelo con el que nació.
  const enMarcha = { ...store.getAgent(a.id), session_id: 'hilo-abierto', model: 'sonnet' };
  orq.aplicarNivel(enMarcha, store.getTurn(turno));
  assert.equal(enMarcha.model, 'sonnet', 'un hilo abierto no cambia de modelo');

  // Una tarea sin nivel deja al especialista con lo suyo.
  const sinNivel = create(a);
  const turnoSin = store.enqueueTurn({ agentId: a.id, prompt: 'x', origin: 'task', taskId: sinNivel.id });
  const libre = { ...store.getAgent(a.id), session_id: null, model: 'haiku' };
  orq.aplicarNivel(libre, store.getTurn(turnoSin));
  assert.equal(libre.model, 'haiku');

  // Lo que costó un encargo real. Un especialista SIN proveedor propio en un
  // piso de Codex no puede recibir un modelo de Claude: el turno moría con
  // 400 model_not_found. El agente todavía no ha heredado nada del piso, que
  // es justo el estado en el que fallaba.
  store.createProject({ id: 'pc', name: 'pc', proveedor: 'codex', sessionDir: '/tmp/pc', rutaPrincipal: '/tmp' });
  const jefeCodex = store.createAgent({ id: 'jc', projectId: 'pc', name: 'jc', instructions: 't', home: '/tmp', workspace: '/tmp', esArquitecto: true });
  const peonCodex = store.createAgent({ id: 'pc-a', projectId: 'pc', name: 'pc-a', instructions: 't', home: '/tmp', workspace: '/tmp' });
  const tareaCodex = store.workflow.create(jefeCodex, { title: 'T', acceptance: 'A', owner: peonCodex.id, nivel: 'profundo' });
  const turnoCodex = store.enqueueTurn({ agentId: peonCodex.id, prompt: 'x', origin: 'task', taskId: tareaCodex.id });
  const sinHeredar = { ...store.getAgent(peonCodex.id), session_id: null, proveedor: null, model: null };
  orq.aplicarNivel(sinHeredar, store.getTurn(turnoCodex));
  assert.equal(sinHeredar.model, null, 'a un piso de Codex no se le cuela un modelo de Claude');
});

test('un aviso con respuestas cerradas las guarda acotadas, y sin ellas sigue siendo texto libre', t => {
  const { wf, a, create, start } = fixture(t);
  const task = create(a), turn = start(task);
  wf.update(a, task.id, { action: 'attention', result: '¿Sigo?',
    opciones: ['  Sí, continúa  ', '', 'No, detente', 'x'.repeat(90), 'cuarta', 'quinta'] }, turn);
  const n = wf.notices('p').find(x => x.kind === 'attention');
  // Se recortan los espacios, se tiran los vacíos, máximo 4 y 60 caracteres:
  // van a una fila de botones, no a un párrafo.
  assert.equal(n.opciones.length, 4);
  assert.equal(n.opciones[0], 'Sí, continúa');
  assert.equal(n.opciones[2].length, 60);

  const otra = create(a), turnoOtra = start(otra);
  wf.update(a, otra.id, { action: 'attention', result: 'Pega aquí el log' }, turnoOtra);
  const sinOpciones = wf.notices('p').find(x => x.task_id === otra.id);
  assert.deepEqual(sinOpciones.opciones, [], 'una respuesta abierta no pinta botones');
});

test('el gasto de una tarea suma los tokens de todos sus intentos', t => {
  const { store, wf, a, create, start } = fixture(t);
  const task = create(a);
  const uso = { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 100 };
  store.finishTurn(start(task), { status: 'error', error: 'se cayó', uso });
  store.finishTurn(start(task), { status: 'error', error: 'otra vez', uso });
  const g = wf.gasto(task);
  assert.equal(g.turnos, 2);
  // La lectura de caché también es contexto procesado: fuera del total, un
  // turno que releyó medio proyecto parecería costar cuatro tokens.
  assert.equal(g.tokens, 2 * (1000 + 50 + 500), 'entrada, salida y caché de los dos intentos');
});

test('un intento fallido no completa la tarea y solo Jefe Maestro puede reintentarlo', t => {
  const { wf, store, chief, a, create, start } = fixture(t);
  const task = create(a), turn = start(task);
  wf.update(a, task.id, { action:'complete', result:'ok', evidence:'test' }, turn);
  store.finishTurn(turn, { status:'error', error:'proceso cayó' });
  assert.equal(wf.get(task.id,'p').status, 'error');
  assert.equal(wf.notices('p').some(n => n.kind === 'completed'), false);
  const review = store.enqueueTurn({ agentId:chief.id,prompt:'review',origin:'workflow',taskId:task.id });
  store.markTurnRunning(review);
  wf.update(chief, task.id, { action:'retry' }, review);
  assert.equal(wf.get(task.id,'p').status, 'pending');
  assert.equal(wf.notices('p').length, 0);
});

test('recupera tareas interrumpidas para reconciliación, sin repetir el trabajo a ciegas', t => {
  const { wf, store, a, create, start } = fixture(t);
  const task = create(a), turn = start(task);
  wf.update(a, task.id, { action:'checkpoint', result:'archivo escrito; falta validar' }, turn);
  store.recoverStaleTurns(); wf.recover(); wf.tick();
  assert.equal(wf.get(task.id,'p').status, 'interrupted');
  assert.equal(wf.get(task.id,'p').attempt, 1);
  assert.equal(store.listTurns().some(t => t.origin === 'workflow' && /archivo escrito/.test(t.prompt)), true);
});

test('mantiene comandos/resultados por intento y pagina por cursor', t => {
  const { wf, a, create, start } = fixture(t);
  const task = create(a), turn = start(task);
  wf.output(a.id,turn,'command','node --test');
  wf.output(a.id,turn,'output','passed');
  const rows = wf.readOutput(task);
  assert.equal(rows.length, 2);
  assert.equal(wf.readOutput(task,rows[0].id)[0].text, 'passed');
  for (let i=0;i<410;i++) wf.output(a.id,turn,'output',String(i));
  assert.equal(wf.db.prepare('SELECT COUNT(*) n FROM work_output WHERE turn_id=?').get(turn).n, 400);
});

test('migración idempotente conserva mensajes históricos y los clasifica', t => {
  const { store, wf, chief, a } = fixture(t);
  const mail = store.queueMail({ fromAgent:a.id,toAgent:chief.id,body:'histórico',chainId:'old',hop:0 });
  const turn = store.enqueueTurn({ agentId:chief.id,prompt:'old',origin:'peer',mailboxId:mail });
  const message = store.addMessage(chief.id,'assistant','respuesta histórica',{turn_id:turn});
  store.db.prepare('UPDATE turns SET conversation_id=NULL WHERE id=?').run(turn);
  store.db.prepare('UPDATE messages SET conversation_id=NULL WHERE id=?').run(message);
  new (require('../src/workflow').Workflow)(store);
  new (require('../src/workflow').Workflow)(store);
  assert.ok(wf.conversation(chief,pair(a.id,chief.id)).some(m => m.body === 'respuesta histórica'));
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM messages WHERE id=?').get(message).n,1);
});

test('detener un trabajo cancela sus dependencias sin volver a despertar al coordinador', t => {
  const { wf, store, chief, a, create, start } = fixture(t);
  const root = create(chief), child = create(a, { parentId: root.id });
  const turn = start(root); wf.tick();
  store.finishTurn(turn, { status:'cancelado', error:'detenido por usuario' });
  assert.equal(wf.get(root.id,'p').status,'cancelled');
  assert.equal(wf.get(child.id,'p').status,'cancelled');
  assert.equal(store.listTurns().filter(t => t.origin === 'workflow').length,0);
  assert.equal(store.nextPendingTurns(100).length,0);
});

test('un fallo al encolar revierte el intento completo', t => {
  const { wf, store, a, create } = fixture(t);
  const task = create(a);
  const original = store.enqueueTurn.bind(store);
  store.enqueueTurn = input => { original(input); throw new Error('disco simulado'); };
  assert.throws(() => wf.schedule(task,'test','task'), /disco/);
  assert.equal(store.listTurns().length,0);
  assert.equal(wf.get(task.id,'p').status,'pending');
});

test('Jefe Maestro cierra el padre desde coordinacion tras finalizar su intento inicial', t => {
  const { store, wf, chief, a, create, start, complete } = fixture(t);
  const root = create(chief), child = create(a, { parentId: root.id });
  const initial = start(root);
  const review = store.enqueueTurn({ agentId:chief.id, prompt:'validar', origin:'workflow', taskId:root.id });
  const done = { action:'complete', result:'Pagina validada', evidence:'HTML y boton comprobados' };
  assert.throws(() => wf.update(chief, root.id, done, review), /Turno no activo/);
  store.finishTurn(initial, { status:'done', result:'Delegado' });
  store.markTurnRunning(review);
  assert.throws(() => wf.update(chief, root.id, done, review), /subtareas/);
  complete(a, child, start(child));
  assert.throws(() => wf.update(chief, root.id, { ...done, evidence:'' }, review), /evidencia/);
  wf.update(chief, root.id, done, review);
  assert.equal(wf.get(root.id,'p').turn_id, review);
  store.finishTurn(review, { status:'done', result:'Validado' });
  assert.equal(wf.get(root.id,'p').status, 'done');
  assert.equal(wf.notices('p').filter(n => n.kind === 'completed').length, 0);
});
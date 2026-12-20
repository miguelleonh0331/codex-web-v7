'use strict';
// Conexion con el mando (bandeja de aprobaciones en el movil): src/mando.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const { Mando, recolectar, respuesta, direccion, tokenPropio } = require('../src/mando');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mando-madre-'));
  const store = new Store(path.join(dir, 'test.db'));
  store.createProject({ id: 'p', name: 'Web', proveedor: 'claude', sessionDir: dir + '/s', rutaPrincipal: '/mando-test-ruta' });
  const agent = (id, chief = false) => store.createAgent({ id, projectId: 'p', name: id === 'chief' ? 'Jefe Maestro' : 'Frontend', instructions: 'test', home: dir, workspace: dir, esArquitecto: chief });
  const chief = agent('chief', true), a = agent('a');
  // Chat de Sistema minimo: solo lo que lee el mando.
  store.db.exec(`CREATE TABLE IF NOT EXISTS sistema_mensajes (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, rol TEXT, texto TEXT, turno_id INTEGER, created_at TEXT)`);
  const enviadosSistema = [];
  const sistema = { listarChats: () => [{ id: 'sis-1', titulo: 'cpia5', ultimo_estado: 'ok' }], enviar: async (id, texto) => { enviadosSistema.push({ id, texto }); } };
  t.after(() => { try { store.db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, wf: store.workflow, chief, a, sistema, enviadosSistema };
}

// Deja una tarea con su plan esperando decisión (como plan.test.js).
function planEsperando(store, wf, chief, a, titulo) {
  const task = wf.create(chief, { title: titulo, instructions: 'I', acceptance: 'A', owner: a.id, planPrimero: true });
  wf.tick();
  const turno = store.getTurn(wf.get(task.id, 'p').turn_id);
  store.markTurnRunning(turno.id);
  store.finishTurn(turno.id, { status: 'done', result: '1. Leer\n2. Mover', error: null });
  return task;
}

test('Mando: recolecta la cabeza de cada proyecto, los permisos de especialistas y los de Sistema', (t) => {
  const { store, wf, chief, a, sistema } = fixture(t);
  assert.deepEqual(recolectar({ store, sistema }), [], 'sin nada pendiente, lista vacía');

  const t1 = planEsperando(store, wf, chief, a, 'Migrar datos');
  planEsperando(store, wf, chief, a, 'Segunda');
  store.addMessage(a.id, 'assistant', 'Voy a borrar la tabla vieja. Necesito tu aprobación para seguir.');
  store.db.prepare("INSERT INTO sistema_mensajes (chat_id, rol, texto, created_at) VALUES ('sis-1','agente','Reinicio apache. ¿Me confirmas?', ?)").run(new Date().toISOString());

  const lista = recolectar({ store, sistema });
  const plan = lista.find((x) => x.tipo === 'plan');
  assert.ok(plan, JSON.stringify(lista));
  assert.match(plan.titulo, /Migrar datos/);
  assert.equal(plan.proyecto, 'Web');
  assert.deepEqual(plan.opciones, ['Aprobar y ejecutar', 'Cancelar']);
  assert.equal(plan.enCola, 1, 'solo la cabeza; la otra espera en cola');
  assert.equal(lista.filter((x) => x.tipo === 'plan').length, 1);
  assert.equal(plan._aplicar.id, wf.cabeza('p').id);
  assert.ok(t1);

  const permiso = lista.find((x) => x.tipo === 'aprobacion');
  assert.equal(permiso.agente, 'Frontend');
  assert.deepEqual(permiso.opciones, ['Aprobar', 'Rechazar']);
  assert.ok(lista.find((x) => x.tipo === 'sistema' && /cpia5/.test(x.titulo)));

  // Si ya contestaste al especialista, deja de estar pendiente.
  store.addMessage(a.id, 'user', 'adelante');
  assert.equal(recolectar({ store, sistema }).filter((x) => x.tipo === 'aprobacion').length, 0);
});

test('Mando: la respuesta en palabras es la misma que mandan los botones de la web', () => {
  const plan = { _aplicar: { como: 'aviso', plan: true } }, prueba = { _aplicar: { como: 'aviso', plan: false } }, ag = { _aplicar: { como: 'agente' } };
  assert.equal(respuesta(plan, 'Aprobar y ejecutar', ''), 'Aprobar y ejecutar');
  assert.equal(respuesta(plan, 'Cancelar', 'no hace falta'), 'Cancelar: no hace falta');
  assert.equal(respuesta(plan, null, 'cambia el paso 2'), 'cambia el paso 2');
  assert.equal(respuesta(prueba, 'Falló', 'da 500'), 'Falló. da 500');
  assert.equal(respuesta(ag, 'Aprobar', ''), 'Aprobado, adelante.');
  assert.equal(respuesta(ag, 'Rechazar', 'mejor mañana'), 'No lo apruebo: no lo hagas. mejor mañana');
  assert.equal(respuesta(ag, null, 'solo texto'), 'solo texto');
});

test('Mando: dirección por config, apagado o por la red Tailscale; token propio y estable', async (t) => {
  const red = async () => 'tail4f0d24.ts.net';
  assert.equal(await direccion({ mando: false }, red), null);
  assert.equal(await direccion({ mandoUrl: 'http://127.0.0.1:3290/' }, red), 'http://127.0.0.1:3290');
  assert.equal(await direccion({ mando: 'auto', mandoHost: 'amdetecter', mandoPuerto: 8444 }, red), 'https://amdetecter.tail4f0d24.ts.net:8444');
  assert.equal(await direccion({ mando: 'auto' }, async () => null), null, 'sin Tailscale no se conecta');
  assert.equal(await direccion({ mando: 'auto' }), null, 'en las pruebas nunca busca el mando real');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mando-token-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tk = tokenPropio(dir);
  assert.equal(tk.length, 64);
  assert.equal(tokenPropio(dir), tk, 'el mismo en cada arranque');
});

test('Mando: sincroniza, aplica lo decidido en el móvil y lo confirma en la vuelta siguiente', async (t) => {
  const { dir, store, wf, chief, a, sistema, enviadosSistema } = fixture(t);
  const task = planEsperando(store, wf, chief, a, 'Migrar datos');
  store.addMessage(a.id, 'assistant', 'Necesito tu aprobación para borrar la caché.');
  store.db.prepare("INSERT INTO sistema_mensajes (chat_id, rol, texto, created_at) VALUES ('sis-1','agente','Necesito permiso para reiniciar', ?)").run(new Date().toISOString());

  // Un mando falso que guarda lo que recibe y contesta lo que toque.
  const recibido = [], mensajes = [];
  let decisiones = [];
  const fetchImpl = async (url, op) => {
    const cuerpo = JSON.parse(op.body);
    if (url.endsWith('/api/madre/sincronizar')) {
      recibido.push({ token: op.headers['x-mando-token'], ...cuerpo });
      const d = decisiones; decisiones = [];
      return { ok: true, status: 200, json: async () => ({ estado: 'activa', decisiones: d }) };
    }
    mensajes.push({ url, ...cuerpo });
    return { ok: true, status: 202, json: async () => ({ ok: true }) };
  };
  const m = new Mando({ cfg: { dataDir: dir, nombre: 'MADRE LOCAL', mandoUrl: 'http://mando.test', apiUrl: 'http://127.0.0.1:1', authToken: 'tk' }, store, sistema, fetchImpl, version: 'abc1234' });

  await m.vuelta();
  assert.equal(recibido.length, 1);
  assert.equal(recibido[0].nombre, 'MADRE LOCAL');
  assert.equal(recibido[0].version, 'abc1234');
  assert.equal(recibido[0].token, tokenPropio(dir));
  assert.equal(recibido[0].pendientes.length, 3);
  assert.ok(recibido[0].pendientes.every((x) => !('_aplicar' in x)), 'lo interno no sale de la máquina');
  assert.equal(m.estado.conectado, true);

  const clave = (tipo) => recibido[0].pendientes.find((x) => x.tipo === tipo).clave;
  decisiones = [
    { clave: clave('plan'), opcion: 'Aprobar y ejecutar', texto: '' },
    { clave: clave('aprobacion'), opcion: 'Rechazar', texto: 'mejor mañana' },
    { clave: clave('sistema'), opcion: 'Aprobar', texto: null },
    { clave: 'aviso:no-existe', opcion: 'Cancelar', texto: '' }
  ];
  await m.vuelta();
  assert.equal(wf.get(task.id, 'p').plan_estado, 'aprobado', 'el plan se aprueba como desde la web');
  assert.equal(mensajes.length, 1);
  assert.match(mensajes[0].url, new RegExp(`/api/agents/${a.id}/messages$`));
  assert.equal(mensajes[0].text, 'No lo apruebo: no lo hagas. mejor mañana');
  assert.deepEqual(enviadosSistema, [{ id: 'sis-1', texto: 'Aprobado, adelante.' }]);

  await m.vuelta();
  const confirmadas = Object.fromEntries(recibido[2].aplicadas.map((x) => [x.clave, x]));
  assert.equal(confirmadas[clave('plan')].ok, true);
  assert.equal(confirmadas[clave('aprobacion')].ok, true);
  assert.equal(confirmadas['aviso:no-existe'].ok, false);
  assert.match(confirmadas['aviso:no-existe'].error, /ya no estaba pendiente/);
  assert.ok(!recibido[2].pendientes.some((x) => x.tipo === 'plan'), 'el plan aprobado ya no se envía');
});

test('Mando: sin respuesta del mando no rompe nada y vuelve a buscarlo más tarde', async (t) => {
  const { dir, store } = fixture(t);
  const m = new Mando({ cfg: { dataDir: dir }, store, red: async () => 'ejemplo.ts.net', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  const espera = await m.vuelta();
  assert.equal(espera, 30000);
  assert.equal(m.estado.conectado, false);
  assert.match(m.estado.error, /ECONNREFUSED/);
  assert.equal(m.url, 'https://amdetecter.ejemplo.ts.net:8444', 'un corte suelto conserva la dirección');
  await m.vuelta(); await m.vuelta();
  assert.equal(m.url, null, 'tras 3 cortes seguidos se vuelve a detectar');
  assert.equal(m.ultimaBusqueda, 0, 'y enseguida, sin esperar 5 minutos');
});

test('Mando: tras un corte vuelve a conectar en la vuelta siguiente', async (t) => {
  const { dir, store } = fixture(t);
  let caido = true;
  const fetchImpl = async () => {
    if (caido) throw new Error('fetch failed');
    return { ok: true, status: 200, json: async () => ({ estado: 'activa', decisiones: [] }) };
  };
  const m = new Mando({ cfg: { dataDir: dir }, store, red: async () => 'ejemplo.ts.net', fetchImpl });
  await m.vuelta();
  assert.equal(m.estado.conectado, false);
  caido = false;
  await m.vuelta();
  assert.equal(m.estado.conectado, true);
  assert.equal(m.fallos, 0);
});

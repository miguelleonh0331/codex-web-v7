'use strict';
// Fase 5 de docs/PLAN_PRODUCTIVIDAD.md: tareas programadas y disparadores.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Store } = require('../src/db');
const { Programadas, describir, horaLocal } = require('../src/programadas');

// 2026-12-11 es viernes. Lima = UTC-5 todo el año.
const T = (iso) => new Date(iso).getTime();

function fixture(t, { creada = '2026-12-10T12:00:00Z', cfg = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'programadas-'));
  const store = new Store(path.join(dir, 'test.db'));
  store.createProject({ id: 'p', name: 'p', proveedor: 'claude', sessionDir: dir + '/s', rutaPrincipal: '/programadas-test' });
  const agente = (id, chief = false) => store.createAgent({ id, projectId: 'p', name: id, instructions: 'test', home: dir, workspace: dir, esArquitecto: chief });
  agente('chief', true); agente('qa'); agente('otro');
  const reloj = { ms: T(creada) };
  const avisos = [];
  const prog = new Programadas(store, { zonaHoraria: 'America/Lima', ...cfg }, { ahora: () => reloj.ms, avisar: async (c) => { avisos.push(c); } });
  t.after(() => { try { store.db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const turnos = (agentId = 'qa') => store.db.prepare("SELECT * FROM turns WHERE agent_id=? AND origin='programada' ORDER BY id").all(agentId);
  const termina = (turnId, status = 'done', texto = 'Todo verde: 12 pruebas pasan.') => {
    store.markTurnRunning(turnId);
    store.finishTurn(turnId, { status, result: status === 'done' ? texto : null, error: status === 'done' ? null : texto });
  };
  return { dir, store, prog, reloj, avisos, turnos, termina };
}

test('Programadas: hora de Lima, descripción y validación al crear', (t) => {
  const { prog } = fixture(t);
  assert.deepEqual(horaLocal(T('2026-12-11T08:00:00Z'), 'America/Lima'), { fecha: '2026-12-11', min: 180, seg: 0, dia: 5 });
  assert.equal(describir({ cuando: 'semanal', dias: '1,4', hora: '08:30' }), 'lunes y jueves a las 08:30');
  assert.equal(describir({ cuando: 'cada', cada_horas: 6 }), 'cada 6 horas');
  const p = prog.crear('p', { agentId: 'qa', prompt: 'corre las pruebas y avísame si algo falla', cuando: 'diaria', hora: '3:00' });
  assert.equal(p.hora, '03:00');
  assert.equal(p.descripcion, 'cada día a las 03:00');
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: 'x', cuando: 'diaria', hora: '25:00' }), /HH:MM/);
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: ' ', cuando: 'diaria', hora: '03:00' }), /qué tiene que hacer/);
  assert.throws(() => prog.crear('p', { agentId: 'nadie', prompt: 'x', cuando: 'diaria', hora: '03:00' }), /especialista/);
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: 'x', cuando: 'semanal', hora: '03:00', dias: [] }), /día/);
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: 'x', cuando: 'cada', cadaHoras: 0 }), /entre 1 y 168/);
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: 'x', cuando: 'evento', evento: 'lluvia' }), /evento/);
});

test('Programadas: «una sola vez dentro de N minutos» sale a su hora, una vez, y queda en la lista', (t) => {
  const { prog, reloj, turnos, termina, store } = fixture(t);
  reloj.ms = T('2026-12-11T15:00:00Z');
  assert.equal(describir({ cuando: 'una_vez' }), 'una sola vez');
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: 'x', cuando: 'una_vez', enMinutos: 0 }), /entre 1 y 10080/);
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: 'x', cuando: 'una_vez', enMinutos: 10081 }), /entre 1 y 10080/);
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: 'x', cuando: 'una_vez' }), /entre 1 y 10080/);
  const p = prog.crear('p', { agentId: 'qa', prompt: 'revisa el servicio y dime si responde', cuando: 'una_vez', enMinutos: 10 });
  assert.equal(p.ejecutar_en, '2026-12-11T15:10:00.000Z');
  assert.equal(p.creada_por, 'usuario');
  assert.equal(prog.proxima(p), '2026-12-11T15:10:00.000Z');

  reloj.ms = T('2026-12-11T15:09:30Z');
  assert.equal(prog.tick().length, 0, 'todavía no toca');
  reloj.ms = T('2026-12-11T15:10:05Z');
  const hechas = prog.tick();
  assert.equal(hechas.length, 1);
  assert.equal(turnos().length, 1);
  assert.match(store.db.prepare('SELECT prompt FROM turns WHERE id=?').get(hechas[0].turn_id).prompt, /una sola vez/);
  assert.equal(prog.get(p.id).activa, 0, 'queda inactiva: no vuelve a salir');
  reloj.ms += 60000; assert.equal(prog.tick().length, 0);
  reloj.ms += 3600000; assert.equal(prog.tick().length, 0);
  assert.equal(turnos().length, 1);
  assert.equal(prog.proxima(prog.get(p.id)), null);
  termina(hechas[0].turn_id);
  assert.equal(prog.get(p.id).ultimo_estado, 'hecha');
  assert.throws(() => prog.pausar(p.id, true), /ya pasó de hora/);
  assert.equal(prog.lista('p').find((x) => x.id === p.id).descripcion, 'una sola vez');
});

test('Programadas: «una sola vez» tarde, pendiente, a mano y con tope', (t) => {
  const { prog, reloj, turnos } = fixture(t);
  reloj.ms = T('2026-12-11T15:00:00Z');
  // El servidor estuvo parado más de una hora: no se lanza, se anota.
  const tarde = prog.crear('p', { agentId: 'qa', prompt: 'a', cuando: 'una_vez', enMinutos: 5 });
  reloj.ms = T('2026-12-11T17:00:00Z');
  const r = prog.tick();
  assert.equal(r[0].estado, 'saltada');
  assert.match(r[0].motivo, /estaba parado/);
  assert.equal(turnos().length, 0);
  assert.equal(prog.get(tarde.id).activa, 0);
  // «Ejecutar ahora» sobre una pendiente la gasta: no sale otra vez a su hora.
  const b = prog.crear('p', { agentId: 'qa', prompt: 'b', cuando: 'una_vez', enMinutos: 30 });
  assert.equal(prog.ejecutarAhora(b.id).estado, 'en_cola');
  reloj.ms += 31 * 60000;
  assert.equal(prog.tick().length, 0);
  assert.equal(turnos().length, 1);
  // Pausar una pendiente la detiene; reanudarla antes de su hora vale.
  const c = prog.crear('p', { agentId: 'otro', prompt: 'c', cuando: 'una_vez', enMinutos: 20 });
  prog.pausar(c.id, false);
  reloj.ms += 21 * 60000;
  assert.equal(prog.tick().length, 0);
  assert.throws(() => prog.pausar(c.id, true), /ya pasó de hora/);
  // Tope de pendientes por proyecto y quién la pidió.
  for (let i = 0; i < 10; i += 1) prog.crear('p', { agentId: 'qa', prompt: 'x' + i, cuando: 'una_vez', enMinutos: 60 }, { creadaPor: 'chief' });
  assert.throws(() => prog.crear('p', { agentId: 'qa', prompt: 'una más', cuando: 'una_vez', enMinutos: 60 }), /máximo 10/);
  assert.equal(prog.lista('p').filter((x) => x.creada_por === 'chief').length, 10);
});

test('Programadas: «cada día a las 03:00» con reloj falso, varias noches, sin dobles tras reiniciar', async (t) => {
  const { store, prog, reloj, avisos, turnos, termina } = fixture(t);
  const p = prog.crear('p', { agentId: 'qa', prompt: 'corre las pruebas y avísame si algo falla', cuando: 'diaria', hora: '03:00' });
  // Creada después de las 03:00 de hoy: no sale hasta mañana.
  // A las 07:00 de Lima, una para las 06:30: cae dentro de la ventana de 1 h, pero no sale hoy.
  const tarde = prog.crear('p', { agentId: 'otro', prompt: 'tarde', cuando: 'diaria', hora: '06:30' });
  reloj.ms = T('2026-12-10T12:01:00Z');
  assert.equal(prog.tick().length, 0);

  for (const [noche, fecha] of [[1, '2026-12-11'], [2, '2026-12-12'], [3, '2026-12-13']]) {
    reloj.ms = T(`${fecha}T07:59:00Z`);                       // 02:59 en Lima
    assert.equal(prog.tick().filter((e) => e.programada_id === p.id).length, 0, `noche ${noche}: aún no`);
    reloj.ms = T(`${fecha}T08:00:20Z`);                       // 03:00
    assert.equal(prog.tick().filter((e) => e.programada_id === p.id).length, 1, `noche ${noche}: toca`);
    assert.equal(prog.tick().length, 0, 'el siguiente vistazo del mismo minuto no la repite');
    // Reinicio del servidor dentro del mismo minuto: otro reloj, la misma base de datos.
    const otra = new Programadas(store, { zonaHoraria: 'America/Lima' }, { ahora: () => reloj.ms });
    assert.equal(otra.tick().filter((e) => e.programada_id === p.id).length, 0, 'sin ejecución doble tras reiniciar');
    store.programadas = prog;
    reloj.ms = T(`${fecha}T08:40:00Z`);
    assert.equal(prog.tick().filter((e) => e.programada_id === p.id).length, 0, 'ni más tarde ese día');
    const ts = turnos();
    assert.equal(ts.length, noche);
    assert.match(ts[noche - 1].prompt, /^\[TAREA PROGRAMADA · cada día a las 03:00/);
    termina(ts[noche - 1].id);
  }
  const lista = prog.lista('p').find((x) => x.id === p.id);
  assert.equal(lista.ejecuciones.length, 3);
  assert.ok(lista.ejecuciones.every((e) => e.estado === 'hecha'));
  assert.equal(lista.ultimo_estado, 'hecha');
  assert.match(lista.ultimo_resultado, /Todo verde/);
  await new Promise((r) => setImmediate(r));   // el aviso sale en segundo plano
  assert.equal(avisos.length, 3, 'un aviso push por noche');
  assert.match(avisos[0].titulo, /⏰ qa: corre las pruebas/);
  assert.equal(avisos[0].urgente, false);
  // Y queda en la conversación del especialista.
  const msgs = store.db.prepare("SELECT role, body FROM messages WHERE agent_id='qa' ORDER BY id").all();
  assert.ok(msgs.some((m) => m.role === 'system' && /⏰ Tarea programada \(cada día a las 03:00/.test(m.body)));
  reloj.ms = T('2026-12-14T11:31:00Z');
  assert.deepEqual(prog.tick().map((e) => e.programada_id), [tarde.id]);
  assert.equal(turnos('otro').length, 1, 'la creada tarde empezó otro día');
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM programadas_ejecuciones WHERE programada_id=? AND clave=?').get(tarde.id, 'd2026-12-10').n, 0);
});

test('Programadas: días de la semana, cada N horas, pausa y borrar', (t) => {
  const { prog, reloj, turnos, termina } = fixture(t);
  const jueves = prog.crear('p', { agentId: 'qa', prompt: 'jueves', cuando: 'semanal', hora: '03:00', dias: [4] });
  const viernes = prog.crear('p', { agentId: 'otro', prompt: 'viernes', cuando: 'semanal', hora: '03:00', dias: [5] });
  reloj.ms = T('2026-12-11T08:05:00Z');                       // viernes 03:05
  const r = prog.tick();
  assert.deepEqual(r.map((e) => e.programada_id), [viernes.id]);
  assert.equal(prog.lista('p').find((x) => x.id === jueves.id).proxima, '2026-12-17T08:00:00.000Z', 'la próxima del jueves');

  const cada = prog.crear('p', { agentId: 'qa', prompt: 'cada6', cuando: 'cada', cadaHoras: 6 });
  reloj.ms += 6 * 3600000 - 60000;
  assert.equal(prog.tick().filter((e) => e.programada_id === cada.id).length, 0);
  reloj.ms += 60000;
  assert.equal(prog.tick().filter((e) => e.programada_id === cada.id).length, 1);
  termina(turnos('qa').pop().id);
  reloj.ms += 60000;
  assert.equal(prog.tick().filter((e) => e.programada_id === cada.id).length, 0, 'la siguiente, dentro de 6 h');

  prog.pausar(cada.id, false);
  reloj.ms += 6 * 3600000;
  assert.equal(prog.tick().filter((e) => e.programada_id === cada.id).length, 0, 'en pausa no sale');
  prog.pausar(cada.id, true);
  assert.equal(prog.tick().filter((e) => e.programada_id === cada.id).length, 0, 'al reanudar cuenta desde ahora');
  prog.borrar(cada.id);
  assert.equal(prog.get(cada.id), null);
  assert.equal(prog.lista('p').length, 2);
});

test('Programadas: si el especialista está ocupado se encola; sin cupo se salta y lo anota', (t) => {
  const { store, prog, reloj, turnos } = fixture(t, { cfg: { topeGastoDiario: 5 } });
  const p = prog.crear('p', { agentId: 'qa', prompt: 'pruebas', cuando: 'diaria', hora: '03:00' });
  // qa está trabajando en otra cosa.
  const ocupado = store.enqueueTurn({ agentId: 'qa', prompt: 'otra cosa', origin: 'user' });
  store.markTurnRunning(ocupado);
  reloj.ms = T('2026-12-11T08:00:00Z');
  const [e] = prog.tick();
  assert.equal(e.estado, 'en_cola');
  const turno = store.getTurn(e.turn_id);
  assert.equal(turno.status, 'pending', 'espera en la cola de qa');
  assert.ok(!store.nextPendingForProject('p', 10).some((x) => x.id === turno.id), 'no sale mientras qa trabaja');
  store.finishTurn(ocupado, { status: 'done', result: 'ok' });
  assert.ok(store.nextPendingForProject('p', 10).some((x) => x.id === turno.id), 'sale cuando qa termina');

  // Sin cupo: tope de gasto diario alcanzado.
  store.gastoDelDia = () => ({ total: 9 });
  const n = turnos().length;
  const r = prog.ejecutarAhora(p.id);
  assert.equal(r.estado, 'saltada');
  assert.match(r.motivo, /sin cupo: se alcanzó el tope de gasto diario \(5 \$\)/);
  assert.equal(turnos().length, n, 'no se lanzó ningún turno');
  const l = prog.lista('p')[0];
  assert.equal(l.ultimo_estado, 'saltada');
  assert.match(l.ultimo_motivo, /tope de gasto diario/);
});

test('Programadas: disparadores por evento con tope por hora y sin cadenas', async (t) => {
  const { store, prog, reloj, avisos, turnos, termina } = fixture(t);
  const falla = prog.crear('p', { agentId: 'qa', prompt: 'mira por qué falló', cuando: 'evento', evento: 'turno_falla', topeHora: 2 });
  const guardia = prog.crear('p', { agentId: 'otro', prompt: 'revisa lo que tocó', cuando: 'evento', evento: 'guardia' });
  const fallaTurno = () => {
    const id = store.enqueueTurn({ agentId: 'chief', prompt: 'algo', origin: 'user' });
    store.markTurnRunning(id);
    store.finishTurn(id, { status: 'error', error: 'npm test salió con 1' });
    return id;
  };
  const t1 = fallaTurno();
  assert.equal(turnos('qa').length, 1);
  assert.match(turnos('qa')[0].prompt, new RegExp(`Qué la disparó:\\nFalló el turno #${t1} de chief: npm test salió con 1`));
  fallaTurno();
  fallaTurno();
  assert.equal(turnos('qa').length, 2, 'tope de 2 por hora');
  assert.equal(prog.get(falla.id).ultimo_estado, 'tope');
  // El turno de la programada que falla no dispara otra (sin cadenas), pero sí avisa.
  termina(turnos('qa')[0].id, 'error', 'PROG_FALLA');
  assert.equal(turnos('qa').length, 2);
  await new Promise((r) => setImmediate(r));
  assert.equal(avisos.pop().urgente, true);
  // Detenido por el usuario: no dispara.
  const parado = store.enqueueTurn({ agentId: 'chief', prompt: 'x', origin: 'user' });
  store.finishTurn(parado, { status: 'cancelado', error: 'descartado' });
  reloj.ms += 3600000 + 1000;
  fallaTurno();
  assert.equal(turnos('qa').length, 3, 'pasada la hora vuelve a dispararse');

  prog.alEvento('guardia', 'p', 'La Guardia detectó 1 cambio: borrado: .env');
  prog.alEvento('guardia', 'otro-proyecto', 'no es de este proyecto');
  assert.equal(turnos('otro').length, 1);
  assert.match(turnos('otro')[0].prompt, /cuando la Guardia detecta un cambio[\s\S]*borrado: \.env/);
  // Pausada no se dispara.
  prog.pausar(guardia.id, false);
  prog.alEvento('guardia', 'p', 'otra');
  assert.equal(turnos('otro').length, 1);
});

test('Programadas: el revisor con un hallazgo grave dispara la suya', async (t) => {
  const { store, turnos } = fixture(t);
  const { Revisor } = require('../src/revisor');
  const revisor = new Revisor(store, { zonaHoraria: 'UTC' });
  store.programadas.crear('p', { agentId: 'qa', prompt: 'arregla lo grave', cuando: 'evento', evento: 'revisor_grave' });
  const turnId = store.enqueueTurn({ agentId: 'chief', prompt: 'x', origin: 'user' });
  const punto = store.registrarPunto({ projectId: 'p', turnId, agentId: 'chief', tipo: 'turno', antes: 'a', despues: 'b', archivos: [] });
  const id = revisor.registrar('p', punto, 'otro', { automatica: true, estado: 'en_cola', turnId: -9 });
  assert.ok(id);
  revisor.alTerminar({ id: -9 }, 'done', JSON.stringify({ resumen: 'mal', hallazgos: [{ gravedad: 'alta', archivo: 'a.js', linea: 3, explicacion: 'borra la base de datos' }] }));
  assert.equal(turnos('qa').length, 1);
  assert.match(turnos('qa')[0].prompt, /otro encontró 1 hallazgo grave[\s\S]*a\.js:3 — borra la base de datos/);
});

test('Programadas: de punta a punta por HTTP, «Ejecutar ahora» deja el resultado en el chat', { skip: process.platform === 'win32' }, async (t) => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, n = 300) => { for (let i = 0; i < n; i++) { const r = await fn(); if (r) return r; await pause(100); } throw new Error('timeout'); };
  const dir = fs.mkdtempSync(path.join('/var/tmp', 'programadas-http-'));
  const s = net.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const port = s.address().port; await new Promise((r) => s.close(r));
  const app = path.resolve(__dirname, '..');
  const cli = path.join(dir, 'fake-workflow-provider.js');
  fs.copyFileSync(path.join(__dirname, 'fake-workflow-provider.js'), cli); fs.chmodSync(cli, 0o755);
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: cli,
    authToken: 'integration-auth', bridgeToken: 'integration-bridge', requireAuth: true, maxConcurrentTurns: 2, rtkBin: null }));
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (x) => { log += x; }); child.stderr.on('data', (x) => { log += x; });
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([new Promise((r) => child.once('close', r)), pause(3000)]); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, body) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-v4-token': 'integration-auth' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  await waitFor(async () => { try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; } }).catch((e) => { throw new Error(e.message + log); });
  const fuente = path.join(dir, 'source');
  fs.mkdirSync(fuente, { recursive: true });
  const pr = await api('/api/projects', { name: 'Programadas', rutaPrincipal: fuente });
  const pid = pr.data.id;
  const qa = await api('/api/agents', { projectId: pid, name: 'QA', instructions: 'Corre las pruebas.' });
  assert.equal(qa.status, 201, JSON.stringify(qa.data));

  const c = await api('/api/programadas', { projectId: pid, agentId: qa.data.id, prompt: 'corre las pruebas y avísame si algo falla', cuando: 'diaria', hora: '03:00' });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.equal(c.data.zona, 'America/Lima');
  assert.ok(c.data.programadas[0].proxima, 'tiene próxima ejecución');
  assert.equal((await api('/api/programadas', { projectId: pid, agentId: qa.data.id, prompt: 'x', cuando: 'diaria', hora: '99:00' })).status, 400);
  const id = c.data.creada.id;
  const r = await api('/api/programadas', { projectId: pid, id, accion: 'ejecutar' });
  assert.equal(r.data.ejecucion.estado, 'en_cola');
  const hecha = await waitFor(async () => { const d = (await api(`/api/programadas?projectId=${pid}`)).data.programadas[0]; return d.ultimo_estado !== 'en_cola' && d; })
    .catch((e) => { throw new Error(e.message + log); });
  assert.equal(hecha.ultimo_estado, 'hecha', JSON.stringify(hecha));
  assert.match(hecha.ultimo_resultado, /PROGRAMADA_OK corre las pruebas y avísame si algo falla \| reloj/);
  const chat = (await api(`/api/agents/${qa.data.id}/messages`)).data.messages;
  assert.ok(chat.some((m) => m.role === 'system' && /⏰ Tarea programada/.test(m.body)));
  assert.ok(chat.some((m) => m.role === 'assistant' && /PROGRAMADA_OK/.test(m.body)), 'el resultado queda en el chat del especialista');

  // Una que falla: queda «falló» y no dispara la de «cuando un turno falla» (sin cadenas).
  const mala = (await api('/api/programadas', { projectId: pid, agentId: qa.data.id, prompt: 'PROG_FALLA', cuando: 'cada', cadaHoras: 24 })).data.creada;
  const vigia = (await api('/api/programadas', { projectId: pid, agentId: qa.data.id, prompt: 'mira el fallo', cuando: 'evento', evento: 'turno_falla' })).data.creada;
  await api('/api/programadas', { projectId: pid, id: mala.id, accion: 'ejecutar' });
  const fallida = await waitFor(async () => { const d = (await api(`/api/programadas?projectId=${pid}`)).data.programadas.find((x) => x.id === mala.id); return d.ultimo_estado !== 'en_cola' && d; });
  assert.equal(fallida.ultimo_estado, 'error');
  await pause(800);
  assert.equal((await api(`/api/programadas?projectId=${pid}`)).data.programadas.find((x) => x.id === vigia.id).ejecuciones.length, 0);

  assert.equal((await api('/api/programadas', { projectId: pid, id: mala.id, accion: 'pausar' })).data.programadas.find((x) => x.id === mala.id).activa, 0);
  assert.equal((await api('/api/programadas', { projectId: pid, id: mala.id, accion: 'borrar' })).data.programadas.length, 2);
  assert.equal((await api('/api/programadas', { projectId: pid, id: 9999, accion: 'borrar' })).status, 404);
});

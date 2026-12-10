'use strict';
/**
 * Pruebas de las mejoras graficas y de productividad: frases sin doble
 * tratamiento, responder desde la checklist, lo de hoy en el parte, resumen
 * del dia y, por HTTP, nombre/color del servidor, encargos frecuentes,
 * buscador y avisos silenciados por proyecto.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { Store } = require('../src/db');
const { Workflow } = require('../src/workflow');
const { ParteLilit } = require('../src/lilit-parte');
const { DiarioLilit, redactar } = require('../src/lilit-diario');
const { frase, TRATAMIENTOS, FRASES } = require('../src/lilit-frases');

function entorno(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mejoras-'));
  const store = new Store(path.join(dir, 'v4.db'));
  const wf = new Workflow(store);
  const ts = new Date().toISOString();
  store.db.prepare(`INSERT INTO projects (id, name, session_dir, ruta_principal, created_at, updated_at)
    VALUES ('p1', 'Tienda', '/s', '/r', ?, ?), ('p2', 'Blog', '/s', '/r', ?, ?)`).run(ts, ts, ts, ts);
  store.db.prepare(`INSERT INTO agents (id, project_id, name, instructions, home, workspace, es_arquitecto, created_at, updated_at)
    VALUES ('jefe1', 'p1', 'Jefe Maestro', 'x', '/h', '/w', 1, ?, ?), ('back', 'p1', 'Backend', 'x', '/h', '/w', 0, ?, ?)`).run(ts, ts, ts, ts);
  const tarea = (id, pid, titulo, status) => store.db.prepare(`INSERT INTO work_tasks (id, project_id, owner_id, created_by, title,
    instructions, acceptance, status, created_at, updated_at) VALUES (?, ?, 'back', 'jefe', ?, 'i', 'a', ?, ?, ?)`)
    .run(id, pid, titulo, status, ts, ts);
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, wf, tarea };
}

test('Frases: sin tratamiento no lleva "Señor" ni apertura, y van con tildes', () => {
  assert.ok(TRATAMIENTOS.length > 0);
  for (let i = 0; i < 20; i++) {
    const s = frase('error', { quien: 'Backend' }, false, { sinTratamiento: true });
    assert.ok(!/se[ñn]or/i.test(s), s);
  }
  // Sin tilde se lee mal en voz alta: ningun pasado ni ultimo sin acento.
  for (const f of Object.values(FRASES).flat()) assert.ok(!/\b(se completo|ultimo|fallo en|Atencion|Fijese)\b/.test(f), f);
});

test('Checklist: la prueba pendiente trae su aviso y sus opciones para responder', (t) => {
  const { store, wf, tarea } = entorno(t);
  tarea('t1', 'p1', 'Probar pagos', 'attention');
  wf.notice(store.db.prepare('SELECT * FROM work_tasks WHERE id = ?').get('t1'), 'attention',
    'Necesito una prueba', 'Entra en /pagos y paga 1 euro', ['Pagó bien', 'Dio error']);
  const parte = new ParteLilit({ store }).parte('p1');
  const item = parte.checklist.tuyo.find((i) => i.id === 't1');
  assert.ok(item.aviso, 'trae el aviso abierto');
  assert.deepEqual(item.aviso.opciones, ['Pagó bien', 'Dio error']);
  assert.match(item.aviso.cuerpo, /paga 1 euro/);
  // Responder cierra el aviso: ya no aparece la respuesta pendiente.
  wf.resolveNotice('p1', item.aviso.id, 'Pagó bien');
  const despues = new ParteLilit({ store }).parte('p1').checklist.tuyo.find((i) => i.id === 't1');
  assert.ok(!despues || !despues.aviso);
});

test('Parte: lo de hoy se cuenta y solo se repite si cambia', (t) => {
  const { store, tarea } = entorno(t);
  const parteLilit = new ParteLilit({ store, cfg: { zonaHoraria: 'UTC' } });
  tarea('t1', 'p1', 'Desplegar', 'done');
  const a = parteLilit.parte('p1');
  assert.equal(a.hoy.terminadas, 1);
  assert.equal(a.hoy.cambio, true);
  parteLilit.marcarVisto('p1', a.marca);
  assert.equal(parteLilit.parte('p1').hoy.cambio, false);
  tarea('t2', 'p1', 'Migrar', 'done');
  const c = parteLilit.parte('p1');
  assert.equal(c.hoy.terminadas, 2);
  assert.equal(c.hoy.cambio, true);
});

test('Resumen del día: una vez al día por proyecto, a la hora elegida', async (t) => {
  const { store, tarea } = entorno(t);
  tarea('t1', 'p1', 'Desplegar', 'done');
  tarea('t2', 'p1', 'Probar pagos', 'attention');
  tarea('t3', 'p1', 'Copias', 'error');
  const avisados = [];
  const diario = new DiarioLilit({ store, cfg: { zonaHoraria: 'UTC' }, alResumir: (r) => avisados.push(r.projectId) });
  assert.equal(diario.hora(), '08:00');
  assert.throws(() => diario.ponerHora('25:00'), /Hora no válida/);
  diario.ponerHora('00:00');
  assert.equal(diario.tick().length, 0, 'el dia de la instalacion no genera');
  diario._kv('diarioInicio', '2000-01-01');
  const hechos = diario.tick();
  assert.deepEqual(hechos.map((h) => h.projectId).sort(), ['p1', 'p2']);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(avisados, ['p1'], 'al telefono solo el proyecto con actividad');
  assert.equal(diario.tick().length, 0, 'no se repite el mismo día');
  const r = diario.ultimo('p1');
  assert.match(r.texto, /Se terminó: Desplegar/);
  assert.match(r.texto, /Falló: Copias/);
  assert.match(r.texto, /Te espera: Probar pagos/);
  assert.match(diario.ultimo('p2').texto, /Sin actividad/);
  diario.ponerHora('off');
  assert.equal(diario.tick(new Date(Date.now() + 86400000)).length, 0, 'apagado no genera');
  assert.match(redactar('X', { terminadas: ['a', 'b', 'c', 'd', 'e'], fallidas: [], tuyas: [], enCurso: 2, gastoUsd: 1.5, turnos: 3 }),
    /Se terminaron 5 tareas: a, b, c y 2 más\. Quedan 2 tareas en curso\. Gasto: 1,50 dólares en 3 turnos\./);
});

test('HTTP: nombre y color del servidor, encargos, buscador, diario y avisos por proyecto', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mejoras-http-'));
  const sock = net.createServer();
  await new Promise((r) => sock.listen(0, '127.0.0.1', r));
  const port = sock.address().port;
  await new Promise((r) => sock.close(r));
  const app = path.resolve(__dirname, '..');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: '/no-provider',
    requireAuth: true, authToken: 'test-auth', bridgeToken: 'test-bridge', rtkBin: null, nombre: 'zynervox', colorServidor: '#ff00aa', maxAgents: 2 }));
  let log = '';
  let db;
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (x) => { log += x; });
  child.stderr.on('data', (x) => { log += x; });
  t.after(async () => {
    if (child.exitCode === null) { const fin = new Promise((r) => child.once('close', r)); child.kill('SIGTERM'); await fin; }
    db?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, body, method) => {
    const r = await fetch(base + p, { method: method || (body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', 'x-v4-token': 'test-auth' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json() };
  };
  let listo = false;
  for (let i = 0; i < 100 && !listo; i++) {
    try { listo = (await fetch(`${base}/api/health`)).ok; } catch { /* arrancando */ }
    if (!listo) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(listo, log);

  // Nombre y color: en la pagina principal y en Sistema/Orquestador.
  const index = await (await fetch(`${base}/`)).text();
  assert.match(index, /<title>zynervox<\/title>/);
  assert.match(index, /--servidor:#ff00aa/);
  const sistema = await (await fetch(`${base}/sistema.html`)).text();
  assert.match(sistema, /<title>Sistema · zynervox<\/title>/);
  assert.match(sistema, /--servidor:#ff00aa/);

  const creado = await api('/api/projects', { name: 'Tienda', rutaPrincipal: path.join(dir, 'a') });
  assert.equal(creado.status, 201, JSON.stringify(creado.data));
  const p = creado.data;
  db = new Store(path.join(dir, 'v4.db'));
  db.addMessage(p.arquitecto.id, 'user', 'Revisa el certificado TLS de la tienda');
  db.workflow.create(db.getAgent(p.arquitecto.id), { title: 'Renovar certificado', owner: p.arquitecto.id, instructions: 'usar certbot', acceptance: 'ok' });

  // Encargos: tres de ejemplo hasta guardar uno propio.
  let at = (await api(`/api/atajos?projectId=${p.id}`)).data.atajos;
  assert.equal(at.length, 3);
  assert.ok(at.every((a) => a.defecto));
  const nuevo = await api('/api/atajos', { texto: 'Reinicia nginx', projectId: p.id });
  assert.equal(nuevo.status, 201);
  at = (await api(`/api/atajos?projectId=${p.id}`)).data.atajos;
  assert.deepEqual(at.map((a) => a.texto), ['Reinicia nginx']);
  assert.equal((await api(`/api/atajos/${nuevo.data.id}`, null, 'DELETE')).status, 200);
  assert.equal((await api('/api/atajos', { texto: '' })).status, 400);

  // Buscador: mensajes y tareas del proyecto, con extracto.
  const b = (await api(`/api/buscar?projectId=${p.id}&q=certific`)).data;
  assert.equal(b.mensajes.length, 1);
  assert.match(b.mensajes[0].extracto, /certificado/);
  assert.equal(b.tareas.length, 1);
  assert.equal(b.tareas[0].titulo, 'Renovar certificado');
  assert.equal((await api(`/api/buscar?projectId=${p.id}&q=x`)).status, 400);
  assert.equal((await api('/api/buscar?projectId=nada&q=xx')).status, 404);
  // Un % no es comodin: busca el caracter.
  assert.equal((await api(`/api/buscar?projectId=${p.id}&q=${encodeURIComponent('%%')}`)).data.mensajes.length, 0);

  // Resumen del dia: hora, generar y leer.
  assert.equal((await api(`/api/lilit/diario?projectId=${p.id}`)).data.hora, '08:00');
  assert.equal((await api('/api/lilit/diario/hora', { hora: 'mañana' })).status, 400);
  assert.equal((await api('/api/lilit/diario/hora', { hora: '21:30' })).data.hora, '21:30');
  const gen = (await api('/api/lilit/diario/generar', { projectId: p.id })).data.ultimo;
  assert.match(gen.texto, /^Resumen de Tienda/);

  // Avisos por proyecto: silenciar y volver a activar en un dispositivo.
  db.db.prepare('INSERT INTO push_subs (endpoint, p256dh, auth, created_at) VALUES (?,?,?,?)')
    .run('https://push.example/abc', 'k', 'a', new Date().toISOString());
  const ep = encodeURIComponent('https://push.example/abc');
  assert.deepEqual((await api(`/api/push/silenciados?endpoint=${ep}`)).data, { suscrito: true, silenciados: [] });
  assert.deepEqual((await api('/api/push/silenciar', { endpoint: 'https://push.example/abc', projectId: p.id, silenciar: true })).data.silenciados, [p.id]);
  assert.deepEqual((await api('/api/push/silenciar', { endpoint: 'https://push.example/abc', projectId: p.id, silenciar: false })).data.silenciados, []);
  assert.equal((await api('/api/push/silenciar', { endpoint: 'https://otro', projectId: p.id, silenciar: true })).status, 404);

  // El estado de cada especialista lleva lo que necesita el anillo del avatar.
  const st = (await api(`/api/state?projectId=${p.id}`)).data;
  assert.ok('te_espera' in st.agents[0] && 'ultimo_turno' in st.agents[0]);

  // Panel del proyecto sobre el chat de Jefe Maestro.
  const pn = await api(`/api/panel?projectId=${p.id}`);
  assert.equal(pn.status, 200);
  assert.equal(pn.data.proyecto, 'Tienda');
  assert.equal(typeof pn.data.tareas.abiertas, 'number');
  assert.ok(Array.isArray(pn.data.skills) && Array.isArray(pn.data.operaciones));
  assert.equal((await api('/api/panel?projectId=nada')).status, 404);

  // Tope de especialistas por proyecto (maxAgents: 2 en esta prueba): un
  // proyecto lleno no impide crecer a otro.
  const crear = (jefeId, name) => fetch(`${base}/api/internal/agents`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-v4-bridge-token': 'test-bridge' },
    body: JSON.stringify({ createdBy: jefeId, name, instructions: 'Prueba.' })
  }).then((r) => r.json());
  assert.equal((await crear(p.arquitecto.id, 'Backend')).status, 'created');
  const lleno = await crear(p.arquitecto.id, 'Frontend');
  assert.equal(lleno.status, 'blocked');
  assert.match(lleno.reason, /este proyecto ya tiene 2 especialistas y el tope por proyecto es 2/);
  const blog = await api('/api/projects', { name: 'Blog', rutaPrincipal: path.join(dir, 'b') });
  assert.equal(blog.status, 201);
  assert.equal((await crear(blog.data.arquitecto.id, 'Redactor')).status, 'created', 'el tope de Tienda no frena a Blog');
});

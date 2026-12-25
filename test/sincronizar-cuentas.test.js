'use strict';
// La sesion que funciona sustituye a la caducada en las demas instalaciones,
// nunca al reves, y una cuenta se usa en una sola a la vez. Dos instalaciones
// en carpetas temporales, con sesiones inventadas y una red falsa.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const cuentas = require('../src/cuentas');
const salud = require('../src/salud-cuentas');
const codexUsage = require('../src/codex-usage');
const claudeUsage = require('../src/claude-usage');
const { probarTodas } = require('../src/probar-cuentas');
const { Equipo } = require('../src/equipo');
const { Sistema, LanzadorDirecto } = require('../src/sistema');

const FAKE = path.join(__dirname, 'fake-sistema-cli.js');
const DIA = 86400;
const enDias = (n) => Math.floor(Date.now() / 1000) + n * DIA;
const jwt = (exp) => `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.x`;
const codex = (marca, dias, extra = {}) => JSON.stringify({ tokens: { access_token: jwt(enDias(dias)), refresh_token: marca }, ...extra });
const claude = (marca, dias) => JSON.stringify({ claudeAiOauth: { accessToken: `tok-${marca}`, refreshToken: marca, expiresAt: enDias(dias) * 1000 } });
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

function montar(t) {
  const nodos = new Map();
  const caidas = new Set();
  const fetchFn = async (url, opts) => {
    const u = new URL(url);
    const eq = nodos.get(u.hostname);
    if (!eq || caidas.has(u.hostname)) throw new TypeError('fetch failed');
    try {
      const b = JSON.parse(opts.body);
      if (u.pathname.endsWith('/hola')) { const o = eq.atenderHola(b); return { ok: o.status < 300, status: o.status, json: async () => o.cuerpo }; }
      return { ok: true, status: 200, json: async () => eq.atenderSync(b) };
    } catch (e) { return { ok: false, status: e.http || 500, json: async () => ({ error: e.message }) }; }
  };
  const instalar = (nombre) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sinc-${nombre}-`));
    const store = new Store(path.join(dir, 'v4.db'));
    const cfg = { nombre, dataDir: dir, port: 1, claudeBin: '/no', codexBin: '/no', navegador: false };
    const eq = new Equipo(store, cfg, { fetchFn });
    eq.ponerBase(`http://${nombre}.prueba.ts.net:3000`);
    nodos.set(`${nombre}.prueba.ts.net`, eq);
    store.createProject({ id: `p-${nombre}`, name: nombre, proveedor: 'codex', sessionDir: path.join(dir, 'proy'), rutaPrincipal: `/x-${nombre}` });
    store.antesDeUsar = () => eq.alDia(2000);
    const sistemas = [];
    t.after(async () => {
      for (const s of sistemas) s.parar();
      // Todas quietas antes de cerrar la primera base: un cambio programa una sincronización a los 2 s.
      for (const e of nodos.values()) { clearTimeout(e.pendiente); e.pronto = () => {}; e.conTodos = async () => {}; }
      await pausa(80);
      store.db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    return {
      nombre, dir, store, cfg, eq,
      poner(id, txt, proveedor = 'codex') {
        const sd = path.join(dir, 'cuentas', id, 'session');
        fs.mkdirSync(sd, { recursive: true });
        fs.writeFileSync(salud.archivoCredencial(proveedor, sd), txt);
        if (!store.getCuenta(id)) { store.crearCuenta({ id, proveedor, etiqueta: id, sessionDir: sd }); store.updateCuenta(id, { estado: 'libre' }); }
      },
      cuenta: (id) => store.getCuenta(id),
      leer: (id) => salud.vigente(store, store.getCuenta(id)).txt,
      estado: (id) => salud.deCuenta(store, store.getCuenta(id)).estado,
      sistema() {
        const s = new Sistema({ cfg, store, lanzador: new LanzadorDirecto(), intervaloMs: 40,
          binarios: { claude: { bin: process.execPath, pre: [FAKE] }, codex: { bin: process.execPath, pre: [FAKE] } } }).iniciar();
        sistemas.push(s); return s;
      }
    };
  };
  const pc = instalar('pc'); const vps = instalar('vps');
  return { pc, vps, caidas, unir: async () => { await pc.eq.anadir(vps.eq.enlace()); await vps.eq.anadir(pc.eq.enlace()); await pc.eq.conTodos(); clearTimeout(pc.eq.pendiente); clearTimeout(vps.eq.pendiente); } };
}
const acabar = async (s, chat) => { for (let i = 0; i < 250; i++) { if (s.turnos(chat.id)[0] && !s.turnoActivo(chat.id)) return s.turnos(chat.id)[0]; await pausa(40); } throw new Error('el turno no acaba'); };

test('Al formar equipo, la sesión renovada del VPS sustituye a la vieja del PC, y se guarda la anterior', async (t) => {
  const { pc, vps, unir } = montar(t);
  const vieja = codex('vieja', -3); const buena = codex('buena', 7);
  // El PC la tenia antes, pero la anoto despues: la fecha del registro no decide.
  vps.poner('lino', buena); vps.eq.arrancar(); vps.eq.parar();
  await pausa(5); pc.poner('lino', vieja);
  assert.equal(pc.estado('lino'), 'sin_comprobar');
  await unir();
  assert.equal(pc.leer('lino'), buena);
  assert.equal(vps.leer('lino'), buena, 'la buena no se pierde');
  assert.equal(fs.readFileSync(path.join(pc.cuenta('lino').session_dir, 'auth.json.anterior'), 'utf8'), vieja);
});

test('Una caducada no sale de su instalación aunque parezca más nueva, y recibe la que funciona', async (t) => {
  const { pc, vps, unir } = montar(t);
  const mala = codex('mala', 9); const buena = codex('buena', 5);
  pc.poner('a', mala); vps.poner('a', buena);
  salud.apuntar(pc.store, 'a', 'caducada'); salud.apuntar(vps.store, 'a', 'funciona');
  assert.equal(pc.estado('a'), 'caducada');
  await unir();
  assert.equal(vps.leer('a'), buena);
  assert.equal(pc.leer('a'), buena);
  assert.equal(pc.estado('a'), 'funciona', 'lo que vio el VPS de esa sesión vale aquí');
});

test('Si no vale en ninguna, no se mueve; al reconectar en una llega a la otra', async (t) => {
  const { pc, vps, unir } = montar(t);
  pc.poner('a', claude('x', -1), 'claude'); vps.poner('a', claude('y', -2), 'claude');
  salud.apuntar(pc.store, 'a', 'caducada'); salud.apuntar(vps.store, 'a', 'caducada');
  await unir();
  assert.match(pc.leer('a'), /"x"/); assert.match(vps.leer('a'), /"y"/);
  const l = cuentas.paraLogin(pc.cuenta('a'), { empezar: true });
  fs.writeFileSync(salud.archivoCredencial('claude', l.session_dir), claude('nueva', 0.3));
  assert.ok(cuentas.completarLogin(pc.store, pc.cuenta('a'), {}).ok);
  await pc.eq.conTodos();
  assert.match(vps.leer('a'), /"nueva"/);
});

test('Una que funciona no la quita otra más nueva sin comprobar; comprobada, sí', async (t) => {
  const { pc, vps, unir } = montar(t);
  pc.poner('a', codex('dudosa', 9)); vps.poner('a', codex('buena', 5));
  salud.apuntar(vps.store, 'a', 'funciona');
  await unir();
  assert.match(vps.leer('a'), /buena/); assert.match(pc.leer('a'), /dudosa/);
  salud.apuntar(pc.store, 'a', 'funciona');
  await pc.eq.conTodos();
  assert.match(vps.leer('a'), /dudosa/);
});

test('Asignada y caducada: la que funciona llega también al proyecto; si vale, no se toca', async (t) => {
  const { pc, vps, unir } = montar(t);
  pc.poner('a', codex('mala', 4)); vps.poner('a', codex('buena', 8));
  pc.poner('b', codex('mia', 4)); vps.poner('b', codex('otra', 8));
  cuentas.asignar(pc.store, pc.cuenta('a'), pc.store.getProject('p-pc'));
  salud.apuntar(pc.store, 'a', 'caducada'); salud.apuntar(vps.store, 'a', 'funciona');
  await unir();
  assert.match(fs.readFileSync(path.join(pc.dir, 'proy', 'auth.json'), 'utf8'), /buena/);
  cuentas.asignar(pc.store, pc.cuenta('b'), pc.store.getProject('p-pc'));
  assert.match(pc.leer('b'), /otra/, 'libre: gana la que se renovó más tarde');
  vps.poner('b', codex('intrusa', 9));
  await vps.eq.conTodos();
  assert.match(pc.leer('b'), /otra/, 'en uso aquí y sin caducar: no la cambia nadie');
});

test('Sistema reserva la cuenta: la otra la ve en uso, no la lanza, y al acabar recibe la renovada', async (t) => {
  const { pc, vps, unir } = montar(t);
  vps.poner('lino', codex('v1', 5, { modo: 'lento', espera: 900, cuenta: 'lino' }));
  await unir();
  const sv = vps.sistema(); const sp = pc.sistema();
  const cv = sv.crearChat({ proveedor: 'codex', cuentaId: 'pool:lino' });
  await sv.enviar(cv.id, 'trabaja');
  assert.equal(vps.cuenta('lino').reserva, 'sistema');
  const cp = sp.crearChat({ proveedor: 'codex', cuentaId: 'pool:lino' });
  await sp.enviar(cp.id, 'yo tambien');          // se pone al dia solo, sin esperar los 2 minutos
  assert.equal(sp.turnos(cp.id)[0].estado, 'error');
  assert.match(sp.mensajes(cp.id).at(-1).texto, /«lino» se está usando ahora en «vps»/);
  assert.throws(() => cuentas.asignar(pc.store, pc.cuenta('lino'), pc.store.getProject('p-pc')), /en uso en «vps»/);
  assert.equal(sp._cuentaPorDefecto('codex'), null, 'tampoco sale elegida sola');
  // El CLI la renueva durante el turno.
  const nueva = codex('v2', 10, { modo: 'ok', cuenta: 'lino' });
  fs.writeFileSync(path.join(vps.dir, 'sistema', 'chats', cv.id, 'codex', 'auth.json'), nueva);
  assert.equal((await acabar(sv, cv)).estado, 'ok');
  assert.equal(vps.cuenta('lino').reserva, null);
  assert.equal(vps.leer('lino'), nueva);
  await sp.enviar(cp.id, 'ahora si');
  assert.equal(pc.leer('lino'), nueva);
  assert.equal((await acabar(sp, cp)).estado, 'ok');
  assert.equal(pc.cuenta('lino').remota, null);
});

test('Una reserva de un turno que ya no existe se suelta al arrancar', async (t) => {
  const { pc } = montar(t);
  pc.poner('a', codex('a', 5));
  pc.store.reservarCuenta('a', 'sistema');
  pc.sistema();
  assert.equal(pc.cuenta('a').reserva, null);
});

test('Si el equipo no responde se sigue con lo que hay; sin equipo, nadie las tiene fuera', async (t) => {
  const { pc, vps, caidas, unir } = montar(t);
  pc.poner('a', codex('a', 5, { modo: 'ok', cuenta: 'a' }));
  await unir();
  caidas.add('vps.prueba.ts.net');
  const s = pc.sistema(); const c = s.crearChat({ proveedor: 'codex', cuentaId: 'pool:a' });
  await s.enviar(c.id, 'hola');
  assert.equal((await acabar(s, c)).estado, 'ok');
  pc.store.updateCuenta('a', { remota: 'vps' });
  pc.eq.quitar(vps.eq.yo.id);
  assert.equal(pc.cuenta('a').remota, null);
  pc.store.updateCuenta('a', { remota: 'ovh100' });   // resto de un equipo que ya no existe
  pc.eq.arrancar(); pc.eq.parar();
  assert.equal(pc.cuenta('a').remota, null);
});

test('La consulta de Codex nunca lleva el permiso de renovación ni toca la sesión; vencida, no pregunta', async (t) => {
  const { pc } = montar(t);
  const vale = codex('secreto-de-renovar', 5); pc.poner('a', vale);
  let vista;
  const bien = async (_, home) => { vista = fs.readFileSync(path.join(home, 'auth.json'), 'utf8'); fs.writeFileSync(path.join(home, 'auth.json'), '{}'); return { rateLimits: { primary: { usedPercent: 20, resetsAt: 5 } } }; };
  assert.deepEqual(await codexUsage.deCuenta(pc.cfg, pc.store, pc.cuenta('a'), bien), { ok: true });
  assert.ok(!vista.includes('secreto-de-renovar'));
  assert.equal(pc.leer('a'), vale);
  assert.deepEqual(fs.readdirSync(path.join(pc.dir, 'consultas')), []);
  assert.equal(pc.estado('a'), 'funciona');
  const falla = (m) => async () => { throw new Error(m); };
  assert.ok((await codexUsage.deCuenta(pc.cfg, pc.store, pc.cuenta('a'), falla('no respondio a tiempo'))).error);
  assert.equal(pc.estado('a'), 'funciona', 'un corte de red no la da por caducada');
  await codexUsage.deCuenta(pc.cfg, pc.store, pc.cuenta('a'), falla('GET … failed: 401 Unauthorized'));
  assert.equal(pc.estado('a'), 'caducada');
  pc.poner('a', codex('otra', -1));
  assert.deepEqual(await codexUsage.deCuenta(pc.cfg, pc.store, pc.cuenta('a'), falla('no deberia preguntar')), {});
  assert.equal(pc.estado('a'), 'sin_comprobar');
});

test('Al entrar en un equipo, un «libre» más reciente no tapa el «en uso» de otra', async (t) => {
  const { pc, vps, unir } = montar(t);
  vps.poner('a', codex('buena', 5)); cuentas.asignar(vps.store, vps.cuenta('a'), vps.store.getProject('p-vps'));
  vps.store.marcarSyncCuenta('a', { uso_at: '2026-01-01T00:00:00.000Z' });
  pc.poner('a', codex('vieja', -5));
  cuentas.asignar(pc.store, pc.cuenta('a'), pc.store.getProject('p-pc'));
  cuentas.liberar(pc.store, pc.cuenta('a'));      // soltada aquí ahora mismo
  await unir(); await vps.eq.conTodos();
  assert.equal(pc.cuenta('a').remota, 'vps');
  assert.match(pc.leer('a'), /buena/);
  assert.equal(vps.cuenta('a').estado, 'asignada');
  assert.match(fs.readFileSync(path.join(vps.dir, 'proy', 'auth.json'), 'utf8'), /buena/);
});

test('Usada en dos a la vez: al soltarla en una, sigue en uso en la otra', async (t) => {
  const { pc, vps, unir } = montar(t);
  vps.poner('a', codex('buena', 5)); pc.poner('a', codex('mia', 4));
  cuentas.asignar(vps.store, vps.cuenta('a'), vps.store.getProject('p-vps'));
  await pausa(5); cuentas.asignar(pc.store, pc.cuenta('a'), pc.store.getProject('p-pc'));
  await unir();
  assert.equal(pc.cuenta('a').estado, 'asignada');
  await pausa(5); cuentas.liberar(pc.store, pc.cuenta('a'));
  await pc.eq.conTodos(); await vps.eq.conTodos();
  assert.equal(pc.cuenta('a').remota, 'vps');
  // Y cuando la suelta de verdad quien la tenía, queda libre.
  await pausa(5); cuentas.liberar(vps.store, vps.cuenta('a'));
  await vps.eq.conTodos();
  assert.equal(pc.cuenta('a').remota, null);
});

test('Probar cuentas trae la sesión del equipo y dice con quién se puso al día', async (t) => {
  const { pc, vps, caidas, unir } = montar(t);
  await unir();
  vps.poner('a', codex('buena', -1)); vps.store.marcarSyncCuenta('a', { cred_at: new Date().toISOString() });
  let r = await probarTodas(pc.cfg, pc.store, pc.eq);
  assert.deepEqual([r.alDiaCon, r.sinContacto], [['vps'], []]);
  assert.match(pc.leer('a'), /buena/);
  // En uso allí y con la copia de aquí muerta: ni «caducada» ni «sin comprobar».
  salud.apuntar(pc.store, 'a', 'caducada'); pc.store.updateCuenta('a', { remota: 'vps' });
  assert.equal(cuentas.sesionDe(pc.store, pc.cuenta('a')), null);
  pc.store.updateCuenta('a', { remota: null });
  caidas.add('vps.prueba.ts.net');
  r = await probarTodas(pc.cfg, pc.store, pc.eq);
  assert.deepEqual([r.alDiaCon, r.sinContacto], [[], ['vps']]);
});

test('Probar cuentas: Claude por su página de uso; las cuentas por API key no se prueban', async (t) => {
  const { pc } = montar(t);
  t.after(() => claudeUsage._pausadas.clear());
  pc.poner('ok', claude('ok', 1), 'claude'); pc.poner('mal', claude('mal', 1), 'claude'); pc.poner('lim', claude('lim', 1), 'claude');
  pc.store.crearCuenta({ id: 'k', proveedor: 'claude', etiqueta: 'k', sessionDir: path.join(pc.dir, 'k'), tipo: 'clave' });
  const fetchFn = async (_, o) => { const x = o.headers.Authorization; const status = x.endsWith('mal') ? 401 : x.endsWith('lim') ? 429 : 200; return { ok: status === 200, status, json: async () => ({ five_hour: { utilization: 1, resets_at: null } }) }; };
  assert.deepEqual(await probarTodas(pc.cfg, pc.store, pc.eq, { fetchFn }), { funciona: 1, caducada: 1, sin_comprobar: 1, fuera: 0, sinRespuesta: [], alDiaCon: [], sinContacto: [] });
  assert.ok(!JSON.stringify(pc.store.db.prepare('SELECT prueba FROM cuentas').all()).includes('tok-'));
});

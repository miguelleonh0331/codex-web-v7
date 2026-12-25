'use strict';
// Cuentas por API key (Claude y DeepSeek de pago). Todas las claves son inventadas.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/db');
const { Sistema, LanzadorDirecto } = require('../src/sistema');
const { Orchestrator } = require('../src/orchestrator');
const claves = require('../src/claves');
const cuentas = require('../src/cuentas');
const baul = require('../src/baul');
const uso = require('../src/uso');
const proveedores = require('../src/proveedores');

const CLAVE = 'clave-inventada-para-pruebas-0001';
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
const casi = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

function entorno(t, { topeTurno = 1, topeDiario = 5 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claves-'));
  const cfg = { dataDir: dir, sessionDir: path.join(dir, 'session'), sessionDirCodex: path.join(dir, 'session-codex'), logsDir: dir,
    zonaHoraria: 'America/Lima', claudeBin: '/no-existe', codexBin: '/no-existe', navegador: false, maxConcurrentTurns: 5 };
  const store = new Store(path.join(dir, 'v4.db'));
  const deClave = (id, proveedor, mas = {}) => claves.crear(store, { id, proveedor, etiqueta: 'Pago ' + id,
    sessionDir: path.join(dir, 'cuentas', id, 'session'), clave: CLAVE, topeTurno, topeDiario, ...mas });
  const suscripcion = (id) => {
    const d = path.join(dir, 'cuentas', id, 'session');
    fs.mkdirSync(d, { recursive: true });
    store.crearCuenta({ id, proveedor: 'claude', etiqueta: 'Suscripcion ' + id, sessionDir: d });
    fs.writeFileSync(path.join(d, '.credentials.json'), JSON.stringify({ de: id }));
    return store.updateCuenta(id, { estado: 'libre' });
  };
  const proyecto = (proveedor = 'claude') => {
    const sd = path.join(dir, 'p1', 'session');
    fs.mkdirSync(sd, { recursive: true });
    return store.createProject({ id: 'p1', name: 'p1', proveedor, sessionDir: sd, rutaPrincipal: path.join(dir, 'web') });
  };
  let sis = null;
  const sistema = () => (sis = new Sistema({ cfg, store, lanzador: new LanzadorDirecto(), intervaloMs: 40,
    binarios: { claude: { bin: process.execPath, pre: [path.join(__dirname, 'fake-clave-cli.js')] } } }).iniciar());
  const hablar = async (s, chat, texto) => {
    await s.enviar(chat.id, texto);
    for (let i = 0; i < 400 && s.turnoActivo(chat.id); i++) await pausa(40);
    const e = s.estado(chat.id);
    return { ...e, ultimo: e.mensajes.at(-1).texto, turno: s.db.prepare('SELECT * FROM sistema_turnos ORDER BY id DESC LIMIT 1').get() };
  };
  const llamada = (chat, prov, n = 1) => JSON.parse(fs.readFileSync(path.join(dir, 'sistema', 'chats', chat.id, prov, `llamada-${n}.json`), 'utf8'));
  t.after(async () => { if (sis) sis.parar(); await pausa(80); store.db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return { dir, cfg, store, deClave, suscripcion, proyecto, sistema, hablar, llamada };
}

test('La clave solo está en su archivo: ni en la base, ni al exportar el baúl', (t) => {
  const e = entorno(t);
  const c = e.deClave('c1', 'deepseek');
  assert.equal(c.estado, 'libre');
  assert.equal(JSON.parse(fs.readFileSync(claves.archivo(c), 'utf8')).clave, CLAVE);
  e.suscripcion('s1');
  const r = baul.exportar(e.store, { clave: 'contraseña-larga-de-prueba' });
  assert.equal(r.exportadas, 1);
  assert.match(r.sinCredencial.join(), /API key/);
  e.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  for (const f of fs.readdirSync(e.dir).filter((x) => x.startsWith('v4.db'))) assert.ok(!fs.readFileSync(path.join(e.dir, f)).includes(CLAVE), f);
});

test('Datos mal puestos: no se crea nada y el error no repite la clave', (t) => {
  const e = entorno(t);
  for (const mal of [{ clave: '' }, { clave: 'con espacios ' + CLAVE }, { topeTurno: 0 }, { topeDiario: '' }, { topeTurno: 6 }, { etiqueta: ' ' }]) {
    assert.throws(() => e.deClave('x', 'claude', mal), (err) => !err.message.includes(CLAVE));
  }
  assert.throws(() => e.deClave('x', 'codex'));
  assert.equal(e.store.listarCuentas().length, 0);
  assert.ok(!fs.existsSync(path.join(e.dir, 'cuentas')));
});

test('Cambiar solo los límites conserva la clave', (t) => {
  const e = entorno(t);
  const c = claves.cambiar(e.store, e.deClave('c1', 'claude'), { clave: '', topeTurno: '0,5', topeDiario: '2' });
  assert.deepEqual([c.tope_turno, c.tope_diario], [0.5, 2]);
  assert.ok(claves.tiene(c));
});

test('Asignar una de pago devuelve la suscripción al baúl y no deja copias', (t) => {
  const e = entorno(t);
  const p = e.proyecto();
  const cred = path.join(p.session_dir, '.credentials.json');
  cuentas.asignar(e.store, e.suscripcion('s1'), p);
  fs.writeFileSync(cred, '{"renovada":1}');
  cuentas.asignar(e.store, e.deClave('c1', 'claude'), p);
  assert.ok(!fs.existsSync(cred));
  assert.equal(e.store.getCuenta('s1').estado, 'libre');
  assert.match(fs.readFileSync(path.join(e.store.getCuenta('s1').session_dir, '.credentials.json'), 'utf8'), /renovada/);
  assert.equal(claves.deProyecto(e.store, 'p1', 'claude').id, 'c1');
  assert.ok(!JSON.stringify(fs.readdirSync(p.session_dir)).includes('clave'));
  // El repaso periodico de sesiones no la confunde con una suscripcion.
  fs.writeFileSync(cred, '{}');
  assert.equal(cuentas.registrarDelProyecto(e.store, e.cfg, p, 'claude', { conectado: true, cuenta: 'a@b.c' }, { nuevoId: () => 'nueva' }).registrada, false);
  assert.equal(e.store.getCuenta('c1').cuenta_email, null);
  assert.deepEqual(uso.delProyecto(e.store, p).limites, []);
  cuentas.liberar(e.store, e.store.getCuenta('c1'));
  assert.equal(claves.deProyecto(e.store, 'p1', 'claude'), null);
  assert.ok(claves.tiene(e.store.getCuenta('c1')));
});

test('Límite diario: se aparta el máximo, se corrige al terminar y bloquea al llegar', (t) => {
  const e = entorno(t, { topeTurno: 1, topeDiario: 1.5 });
  const c = e.deClave('c1', 'claude');
  const a = claves.abrir(e.store, e.cfg, c, { origen: 'turno:1' });
  const b = claves.abrir(e.store, e.cfg, c, { origen: 'turno:2' });
  assert.deepEqual([a.presupuesto, b.presupuesto], [1, 0.5]);
  assert.ok(claves.debeEsperar(e.store, e.cfg, c), 'cabra cuando terminen');
  assert.throws(() => claves.abrir(e.store, e.cfg, c, { origen: 'turno:3' }), /límite de hoy/);
  casi(claves.cerrar(e.store, a, { ok: true, cost: 0.2 }), 0.2);
  casi(claves.gastoHoy(e.store, e.cfg, 'c1').usd, 0.7);
  claves.cerrarHuerfanos(e.store);
  casi(claves.gastoHoy(e.store, e.cfg, 'c1').usd, 0.7);
  casi(claves.gastoHoy(e.store, e.cfg, 'c1').apartado, 0);
  const d = claves.abrir(e.store, e.cfg, c, { origen: 'turno:4' });
  claves.cerrar(e.store, d, { ok: true, cost: 0.9 });
  assert.equal(claves.debeEsperar(e.store, e.cfg, c), false);
  assert.throws(() => claves.abrir(e.store, e.cfg, c, { origen: 'turno:5' }), /límite de hoy/);
  // Lo de ayer no cuenta.
  e.store.db.exec("UPDATE gasto_claves SET created_at='2020-01-01T00:00:00.000Z'");
  assert.equal(claves.abrir(e.store, e.cfg, c, { origen: 'turno:6' }).presupuesto, 1);
});

test('Coste: resta lo que la conversación ya llevaba y aplica la tarifa de DeepSeek', () => {
  const valle = new Date('2026-12-26T12:00:00Z');        // sabado
  const u = (n) => ({ cost: 9 * n, modelUsage: { 'deepseek-flash[1m]': { inputTokens: 1e6 * n, cacheReadInputTokens: 1e6 * n, outputTokens: 1e6 * n } } });
  assert.deepEqual([claves.esPunta(new Date('2026-12-25T02:00:00Z')), claves.esPunta(new Date('2026-12-25T05:00:00Z')), claves.esPunta(valle)], [true, false, false]);
  assert.deepEqual(claves.tarifa('deepseek', 'deepseek-flash', [valle, new Date('2026-12-25T02:00:00Z')]), [0.30, 0.006, 1.20]);
  const previo = { usd: 9, modelos: { 'deepseek-flash[1m]': { inputTokens: 1e6, cacheReadInputTokens: 1e6, cacheCreationInputTokens: 0, outputTokens: 1e6, costUSD: 9 } } };
  const uno = claves.costeDelTurno('deepseek', u(1), null, 0, valle);
  assert.ok(Math.abs(uno - 0.753) < 1e-9 || Math.abs(uno - 1.506) < 1e-9, `no es el precio del CLI: ${uno}`);
  casi(claves.costeDelTurno('deepseek', u(2), previo, 0, valle), uno);
  casi(claves.costeDelTurno('claude', { cost: 0.5 }, { usd: 0.3, modelos: {} }, 0, valle), 0.2);
  casi(claves.costeDelTurno('claude', { cost: 0.1 }, { usd: 0.3, modelos: {} }, 0, valle), 0.1);
  casi(claves.costeDelTurno('claude', { cost: 0.31 }, { usd: 0.3, modelos: {} }, 0.25, valle), 0.25);
});

test('Sistema con DeepSeek: clave por ayudante, coste por turno y conversación propia', async (t) => {
  const e = entorno(t);
  e.deClave('c1', 'deepseek');
  const s = e.sistema();
  assert.deepEqual(s.cuentas('claude'), []);
  const chat = s.crearChat({ proveedor: 'deepseek', cuentaId: 'pool:c1' });
  const r1 = await e.hablar(s, chat, 'hola');
  assert.equal(r1.ultimo, 'Hecho.');
  const r2 = await e.hablar(s, chat, 'sigue');
  assert.equal(r2.chat.sesion_deepseek, 'ses-clave');
  assert.equal(r2.chat.sesion_claude, null);
  const l = e.llamada(chat, 'deepseek', 2);
  assert.equal(l.clave, CLAVE);
  assert.ok(!JSON.stringify([l.args, l.env]).includes(CLAVE), 'ni en los argumentos ni en el entorno');
  assert.equal(l.env.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic');
  assert.ok(l.args.includes('deepseek-flash[1m]') && l.args.includes('--resume') && !l.args.includes('--max-budget-usd'));
  assert.ok(r2.turno.coste_usd <= r1.turno.coste_usd * 2.01 && r2.turno.coste_usd < 0.01, 'cada turno cuesta lo suyo, no el acumulado');
  casi(claves.gastoHoy(e.store, e.cfg, 'c1').usd, r1.turno.coste_usd + r2.turno.coste_usd);
  assert.equal(r2.cuenta.clave, true);
  assert.ok(!JSON.stringify([r2, s.opciones()]).includes(CLAVE));
});

test('Sistema: el turno que llega a su máximo se corta y lo dice', async (t) => {
  const e = entorno(t, { topeTurno: 0.05, topeDiario: 5 });
  e.deClave('c1', 'deepseek');
  const s = e.sistema();
  const r = await e.hablar(s, s.crearChat({ proveedor: 'deepseek', cuentaId: 'pool:c1' }), 'gasta mucho');
  assert.match(r.ultimo, /Se cortó el turno: llegó a su límite de gasto \(0,05 \$\)/);
  assert.ok(r.turno.coste_usd >= 0.05 && r.turno.coste_usd < 0.5, String(r.turno.coste_usd));
  casi(claves.gastoHoy(e.store, e.cfg, 'c1').usd, r.turno.coste_usd);
});

test('Sistema: sin cuota no pasa solo a una cuenta de pago; elegida a mano sí, y sin restos de la otra', async (t) => {
  const e = entorno(t);
  e.suscripcion('s1'); e.deClave('c1', 'claude');
  const s = e.sistema();
  assert.equal(s.cuentas('claude').at(-1).id, 'pool:c1');
  const chat = s.crearChat({ proveedor: 'claude', cuentaId: 'pool:s1' });
  const r = await e.hablar(s, chat, 'sin cupo');
  assert.match(r.ultimo, /hay una de pago por API key, pero solo se usa si la eliges tú/);
  assert.equal(r.chat.cuenta_id, 'pool:s1');
  assert.equal(claves.gastoHoy(e.store, e.cfg, 'c1').usd, 0);
  s.actualizarChat(chat.id, { cuentaId: 'pool:c1' });
  const r2 = await e.hablar(s, chat, 'hola');
  const l = e.llamada(chat, 'claude', 2);
  assert.equal(r2.ultimo, 'Hecho.');
  assert.equal(l.credencial, false);
  assert.equal(l.args[l.args.indexOf('--max-budget-usd') + 1], '1');
  assert.equal(l.env.ANTHROPIC_BASE_URL, undefined);
});

test('Sistema: si la cuenta elegida desaparece tampoco se usa una de pago', async (t) => {
  const e = entorno(t);
  e.deClave('c1', 'claude');
  const s = e.sistema();
  const r = await e.hablar(s, s.crearChat({ proveedor: 'claude', cuentaId: 'pool:borrada' }), 'hola');
  assert.match(r.ultimo, /no la uso si no la eliges tú/);
});

test('Sistema: la clave se tapa aunque el agente la lea, y los errores se explican', async (t) => {
  const e = entorno(t);
  e.deClave('c1', 'claude');
  const s = e.sistema();
  const chat = s.crearChat({ proveedor: 'claude', cuentaId: 'pool:c1' });
  const r = await e.hablar(s, chat, 'chiva');
  assert.equal(r.ultimo, 'Es [clave oculta]');
  const m = await e.hablar(s, chat, 'rechaza');
  assert.match(m.ultimo, /La clave de la cuenta de pago «Pago c1» no vale/);
  assert.ok(!JSON.stringify([r, m, s.registro()]).includes(CLAVE));
  assert.ok(!fs.readFileSync(r.turno.salida, 'utf8').includes(CLAVE), 'tampoco en la salida cruda');
});

test('Especialistas: DeepSeek sin cuenta no lanza nada; con el límite agotado, lo dice', async (t) => {
  const e = entorno(t);
  const p = e.proyecto('deepseek');
  const home = path.join(e.dir, 'a');
  e.store.createAgent({ id: 'a1', projectId: 'p1', name: 'uno', instructions: 'x', home, workspace: home });
  const orq = new Orchestrator(e.cfg, e.store);
  const ultimo = () => e.store.db.prepare("SELECT body AS content FROM messages WHERE agent_id='a1' ORDER BY id DESC LIMIT 1").get().content;
  const lanzar = async () => {
    e.store.enqueueTurn({ agentId: 'a1', prompt: 'hola', origin: 'user' });
    const turno = e.store.db.prepare("SELECT * FROM turns WHERE status='pending' ORDER BY id DESC LIMIT 1").get();
    await orq.execute(turno, e.store.getAgent('a1'));
  };
  await lanzar();
  assert.match(ultimo(), /no tiene una cuenta de DeepSeek/);
  cuentas.asignar(e.store, e.deClave('c1', 'deepseek'), p);
  claves.cerrar(e.store, claves.abrir(e.store, e.cfg, e.store.getCuenta('c1'), { origen: 'turno:x' }), { cost: 0, modelUsage: { 'deepseek-v4-pro': { outputTokens: 1e7 } } });
  await lanzar();
  assert.match(ultimo(), /llegó a su límite de hoy/);
});

test('Lanzar un turno de pago limpia el entorno que mandaría el gasto a otro sitio', (t) => {
  const e = entorno(t);
  const pago = claves.abrir(e.store, e.cfg, e.deClave('c1', 'claude'), { origen: 'turno:1' });
  const plan = { args: [], env: { ANTHROPIC_API_KEY: 'otra', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDE_CODE_USE_BEDROCK: '1', PATH: 'p' } };
  claves.aplicar(plan, pago);
  assert.deepEqual(plan.env, { PATH: 'p' });
  assert.equal(proveedores.PROVEEDORES.deepseek.modeloCli('sonnet'), 'deepseek-flash[1m]');
});

'use strict';
// Equipo de instalaciones (src/equipo.js, docs/SYNC_BAUL.md): instalaciones
// iguales que comparten el baúl. Tres en carpetas temporales («vps», «pc»,
// «contabo»), con credenciales inventadas y una red falsa entre ellas.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const cuentasPool = require('../src/cuentas');
const { Equipo, leerEnlace, sellar, claveDePareja } = require('../src/equipo');

const cred = (n) => JSON.stringify({ claudeAiOauth: { accessToken: `tok-${n}`, refreshToken: `ref-${n}`, expiresAt: 4102444800000 } });

/** Red falsa: la dirección de cada instalación lleva a su Equipo. */
function red() {
  const nodos = new Map();
  const fetchFn = async (url, opts) => {
    const u = new URL(url);
    const eq = nodos.get(`${u.protocol}//${u.host}`);
    if (!eq || eq.caida) throw new TypeError('fetch failed');
    const body = JSON.parse(opts.body);
    try {
      if (u.pathname === '/api/equipo/hola') { const out = eq.atenderHola(body); return { ok: out.status < 300, status: out.status, json: async () => out.cuerpo }; }
      if (u.pathname === '/api/equipo/sync') { const out = eq.atenderSync(body); return { ok: true, status: 200, json: async () => out }; }
      return { ok: false, status: 404, json: async () => ({ error: 'no' }) };
    } catch (e) {
      return { ok: false, status: e.http || 500, json: async () => ({ error: e.message }) };
    }
  };
  return { nodos, fetchFn };
}

function instalacion(t, r, nombre) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `equipo-${nombre}-`));
  const store = new Store(path.join(dir, 'v4.db'));
  t.after(() => { try { store.db.close(); } catch { /* ya cerrada */ } fs.rmSync(dir, { recursive: true, force: true }); });
  store.createProject({ id: `p-${nombre}`, name: `proyecto ${nombre}`, proveedor: 'claude', sessionDir: path.join(dir, 'proyecto-sesion'), rutaPrincipal: `/equipo-test-${nombre}` });
  const cfg = { nombre, dataDir: dir, port: 1 };
  const eq = new Equipo(store, cfg, { fetchFn: r.fetchFn });
  const base = `http://${nombre}.prueba.ts.net:3000`;
  eq.ponerBase(base);
  r.nodos.set(base, eq);
  return { dir, store, cfg, eq };
}

function nuevaCuenta(inst, id, etiqueta, credencial) {
  const sessionDir = path.join(inst.dir, 'cuentas', id, 'session');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, '.credentials.json'), credencial);
  inst.store.crearCuenta({ id, proveedor: 'claude', etiqueta, sessionDir });
  inst.store.updateCuenta(id, { estado: 'libre', cuenta_email: `${etiqueta}@prueba.test`, plan: 'max' });
}

const leerCred = (inst, id) => fs.readFileSync(path.join(inst.store.getCuenta(id).session_dir, '.credentials.json'), 'utf8');
const estadoDe = (a, b) => a.store.getMiembroEquipo(b.eq.yo.id) && a.store.getMiembroEquipo(b.eq.yo.id).estado;

async function emparejar(a, b) {
  await a.eq.anadir(b.eq.enlace());
  await b.eq.anadir(a.eq.enlace());
}

test('Equipo: el enlace, y emparejar solo cuando las dos se han añadido', async (t) => {
  const r = red();
  const vps = instalacion(t, r, 'vps');
  const pc = instalacion(t, r, 'pc');
  const e = leerEnlace(vps.eq.enlace());
  assert.equal(e.base, 'http://vps.prueba.ts.net:3000');
  assert.equal(e.id, vps.eq.yo.id);
  assert.throws(() => leerEnlace('https://algo.com'), /no es un enlace de equipo/);
  await assert.rejects(vps.eq.anadir(vps.eq.enlace()), /esta misma instalación/);

  // El VPS añade al PC: el PC lo ve como solicitud, el VPS espera.
  await vps.eq.anadir(pc.eq.enlace());
  assert.equal(estadoDe(vps, pc), 'esperando');
  assert.equal(estadoDe(pc, vps), 'solicitud');
  // Sin estar en el equipo del PC, el VPS no puede sincronizar con él.
  assert.throws(() => pc.eq.atenderSync({ de: vps.eq.yo.id, sobre: {} }), /no está en el equipo/);

  // El PC añade al VPS (o acepta la solicitud): equipo formado en los dos.
  await pc.eq.anadir(vps.eq.enlace());
  assert.equal(estadoDe(pc, vps), 'activo');
  await vps.eq.conTodos();   // el VPS, que esperaba, vuelve a saludar
  assert.equal(estadoDe(vps, pc), 'activo');
  assert.equal(pc.store.getMiembroEquipo(vps.eq.yo.id).nombre, 'vps');
});

test('Equipo: emparejar con un PC vacío no pierde nada del VPS; las cuentas llegan al PC', async (t) => {
  const r = red();
  const vps = instalacion(t, r, 'vps');
  const pc = instalacion(t, r, 'pc');
  nuevaCuenta(vps, 'cuenta-1', 'trabajo', cred('1'));
  nuevaCuenta(vps, 'cuenta-2', 'personal', cred('2'));
  nuevaCuenta(vps, 'cuenta-3', 'team', cred('3'));
  cuentasPool.asignar(vps.store, vps.store.getCuenta('cuenta-3'), vps.store.getProject('p-vps'));
  vps.store.borrarCuenta('cuenta-vieja');   // una eliminación antigua del VPS
  const foto = () => vps.store.listarCuentas().map((c) => [c.id, c.etiqueta, c.estado, c.project_id, leerCred(vps, c.id)].join('|')).sort();
  const antes = foto();

  await emparejar(vps, pc);
  await pc.eq.conTodos();
  await vps.eq.conTodos();

  assert.deepEqual(foto(), antes, 'el VPS conserva exactamente sus cuentas, asignaciones y credenciales');
  assert.equal(pc.store.listarCuentas().length, 3, 'el PC recibe las tres');
  assert.equal(leerCred(pc, 'cuenta-1'), cred('1'));
  assert.equal(pc.store.getCuenta('cuenta-3').remota, 'vps', 'la asignada se ve en uso en el VPS');
  assert.throws(() => cuentasPool.asignar(pc.store, pc.store.getCuenta('cuenta-3'), pc.store.getProject('p-pc')), /en uso en «vps»/);
});

test('Equipo: lo añadido en cualquiera llega a las demás, también de paso por una tercera', async (t) => {
  const r = red();
  const vps = instalacion(t, r, 'vps');
  const pc = instalacion(t, r, 'pc');
  const contabo = instalacion(t, r, 'contabo');
  await emparejar(vps, pc);
  await emparejar(pc, contabo);   // contabo y el VPS no se conocen: el PC hace de puente
  nuevaCuenta(contabo, 'cuenta-c', 'de contabo', cred('c'));
  nuevaCuenta(vps, 'cuenta-v', 'del vps', cred('v'));

  await pc.eq.conTodos();          // el PC trae lo de los dos…
  await pc.eq.conTodos();          // …y en la siguiente vuelta se lo lleva al otro
  assert.equal(leerCred(vps, 'cuenta-c'), cred('c'), 'la de contabo llega al VPS');
  assert.equal(leerCred(contabo, 'cuenta-v'), cred('v'), 'la del VPS llega a contabo');
  assert.equal(leerCred(pc, 'cuenta-c'), cred('c'));

  // Contabo la asigna y renueva su credencial: todos lo saben.
  cuentasPool.asignar(contabo.store, contabo.store.getCuenta('cuenta-c'), contabo.store.getProject('p-contabo'));
  fs.writeFileSync(path.join(contabo.store.getProject('p-contabo').session_dir, '.credentials.json'), cred('c2'));
  await contabo.eq.conTodos();
  await pc.eq.conTodos();
  assert.equal(vps.store.getCuenta('cuenta-c').remota, 'contabo', 'el VPS la ve en uso en contabo');
  assert.equal(leerCred(vps, 'cuenta-c'), cred('c2'), 'con la credencial renovada por su dueño');
  assert.throws(() => cuentasPool.asignar(vps.store, vps.store.getCuenta('cuenta-c'), vps.store.getProject('p-vps')), /en uso en «contabo»/);

  // La libera: queda libre en todas.
  cuentasPool.liberar(contabo.store, contabo.store.getCuenta('cuenta-c'));
  await contabo.eq.conTodos();
  await pc.eq.conTodos();
  assert.equal(pc.store.getCuenta('cuenta-c').remota, null);
  assert.equal(vps.store.getCuenta('cuenta-c').remota, null);
});

test('Equipo: eliminar llega a todas, salvo donde esté asignada', async (t) => {
  const r = red();
  const vps = instalacion(t, r, 'vps');
  const pc = instalacion(t, r, 'pc');
  nuevaCuenta(pc, 'cuenta-a', 'a', cred('a'));
  nuevaCuenta(pc, 'cuenta-b', 'b', cred('b'));
  await emparejar(vps, pc);
  await pc.eq.conTodos();
  cuentasPool.asignar(vps.store, vps.store.getCuenta('cuenta-b'), vps.store.getProject('p-vps'));
  pc.store.borrarCuenta('cuenta-a');
  pc.store.borrarCuenta('cuenta-b');
  await pc.eq.conTodos();
  assert.equal(vps.store.getCuenta('cuenta-a'), null);
  assert.ok(vps.store.getCuenta('cuenta-b'), 'asignada en el VPS: se conserva');
  assert.match(vps.eq.conflictos.join(' '), /«b» se eliminó en pc/);
  await vps.eq.conTodos();
  assert.equal(pc.store.getCuenta('cuenta-a'), null, 'no reaparece');
});

test('Equipo: sobres de otra identidad, repetidos o de quien no es del equipo se rechazan', async (t) => {
  const r = red();
  const vps = instalacion(t, r, 'vps');
  const pc = instalacion(t, r, 'pc');
  const intruso = instalacion(t, r, 'intruso');
  await emparejar(vps, pc);
  // Un sobre sellado con la pareja intruso-VPS, haciéndose pasar por el PC.
  const falso = sellar({ tipo: 'sync', cuentas: [] }, claveDePareja(intruso.eq.yo, vps.eq.yo.id, vps.eq.yo.publica), pc.eq.yo.id, vps.eq.yo.id);
  assert.throws(() => vps.eq.atenderSync({ de: pc.eq.yo.id, sobre: falso }), /cambió de identidad/);
  // Uno bueno, dos veces.
  const bueno = sellar({ tipo: 'sync', cuentas: [] }, claveDePareja(pc.eq.yo, vps.eq.yo.id, vps.eq.yo.publica), pc.eq.yo.id, vps.eq.yo.id);
  vps.eq.atenderSync({ de: pc.eq.yo.id, sobre: bueno });
  assert.throws(() => vps.eq.atenderSync({ de: pc.eq.yo.id, sobre: bueno }), /repetido/);
  // Un hola con el enlace de otro.
  assert.throws(() => vps.eq.atenderHola({ de: intruso.eq.yo.id, enlace: pc.eq.enlace(), sobre: {} }), /no corresponde/);
});

test('Equipo: quitar a un miembro; una caída no rompe nada y se recupera sola', async (t) => {
  const r = red();
  const vps = instalacion(t, r, 'vps');
  const pc = instalacion(t, r, 'pc');
  await emparejar(vps, pc);
  // El VPS se cae: el PC lo anota y sigue.
  vps.eq.caida = true;
  await pc.eq.conTodos();
  assert.match(pc.store.getMiembroEquipo(vps.eq.yo.id).error, /No responde/);
  vps.eq.caida = false;
  await pc.eq.conTodos();
  assert.equal(pc.store.getMiembroEquipo(vps.eq.yo.id).error, null);
  // El VPS quita al PC: el PC se entera en su siguiente intento y queda esperando.
  vps.eq.quitar(pc.eq.yo.id);
  await pc.eq.conTodos();
  assert.equal(estadoDe(pc, vps), 'esperando');
  assert.match(pc.store.getMiembroEquipo(vps.eq.yo.id).error || '', /ya no te tiene en su equipo|solicitud|esperando|^$/);
});

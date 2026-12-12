'use strict';
// Baúl sincronizado PC <-> VPS (docs/SYNC_BAUL.md): dos instalaciones en
// carpetas temporales, con credenciales inventadas, hablando por una función
// en vez de por la red (salvo la última prueba, por HTTP de verdad).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const cuentasPool = require('../src/cuentas');
const { SyncBaul, sellar, abrir } = require('../src/sync-baul');

const CLAVE = 'clave-de-prueba-larga';
const cred = (n) => JSON.stringify({ claudeAiOauth: { accessToken: `tok-${n}`, refreshToken: `ref-${n}`, expiresAt: 4102444800000 } });

function instalacion(t, nombre, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sync-${nombre}-`));
  const store = new Store(path.join(dir, 'v4.db'));
  t.after(() => { try { store.db.close(); } catch { /* ya cerrada */ } fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { nombre, dataDir: dir, baulSync: { clave: CLAVE, ...extra } };
  store.createProject({ id: `p-${nombre}`, name: `proyecto ${nombre}`, proveedor: 'claude', sessionDir: path.join(dir, 'proyecto-sesion'), rutaPrincipal: `/sync-test-${nombre}` });
  return { dir, store, cfg };
}

/** Una cuenta lista (libre) con su credencial en disco, como la deja el login. */
function nuevaCuenta(inst, id, etiqueta, credencial, email = null) {
  const sessionDir = path.join(inst.dir, 'cuentas', id, 'session');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, '.credentials.json'), credencial);
  inst.store.crearCuenta({ id, proveedor: 'claude', etiqueta, sessionDir });
  inst.store.updateCuenta(id, { estado: 'libre', cuenta_email: email, plan: 'max' });
  return inst.store.getCuenta(id);
}

const leerCred = (inst, id) => fs.readFileSync(path.join(inst.store.getCuenta(id).session_dir, '.credentials.json'), 'utf8');

/** Principal (VPS) y cliente (PC) unidos por una fetch falsa que llama a atender(). */
function pareja(t) {
  const vps = instalacion(t, 'zynervox');
  const pc = instalacion(t, 'PC local', { url: 'https://principal.test' });
  vps.sync = new SyncBaul(vps.store, vps.cfg);
  const fetchFn = async (_url, opts) => {
    try {
      const out = vps.sync.atender(JSON.parse(opts.body).sobre);
      return { ok: true, status: 200, json: async () => ({ sobre: out.sobre }) };
    } catch (e) {
      return { ok: false, status: e.http || 500, json: async () => ({ error: e.message }) };
    }
  };
  pc.sync = new SyncBaul(pc.store, pc.cfg, { fetchFn });
  return { vps, pc };
}

test('Baúl sincronizado: lo añadido en un lado aparece en el otro, con su credencial', async (t) => {
  const { vps, pc } = pareja(t);
  assert.equal(pc.sync.rol, 'cliente');
  assert.equal(vps.sync.rol, 'principal');
  nuevaCuenta(pc, 'cuenta-pc1', 'mi max 1', cred('pc1'), 'yo@ejemplo.com');
  nuevaCuenta(vps, 'cuenta-vps1', 'trabajo', cred('vps1'));

  await pc.sync.ahora();
  assert.equal(leerCred(vps, 'cuenta-pc1'), cred('pc1'), 'la del PC está en el VPS');
  assert.equal(vps.store.getCuenta('cuenta-pc1').estado, 'libre');
  assert.equal(vps.store.getCuenta('cuenta-pc1').cuenta_email, 'yo@ejemplo.com');
  assert.equal(leerCred(pc, 'cuenta-vps1'), cred('vps1'), 'la del VPS está en el PC');
  assert.equal(pc.sync.estado.error, null);
  assert.ok(pc.sync.estado.ultimoOk);

  // Una segunda vuelta sin cambios no reenvía credenciales.
  const out = await pc.sync.ahora();
  assert.equal(out.resumen.credenciales, 0);
  assert.equal(out.resumen.nuevas, 0);
});

test('Baúl sincronizado: un dueño por cuenta; lo asignado en un lado no se asigna ni se elimina en el otro', async (t) => {
  const { vps, pc } = pareja(t);
  nuevaCuenta(vps, 'cuenta-x', 'compartida', cred('x1'));
  await pc.sync.ahora();

  // El VPS la asigna a un proyecto suyo.
  cuentasPool.asignar(vps.store, vps.store.getCuenta('cuenta-x'), vps.store.getProject('p-zynervox'));
  await pc.sync.ahora();
  const enPc = pc.store.getCuenta('cuenta-x');
  assert.equal(enPc.remota, 'zynervox', 'el PC sabe que la usa el VPS');
  assert.throws(() => cuentasPool.asignar(pc.store, enPc, pc.store.getProject('p-PC local')), /en uso en «zynervox»/);

  // El VPS renueva su acceso al trabajar: la credencial nueva llega al PC.
  fs.writeFileSync(path.join(vps.store.getProject('p-zynervox').session_dir, '.credentials.json'), cred('x2'));
  await pc.sync.ahora();
  assert.equal(leerCred(pc, 'cuenta-x'), cred('x2'), 'la credencial renovada del dueño llega al otro lado');

  // La libera: el PC ya puede tomarla, y entonces el VPS la ve en uso en el PC.
  cuentasPool.liberar(vps.store, vps.store.getCuenta('cuenta-x'));
  await pc.sync.ahora();
  assert.equal(pc.store.getCuenta('cuenta-x').remota, null);
  cuentasPool.asignar(pc.store, pc.store.getCuenta('cuenta-x'), pc.store.getProject('p-PC local'));
  await pc.sync.ahora();
  assert.equal(vps.store.getCuenta('cuenta-x').remota, 'PC local');
  assert.throws(() => cuentasPool.asignar(vps.store, vps.store.getCuenta('cuenta-x'), vps.store.getProject('p-zynervox')), /en uso en «PC local»/);

  // Y la renovación en el PC (su dueño ahora) sube al VPS.
  fs.writeFileSync(path.join(pc.store.getProject('p-PC local').session_dir, '.credentials.json'), cred('x3'));
  await pc.sync.ahora();
  assert.equal(leerCred(vps, 'cuenta-x'), cred('x3'));
});

test('Baúl sincronizado: eliminar se propaga, salvo si en el otro lado está asignada', async (t) => {
  const { vps, pc } = pareja(t);
  nuevaCuenta(pc, 'cuenta-a', 'a', cred('a'));
  nuevaCuenta(pc, 'cuenta-b', 'b', cred('b'));
  await pc.sync.ahora();
  assert.ok(vps.store.getCuenta('cuenta-a') && vps.store.getCuenta('cuenta-b'));

  // En el VPS: «b» asignada. En el PC se eliminan las dos.
  cuentasPool.asignar(vps.store, vps.store.getCuenta('cuenta-b'), vps.store.getProject('p-zynervox'));
  pc.store.borrarCuenta('cuenta-a');
  pc.store.borrarCuenta('cuenta-b');
  await pc.sync.ahora();
  assert.equal(vps.store.getCuenta('cuenta-a'), null, 'eliminada también en el VPS');
  assert.ok(vps.store.getCuenta('cuenta-b'), 'asignada en el VPS: se conserva');
  assert.match(vps.sync.estado.conflictos.join(' '), /«b» se eliminó en PC local/);

  // Y una eliminada no vuelve a aparecer en las siguientes vueltas.
  await pc.sync.ahora();
  assert.equal(pc.store.getCuenta('cuenta-a'), null);
  assert.equal(vps.store.getCuenta('cuenta-a'), null);
});

test('Baúl sincronizado: clave distinta, sobre viejo o repetido se rechazan', async (t) => {
  const { vps, pc } = pareja(t);
  // Clave distinta en el PC.
  pc.cfg.baulSync.clave = 'otra-clave-distinta';
  await assert.rejects(pc.sync.ahora(), /clave del baúl sincronizado no coincide/);
  assert.match(pc.sync.estado.error, /no coincide/);
  pc.cfg.baulSync.clave = CLAVE;

  // Repetido.
  const sobre = sellar({ origen: 'x', cuentas: [] }, pc.cfg);
  vps.sync.atender(sobre);
  assert.throws(() => vps.sync.atender(sobre), /repetido/);
  // Viejo (10 minutos).
  assert.throws(() => abrir(sellar({ origen: 'x' }, pc.cfg), vps.cfg, Date.now() + 10 * 60e3), /caducado/);
  // Sin clave configurada, el principal no atiende.
  const sin = instalacion(t, 'sin-clave');
  sin.cfg.baulSync = null;
  assert.equal(new SyncBaul(sin.store, sin.cfg).rol, null);
  assert.throws(() => new SyncBaul(sin.store, sin.cfg).atender(sobre), /no es la principal/);
});

test('Baúl sincronizado: un cambio en el baúl del cliente pide sincronizar', async (t) => {
  const { pc } = pareja(t);
  let pedidas = 0;
  pc.store.alCambiarCuenta = () => { pedidas += 1; };
  nuevaCuenta(pc, 'cuenta-z', 'z', cred('z'));
  assert.ok(pedidas >= 1, 'crear o actualizar una cuenta avisa');
  const antes = pedidas;
  pc.store.marcarSyncCuenta('cuenta-z', { remota: 'otro' });
  assert.equal(pedidas, antes, 'los datos de la sincronización no cuentan como cambio');
});

test('Baúl sincronizado: de punta a punta por HTTP', { skip: process.platform !== 'linux' && 'solo Linux (puerto y arranque del servidor)' }, async (t) => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-http-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const puerto = 30000 + Math.floor(Math.random() * 20000);
  const conf = path.join(dir, 'config.json');
  fs.writeFileSync(conf, JSON.stringify({ nombre: 'vps-prueba', port: puerto, dataDir: path.join(dir, 'datos'), claudeBin: '/bin/true', sinRelojProgramadas: true, baulSync: { clave: CLAVE } }));
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, V4_CONFIG: conf }, stdio: 'ignore' });
  t.after(() => srv.kill());
  const base = `http://127.0.0.1:${puerto}`;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/api/cuentas/sync`)).ok) break; } catch { /* arrancando */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const estado = await (await fetch(`${base}/api/cuentas/sync`)).json();
  assert.equal(estado.rol, 'principal');

  const pc = instalacion(t, 'PC local', { url: base });
  pc.sync = new SyncBaul(pc.store, pc.cfg);
  nuevaCuenta(pc, 'cuenta-http', 'por http', cred('h'));
  await pc.sync.ahora();
  const lista = await (await fetch(`${base}/api/cuentas`)).json();
  const c = lista.cuentas.find((x) => x.id === 'cuenta-http');
  assert.ok(c, 'la cuenta del PC está en el servidor');
  assert.equal(c.cred_huella, undefined, 'la API no enseña las huellas');
  // Basura o sin clave: no entra nada.
  const malo = await fetch(`${base}/api/cuentas/sync`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sobre: { formato: 'x' } }) });
  assert.equal(malo.status, 403);
});

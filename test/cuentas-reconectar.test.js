'use strict';
// Volver a iniciar sesion en una cuenta caducada, sin borrarla ni soltarla.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/db');
const cuentas = require('../src/cuentas');

const jwt = (exp) => `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.x`;
const codexAuth = (exp, marca) => JSON.stringify({ tokens: { access_token: jwt(exp), refresh_token: marca } });
const VIEJA = codexAuth(1000, 'vieja');
const NUEVA = codexAuth(4102444800, 'nueva');

function entorno({ asignada = true, remota = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconectar-'));
  const store = new Store(path.join(dir, 'v4.db'));
  const sdP = path.join(dir, 'proyecto', 'session');
  const sdC = path.join(dir, 'cuentas', 'c1', 'session');
  fs.mkdirSync(sdP, { recursive: true }); fs.mkdirSync(sdC, { recursive: true });
  const p = store.createProject({ id: 'p1', name: 'p1', proveedor: 'codex', sessionDir: sdP, rutaPrincipal: '/srv/proyectos/p1' });
  store.crearCuenta({ id: 'c1', proveedor: 'codex', etiqueta: 'kevin', sessionDir: sdC });
  store.updateCuenta('c1', { estado: asignada ? 'asignada' : 'libre', project_id: asignada ? p.id : null, cuenta_email: 'kevin@ejemplo.com', plan: 'plus' });
  if (remota) store.updateCuenta('c1', { remota });
  const enCuenta = cuentas.archivoCredencial('codex', sdC);
  const enProyecto = cuentas.archivoCredencial('codex', sdP);
  fs.writeFileSync(enCuenta, VIEJA);
  if (asignada) fs.writeFileSync(enProyecto, VIEJA);
  const entrar = () => {
    const l = cuentas.paraLogin(store.getCuenta('c1'), { empezar: true });
    fs.writeFileSync(cuentas.archivoCredencial('codex', l.session_dir), NUEVA);
    return l;
  };
  return { store, enCuenta, enProyecto, entrar, cuenta: () => store.getCuenta('c1'), leer: (f) => fs.readFileSync(f, 'utf8') };
}

test('Reconectar: el login va a una carpeta limpia y no toca la sesion anterior', () => {
  const e = entorno();
  const l = cuentas.paraLogin(e.cuenta(), { empezar: true });
  assert.notEqual(l.session_dir, e.cuenta().session_dir);
  assert.deepEqual(fs.readdirSync(l.session_dir), []);
  assert.equal(e.leer(e.enCuenta), VIEJA);
  assert.equal(cuentas.paraLogin(e.cuenta()).session_dir, l.session_dir, 'comprobar mira la misma carpeta');
});

test('Reconectar: la sesion nueva llega a la cuenta y a su proyecto, que la conserva', () => {
  const e = entorno();
  const l = e.entrar();
  assert.deepEqual(cuentas.completarLogin(e.store, e.cuenta(), { cuenta_email: 'KEVIN@ejemplo.com', plan: 'plus' }), { ok: true });
  assert.equal(e.leer(e.enCuenta), NUEVA);
  assert.equal(e.leer(e.enProyecto), NUEVA);
  assert.equal(e.cuenta().estado, 'asignada');
  assert.equal(e.cuenta().project_id, 'p1');
  assert.ok(!fs.existsSync(l.session_dir), 'no queda otra copia de la credencial');
});

test('Reconectar: entrar con otra cuenta por error no cambia nada', () => {
  const e = entorno();
  e.entrar();
  const r = cuentas.completarLogin(e.store, e.cuenta(), { cuenta_email: 'otra@ejemplo.com', plan: 'pro' });
  assert.equal(r.ok, false);
  assert.match(r.error, /otra@ejemplo\.com.*kevin@ejemplo\.com/);
  assert.equal(e.leer(e.enCuenta), VIEJA);
  assert.equal(e.leer(e.enProyecto), VIEJA);
  assert.equal(e.cuenta().cuenta_email, 'kevin@ejemplo.com');
});

test('Reconectar: una marca vieja de «en uso fuera» no bloquea si no hay equipo', () => {
  const e = entorno({ asignada: false, remota: 'ovh100' });
  assert.equal(cuentas.noReconectable(e.store, e.cuenta()), null);
  e.entrar();
  assert.equal(cuentas.completarLogin(e.store, e.cuenta(), { cuenta_email: 'kevin@ejemplo.com' }).ok, true);
  assert.equal(e.cuenta().remota, null);
  assert.equal(e.cuenta().estado, 'libre');
  assert.equal(e.cuenta().plan, 'plus', 'sin dato nuevo se conserva el plan');
});

test('Reconectar: con equipo activo, la que usa otra instalacion se reconecta alli', () => {
  const store = { listarEquipo: () => [{ estado: 'activo' }] };
  assert.match(cuentas.noReconectable(store, { remota: 'ovh100' }), /ovh100/);
  assert.equal(cuentas.noReconectable(store, { remota: null }), null);
});

test('Conectar una cuenta nueva sigue igual: misma carpeta y queda libre', () => {
  const e = entorno({ asignada: false });
  e.store.crearCuenta({ id: 'c2', proveedor: 'codex', etiqueta: 'nueva', sessionDir: '/x/c2' });
  const c2 = e.store.getCuenta('c2');
  assert.equal(cuentas.paraLogin(c2, { empezar: true }).session_dir, '/x/c2');
  assert.deepEqual(cuentas.completarLogin(e.store, c2, { cuenta_email: 'n@ejemplo.com', plan: 'pro' }), { ok: true });
  assert.equal(e.store.getCuenta('c2').estado, 'libre');
});

test('Aviso de sesion: caducada, sin renovar, sin archivo y al dia', () => {
  const e = entorno();
  assert.equal(cuentas.sesionDe(e.store, e.cuenta()).estado, 'sin_comprobar');
  assert.match(cuentas.sesionDe(e.store, e.cuenta()).texto, /permiso temporal venció/);
  e.entrar(); cuentas.completarLogin(e.store, e.cuenta(), { cuenta_email: 'kevin@ejemplo.com' });
  assert.equal(cuentas.sesionDe(e.store, e.cuenta()).texto, 'todavía no se ha probado');
  fs.unlinkSync(e.enProyecto);
  assert.equal(cuentas.sesionDe(e.store, e.cuenta()).texto, 'sin sesión');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconectar-c-'));
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { refreshToken: '', expiresAt: 0 } }));
  assert.equal(cuentas.sesionDe(e.store, { proveedor: 'claude', estado: 'libre', session_dir: dir }).texto, 'la copia de aquí caducó');
});

test('El error de sesion se explica con la cuenta y que hacer; los demas no se tocan', () => {
  const real = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
  const m = cuentas.explicarSesion(real, 'kevin');
  assert.match(m, /^Hay que volver a iniciar sesión en la cuenta «kevin»\.\nQué pasó: .*\nQué hacer: .*Reconectar/); assert.ok(m.includes(real));
  assert.ok(cuentas.explicarSesion('Not logged in · Please run /login'));
  assert.ok(cuentas.explicarSesion('Sesion de Claude caducada y no se pudo recuperar: x'));
  for (const otro of ['No conversation found with session ID', "You've hit your limit", 'ENOENT', '', null]) assert.equal(cuentas.explicarSesion(otro, 'kevin'), null);
});

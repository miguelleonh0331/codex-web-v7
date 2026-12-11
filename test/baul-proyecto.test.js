'use strict';
// Una sesion conectada desde la ventana de un proyecto entra en el baul.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/db');
const cuentas = require('../src/cuentas');

let n = 0;
function entorno() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baul-proy-'));
  const store = new Store(path.join(dir, 'v4.db'));
  const cfg = { dataDir: dir };
  const proyecto = (nombre) => {
    const sd = path.join(dir, 'proyectos', nombre, 'session');
    fs.mkdirSync(sd, { recursive: true });
    const p = store.createProject({ id: `p-${nombre}`, name: nombre, proveedor: 'claude', sessionDir: sd, rutaPrincipal: '/srv/proyectos/' + nombre });
    return p;
  };
  const login = (p, prov, contenido) => fs.writeFileSync(cuentas.archivoCredencial(prov, p.session_dir), contenido);
  const nuevoId = () => `cuenta-${++n}`;
  return { dir, store, cfg, proyecto, login, nuevoId };
}

test('Baul: la sesion de Claude de un proyecto se registra asignada, con copia propia', () => {
  const { store, cfg, proyecto, login, nuevoId } = entorno();
  const p = proyecto('test');
  login(p, 'claude', '{"token":"A1"}');
  const r = cuentas.registrarDelProyecto(store, cfg, p, 'claude', { conectado: true, cuenta: 'yo@ejemplo.com', plan: 'pro' }, { nuevoId });
  assert.equal(r.accion, 'creada');
  const c = r.cuenta;
  assert.equal(c.estado, 'asignada');
  assert.equal(c.project_id, p.id);
  assert.equal(c.etiqueta, 'yo@ejemplo.com');
  assert.equal(c.plan, 'pro');
  assert.equal(fs.readFileSync(cuentas.archivoCredencial('claude', c.session_dir), 'utf8'), '{"token":"A1"}');
  assert.ok(!c.session_dir.startsWith(p.session_dir), 'carpeta propia, fuera del proyecto');

  // La siguiente pasada no duplica: refresca la copia (token renovado).
  login(p, 'claude', '{"token":"A2"}');
  const r2 = cuentas.registrarDelProyecto(store, cfg, p, 'claude', { conectado: true, cuenta: 'YO@ejemplo.com', plan: 'pro' }, { nuevoId });
  assert.equal(r2.accion, 'refrescada');
  assert.equal(store.listarCuentas().length, 1);
  assert.equal(fs.readFileSync(cuentas.archivoCredencial('claude', c.session_dir), 'utf8'), '{"token":"A2"}');
});

test('Baul: sin sesion conectada no se registra nada', () => {
  const { store, cfg, proyecto, nuevoId } = entorno();
  const p = proyecto('vacio');
  assert.equal(cuentas.registrarDelProyecto(store, cfg, p, 'codex', { conectado: false }, { nuevoId }).registrada, false);
  assert.equal(cuentas.registrarDelProyecto(store, cfg, p, 'codex', { conectado: true, cuenta: 'x@y' }, { nuevoId }).registrada, false, 'sin archivo');
  assert.equal(store.listarCuentas().length, 0);
});

test('Baul: si la cuenta ya estaba libre en el baul, se enlaza en vez de duplicar', () => {
  const { store, cfg, proyecto, login, nuevoId, dir } = entorno();
  const sd = path.join(dir, 'cuentas', 'w', 'session');
  fs.mkdirSync(sd, { recursive: true });
  store.crearCuenta({ id: 'w', proveedor: 'codex', etiqueta: 'winchun', sessionDir: sd });
  store.updateCuenta('w', { estado: 'libre', cuenta_email: 'winchun@ejemplo.com', plan: 'plus' });
  const p = proyecto('wa');
  login(p, 'codex', '{"tokens":"W"}');
  const r = cuentas.registrarDelProyecto(store, cfg, p, 'codex', { conectado: true, cuenta: 'winchun@ejemplo.com', plan: 'plus' }, { nuevoId });
  assert.equal(r.accion, 'enlazada');
  assert.equal(store.listarCuentas().length, 1);
  assert.equal(store.getCuenta('w').estado, 'asignada');
  assert.equal(store.getCuenta('w').etiqueta, 'winchun', 'se respeta su nombre');

  // En otro proyecto con la misma cuenta: no se duplica ni se le quita al primero.
  const q = proyecto('otro');
  login(q, 'codex', '{"tokens":"W2"}');
  const r2 = cuentas.registrarDelProyecto(store, cfg, q, 'codex', { conectado: true, cuenta: 'winchun@ejemplo.com' }, { nuevoId });
  assert.equal(r2.registrada, false);
  assert.equal(store.getCuenta('w').project_id, p.id);
  assert.equal(store.listarCuentas().length, 1);
});

test('Baul: conectar otra cuenta en el proyecto libera la anterior sin pisar su credencial', () => {
  const { store, cfg, proyecto, login, nuevoId } = entorno();
  const p = proyecto('cambio');
  login(p, 'claude', '{"token":"VIEJA"}');
  const vieja = cuentas.registrarDelProyecto(store, cfg, p, 'claude', { conectado: true, cuenta: 'a@x.com' }, { nuevoId }).cuenta;
  login(p, 'claude', '{"token":"NUEVA"}');
  const nueva = cuentas.registrarDelProyecto(store, cfg, p, 'claude', { conectado: true, cuenta: 'b@x.com' }, { nuevoId }).cuenta;
  assert.notEqual(nueva.id, vieja.id);
  assert.equal(store.getCuenta(vieja.id).estado, 'libre');
  assert.equal(fs.readFileSync(cuentas.archivoCredencial('claude', vieja.session_dir), 'utf8'), '{"token":"VIEJA"}');
  assert.equal(store.getCuenta(nueva.id).estado, 'asignada');
  assert.equal(fs.readFileSync(cuentas.archivoCredencial('claude', nueva.session_dir), 'utf8'), '{"token":"NUEVA"}');
});

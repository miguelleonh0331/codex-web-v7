'use strict';
/** Baul de sesiones: exportar cifrado e importar en otra instalacion. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Store } = require('../src/db');
const baul = require('../src/baul');

const CLAVE = 'una-clave-larga-de-prueba';

function instalacion(t, nombre) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `baul-${nombre}-`));
  const store = new Store(path.join(dir, 'v4.db'));
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cuenta = (proveedor, etiqueta, email, credencial) => {
    const id = `cuenta-${crypto.randomUUID()}`;
    const sd = path.join(dir, 'cuentas', id, 'session');
    fs.mkdirSync(sd, { recursive: true });
    if (credencial) fs.writeFileSync(path.join(sd, proveedor === 'codex' ? 'auth.json' : '.credentials.json'), credencial);
    store.crearCuenta({ id, proveedor, etiqueta, sessionDir: sd });
    store.updateCuenta(id, { estado: credencial ? 'libre' : 'conectando', cuenta_email: email });
    return store.getCuenta(id);
  };
  return { dir, store, cuenta, cfg: { dataDir: dir } };
}

const credOrigen = (prov, dir) => fs.readFileSync(path.join(dir, prov === 'codex' ? 'auth.json' : '.credentials.json'), 'utf8');

test('Exporta cifrado y la credencial vigente de cada cuenta', (t) => {
  const A = instalacion(t, 'a');
  A.cuenta('claude', 'claude-01', 'uno@ejemplo.com', '{"claudeAiOauth":{"accessToken":"secreto-claude"}}');
  const cx = A.cuenta('codex', 'gpt-01', 'dos@ejemplo.com', '{"tokens":{"refresh_token":"viejo"}}');
  A.cuenta('claude', 'sin-login', null, null);
  // Codex asignada a un proyecto: la buena es la del proyecto (se renovo alli).
  const ts = new Date().toISOString();
  const sp = path.join(A.dir, 'proyecto-session');
  fs.mkdirSync(sp, { recursive: true });
  fs.writeFileSync(path.join(sp, 'auth.json'), '{"tokens":{"refresh_token":"renovado"}}');
  A.store.db.prepare(`INSERT INTO projects (id, name, proveedor, session_dir, ruta_principal, created_at, updated_at)
    VALUES ('p1', 'Tienda', 'codex', ?, '/r', ?, ?)`).run(sp, ts, ts);
  A.store.updateCuenta(cx.id, { estado: 'asignada', project_id: 'p1' });

  assert.throws(() => baul.exportar(A.store, { clave: 'corta' }), /al menos 10/);
  const r = baul.exportar(A.store, { clave: CLAVE, instalacion: 'zynervox' });
  assert.equal(r.exportadas, 2);
  assert.deepEqual(r.sinCredencial, ['sin-login']);
  const texto = JSON.stringify(r.sobre);
  assert.ok(!texto.includes('secreto-claude') && !texto.includes('renovado') && !texto.includes('uno@ejemplo.com'), 'nada en claro');
  assert.equal(r.sobre.resumen.cuentas, 2);

  const datos = baul.descifrar(r.sobre, CLAVE);
  assert.equal(datos.cuentas.find((c) => c.etiqueta === 'gpt-01').credencial, '{"tokens":{"refresh_token":"renovado"}}');
  assert.throws(() => baul.descifrar(r.sobre, 'otra-clave-cualquiera'), /Contraseña incorrecta/);
  const tocado = { ...r.sobre, datos: Buffer.from('x'.repeat(40)).toString('base64') };
  assert.throws(() => baul.descifrar(tocado, CLAVE), /Contraseña incorrecta o archivo dañado/);
  assert.throws(() => baul.descifrar({ formato: 'otro' }, CLAVE), /no es un baúl/);
  assert.throws(() => baul.descifrar({ ...r.sobre, kdf: { ...r.sobre.kdf, N: 2 ** 24 } }, CLAVE), /no admitidos/);
});

test('Importa: revisa primero, crea las nuevas y no pisa las existentes', (t) => {
  const A = instalacion(t, 'a');
  A.cuenta('claude', 'claude-01', 'uno@ejemplo.com', '{"a":1}');
  A.cuenta('codex', 'gpt-01', 'dos@ejemplo.com', '{"b":2}');
  const { sobre } = baul.exportar(A.store, { clave: CLAVE, instalacion: 'zynervox' });

  const B = instalacion(t, 'b');
  const ya = B.cuenta('codex', 'gpt-trabajo', 'DOS@ejemplo.com', '{"b":"local"}');
  const nuevoId = () => `cuenta-${crypto.randomUUID()}`;

  const vista = baul.importar(B.store, B.cfg, { sobre, clave: CLAVE, nuevoId });
  assert.equal(vista.aplicado, false);
  assert.equal(vista.origen, 'zynervox');
  assert.deepEqual(vista.cuentas.map((c) => [c.etiqueta, c.accion]), [['claude-01', 'nueva'], ['gpt-01', 'saltar']]);
  assert.equal(B.store.listarCuentas().length, 1, 'revisar no cambia nada');
  assert.ok(!JSON.stringify(vista).includes('{"a":1}'), 'la vista previa no devuelve credenciales');

  const hecho = baul.importar(B.store, B.cfg, { sobre, clave: CLAVE, aplicar: true, nuevoId });
  assert.deepEqual([hecho.creadas, hecho.reemplazadas, hecho.saltadas], [1, 0, 1]);
  const nueva = B.store.listarCuentas().find((c) => c.etiqueta === 'claude-01');
  assert.equal(nueva.estado, 'libre');
  assert.equal(nueva.cuenta_email, 'uno@ejemplo.com');
  assert.equal(credOrigen('claude', nueva.session_dir), '{"a":1}');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(nueva.session_dir, '.credentials.json')).mode & 0o777, 0o600);
  }
  assert.equal(credOrigen('codex', ya.session_dir), '{"b":"local"}', 'la existente no se toca');

  // Reemplazar: la existente recibe la sesion del archivo; una asignada no.
  const otra = baul.importar(B.store, B.cfg, { sobre, clave: CLAVE, aplicar: true, modo: 'reemplazar', nuevoId });
  assert.deepEqual([otra.creadas, otra.reemplazadas], [0, 2]);
  assert.equal(credOrigen('codex', ya.session_dir), '{"b":2}');
  B.store.updateCuenta(ya.id, { estado: 'asignada', project_id: 'px' });
  const asignada = baul.importar(B.store, B.cfg, { sobre, clave: CLAVE, modo: 'reemplazar', nuevoId });
  assert.match(asignada.cuentas.find((c) => c.etiqueta === 'gpt-01').motivo, /asignada/);
  assert.throws(() => baul.importar(B.store, B.cfg, { sobre, clave: 'mala-clave-larga', nuevoId }), /Contraseña incorrecta/);
});

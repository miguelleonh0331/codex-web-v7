'use strict';
// La app corre también en el PC con Windows: un proyecto acepta la ruta
// absoluta del sistema donde corre (C:\... en Windows, /... en Linux).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');

test('Rutas de proyecto: absolutas del sistema, sí; relativas, no', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rutas-'));
  const store = new Store(path.join(dir, 'v4.db'));
  t.after(() => { try { store.db.close(); } catch { /* ya cerrada */ } fs.rmSync(dir, { recursive: true, force: true }); });

  const propia = process.platform === 'win32' ? 'C:\\Proyectos\\mi-web' : '/srv/proyectos/mi-web';
  store.createProject({ id: 'p', name: 'p', proveedor: 'claude', sessionDir: path.join(dir, 's'), rutaPrincipal: propia });
  assert.equal(store.getProject('p').ruta_principal, propia);
  if (process.platform === 'win32') store.addProjectPath('p', 'D:\\otra carpeta\\datos');
  store.addProjectPath('p', '/opt/otra-ruta');   // también absoluta en Windows (raíz de la unidad)
  assert.throws(() => store.addProjectPath('p', 'relativa/carpeta'), /absoluta/);
  assert.throws(() => store.addProjectPath('p', ''), /absoluta/);
  if (process.platform !== 'win32') assert.throws(() => store.addProjectPath('p', 'C:\\no-en-linux'), /absoluta/);
});

test('Rutas de proyecto: elegir otra como principal; la anterior queda como una más y se puede quitar', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rutas-principal-'));
  const store = new Store(path.join(dir, 'v4.db'));
  t.after(() => { try { store.db.close(); } catch { /* ya cerrada */ } fs.rmSync(dir, { recursive: true, force: true }); });
  const a = path.join(dir, 'antes');
  const b = path.join(dir, 'despues');
  store.createProject({ id: 'p', name: 'p', proveedor: 'claude', sessionDir: path.join(dir, 's'), rutaPrincipal: a });
  const otra = store.addProjectPath('p', b).find((r) => r.ruta === b);
  const vieja = store.listProjectPaths('p').find((r) => r.ruta === a);
  assert.throws(() => store.removeProjectPath('p', vieja.id), /elige antes otra como principal/);

  const rutas = store.hacerPrincipal('p', otra.id);
  assert.equal(store.getProject('p').ruta_principal, b);
  assert.deepEqual(rutas.filter((r) => r.principal).map((r) => r.ruta), [b], 'una sola principal');
  store.removeProjectPath('p', vieja.id);   // la anterior ya se puede quitar
  assert.deepEqual(store.listProjectPaths('p').map((r) => r.ruta), [b]);
  assert.throws(() => store.hacerPrincipal('p', 99999), /no pertenece/);
});

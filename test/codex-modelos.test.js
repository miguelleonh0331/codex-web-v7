'use strict';
// Los modelos de Codex salen del models_cache.json que guarda el propio CLI.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/proveedores/codex');
const proveedores = require('../src/proveedores');

function cache(dir, fetched, modelos) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify({ fetched_at: fetched, client_version: '0.174.0', models: modelos }));
}
const m = (slug, priority, visibility = 'list') => ({ slug, display_name: slug, priority, visibility });

test('sin cache: la lista de respaldo, con el sol mas nuevo por defecto', () => {
  const datos = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-'));
  try {
    const r = codex.modelosPara({ dataDir: datos });
    assert.deepStrictEqual(r.modelos, codex.modelos);
    assert.strictEqual(r.modeloPorDefecto, 'gpt-6.2-sol');
  } finally { fs.rmSync(datos, { recursive: true, force: true }); }
});

test('con cache: los visibles por prioridad, del cache mas reciente; el por defecto es el sol mas nuevo', () => {
  const datos = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-'));
  try {
    // Un cache viejo de la instalacion y uno nuevo de una cuenta del pool.
    cache(path.join(datos, 'session-codex'), '2026-12-01T00:00:00Z', [m('gpt-6.1-sol', 1), m('gpt-6-sol', 2)]);
    cache(path.join(datos, 'cuentas', 'cuenta-1', 'session'), '2026-12-19T09:29:05Z', [
      m('gpt-6.3-astra', 1), m('gpt-6.2-astra', 3), m('gpt-6.2-sol', 2), m('gpt-reserve', 5, 'hide'),
      m('gpt-6.1-sol', 6), m('gpt-6-sol', 8), m('mal nombre; rm', 4)
    ]);
    const cfg = { dataDir: datos };
    const r = codex.modelosPara(cfg);
    assert.deepStrictEqual(r.modelos, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-sol']);
    assert.strictEqual(r.modeloPorDefecto, 'gpt-6.2-sol');
    // Es lo que ven las dos interfaces (proyectos y Sistema).
    const p = proveedores.disponibles(cfg).find((x) => x.nombre === 'codex');
    assert.ok(p.modelos.includes('gpt-6.3-astra'));
    assert.strictEqual(p.modeloPorDefecto, 'gpt-6.2-sol');
  } finally { fs.rmSync(datos, { recursive: true, force: true }); }
});

test('un cache roto o vacio no rompe nada', () => {
  const datos = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-'));
  try {
    fs.mkdirSync(path.join(datos, 'session-codex'), { recursive: true });
    fs.writeFileSync(path.join(datos, 'session-codex', 'models_cache.json'), '{no es json');
    cache(path.join(datos, 'proyectos', 'p1', 'session'), '2026-12-19T00:00:00Z', []);
    assert.deepStrictEqual(codex.modelosPara({ dataDir: datos }).modelos, codex.modelos);
  } finally { fs.rmSync(datos, { recursive: true, force: true }); }
});

test('el sol mas nuevo compara versiones, no texto', () => {
  assert.strictEqual(codex._solMasNuevo(['gpt-6-sol', 'gpt-6.10-sol', 'gpt-6.2-sol', 'gpt-6.3-astra']), 'gpt-6.10-sol');
  assert.strictEqual(codex._solMasNuevo(['gpt-6.3-astra']), null);
});

'use strict';
// El CLI de Claude informa del coste de toda la conversacion: se cuenta solo el turno.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/db');
const consumo = require('../src/consumo');

const casi = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);
const u = (n) => ({ inputTokens: 100 * n, outputTokens: 10 * n, cacheReadInputTokens: 1000 * n, cacheCreationInputTokens: 0, costUSD: 0.1 * n, contextWindow: 1000000 });
const uso = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1000 };
const acum = (n, extra = {}) => ({ ok: true, sessionId: 's', cost: 0.1 * n, uso, modelUsage: { sonnet: u(n) }, ...extra });

function almacen(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consumo-'));
  const store = new Store(path.join(dir, 'v4.db'));
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return { store, dir, turno: (out) => { consumo.ajustar(store, out, consumo.previo(store, 's')); return out; } };
}

test('Tres turnos de la misma conversación: cada uno cuesta lo suyo', (t) => {
  const { turno } = almacen(t);
  for (const n of [1, 2, 3]) {
    const o = turno(acum(n));
    casi(o.cost, 0.1); casi(o.modelUsage.sonnet.costUSD, 0.1);
    assert.equal(o.modelUsage.sonnet.outputTokens, 10);
    assert.equal(o.modelUsage.sonnet.contextWindow, 1000000);
  }
});

test('Un modelo que este turno no usó no se le apunta', (t) => {
  const { turno } = almacen(t);
  turno(acum(1, { cost: 0.2, modelUsage: { sonnet: u(1), haiku: u(1) } }));
  const o = turno(acum(1, { cost: 0.3, modelUsage: { sonnet: u(2), haiku: u(1) } }));
  casi(o.cost, 0.1);
  assert.deepEqual(Object.keys(o.modelUsage), ['sonnet']);
});

test('Un CLI anterior informa solo del turno: no se le resta nada', (t) => {
  const { turno } = almacen(t);
  const suelto = (n) => ({ ok: true, sessionId: 's', cost: 0.1 * n, modelUsage: { sonnet: u(n) },
    uso: { input_tokens: 100 * n, output_tokens: 10 * n, cache_read_input_tokens: 1000 * n } });
  casi(turno(suelto(1)).cost, 0.1);
  casi(turno(suelto(3)).cost, 0.3);
  casi(turno(suelto(2)).cost, 0.2);
});

test('Una conversación que ya venía de antes parte de su último turno guardado', (t) => {
  const { store, dir, turno } = almacen(t);
  store.createProject({ id: 'p', name: 'p', proveedor: 'claude', sessionDir: dir, rutaPrincipal: dir });
  store.createAgent({ id: 'a', projectId: 'p', name: 'uno', instructions: 'x', home: dir, workspace: dir });
  store.enqueueTurn({ agentId: 'a', prompt: 'hola', origin: 'user' });
  const { id } = store.db.prepare('SELECT id FROM turns').get();
  store.markTurnRunning(id, { proveedor: 'claude', modelo: 'sonnet' });
  const viejo = acum(5);
  store.finishTurn(id, { status: 'done', result: 'x', cost: viejo.cost, sessionId: 's', uso, modelUsage: viejo.modelUsage, proveedor: 'claude', modelo: 'sonnet' });
  casi(turno(acum(6)).cost, 0.1);
});

test('Un chat de Sistema de antes parte de su último coste guardado', (t) => {
  const { store, turno } = almacen(t);
  store.db.exec("CREATE TABLE IF NOT EXISTS sistema_turnos (id INTEGER PRIMARY KEY, sesion_id TEXT, coste_usd REAL)");
  store.db.exec("INSERT INTO sistema_turnos (sesion_id, coste_usd) VALUES ('s', 0.4), ('s', 0.5), ('s', NULL)");
  casi(turno(acum(6)).cost, 0.1);
  casi(turno(acum(7)).cost, 0.1);
});

test('Un turno que falla e informa de cero no hace olvidar el total', (t) => {
  const { turno } = almacen(t);
  turno(acum(3));
  assert.equal(turno({ ok: false, error: 'x', sessionId: 's', cost: 0, modelUsage: {} }).cost, 0);
  casi(turno(acum(4)).cost, 0.1);
});

test('Sin coste informado no se inventa ni se apunta nada', (t) => {
  const { store, turno } = almacen(t);
  const o = turno({ ok: false, error: 'x', sessionId: 's' });
  assert.equal(o.cost, undefined);
  assert.equal(consumo.previo(store, 's'), null);
});

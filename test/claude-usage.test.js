'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');
const claudeUsage = require('../src/claude-usage');
const uso = require('../src/uso');

// Forma real de la respuesta (zynervox, 2026-12-11), recortada a lo que se usa.
const RESPUESTA = {
  five_hour: { utilization: 16, resets_at: '2026-12-12T00:40:00.000000+00:00' },
  seven_day: { utilization: 8, resets_at: '2026-12-18T05:00:00.462892+00:00' },
  seven_day_opus: null,
  extra_usage: { is_enabled: false }
};

function sesion(dir, { token = 'tok-AAAA', caduca = Date.now() + 3600e3 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: caduca } }));
}

function preparar() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-uso-'));
  const store = new Store(path.join(dir, 'v4.db'));
  return { dir, store };
}

function fetchFalso(respuestas) {
  const llamadas = [];
  const fn = async (url, opts) => {
    llamadas.push({ url, auth: opts.headers.Authorization, beta: opts.headers['anthropic-beta'] });
    const r = typeof respuestas === 'function' ? respuestas(opts) : respuestas;
    return { ok: r.status === 200, status: r.status, json: async () => r.body };
  };
  fn.llamadas = llamadas;
  return fn;
}

test('Uso Claude: convierte la respuesta a fracción y segundos', () => {
  const l = claudeUsage.aLimites(RESPUESTA);
  assert.deepEqual(l.map((x) => [x.rateLimitType, x.utilization]), [['five_hour', 0.16], ['seven_day', 0.08]]);
  assert.equal(l[1].resetsAt, Math.floor(Date.parse('2026-12-18T05:00:00.462Z') / 1000));
  // Sin ventana abierta, Anthropic manda resets_at null: se respeta.
  assert.equal(claudeUsage.aLimites({ five_hour: { utilization: 0, resets_at: null } })[0].resetsAt, null);
});

test('Uso Claude: token caducado o ausente no se usa', () => {
  const { dir } = preparar();
  sesion(path.join(dir, 'a'), { caduca: Date.now() - 1000 });
  assert.equal(claudeUsage.tokenDe(path.join(dir, 'a')), null);
  assert.equal(claudeUsage.tokenDe(path.join(dir, 'no-existe')), null);
  sesion(path.join(dir, 'b'), { token: 'vale' });
  assert.equal(claudeUsage.tokenDe(path.join(dir, 'b')), 'vale');
});

test('Uso Claude: proyecto y cuenta del baúl con la misma sesión, una sola consulta; el widget enseña los dos %', async () => {
  const { dir, store } = preparar();
  const sdP = path.join(dir, 'proy'); const sdC = path.join(dir, 'cuenta');
  sesion(sdP); sesion(sdC);   // misma cuenta: el mismo token en dos copias
  const p = store.createProject({ id: 'p-test', name: 'test', proveedor: 'claude', sessionDir: sdP, rutaPrincipal: '/srv/proyectos/test' });
  store.crearCuenta({ id: 'c1', proveedor: 'claude', etiqueta: 'yo', sessionDir: sdC });
  store.updateCuenta('c1', { estado: 'asignada', project_id: 'p-test' });
  const f = fetchFalso({ status: 200, body: RESPUESTA });

  const r = await claudeUsage.actualizarTodos(store, { fetchFn: f });
  assert.equal(r.consultas, 1, 'misma cuenta, una sola petición');
  assert.equal(f.llamadas[0].url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(f.llamadas[0].auth, 'Bearer tok-AAAA');
  assert.equal(f.llamadas[0].beta, 'oauth-2025-04-20');

  const d = uso.delProyecto(store, store.listProjects().find((x) => x.id === p.id));
  assert.equal(d.proveedor, 'claude');
  assert.deepEqual(d.limites.map((l) => [l.tipo, l.usado_pct]), [['five_hour', 16], ['seven_day', 8]]);
  assert.deepEqual(store.listarLimitesCuenta('c1', 'claude').map((l) => l.tipo), ['five_hour', 'seven_day']);
});

test('Uso Claude: un aviso del turno sin % no borra el % leído de la misma ventana', () => {
  const { store } = preparar();
  const reinicio = 2000000000;
  store.guardarLimite({ rateLimitType: 'five_hour', utilization: 0.16, resetsAt: reinicio, status: 'allowed' }, 'p1', 'claude');
  // rate_limit_event del CLI: misma ventana (segundos de diferencia), sin utilization.
  store.guardarLimite({ rateLimitType: 'five_hour', resetsAt: reinicio + 1, status: 'allowed' }, 'p1', 'claude');
  assert.equal(store.listarLimites('p1', 'claude')[0].utilizacion, 0.16);
  // Ventana nueva: el % viejo ya no vale.
  store.guardarLimite({ rateLimitType: 'five_hour', resetsAt: reinicio + 5 * 3600, status: 'allowed' }, 'p1', 'claude');
  assert.equal(store.listarLimites('p1', 'claude')[0].utilizacion, null);
});

test('Uso Claude: un 429 pausa esa cuenta y un error no tumba la ronda', async () => {
  const { dir, store } = preparar();
  sesion(path.join(dir, 'x'), { token: 'tok-429' });
  sesion(path.join(dir, 'y'), { token: 'tok-ok' });
  store.createProject({ id: 'px', name: 'x', proveedor: 'claude', sessionDir: path.join(dir, 'x'), rutaPrincipal: '/srv/proyectos/x' });
  store.createProject({ id: 'py', name: 'y', proveedor: 'claude', sessionDir: path.join(dir, 'y'), rutaPrincipal: '/srv/proyectos/y' });
  const f = fetchFalso((opts) => (opts.headers.Authorization.endsWith('429') ? { status: 429 } : { status: 200, body: RESPUESTA }));

  await claudeUsage.actualizarTodos(store, { fetchFn: f });
  assert.equal(store.listarLimites('py', 'claude').length, 2, 'la otra cuenta sí se guarda');
  assert.equal(store.listarLimites('px', 'claude').length, 0);

  const antes = f.llamadas.length;
  await claudeUsage.actualizarTodos(store, { fetchFn: f });
  assert.equal(f.llamadas.length - antes, 1, 'la del 429 descansa; solo se consulta la otra');
  claudeUsage._pausadas.clear();
});

'use strict';
// La consulta de uso de Codex corre cada 2 minutos: una ronda no se solapa con
// la siguiente si la anterior sigue en marcha.
const test = require('node:test');
const assert = require('node:assert');
const codexUsage = require('../src/codex-usage');

test('Uso de Codex: una sola ronda a la vez; la que llega mientras tanto se salta', async () => {
  let consultas = 0;
  const store = {
    listProjects: () => [{ id: 'p', session_dir: '/no-existe/sesion' }],
    listarCuentas: () => { consultas += 1; return []; },
    event: () => {}
  };
  // Un binario inexistente: la consulta falla sola, sin tumbar la ronda.
  const cfg = { codexBin: '/no-existe/codex' };
  const [a, b] = await Promise.all([codexUsage.actualizarTodos(cfg, store), codexUsage.actualizarTodos(cfg, store)]);
  assert.deepEqual(a, { saltada: false });
  assert.deepEqual(b, { saltada: true }, 'la segunda llega con la primera en marcha');
  assert.equal(consultas, 1, 'solo una ronda recorrió las cuentas');
  // Terminada la primera, la siguiente corre normal.
  assert.deepEqual(await codexUsage.actualizarTodos(cfg, store), { saltada: false });
  assert.equal(consultas, 2);
});

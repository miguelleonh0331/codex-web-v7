'use strict';
// El boton 🎤: si no se puede dictar, dice por que en vez de quedarse callado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const inicio = app.indexOf('(function dictado()');
const codigo = app.slice(inicio, app.indexOf('})();', inicio) + 5);

/** Pulsa 🎤 con un reconocedor de mentira y devuelve los avisos y el texto. */
async function dictar({ guion, aparatos = ['audioinput'], seguro = true }) {
  const avisos = [];
  const nodo = () => ({ value: '', classList: { add() {}, remove() {} }, setAttribute() {}, dispatchEvent() {}, focus() {} });
  const boton = nodo(), texto = nodo();
  class SR { start() { setImmediate(() => { guion(this); this.onend(); }); } stop() {} }
  const navigator = { language: 'es-ES', mediaDevices: { enumerateDevices: async () => aparatos.map((kind) => ({ kind })) } };
  vm.runInNewContext(codigo, { window: { SpeechRecognition: SR, isSecureContext: seguro }, navigator, alert: (m) => avisos.push(m), Event: class {}, $: (s) => (s === '#btn-dictar' ? boton : texto) });
  boton.onclick();
  await new Promise((r) => setTimeout(r, 20));
  return { avisos, texto: texto.value };
}
const error = (e) => (r) => r.onerror({ error: e });

test('dictado: cada fallo se explica', async () => {
  const uno = async (caso, patron) => { const r = await dictar(caso); assert.equal(r.avisos.length, 1); assert.match(r.avisos[0], patron); };
  await uno({ guion: error('not-allowed'), aparatos: ['audiooutput'] }, /ningún micrófono conectado/);
  await uno({ guion: error('not-allowed') }, /no deja usar el micrófono/);
  await uno({ guion: error('network') }, /servicio que transcribe/);
  await uno({ guion: error('not-allowed'), seguro: false }, /https/);
  await uno({ guion() {} }, /no transcribió nada/);
});

test('dictado: lo que se oye se escribe y no hay aviso', async () => {
  const r = await dictar({ guion: (x) => x.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: 'hola equipo' }], { isFinal: true })] }) });
  assert.deepEqual(r, { avisos: [], texto: 'hola equipo' });
});

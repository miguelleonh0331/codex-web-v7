'use strict';
/** Respuestas rapidas segun la pregunta del agente (Groq simulado). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const respuestas = require('../src/respuestas');

const CFG = { dataDir: '/no-existe' };
const espera = () => new Promise((r) => setImmediate(r));
const msg = (id, role, body) => ({ id, role, body });

function conClave(t, valor = 'clave-de-prueba') {
  const antes = process.env.GROQ_API_KEY;
  if (valor) process.env.GROQ_API_KEY = valor; else delete process.env.GROQ_API_KEY;
  t.after(() => { if (antes == null) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = antes; });
}

test('Solo hay pregunta pendiente si el ultimo mensaje es del agente y pregunta algo', () => {
  assert.equal(respuestas.preguntaPendiente([]), null);
  assert.equal(respuestas.preguntaPendiente([msg(1, 'assistant', '¿Lo instalo?'), msg(2, 'user', 'sí')]), null, 'ya contestada');
  assert.equal(respuestas.preguntaPendiente([msg(1, 'assistant', 'Listo. Archivo creado y validado.')]), null, 'sin pregunta');
  assert.equal(respuestas.preguntaPendiente([msg(1, 'assistant', 'Si quieres la lista completa de total-*, te la paso.')]).id, 1);
  assert.equal(respuestas.preguntaPendiente([msg(1, 'assistant', '¿Prefieres A o B?'), msg(2, 'system', 'aviso')]).id, 1, 'los avisos de sistema no cuentan');
  assert.deepEqual(respuestas.siNo('Todo listo. ¿Lo instalo en el servidor?'), ['Sí, adelante.', 'No, por ahora no.']);
  assert.deepEqual(respuestas.siNo('¿Qué carpeta usamos para el backup?'), []);
});

test('Limpia lo que devuelve el modelo', () => {
  assert.deepEqual(respuestas.opcionesDe('Claro:\n["Sí, pásame la lista", "**No**, con eso basta", "sí, pásame la lista"]'),
    ['Sí, pásame la lista', 'No, con eso basta']);
  assert.deepEqual(respuestas.opcionesDe('[]'), []);
  assert.equal(respuestas.opcionesDe('no hay json'), null);
  assert.equal(respuestas.opcionesDe('["a","b","c","d"]').length, 3);
});

test('Pide a Groq una vez por mensaje, sin secretos, y guarda el resultado', async (t) => {
  conClave(t);
  respuestas._reiniciar();
  const enviados = [];
  let reloj = 1000;
  const llamar = async (cfg, texto) => { enviados.push(texto); return '["Sí, pásame la lista completa", "No, con eso me basta"]'; };
  const mensajes = [msg(7, 'user', 'dame totales'), msg(8, 'assistant', 'token=abcdefghijk123 Resto: varios rubros. Si quieres la lista completa de total-*, te la paso.')];
  const r1 = respuestas.leer(CFG, mensajes, { llamar, ahora: () => reloj });
  assert.equal(r1.pendiente, true);
  await espera(); await espera();
  reloj += 5000;
  const r2 = respuestas.leer(CFG, mensajes, { llamar, ahora: () => reloj });
  assert.deepEqual(r2.opciones, ['Sí, pásame la lista completa', 'No, con eso me basta']);
  assert.equal(r2.mensajeId, 8);
  respuestas.leer(CFG, mensajes, { llamar, ahora: () => reloj + 9000 });
  assert.equal(enviados.length, 1, 'una sola llamada por mensaje');
  assert.ok(!enviados[0].includes('abcdefghijk123'), 'sin secretos');

  // Sin pregunta: nada, y sin llamar.
  const sin = respuestas.leer(CFG, [msg(9, 'assistant', 'Hecho, todo correcto.')], { llamar, ahora: () => reloj + 20000 });
  assert.deepEqual(sin.opciones, []);
  assert.equal(enviados.length, 1);
});

test('Sin clave o si Groq falla: solo Si/No en preguntas de si o no', async (t) => {
  conClave(t, null);
  respuestas._reiniciar();
  let llamadas = 0;
  const llamar = async () => { llamadas += 1; throw new Error('caido'); };
  assert.deepEqual(respuestas.leer(CFG, [msg(1, 'assistant', '¿Lo subo a GitHub?')], { llamar }).opciones, ['Sí, adelante.', 'No, por ahora no.']);
  assert.deepEqual(respuestas.leer(CFG, [msg(2, 'assistant', '¿Qué nombre le pongo?')], { llamar }).opciones, []);
  assert.equal(llamadas, 0);

  process.env.GROQ_API_KEY = 'clave-de-prueba';
  let reloj = 100000;
  respuestas.leer(CFG, [msg(3, 'assistant', '¿Lo instalo?')], { llamar, ahora: () => reloj });
  await espera(); await espera();
  reloj += 2000;
  const r = respuestas.leer(CFG, [msg(3, 'assistant', '¿Lo instalo?')], { llamar, ahora: () => reloj });
  assert.deepEqual(r.opciones, ['Sí, adelante.', 'No, por ahora no.'], 'tras un fallo, el respaldo');
  assert.equal(llamadas, 1);
});

test('Tras «Reiniciar contexto» la pregunta anterior ya no cuenta', () => {
  const antes = [msg(1, 'assistant', '¿Lo instalo?')];
  assert.equal(respuestas.preguntaPendiente(antes).id, 1);
  const corte = { id: 2, role: 'system', body: '— Contexto reiniciado —', meta: { corte: true } };
  assert.equal(respuestas.preguntaPendiente([...antes, corte]), null);
  assert.equal(respuestas.preguntaPendiente([...antes, { ...corte, meta: '{"corte":true}' }]), null, 'meta como texto');
  assert.equal(respuestas.preguntaPendiente([...antes, corte, msg(3, 'assistant', '¿Seguimos con el CSS?')]).id, 3);
});

'use strict';
// Las aprobaciones de Jefe Maestro salen dentro del chat y de una en una (parte de la interfaz).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const leer = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

test('el chat tiene su hueco para la aprobación, entre los mensajes y el cuadro de escribir', () => {
  const html = leer('public', 'index.html');
  const i = html.indexOf('id="messages"'), j = html.indexOf('id="aprobacion-chat"'), k = html.indexOf('id="send-form"');
  assert.ok(i > 0 && j > i && k > j, 'orden: #messages → #aprobacion-chat → #send-form');
});

test('la tarjeta se pinta con las opciones y el cuadro, se esconde sin pendientes y no se repinta si nada cambió', () => {
  const js = leer('public', 'workflow.js');
  const f = js.slice(js.indexOf('function pintarAprobacionEnChat'), js.indexOf('function noticeCard'));
  assert.match(f, /n\.kind === 'attention' \|\| n\.kind === 'plan'\) && !n\.en_espera/, 'solo la que no está en espera');
  assert.match(f, /if \(!cabeza\) \{ aprobFirma = ''; caja\.hidden = true;/, 'se esconde siempre que no hay nada que contestar');
  assert.match(f, /if \(firma === aprobFirma\) return;/, 'no repinta (se perdería lo que escribes)');
  assert.match(f, /cabeza\.opciones/, 'botones de respuestas cerradas');
  assert.match(f, /\/api\/workflow\/notice/);
  assert.match(f, /\/api\/workflow\/plan/);
  assert.match(f, /aprobBorrador/, 'conserva el borrador');
  assert.match(f, /aprobaciones más esperan detrás/, 'avisa de las que esperan');
});

test('las que van detrás se muestran sin botones en el panel y en el plan del chat', () => {
  const wf = leer('public', 'workflow.js');
  assert.match(wf, /if \(n\.en_espera\) \{[\s\S]*En cola: te la pediré cuando contestes la anterior[\s\S]*return card;/);
  assert.match(wf, /n\.kind === 'attention' && !n\.en_espera\) sonar\('error'\)/, 'solo suena la que toca contestar');
  const app = leer('public', 'app.js');
  assert.match(app, /a\.kind === 'plan' && a\.task_id === t\.id && a\.en_espera/);
  assert.match(app, /Plan en cola: antes hay otra aprobación pendiente/);
});

test('estilos y caché: la tarjeta existe en el CSS y la versión de la caché subió', () => {
  assert.match(leer('public', 'style.css'), /\.aprobacion-tarjeta\{/);
  // Al menos la v78, la que trajo la tarjeta (luego sigue subiendo).
  assert.ok(Number((leer('public', 'sw.js').match(/v4-shell-v(\d+)/) || [])[1]) >= 78);
});

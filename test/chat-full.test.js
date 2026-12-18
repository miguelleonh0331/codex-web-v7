'use strict';
// Boton «Full» junto a «Ver mapa»: el chat de Jefe Maestro a pantalla completa.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const leer = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('Full: el boton esta en la cabecera del panel, justo despues de «Ver mapa»', () => {
  const app = leer('public/app.js');
  const i = app.indexOf('class="pp-mapa"');
  const j = app.indexOf('class="pp-full');
  assert.ok(i > 0 && j > i, 'pp-full va despues de pp-mapa');
  assert.ok(j - i < 400, 'y pegado a el, dentro de la misma cabecera');
  assert.match(app, /box\.querySelector\('\.pp-full'\)\.onclick = \(\) => ponerChatFull\(!chatFull\)/);
  assert.match(app, /if \(box\.hidden && chatFull\) ponerChatFull\(false\)/, 'sin chat de Jefe Maestro se sale solo');
});

test('Full: Esc sale, salvo dialogo abierto o lista de menciones', () => {
  const app = leer('public/app.js');
  const bloque = app.slice(app.indexOf('function ponerChatFull'), app.indexOf('// En el telefono empieza plegado'));
  assert.match(bloque, /e\.key !== 'Escape' \|\| !chatFull \|\| e\.defaultPrevented/);
  assert.match(bloque, /dialog\[open\]/);
  assert.match(bloque, /getElementById\('menciones'\)/);
  assert.match(bloque, /classList\.toggle\('chat-full'/);
});

test('Full: el CSS esconde columnas, asas, barra del movil y el cuerpo del panel del proyecto', () => {
  const css = leer('public/style.css');
  assert.match(css, /body\.chat-full \.sidebar[^{]*\.mobile-nav\{display:none !important\}/);
  assert.match(css, /body\.chat-full aside\.panel/);
  assert.match(css, /body\.chat-full #app\{grid-template-columns:1fr !important\}/);
  assert.match(css, /body\.chat-full \.panel-proyecto \.pp-cuerpo\{display:none\}/);
  assert.match(css, /body\.chat-full \.chat-head\{display:none !important\}/, 'tampoco la cabecera del chat');
});

'use strict';
// La pagina Sistema respeta el tema que se escoge en la pagina principal (v4-tema).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const leer = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('Sistema aplica el tema guardado antes de pintar y lo sigue entre pestanas', () => {
  const html = leer('public/sistema.html');
  const script = html.slice(html.indexOf('<script>'), html.indexOf('</script>'));
  assert.match(script, /localStorage\.getItem\('v4-tema'\)/);
  assert.match(script, /dataset\.tema = t/);
  assert.match(script, /addEventListener\('storage'/);
  assert.ok(html.indexOf('<script>') < html.indexOf('<style>'), 'el tema se pone antes de cargar el CSS');
});

test('Sistema usa la paleta compartida (temas.css), sin copiar colores de los temas', () => {
  const html = leer('public/sistema.html');
  assert.ok(html.includes('<link rel="stylesheet" href="/temas.css">'));
  assert.ok(!/html\[data-tema=/.test(html.slice(html.indexOf('<style>'), html.indexOf('</style>'))), 'sistema.html no define paletas propias');
  assert.match(html, /:root\{font-family:var\(--font\)/);
  assert.match(html, /--line2:color-mix\(/);
});

test('Sistema no lleva colores escritos a mano fuera de las paletas', () => {
  const html = leer('public/sistema.html');
  const estilo = html.slice(html.indexOf(':root{font-family:var(--font)'), html.indexOf('</style>'));
  const sueltos = (estilo.match(/#[0-9a-fA-F]{3,8}\b/g) || []).filter((c) => !['#1a0b0b', '#0008'].includes(c.toLowerCase()));   // tinta del icono «#» y la sombra negra del CLI
  assert.deepEqual(sueltos, [], 'usa var(--...) en vez de un color fijo');
  assert.ok(!/#[0-9a-fA-F]{6}/.test(leer('public/sistema.js')), 'sistema.js tampoco');
});

test('Sistema monta la animacion de fondo del tema, sin lluvia, con su interruptor', () => {
  const html = leer('public/sistema.html');
  assert.match(html, /<canvas id="matrix" class="fondo-lienzo"/);
  assert.match(html, /id="matrix-on"/);
  assert.match(html, /FONDOS\.montar\(\{[^}]*sinLluvia: true/);
  assert.match(html, /\.fondo-lienzo\{[^}]*z-index:-1/);
});

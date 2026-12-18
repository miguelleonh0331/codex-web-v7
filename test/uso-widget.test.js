'use strict';
// Widget flotante de uso: compacto (lo que queda y cuando se reinicia) y rojo palpitante pasado el 90 %.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const leer = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('el widget de uso ya no lleva icono ni barra: solo el texto', () => {
  const html = leer('public/index.html');
  const i = html.indexOf('id="uso-open"');
  const boton = html.slice(i, html.indexOf('</button>', i));
  assert.ok(boton.includes('class="uso-txt"'));
  assert.ok(!boton.includes('uso-barra') && !boton.includes('uso-ico'), boton);
});

test('el texto dice lo que queda y la fecha de reinicio; pasado el 90 % se marca como critico', () => {
  const app = leer('public/app.js');
  const f = app.slice(app.indexOf('function pintarUsoWidget'), app.indexOf('function pintarUsoCard'));
  assert.match(f, /\$\{pre\}\$\{Math\.max\(0, 100 - pct\)\}%\$\{cuando/);
  assert.ok(!/queda \$\{Math/.test(f), 'sin la palabra «queda»');
  assert.match(f, /classList\.toggle\('critico', agotado \|\| \(pct != null && pct > 90\)\)/);
  assert.ok(!/\$\{pct\}% · queda/.test(f), 'ya no repite el % usado');
});

test('el rojo palpita con animacion y queda fijo si se pide menos movimiento', () => {
  const css = leer('public/style.css');
  assert.match(css, /\.work-open\.uso-widget\.critico\{background:#7a1520/);
  assert.match(css, /prefers-reduced-motion:no-preference\)\{\s*\.work-open\.uso-widget\.critico\{animation:uso-palpita/);
  assert.match(css, /@keyframes uso-palpita/);
});

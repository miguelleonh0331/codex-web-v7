'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULTS } = require('../src/config');
const habitos = require('../src/habitos');
const D = require('../public/diagramas');
const { partir } = require('../public/bloques');

const raiz = path.join(__dirname, '..');
const leer = (f) => fs.readFileSync(path.join(raiz, f), 'utf8');

test('diagramas: el codigo del modelo sale escapado y sin saltos entre etiquetas', () => {
  assert.ok(D.esDiagrama('mermaid') && D.esDiagrama('Mermaid'));
  assert.ok(!D.esDiagrama('bash') && !D.esDiagrama(''));
  const h = D.html('flowchart TD\n  a["<img src=x onerror=alert(1)>"] --> b');
  assert.doesNotMatch(h, /<img src=x/);
  assert.match(h, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(h, />\n</);
  assert.doesNotMatch(h, /data-dg=/, 'sin dibujar aun: el navegador lo recoge');
});

test('diagramas: la libreria va con MADRE, con su licencia, y las dos paginas la usan', () => {
  assert.ok(fs.statSync(path.join(raiz, 'public', D.LIBRERIA)).size > 1e6);
  assert.match(leer(path.join('public', path.dirname(D.LIBRERIA), 'LICENSE')), /MIT/);
  for (const p of ['public/index.html', 'public/sistema.html']) {
    assert.match(leer(p), /src="\/diagramas\.js"/, p);
    assert.match(leer(p), /href="\/diagramas\.css"/, p);
    assert.doesNotMatch(leer(p), /mermaid\.min\.js/, `${p}: la libreria se carga solo si hay un diagrama`);
  }
  assert.match(leer('public/diagramas.js'), /securityLevel: 'strict'/);
  assert.doesNotMatch(leer('public/diagramas.js'), /removeAttribute\('style'\)/, 'sin el style del SVG el dibujo sale en negro');
});

test('diagramas: la skill llega a los agentes y su ejemplo es un bloque que el chat reconoce', () => {
  const skill = fs.readFileSync(path.join(habitos.ASSETS_SKILLS, 'diagramas', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(skill, /^---\nname: diagramas\n/);
  const ejemplo = partir(skill.slice(skill.indexOf('## Ejemplo'))).find((t) => t.tipo === 'codigo');
  assert.ok(D.esDiagrama(ejemplo.idioma));
  assert.match(ejemplo.texto, /^flowchart TD/);
  assert.match(habitos.diagramas(DEFAULTS), /```mermaid/);
  assert.equal(habitos.diagramas({ skillsBase: ['ponytail'] }), '', 'sin la skill, sin la regla');
});

'use strict';
// Vista web de Sistema: la web que se desarrolla, a la derecha del chat.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const leer = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

/** Carga sistema-vista.js sin DOM (montar() no encuentra #vista y no hace nada). */
function cargarVista() {
  const ctx = { URL, document: { querySelector: () => null }, window: {}, localStorage: { getItem: () => null } };
  vm.createContext(ctx);
  vm.runInContext(`${leer('public/sistema-vista.js')}\nthis.VISTA = VISTA;`, ctx);
  return ctx.VISTA;
}

test('normaliza lo que se escribe: puerto, local por http, lo demás por https', () => {
  const { normalizar } = cargarVista();
  assert.equal(normalizar('5173'), 'http://localhost:5173/');
  assert.equal(normalizar('localhost:5173/app'), 'http://localhost:5173/app');
  assert.equal(normalizar('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.equal(normalizar('192.168.1.20:3000'), 'http://192.168.1.20:3000/');
  assert.equal(normalizar('miweb.com'), 'https://miweb.com/');
  assert.equal(normalizar('http://miweb.com/x?y=1'), 'http://miweb.com/x?y=1');
  assert.equal(normalizar('  https://clienti.alternativatecnologica.net/at_clientes/ '), 'https://clienti.alternativatecnologica.net/at_clientes/');
});

test('no carga esquemas peligrosos ni basura', () => {
  const { normalizar } = cargarVista();
  for (const malo of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,hola', 'file:///C:/x', 'ftp://x.com', 'vbscript:x', '', '   ']) {
    assert.equal(normalizar(malo), null, malo);
  }
});

test('la página monta el panel: botón, separador, iframe aislado y script antes que sistema.js', () => {
  const html = leer('public/sistema.html');
  assert.match(html, /id="vista-btn"/);
  assert.match(html, /id="vista-sep"[^>]*role="separator"/);
  const marco = html.match(/<iframe id="vista-marco"[\s\S]*?><\/iframe>/)[0];
  assert.match(marco, /sandbox="[^"]*allow-scripts/);
  assert.ok(!/allow-top-navigation/.test(marco), 'la web no puede sacar a Sistema de su página');
  assert.ok(html.indexOf('/sistema-vista.js') < html.indexOf('/sistema.js'), 'VISTA existe antes que sistema.js');
  assert.match(html, /@media \(max-width:900px\)\{#vista-btn,\.vista,\.vista-sep\{display:none!important\}\}/);
});

test('cada chat recuerda su web y el service worker guarda el script', () => {
  assert.match(leer('public/sistema.js'), /VISTA\.alCambiarChat\(id\)/);
  assert.match(leer('public/sistema-vista.js'), /sistema\.vista\.url\.\$\{chat/);
  assert.ok(leer('public/sw.js').includes("'/sistema-vista.js'"));
});

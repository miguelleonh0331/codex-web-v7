'use strict';
// Temas: cada uno de temas.js tiene su paleta en temas.css, legible, y su animacion de fondo funciona.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const leer = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const TEMAS = require('../public/temas.js');
const FONDOS = require('../public/fondos.js');
const css = leer('public/temas.css');

const bloque = (id) => {
  const ini = css.indexOf(id === 'oscuro' ? ':root{' : `html[data-tema="${id}"]{`);
  assert.ok(ini >= 0, `temas.css no tiene el tema ${id}`);
  return css.slice(ini, css.indexOf('\n}', ini));
};
const variable = (txt, nombre) => (txt.match(new RegExp(`${nombre}:\\s*(#[0-9a-fA-F]{6})\\b`)) || [])[1];
const luz = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contraste = (a, b) => { const [x, y] = [luz(a), luz(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('hay al menos 12 temas y los tres de siempre siguen', () => {
  const ids = TEMAS.lista.map((t) => t.id);
  assert.ok(ids.length >= 12, ids.join());
  for (const id of ['oscuro', 'claro', 'matrix', 'nordico', 'dracula', 'papel', 'brasas', 'sakura', 'aurora', 'espacio', 'synthwave', 'oceano']) {
    assert.ok(ids.includes(id), `falta ${id}`);
  }
  assert.equal(new Set(ids).size, ids.length, 'ids repetidos');
});

test('cada tema tiene su paleta completa en temas.css, con colores hex y texto legible', () => {
  for (const t of TEMAS.lista) {
    const b = bloque(t.id);
    for (const v of ['--bg', '--bg2', '--bg3', '--line', '--fg', '--muted', '--accent', '--accent2', '--warn', '--err', '--sobre-acento']) {
      assert.ok(variable(b, v), `${t.id} no define ${v} en hex`);
    }
    const fg = variable(b, '--fg'), bg = variable(b, '--bg');
    assert.ok(contraste(fg, bg) >= 7, `${t.id}: texto sobre fondo ${contraste(fg, bg).toFixed(1)}`);
    assert.ok(contraste(variable(b, '--muted'), bg) >= 3.5, `${t.id}: texto atenuado ilegible`);
    assert.ok(contraste(variable(b, '--sobre-acento'), variable(b, '--accent')) >= 4, `${t.id}: el texto de los botones primarios no se lee`);
    assert.equal(luz(bg) > 0.4, t.claro, `${t.id}: marcado como ${t.claro ? 'claro' : 'oscuro'} pero su fondo no lo es`);
  }
});

test('los temas con animacion definen sus colores y opacidad; las animaciones existen', () => {
  for (const t of TEMAS.lista.filter((x) => x.fondo)) {
    assert.ok(FONDOS.nombres.includes(t.fondo), `${t.id}: el efecto ${t.fondo} no existe`);
    if (t.fondo === 'lluvia') continue;   // la lluvia usa --matrix*
    const b = bloque(t.id);
    for (const v of ['--fondo-a', '--fondo-b', '--fondo-c']) assert.ok(variable(b, v), `${t.id} no define ${v}`);
    assert.match(b, /--fondo-opacidad:\s*\.\d+/, `${t.id} no fija la opacidad del fondo`);
  }
  assert.ok(TEMAS.lista.filter((t) => t.fondo && t.fondo !== 'lluvia').length >= 6);
});

test('cada efecto dibuja varios cuadros sin fallar, en cualquier tamano', () => {
  const ctx = new Proxy({}, { get: (o, k) => (k in o ? o[k] : () => {}), set: (o, k, v) => { o[k] = v; return true; } });
  const c = { a: '#ff0000', b: '#00ff00', c: '#0000ff', estela: 'rgba(0,0,0,.1)', normal: '#0f0', brillo: '#fff' };
  for (const nombre of FONDOS.nombres) {
    for (const [w, h] of [[1, 1], [320, 480], [1400, 900]]) {
      const e = FONDOS.crear(nombre);
      assert.ok(e.intervalo >= 16, `${nombre}: intervalo`);
      e.iniciar(w, h);
      for (let i = 0; i < 120; i++) e.pintar(ctx, w, h, c);
    }
  }
  assert.equal(FONDOS.crear('no-existe'), null);
});

test('la app principal y Sistema cargan las paletas compartidas antes que sus estilos', () => {
  const index = leer('public/index.html');
  assert.ok(index.indexOf('/temas.css') > 0 && index.indexOf('/temas.css') < index.indexOf('/style.css'));
  assert.ok(index.indexOf('/temas.js') < index.indexOf('/fondos.js') && index.indexOf('/fondos.js') < index.indexOf('/app.js'));
  const sis = leer('public/sistema.html');
  assert.ok(sis.includes('href="/temas.css"') && sis.includes('src="/temas.js"') && sis.includes('src="/fondos.js"'));
  const sw = leer('public/sw.js');
  for (const f of ['/temas.css', '/temas.js', '/fondos.js']) assert.ok(sw.includes(`'${f}'`), `sw.js no guarda ${f}`);
  assert.ok(!/data-tema="matrix"\]\{/.test(leer('public/style.css')), 'style.css ya no lleva paletas');
});

test('la consola y el editor toman los colores de los temas sin tabla propia', () => {
  const css2 = { getPropertyValue: (n) => ({ '--bg': ' #2e3440', '--fg': '#eceff4', '--accent': '#88c0d0', '--line': '#4c566a' }[n]) };
  const t = TEMAS.consolaDesdeCss(css2);
  assert.deepEqual(t, { background: '#2e3440', foreground: '#eceff4', cursor: '#88c0d0', cursorAccent: '#2e3440', selectionBackground: '#4c566a' });
  assert.match(leer('public/cli.js'), /consolaDesdeCss/);
  assert.match(leer('public/editor-modo.js'), /defineTheme\(nombre/);
});

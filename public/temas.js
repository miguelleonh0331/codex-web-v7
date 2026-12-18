'use strict';
/* Lista de temas: nombre, muestra de colores, si es claro y que animacion de
 * fondo lleva. Las paletas completas estan en temas.css. La usan la app
 * principal (selector de Ajustes), el editor, las consolas y la pagina Sistema.
 *
 * `fondo` es el nombre de un efecto de fondos.js, o null si el tema es quieto. */
(function (raiz, fabrica) {
  if (typeof module === 'object' && module.exports) module.exports = fabrica();
  else raiz.CODEX_TEMAS = fabrica();
})(typeof self !== 'undefined' ? self : this, function () {
  const lista = [
    { id: 'oscuro',    nombre: 'Oscuro',    claro: false, fondo: 'lluvia',    colores: ['#0f1115', '#1c2029', '#5b9dff', '#e6e9ef'] },
    { id: 'claro',     nombre: 'Claro',     claro: true,  fondo: 'lluvia',    colores: ['#ffffff', '#e9edf3', '#1f6feb', '#1a1f29'] },
    { id: 'matrix',    nombre: 'Matrix',    claro: false, fondo: 'lluvia',    colores: ['#000500', '#07200f', '#2bd4a0', '#8cffb9'] },
    { id: 'nordico',   nombre: 'Nórdico',   claro: false, fondo: null,        colores: ['#2e3440', '#434c5e', '#88c0d0', '#a3be8c'] },
    { id: 'dracula',   nombre: 'Drácula',   claro: false, fondo: null,        colores: ['#282a36', '#44475a', '#bd93f9', '#50fa7b'] },
    { id: 'papel',     nombre: 'Papel',     claro: true,  fondo: null,        colores: ['#fdf6e3', '#eee8d5', '#1b74b3', '#1d8a82'] },
    { id: 'brasas',    nombre: 'Brasas',    claro: false, fondo: 'brasas',    colores: ['#1a1410', '#2f241c', '#ff9f43', '#e8c547'] },
    { id: 'sakura',    nombre: 'Sakura',    claro: true,  fondo: 'petalos',   colores: ['#fff8fa', '#f8dfe8', '#d6336c', '#237f73'] },
    { id: 'aurora',    nombre: 'Aurora',    claro: false, fondo: 'aurora',    colores: ['#08121c', '#142a3d', '#35e0a1', '#9b6bff'] },
    { id: 'espacio',   nombre: 'Espacio',   claro: false, fondo: 'estrellas', colores: ['#05060f', '#141a38', '#7aa2ff', '#ffe9b0'] },
    { id: 'synthwave', nombre: 'Synthwave', claro: false, fondo: 'synthwave', colores: ['#1b0b2e', '#381a5e', '#ff4fa3', '#00e5ff'] },
    { id: 'oceano',    nombre: 'Océano',    claro: false, fondo: 'burbujas',  colores: ['#072a3a', '#104a63', '#4fd1c5', '#7fe7f2'] }
  ];

  const porId = (id) => lista.find((t) => t.id === id) || lista[0];

  /* Colores de una consola xterm sacados de las variables del tema, para los
   * que no tienen tabla propia. Los valores base de cada tema son hex. */
  function consolaDesdeCss(css) {
    const g = (n, por) => (css.getPropertyValue(n) || '').trim() || por;
    const fondo = g('--bg', '#0d1117');
    return {
      background: fondo, foreground: g('--fg', '#e6e9ef'),
      cursor: g('--accent', '#5b9dff'), cursorAccent: fondo,
      selectionBackground: g('--line', '#264f78')
    };
  }

  return { lista, porId, consolaDesdeCss };
});

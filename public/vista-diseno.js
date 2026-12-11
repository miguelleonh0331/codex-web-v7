/* Script de la vista previa (fase 6 de docs/PLAN_PRODUCTIVIDAD.md): pone el
 * prefijo a las peticiones de la pagina y lleva el modo diseño.
 *
 * Solo se inyecta en las paginas servidas por /vista/<proyecto>/ (src/vista.js),
 * que corren aisladas en un origen opaco. Habla con el editor por postMessage:
 *   editor → aqui: { v4: 'diseno', activo: true|false }
 *   aqui → editor: { v4: 'lista', ruta }  al cargar
 *                  { v4: 'seleccion', datos }  al hacer clic con el modo activo
 *                  { v4: 'diseno-fin' }  si se cancela con Esc
 * Con el modo activo, resalta el elemento bajo el raton y el clic no llega a
 * la pagina: se toma su HTML (recortado), sus estilos calculados relevantes y
 * un selector unico.
 */
(function () {
  'use strict';
  if (window.__v4Diseno) return;
  window.__v4Diseno = true;

  // 1. Rutas. La pagina corre en un origen opaco, asi que el navegador no
  // manda Referer y el servidor no puede adivinar que un fetch('/api/x') es
  // suyo: se le pone el prefijo aqui, antes de que corra su codigo.
  const base = (location.pathname.match(/^\/vista\/[^/]+\/[0-9a-f]{20}/) || [])[0];
  if (base) {
    const fijar = (u) => {
      if (typeof u !== 'string') return u;
      if (u.startsWith('/') && !u.startsWith('//') && !u.startsWith(`${base}/`)) return base + u;
      const m = /^(https?:)\/\/([^/]+)(\/.*)?$/i.exec(u);
      if (m && m[2] === location.host && !(m[3] || '/').startsWith(`${base}/`)) return `${m[1]}//${m[2]}${base}${m[3] || '/'}`;
      return u;
    };
    const fetchOriginal = window.fetch;
    if (fetchOriginal) {
      window.fetch = function (entrada, opciones) {
        if (typeof entrada === 'string') entrada = fijar(entrada);
        else if (entrada instanceof URL) entrada = fijar(entrada.href);
        else if (entrada && typeof Request !== 'undefined' && entrada instanceof Request && fijar(entrada.url) !== entrada.url) entrada = new Request(fijar(entrada.url), entrada);
        return fetchOriginal.call(this, entrada, opciones);
      };
    }
    const abrir = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (metodo, url, ...resto) { return abrir.call(this, metodo, fijar(url instanceof URL ? url.href : url), ...resto); };
    if (window.EventSource) {
      const ES = window.EventSource;
      window.EventSource = function (url, o) { return new ES(fijar(url instanceof URL ? url.href : url), o); };
      window.EventSource.prototype = ES.prototype;
    }
    if (navigator.sendBeacon) {
      const beacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = (url, datos) => beacon(fijar(url instanceof URL ? url.href : url), datos);
    }
  }

  // 2. Modo diseño: solo dentro del marco del editor.
  if (window.top === window) return;

  const ESTILOS = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color',
    'background-image', 'font-family', 'font-size', 'font-weight', 'line-height', 'text-align', 'border',
    'border-radius', 'box-shadow', 'gap', 'flex-direction', 'justify-content', 'align-items', 'grid-template-columns', 'opacity'];
  const NEUTROS = new Set(['none', 'normal', 'auto', '0px', 'rgba(0, 0, 0, 0)', 'start', 'static', 'row', '1', 'visible']);
  const TOPE_HTML = 4000;

  let activo = false;
  let marco = null;
  let etiqueta = null;
  let actual = null;

  const enviar = (m) => { try { window.parent.postMessage({ ...m, v4: m.v4 }, '*'); } catch { /* sin padre */ } };

  function crearMarco() {
    if (marco) return;
    marco = document.createElement('div');
    marco.setAttribute('data-v4-diseno', '');
    marco.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #4c8dff;background:rgba(76,141,255,.12);border-radius:2px;transition:all .05s;display:none';
    etiqueta = document.createElement('div');
    etiqueta.setAttribute('data-v4-diseno', '');
    etiqueta.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;background:#4c8dff;color:#fff;font:11px/1.4 system-ui,sans-serif;padding:1px 6px;border-radius:3px;display:none;max-width:60vw;overflow:hidden;white-space:nowrap;text-overflow:ellipsis';
    document.documentElement.append(marco, etiqueta);
  }

  const propio = (el) => el && el.hasAttribute && el.hasAttribute('data-v4-diseno');

  function nombreCorto(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += `#${el.id}`;
    const clases = [...el.classList].slice(0, 2);
    if (clases.length) s += `.${clases.join('.')}`;
    return s;
  }

  function resaltar(el) {
    actual = el;
    if (!el) { marco.style.display = 'none'; etiqueta.style.display = 'none'; return; }
    const r = el.getBoundingClientRect();
    Object.assign(marco.style, { display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    etiqueta.textContent = `${nombreCorto(el)}  ${Math.round(r.width)}×${Math.round(r.height)}`;
    Object.assign(etiqueta.style, { display: 'block', left: `${Math.max(0, r.left)}px`, top: `${r.top > 20 ? r.top - 19 : r.bottom + 2}px` });
  }

  const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, '\\$&'));
  const unico = (sel) => { try { return document.querySelectorAll(sel).length === 1; } catch { return false; } };

  /** Un selector que solo encaja con este elemento. */
  function selector(el) {
    if (el.id && unico(`#${cssEsc(el.id)}`)) return `#${cssEsc(el.id)}`;
    const partes = [];
    let n = el;
    while (n && n.nodeType === 1 && n !== document.documentElement) {
      let parte = n.tagName.toLowerCase();
      if (n.id && unico(`#${cssEsc(n.id)}`)) { partes.unshift(`#${cssEsc(n.id)}`); break; }
      const clases = [...n.classList].filter((c) => !/^(hover|active|focus)/.test(c)).slice(0, 2).map(cssEsc);
      if (clases.length) parte += `.${clases.join('.')}`;
      const padre = n.parentElement;
      if (padre) {
        const iguales = [...padre.children].filter((x) => x.tagName === n.tagName);
        if (iguales.length > 1) parte += `:nth-of-type(${iguales.indexOf(n) + 1})`;
      }
      partes.unshift(parte);
      const sel = partes.join(' > ');
      if (unico(sel)) return sel;
      n = padre;
    }
    return partes.join(' > ');
  }

  function datosDe(el) {
    const cs = getComputedStyle(el);
    const estilos = {};
    for (const k of ESTILOS) {
      const v = cs.getPropertyValue(k);
      if (v && !NEUTROS.has(v.trim()) && !/^0px none/.test(v.trim())) estilos[k] = v.trim();
    }
    let html = el.outerHTML;
    if (html.length > TOPE_HTML) html = `${html.slice(0, TOPE_HTML)}\n<!-- … recortado: ${el.outerHTML.length} caracteres en total -->`;
    const r = el.getBoundingClientRect();
    return {
      selector: selector(el),
      nombre: nombreCorto(el),
      texto: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 200),
      html,
      estilos,
      caja: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), ancho: Math.round(r.width), alto: Math.round(r.height) },
      ruta: location.pathname.replace(/^\/vista\/[^/]+\/[0-9a-f]{20}/, '') + location.search,
      titulo: document.title,
      viewport: `${innerWidth}×${innerHeight}`
    };
  }

  function sobre(e) {
    if (!activo) return;
    const el = e.target;
    if (!el || propio(el) || el === document.documentElement) return;
    if (el !== actual) resaltar(el);
  }

  function clic(e) {
    if (!activo) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (e.type !== 'click') return;
    const el = actual || e.target;
    if (!el || propio(el)) return;
    enviar({ v4: 'seleccion', datos: datosDe(el) });
    poner(false);
  }

  function tecla(e) {
    if (activo && e.key === 'Escape') { poner(false); enviar({ v4: 'diseno-fin' }); }
  }

  function poner(si) {
    activo = !!si;
    crearMarco();
    document.documentElement.style.cursor = activo ? 'crosshair' : '';
    if (!activo) resaltar(null);
  }

  // En captura: la pagina no se entera del clic mientras se elige.
  for (const ev of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'submit']) document.addEventListener(ev, clic, true);
  document.addEventListener('mouseover', sobre, true);
  document.addEventListener('keydown', tecla, true);
  window.addEventListener('scroll', () => { if (activo && actual) resaltar(actual); }, true);
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || !e.data || e.data.v4 !== 'diseno') return;
    poner(e.data.activo);
  });
  const lista = () => enviar({ v4: 'lista', ruta: location.pathname.replace(/^\/vista\/[^/]+\/[0-9a-f]{20}/, '') + location.search, titulo: document.title });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', lista); else lista();
})();

'use strict';
/*
 * Vista web de Sistema: la web que estás desarrollando, a la derecha del chat.
 *
 * Solo la dirección que escribe el usuario (el agente no la cambia). Cada chat
 * recuerda la suya; el panel abierto y su ancho valen para todos.
 *
 * Límites que no se pueden saltar desde aquí:
 * - Muchas webs grandes (Google, Gmail, bancos…) prohíben mostrarse dentro de
 *   otra página y salen en blanco: para esas, «↗» la abre en una pestaña.
 * - Si esta página va por https, el navegador bloquea dentro una web http.
 * - Una web de otro origen no deja leer su dirección actual: «↻» vuelve a
 *   cargar la que escribiste (salvo que sea del mismo origen, que recarga la
 *   página en la que estés).
 */
const VISTA = (() => {
  const q = (s) => document.querySelector(s);
  const CLAVE_ABIERTA = 'sistema.vista.abierta';
  const CLAVE_ANCHO = 'sistema.vista.ancho';
  const claveUrl = (chat) => `sistema.vista.url.${chat || 'general'}`;
  let chat = null;
  let url = '';

  /** «localhost:5173», «5173», «miweb.com» → dirección completa; null si no vale. */
  function normalizar(texto) {
    let s = String(texto || '').trim();
    if (!s) return null;
    if (/^\d{2,5}$/.test(s)) s = `localhost:${s}`;
    if (!/^https?:\/\//i.test(s)) {
      // Otros esquemas (file://, javascript:, data:…) no se cargan aquí.
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(javascript|data|file|blob|about|vbscript):/i.test(s)) return null;
      // Sin esquema: lo local va por http, lo demás por https.
      const local = /^(localhost|127\.|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\d+\.\d+\.\d+\.\d+)/i.test(s) || /^[^/.]+:\d+/.test(s);
      s = (local ? 'http://' : 'https://') + s;
    }
    try {
      const u = new URL(s);
      return /^https?:$/.test(u.protocol) ? u.href : null;
    } catch { return null; }
  }

  function aviso(texto) {
    const a = q('#vista-aviso');
    a.textContent = texto || '';
    a.hidden = !texto;
  }

  function cargar(nueva, { guardar = true } = {}) {
    const marco = q('#vista-marco');
    url = nueva || '';
    q('#vista-url').value = url;
    q('#vista-vacia').hidden = !!url;
    marco.hidden = !url;
    if (guardar) {
      if (url) localStorage.setItem(claveUrl(chat), url); else localStorage.removeItem(claveUrl(chat));
    }
    aviso(url && location.protocol === 'https:' && url.startsWith('http:')
      ? 'Esta página va por https y el navegador bloquea dentro una web http: usa ↗ o una dirección https.'
      : '');
    // Asignar src, aunque sea la misma dirección, la vuelve a cargar.
    if (url) marco.src = url; else marco.removeAttribute('src');
  }

  function recargar() {
    const marco = q('#vista-marco');
    if (!url) return;
    try { marco.contentWindow.location.reload(); return; } catch { /* otro origen: no se puede */ }
    marco.src = url;
  }

  function ancho(px) {
    const max = Math.max(320, window.innerWidth - 560);
    const v = Math.min(max, Math.max(320, Math.round(px)));
    document.body.style.setProperty('--vista-ancho', `${v}px`);
    return v;
  }

  function abrir(si) {
    document.body.classList.toggle('con-vista', si);
    q('#vista').hidden = q('#vista-sep').hidden = !si;
    q('#vista-btn').classList.toggle('activo', si);
    q('#vista-btn').setAttribute('aria-pressed', String(si));
    localStorage.setItem(CLAVE_ABIERTA, si ? '1' : '0');
    if (si) {
      if (!url) cargar(localStorage.getItem(claveUrl(chat)) || '', { guardar: false });
      if (!url) q('#vista-url').focus();
    }
  }

  /** Lo llama sistema.js al cambiar de chat. */
  function alCambiarChat(id) {
    if (id === chat) return;
    chat = id;
    const guardada = localStorage.getItem(claveUrl(chat)) || '';
    if (!document.body.classList.contains('con-vista')) { url = ''; return; }
    if (guardada !== url) cargar(guardada, { guardar: false });
  }

  function montar() {
    if (!q('#vista')) return;
    const guardado = Number(localStorage.getItem(CLAVE_ANCHO));
    ancho(guardado > 0 ? guardado : window.innerWidth * 0.45);

    q('#vista-btn').addEventListener('click', () => abrir(!document.body.classList.contains('con-vista')));
    q('#vista-cerrar').addEventListener('click', () => abrir(false));
    q('#vista-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const texto = q('#vista-url').value;
      if (!texto.trim()) return cargar('');
      const u = normalizar(texto);
      if (!u) return aviso('Dirección no válida. Ejemplos: localhost:5173, http://127.0.0.1:8080, https://miweb.com');
      cargar(u);
    });
    q('#vista-recargar').addEventListener('click', recargar);
    q('#vista-fuera').addEventListener('click', () => { if (url) window.open(url, '_blank', 'noopener'); });

    // Separador arrastrable. Mientras se arrastra, el iframe no se queda el ratón.
    const sep = q('#vista-sep');
    sep.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      sep.setPointerCapture(e.pointerId);
      document.body.classList.add('arrastrando-vista');
      const mover = (ev) => ancho(window.innerWidth - ev.clientX);
      const soltar = () => {
        sep.removeEventListener('pointermove', mover);
        document.body.classList.remove('arrastrando-vista');
        localStorage.setItem(CLAVE_ANCHO, String(parseInt(getComputedStyle(document.body).getPropertyValue('--vista-ancho'), 10) || ''));
      };
      sep.addEventListener('pointermove', mover);
      sep.addEventListener('pointerup', soltar, { once: true });
      sep.addEventListener('pointercancel', soltar, { once: true });
    });
    // Con el teclado también: flechas sobre el separador.
    sep.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const actual = parseInt(getComputedStyle(document.body).getPropertyValue('--vista-ancho'), 10) || 480;
      localStorage.setItem(CLAVE_ANCHO, String(ancho(actual + (e.key === 'ArrowLeft' ? 40 : -40))));
    });
    window.addEventListener('resize', () => {
      const actual = parseInt(getComputedStyle(document.body).getPropertyValue('--vista-ancho'), 10);
      if (actual) ancho(actual);
    });

    if (localStorage.getItem(CLAVE_ABIERTA) === '1' && window.innerWidth > 900) abrir(true);
  }

  return { montar, alCambiarChat, normalizar, _cargar: cargar };
})();
VISTA.montar();

/* Uso en el movil con una sola mano y como aplicacion instalada (PWA).
 *
 * En una pantalla pequena lo que se toca a menudo tiene que estar abajo, al
 * alcance del pulgar. Este archivo no duplica logica: la hoja "Mas" y el
 * boton Estado de la barra inferior pulsan los botones originales, que siguen
 * siendo los de escritorio.
 *
 *  - Hoja "Mas" con el resto de acciones (data-clic = selector del original).
 *  - Gestos: deslizar a izquierda o derecha cambia entre Especialistas,
 *    Conversacion y Equipo.
 *  - Con el teclado abierto se esconde la barra inferior: el sitio es para
 *    escribir.
 *  - Preferencia de mano izquierda (espeja los botones del pie).
 *  - Instalar como aplicacion cuando el navegador lo permite.
 */
(() => {
  'use strict';
  const $m = (s) => document.querySelector(s);
  const movil = () => matchMedia('(max-width: 900px)').matches;

  // ------------------------------------------------------------ hoja Mas
  const hoja = $m('#hoja-mas');
  let volverA = null;

  function abrirHoja() {
    volverA = document.activeElement;
    hoja.hidden = false;
    document.body.classList.add('hoja-abierta');
    requestAnimationFrame(() => hoja.classList.add('abierta'));
    const primero = hoja.querySelector('.hoja-grid button');
    if (primero) primero.focus({ preventScroll: true });
  }

  function cerrarHoja() {
    hoja.classList.remove('abierta');
    document.body.classList.remove('hoja-abierta');
    setTimeout(() => { hoja.hidden = true; }, 180);
    if (volverA && volverA.focus) volverA.focus({ preventScroll: true });
  }

  $m('#nav-mas').onclick = () => (hoja.hidden ? abrirHoja() : cerrarHoja());
  hoja.querySelectorAll('[data-cerrar]').forEach((el) => { el.onclick = cerrarHoja; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !hoja.hidden) cerrarHoja(); });

  hoja.querySelectorAll('[data-clic]').forEach((b) => {
    b.onclick = () => {
      const original = $m(b.dataset.clic);
      cerrarHoja();
      if (original) setTimeout(() => original.click(), 0);
    };
  });

  // Arrastrar la hoja hacia abajo la cierra, como en cualquier app nativa.
  (() => {
    const panel = hoja.querySelector('.hoja-panel');
    let y0 = null;
    panel.addEventListener('touchstart', (e) => {
      // Solo desde arriba del todo: dentro de la hoja tambien se desplaza.
      y0 = panel.scrollTop <= 0 ? e.touches[0].clientY : null;
    }, { passive: true });
    panel.addEventListener('touchmove', (e) => {
      if (y0 === null) return;
      const dy = e.touches[0].clientY - y0;
      if (dy > 0) panel.style.transform = `translateY(${dy}px)`;
    }, { passive: true });
    panel.addEventListener('touchend', (e) => {
      if (y0 === null) return;
      const dy = e.changedTouches[0].clientY - y0;
      panel.style.transform = '';
      y0 = null;
      if (dy > 90) cerrarHoja();
    });
  })();

  // ------------------------------------------------- Estado en la barra
  $m('#nav-estado').onclick = () => { const b = $m('#lilit-estado'); if (b) b.click(); };

  // "Trabajo y avisos" pide atencion: el aviso se ve tambien en Mas.
  const trabajo = $m('#work-open');
  const reflejar = () => {
    const atencion = trabajo.classList.contains('needs-attention');
    $m('#nav-mas').classList.toggle('avisa', atencion);
    const copia = $m('#mas-trabajo');
    copia.classList.toggle('needs-attention', atencion);
    // El boton flotante ya es solo un icono: su texto vive en data-texto.
    copia.lastChild.textContent = trabajo.dataset.texto || 'Trabajo y avisos';
  };
  new MutationObserver(reflejar).observe(trabajo, { attributes: true, childList: true, characterData: true, subtree: true });
  reflejar();

  // ------------------------------------------ teclado abierto: sin barra
  // Tener el foco no basta: en iPhone un foco puesto por codigo no abre el
  // teclado, y la barra desapareceria sin motivo. El teclado se nota en que
  // el area visible encoge respecto a la mayor vista.
  let altoMax = 0;
  const tecladoAbierto = () => {
    const vv = window.visualViewport;
    if (!vv) return true;
    altoMax = Math.max(altoMax, vv.height);
    return vv.height < altoMax * 0.8;
  };
  const revisarEscribiendo = () => {
    const a = document.activeElement;
    const campo = a && a.matches('textarea, input[type=text], input:not([type])');
    document.body.classList.toggle('escribiendo', !!(movil() && campo && tecladoAbierto()));
  };
  document.addEventListener('focusin', () => setTimeout(revisarEscribiendo, 250));
  document.addEventListener('focusout', () => setTimeout(revisarEscribiendo, 60));
  if (window.visualViewport) window.visualViewport.addEventListener('resize', revisarEscribiendo);
  window.addEventListener('orientationchange', () => { altoMax = 0; });

  // ------------------------------------------- gestos entre las 3 vistas
  const VISTAS = ['agents', 'chat', 'panel'];
  const NO_GESTO = 'textarea, input, select, pre, code, table, .tabs, .chat-actions, .tira-cli, .chief-map, '
    + '.cli-lineas, .work-panel, dialog, .hoja, .menciones, .conversation-bar, .work-output';

  function desplazaEnHorizontal(el) {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (n.scrollWidth > n.clientWidth + 4) {
        const ox = getComputedStyle(n).overflowX;
        if (ox === 'auto' || ox === 'scroll') return true;
      }
    }
    return false;
  }

  let toque = null;
  const app = $m('#app');
  app.addEventListener('touchstart', (e) => {
    if (!movil() || e.touches.length !== 1) { toque = null; return; }
    const t = e.target;
    if (t.closest(NO_GESTO) || desplazaEnHorizontal(t) || window.getSelection().toString()) { toque = null; return; }
    toque = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
  }, { passive: true });
  app.addEventListener('touchend', (e) => {
    if (!toque) return;
    const dx = e.changedTouches[0].clientX - toque.x;
    const dy = e.changedTouches[0].clientY - toque.y;
    const ms = Date.now() - toque.t;
    toque = null;
    // Gesto claro: largo, sobre todo horizontal y rapido. Un desplazamiento
    // vertical torcido no debe cambiar de pantalla.
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.8 || ms > 700) return;
    if (typeof setView !== 'function') return;
    const i = VISTAS.indexOf(typeof vista === 'string' ? vista : 'agents');
    const j = i + (dx < 0 ? 1 : -1);
    if (j >= 0 && j < VISTAS.length) setView(VISTAS[j]);
  }, { passive: true });

  // ------------------------------------------------------ mano izquierda
  const zurdo = $m('#mano-izquierda');
  zurdo.checked = localStorage.getItem('v4-mano') === 'izquierda';
  document.body.classList.toggle('mano-izquierda', zurdo.checked);
  zurdo.onchange = () => {
    localStorage.setItem('v4-mano', zurdo.checked ? 'izquierda' : 'derecha');
    document.body.classList.toggle('mano-izquierda', zurdo.checked);
  };

  // ------------------------------------------------- instalar como app
  const instalar = $m('#instalar-app');
  let peticion = null;
  const instalada = () => matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches
    || navigator.standalone === true;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    peticion = e;
    instalar.hidden = false;
  });
  instalar.onclick = async () => {
    if (!peticion) return;
    peticion.prompt();
    try { await peticion.userChoice; } catch { /* cancelado */ }
    peticion = null;
    instalar.hidden = true;
  };
  window.addEventListener('appinstalled', () => { instalar.hidden = true; });
  // Safari en iPhone no avisa: se explica como hacerlo a mano.
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  $m('#instalar-ios').hidden = !(ios && !instalada() && window.isSecureContext);
  document.body.classList.toggle('instalada', instalada());

  // Accesos directos del icono (manifest shortcuts): /?accion=estado|trabajo
  const accion = new URL(location.href).searchParams.get('accion');
  if (accion) {
    const ir = () => {
      if (accion === 'estado') $m('#lilit-estado')?.click();
      else if (accion === 'trabajo') $m('#work-open')?.click();
      else if (accion === 'chat' && typeof setView === 'function') setView('chat');
    };
    // La app carga sus datos al arrancar: se espera a que se vea.
    const esperar = setInterval(() => {
      if (!$m('#app').hidden) { clearInterval(esperar); setTimeout(ir, 400); }
    }, 200);
    setTimeout(() => clearInterval(esperar), 20000);
  }
})();

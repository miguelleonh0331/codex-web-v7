'use strict';
/**
 * CLI: una consola del servidor en el tercio de arriba de la ventana, de lado
 * a lado. El resto de la aplicacion baja a los dos tercios de abajo: no tapa
 * nada. El boton «CLI» la muestra y la esconde SIN cerrarla: el shell sigue
 * vivo y al volver se ve lo que paso mientras estaba oculta. Al recargar la
 * pagina el shell termina, como en el editor.
 *
 * Es el mismo terminal que el del modo editor (/api/terminal, src/terminal.js):
 * arranca en la carpeta del proyecto activo al abrirla y no cambia de carpeta
 * si despues se cambia de proyecto.
 */
// Ctrl+V pega y Ctrl+C copia si hay texto seleccionado (si no, corta el programa).
// Sin esto xterm manda ^V al shell y no pega nada. Lo usa tambien el modo editor.
window.teclasConsola = (term) => term.attachCustomKeyEventHandler((e) => {
  if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return true;
  if (e.code === 'KeyV') return false;                    // lo hace el navegador y xterm recibe el texto
  if (e.code === 'KeyC' && term.hasSelection()) { setTimeout(() => term.clearSelection(), 0); return false; }
  return true;
});

(function cli() {
  const boton = document.getElementById('cli-open');
  if (!boton) return;

  let caja = null;      // #cli-panel
  let term = null, fit = null, ws = null, fin = false;
  let preparando = null;

  const temaConsola = () => {
    const t = document.documentElement.dataset.tema || 'oscuro';
    if (t === 'claro') return { background: '#ffffff', foreground: '#1a1f29', cursor: '#1f6feb', cursorAccent: '#ffffff', selectionBackground: '#cfe0ff' };
    if (t === 'matrix') return { background: '#000500', foreground: '#8cffb9', cursor: '#2bd4a0', cursorAccent: '#000500', selectionBackground: '#0d3a1c' };
    if (t !== 'oscuro' && window.CODEX_TEMAS) return window.CODEX_TEMAS.consolaDesdeCss(getComputedStyle(document.documentElement));
    return { background: '#0d1117', foreground: '#e6e9ef', cursor: '#5b9dff', cursorAccent: '#0d1117', selectionBackground: '#264f78' };
  };

  const cargarScript = (src) => new Promise((ok, mal) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok;
    s.onerror = () => mal(new Error(`no se pudo cargar ${src}`));
    document.head.appendChild(s);
  });

  // Solo xterm, sin Monaco. Si el editor ya cargo Monaco, su cargador AMD
  // registraria xterm como modulo: en ese caso el editor ya trajo xterm antes.
  async function cargarXterm() {
    if (window.Terminal && window.FitAddon) return;
    if (!document.querySelector('link[href="/vendor/xterm/xterm.css"]')) {
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = '/vendor/xterm/xterm.css';
      document.head.appendChild(l);
    }
    if (window.define && window.define.amd && window.cargarLibreriasEditor) { await window.cargarLibreriasEditor(); return; }
    if (!window.Terminal) await cargarScript('/vendor/xterm/xterm.js');
    if (!window.FitAddon) await cargarScript('/vendor/xterm/addon-fit.js');
  }

  const proyecto = () => (typeof pisoActual !== 'undefined' ? pisoActual : null);
  const nombreProyecto = () => {
    const sel = document.getElementById('piso-select');
    return (sel && sel.selectedOptions[0] && sel.selectedOptions[0].textContent) || '';
  };

  function ajustar() {
    if (!term || !document.body.classList.contains('con-cli')) return;
    try { fit.fit(); } catch { /* aun sin tamaño */ }
  }

  // En la pagina Sistema (body data-cli="sistema") no hay proyecto: el shell
  // arranca en la carpeta del usuario del servicio y el titulo la dice.
  const esSistema = () => document.body.dataset.cli === 'sistema';
  const tituloBase = () => (esSistema() ? 'CLI · Sistema' : `CLI · ${nombreProyecto() || 'sin proyecto'}`);

  async function conectar() {
    ajustar();
    // La consola de Sistema es del administrador. Un WebSocket rechazado no dice
    // por que, asi que la clave se pide antes de conectar.
    if (esSistema() && window.ADMIN && !(await window.ADMIN.asegurar('La consola de Sistema es solo del administrador', 'sistema'))) {
      fin = true;
      term.writeln('\x1b[33m[🔒 falta la clave de administrador. Pulsa Enter para escribirla]\x1b[0m');
      return false;
    }
    if (window.prepararTerminal) window.prepararTerminal();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const p = esSistema() ? null : proyecto();
    caja.querySelector('.cli-titulo').textContent = tituloBase();
    // `mio` es ESTA conexion: los avisos de una anterior que se esta cerrando
    // no deben marcar como terminada la nueva.
    const mio = new WebSocket(`${proto}://${location.host}/api/terminal?projectId=${encodeURIComponent(p || '')}&cols=${term.cols}&rows=${term.rows}`);
    ws = mio;
    mio.binaryType = 'arraybuffer';
    fin = false;
    mio.onmessage = (ev) => {
      if (ws !== mio) return;
      if (typeof ev.data !== 'string') { term.write(new Uint8Array(ev.data)); return; }
      let o;
      try { o = JSON.parse(ev.data); } catch { return; }
      if (o.t === 'hola' && esSistema() && o.carpeta) caja.querySelector('.cli-titulo').textContent = `${tituloBase()} · ${o.carpeta}`;
      if (o.t === 'fin') {
        fin = true;
        term.writeln(`\r\n\x1b[90m[la consola terminó${o.error ? `: ${o.error}` : o.codigo != null ? ` (código ${o.codigo})` : ''}. Pulsa Enter para abrir otra]\x1b[0m`);
      }
    };
    mio.onclose = () => {
      if (ws !== mio) return;
      if (!fin) term.writeln('\r\n\x1b[90m[conexión cerrada. Pulsa Enter para reconectar]\x1b[0m');
      fin = true;
    };
    return true;
  }

  function nueva() {
    try { ws && ws.close(); } catch { /* ya cerrada */ }
    fin = true;
    term.reset();
    conectar().then(() => term.focus());
  }

  async function preparar() {
    await cargarXterm();
    caja = document.createElement('section');
    caja.id = 'cli-panel';
    caja.className = 'cli-panel';
    caja.setAttribute('aria-label', 'Consola CLI');
    caja.innerHTML = `
      <header class="cli-barra">
        <strong class="cli-titulo">CLI</strong>
        <span class="muted cli-ayuda">El botón «CLI» la esconde sin cerrarla</span>
        <button type="button" class="cli-nueva" title="${esSistema() ? 'Cerrar este shell y abrir otro en la carpeta del usuario' : 'Cerrar este shell y abrir otro en la carpeta del proyecto activo'}">↻ Nueva</button>
        <button type="button" class="cli-esconder" title="Esconder sin cerrar (sigue funcionando)">▴ Esconder</button>
      </header>
      <div class="cli-term"></div>`;
    document.body.appendChild(caja);
    term = new window.Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'Consolas, "Cascadia Mono", Menlo, monospace',
      scrollback: 5000,
      theme: temaConsola()
    });
    fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(caja.querySelector('.cli-term'));
    window.teclasConsola(term);
    term.onData((d) => {
      if (fin) { if (d === '\r') { term.reset(); conectar(); } return; }
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'd', d }));
    });
    term.onResize(({ cols, rows }) => {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'r', cols, rows }));
    });
    new ResizeObserver(ajustar).observe(caja);
    new MutationObserver(() => { term.options.theme = temaConsola(); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-tema'] });
    caja.querySelector('.cli-nueva').onclick = nueva;
    caja.querySelector('.cli-esconder').onclick = () => mostrar(false);
  }

  function mostrar(v) {
    document.body.classList.toggle('con-cli', v);
    boton.classList.toggle('activo', v);
    boton.setAttribute('aria-pressed', String(v));
    if (typeof MATRIZ !== 'undefined') setTimeout(() => MATRIZ.remedir(), 50);   // const de app.js: no cuelga de window
    if (v) requestAnimationFrame(() => { ajustar(); term.focus(); });
  }

  /** Crea la consola la primera vez, la muestra y conecta. false si no pudo. */
  async function abrir() {
    if (caja) return true;
    boton.disabled = true;
    try {
      preparando = preparando || preparar();
      await preparando;
    } catch (e) {
      preparando = null;
      boton.disabled = false;
      alert('No se pudo abrir la CLI: ' + e.message);
      return false;
    }
    boton.disabled = false;
    mostrar(true);
    const ok = await conectar();
    term.focus();
    return ok;
  }

  boton.onclick = async () => {
    if (!caja) { await abrir(); return; }
    mostrar(!document.body.classList.contains('con-cli'));
  };

  const espera = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * Boton ▶ (y «pegar») de los bloques de codigo: abre la consola si estaba
   * cerrada o escondida, reconecta si su shell habia terminado y le manda el
   * texto como si lo escribieras. Con ejecutar=false lo deja escrito, sin
   * Enter, para que lo revises o lo cambies antes. Devuelve true si llego.
   */
  window.cliEjecutar = async (texto, { ejecutar = true } = {}) => {
    const limpio = (window.Bloques ? window.Bloques.comandoParaCli(texto) : String(texto || '').replace(/\s+$/, ''));
    if (!limpio.trim()) return false;
    if (!caja) {
      if (!(await abrir())) return false;
    } else {
      if (!document.body.classList.contains('con-cli')) mostrar(true);
      if (fin) { term.reset(); if (!(await conectar())) return false; }
    }
    for (let i = 0; i < 80 && !(ws && ws.readyState === 1); i += 1) await espera(100);
    if (!(ws && ws.readyState === 1)) {
      term.writeln('\r\n\x1b[31m[no se pudo conectar con la consola del servidor]\x1b[0m');
      return false;
    }
    await espera(150);   // que el shell ponga su prompt antes de escribir
    // Un Enter por linea, como al teclear; el ultimo solo si se ejecuta.
    ws.send(JSON.stringify({ t: 'd', d: limpio.split('\n').join('\r') + (ejecutar ? '\r' : '') }));
    term.focus();
    return true;
  };

  /**
   * Boton «↗ Ventana»: abre una consola de Windows de verdad con el comando
   * (solo si el servidor corre en Windows). Sirve para lo que debe seguir vivo
   * aunque se recargue la pagina.
   */
  window.cliVentana = async (texto) => {
    const limpio = (window.Bloques ? window.Bloques.comandoParaCli(texto) : String(texto || '').trim());
    if (!limpio.trim()) return false;
    const token = typeof TOKEN !== 'undefined' ? TOKEN : '';
    try {
      const res = await fetch('/api/terminal/ventana', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-v4-token': token },
        body: JSON.stringify({ comando: limpio, projectId: esSistema() ? '' : (proyecto() || '') })
      });
      const datos = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(datos.error || `HTTP ${res.status}`);
      return true;
    } catch (e) {
      alert('No se pudo abrir la ventana de consola: ' + e.message);
      return false;
    }
  };

  // ¿El servidor corre en Windows? Solo entonces se ve el boton «↗ Ventana».
  fetch('/api/health').then((r) => r.json()).then((h) => {
    if (h && h.plataforma === 'win32') document.documentElement.dataset.servidorWin = '1';
  }).catch(() => { /* sin dato: el boton sigue oculto */ });
})();

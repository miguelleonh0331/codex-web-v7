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

  function conectar() {
    ajustar();
    if (window.prepararTerminal) window.prepararTerminal();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const p = proyecto();
    caja.querySelector('.cli-titulo').textContent = `CLI · ${nombreProyecto() || 'sin proyecto'}`;
    ws = new WebSocket(`${proto}://${location.host}/api/terminal?projectId=${encodeURIComponent(p || '')}&cols=${term.cols}&rows=${term.rows}`);
    ws.binaryType = 'arraybuffer';
    fin = false;
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') { term.write(new Uint8Array(ev.data)); return; }
      let o;
      try { o = JSON.parse(ev.data); } catch { return; }
      if (o.t === 'hola' && o.sinPty) term.writeln('\x1b[33m(consola sin pty: solo para pruebas en Windows)\x1b[0m');
      if (o.t === 'fin') {
        fin = true;
        term.writeln(`\r\n\x1b[90m[la consola terminó${o.error ? `: ${o.error}` : o.codigo != null ? ` (código ${o.codigo})` : ''}. Pulsa Enter para abrir otra]\x1b[0m`);
      }
    };
    ws.onclose = () => {
      if (!fin) term.writeln('\r\n\x1b[90m[conexión cerrada. Pulsa Enter para reconectar]\x1b[0m');
      fin = true;
    };
  }

  function nueva() {
    try { ws && ws.close(); } catch { /* ya cerrada */ }
    fin = true;
    term.reset();
    conectar();
    term.focus();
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
        <button type="button" class="cli-nueva" title="Cerrar este shell y abrir otro en la carpeta del proyecto activo">↻ Nueva</button>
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

  boton.onclick = async () => {
    if (!caja) {
      boton.disabled = true;
      try {
        preparando = preparando || preparar();
        await preparando;
      } catch (e) {
        preparando = null;
        boton.disabled = false;
        alert('No se pudo abrir la CLI: ' + e.message);
        return;
      }
      boton.disabled = false;
      mostrar(true);
      conectar();
      return;
    }
    mostrar(!document.body.classList.contains('con-cli'));
  };
})();

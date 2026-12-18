/* Modo editor (solo PC): explorador de archivos del proyecto, editor con
 * pestañas (Monaco, el de VS Code) y consolas interactivas (xterm.js).
 *
 * Los archivos se limitan a la carpeta del proyecto (lo impone el servidor).
 * La consola es libre: arranca en la carpeta del proyecto pero es un shell
 * normal con los permisos del servicio.
 *
 * Las librerias se cargan la primera vez que se abre: la aplicacion normal
 * no paga sus 18 MB.
 */
(function () {
  'use strict';
  const $e = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const proyecto = () => (typeof pisoActual !== 'undefined' ? pisoActual : null);

  let raiz = null;            // { carpeta, nombre }
  let proyectoAbierto = null;
  let monacoListo = null;     // promesa
  let ed = null;              // instancia de Monaco
  const pestanas = new Map(); // ruta -> { modelo, mtime, sucio, aviso, especial }
  let activa = null;
  let seleccion = { ruta: '', dir: true };
  const abiertas = new Set([''] ); // carpetas desplegadas
  const consolas = [];        // { term, fit, ws, caja, boton, fin }
  let consolaActiva = null;

  async function pedir(ruta, opts = {}) {
    const sep = ruta.includes('?') ? '&' : '?';
    const r = await fetch(`/api/editor/${ruta}${sep}projectId=${encodeURIComponent(proyectoAbierto)}`, {
      // Con requireAuth sin la cabecera respondia «token invalido» y el arbol no cargaba.
      ...opts, headers: { 'content-type': 'application/json', 'x-v4-token': (typeof TOKEN !== 'undefined' ? TOKEN : ''), ...(opts.headers || {}) }
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { status: r.status, datos: d });
    return d;
  }

  function cargarScript(src) {
    return new Promise((ok, mal) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = ok;
      s.onerror = () => mal(new Error(`no se pudo cargar ${src}`));
      document.head.appendChild(s);
    });
  }
  function cargarCss(href) {
    if (document.querySelector(`link[href="${href}"]`)) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = href;
    document.head.appendChild(l);
  }

  // xterm va ANTES que el cargador de Monaco: con `define` ya definido se
  // registraria como modulo AMD y no dejaria window.Terminal.
  function cargarLibrerias() {
    if (monacoListo) return monacoListo;
    monacoListo = (async () => {
      cargarCss('/vendor/xterm/xterm.css');
      // La CLI (cli.js) puede haberlo cargado ya: cargarlo otra vez tras
      // Monaco lo registraria como modulo AMD.
      if (!window.Terminal) await cargarScript('/vendor/xterm/xterm.js');
      if (!window.FitAddon) await cargarScript('/vendor/xterm/addon-fit.js');
      await cargarScript('/vendor/monaco/vs/loader.js');
      await new Promise((ok, mal) => {
        window.require.config({ paths: { vs: '/vendor/monaco/vs' } });
        window.require(['vs/editor/editor.main'], () => ok(), mal);
      });
    })();
    monacoListo.catch(() => { monacoListo = null; });
    return monacoListo;
  }

  // ------------------------------------------------------------ armazon

  function construir() {
    if ($e('#editor-modo')) return $e('#editor-modo');
    const caja = document.createElement('div');
    caja.id = 'editor-modo';
    caja.className = 'editor-modo';
    caja.hidden = true;
    caja.innerHTML = `
      <header class="em-barra">
        <b class="em-titulo">🗂 <span class="em-nombre"></span></b>
        <span class="em-carpeta muted"></span>
        <form class="em-buscar"><input type="search" placeholder="Buscar en el proyecto (Enter)" aria-label="Buscar en el proyecto"></form>
        <span class="em-estado muted"></span>
        <label class="em-auto" title="Guarda solo 1,5 s después de dejar de escribir. Si un especialista cambió el archivo, no lo pisa: avisa."><input type="checkbox" class="em-auto-chk"> Autoguardado</label>
        <button type="button" class="em-guardar" disabled title="Guardar el archivo abierto (Ctrl+S)">💾 Guardar</button>
        <button type="button" class="em-volver" title="Volver al chat (las consolas siguen abiertas)">✕ Volver al chat</button>
      </header>
      <div class="em-cuerpo">
        <aside class="em-lateral">
          <div class="em-herr">
            <button type="button" data-h="archivo" title="Nuevo archivo">＋📄</button>
            <button type="button" data-h="carpeta" title="Nueva carpeta">＋📁</button>
            <button type="button" data-h="renombrar" title="Renombrar lo seleccionado">✎</button>
            <button type="button" data-h="borrar" title="Borrar lo seleccionado">🗑</button>
            <button type="button" data-h="refrescar" title="Volver a leer las carpetas">⟳</button>
          </div>
          <div class="em-arbol" role="tree"></div>
          <div class="em-resultados" hidden></div>
        </aside>
        <div class="em-separador-v" title="Arrastra para cambiar el ancho"></div>
        <section class="em-principal">
          <div class="em-pestanas-fila"><button type="button" class="em-vista-btn" title="La web del proyecto, servida a través de la app. «Seleccionar elemento» manda al chat el elemento que señales">🌐 Vista previa</button><div class="em-pestanas" role="tablist"></div></div>
          <div class="em-aviso" hidden></div>
          <div class="em-editor"></div>
          <div class="em-vacio muted">Abre un archivo del árbol de la izquierda. Ctrl+S guarda.</div>
          <div class="em-vista-hueco"></div>
          <div class="em-separador-h" title="Arrastra para cambiar la altura de la consola"></div>
          <div class="em-consola">
            <div class="em-consola-barra">
              <span class="em-consola-tit">Consola</span>
              <div class="em-consola-pestanas"></div>
              <button type="button" class="em-consola-nueva" title="Nueva consola">＋</button>
              <button type="button" class="em-consola-plegar" title="Plegar o desplegar la consola">▾</button>
            </div>
            <div class="em-consolas"></div>
          </div>
        </section>
      </div>`;
    document.body.appendChild(caja);

    $e('.em-volver', caja).onclick = cerrar;
    $e('.em-guardar', caja).onclick = () => guardar();
    const chk = $e('.em-auto-chk', caja);
    chk.checked = autoActivo();
    chk.onchange = () => {
      localStorage.setItem(CLAVE_AUTO, chk.checked ? '1' : '0');
      if (chk.checked) { for (const [r, p] of pestanas) if (p.sucio) programarAutoguardado(r); }
      else { for (const t of temporizadores.values()) clearTimeout(t); temporizadores.clear(); }
    };
    $e('.em-buscar', caja).addEventListener('submit', (e) => { e.preventDefault(); buscar($e('.em-buscar input', caja).value); });
    caja.querySelectorAll('.em-herr button').forEach((b) => { b.onclick = () => herramienta(b.dataset.h); });
    $e('.em-consola-nueva', caja).onclick = () => nuevaConsola();
    $e('.em-consola-plegar', caja).onclick = () => {
      caja.classList.toggle('consola-plegada');
      localStorage.setItem('v4-em-consola-plegada', caja.classList.contains('consola-plegada') ? '1' : '0');
      ajustar();
    };
    if (localStorage.getItem('v4-em-consola-plegada') === '1') caja.classList.add('consola-plegada');
    // Vista previa (fase 6, public/vista-previa.js): ocupa el sitio del editor.
    $e('.em-vista-btn', caja).onclick = () => mostrarVista(true);
    if (window.vistaPrevia) window.vistaPrevia.montar($e('.em-vista-hueco', caja), { consola: consolaConComando });
    arrastre($e('.em-separador-v', caja), 'x', (v) => caja.style.setProperty('--em-lateral', `${v}px`), 'v4-em-lateral', 160, 600);
    arrastre($e('.em-separador-h', caja), 'y', (v) => caja.style.setProperty('--em-consola', `${v}px`), 'v4-em-consola', 90, window.innerHeight - 160);

    window.addEventListener('keydown', (e) => {
      if (caja.hidden) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); guardar(); }
    });
    window.addEventListener('beforeunload', (e) => {
      if ([...pestanas.values()].some((p) => p.sucio)) { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('resize', ajustar);
    return caja;
  }

  /** Separadores arrastrables, con el tamaño recordado. */
  function arrastre(el, eje, poner, clave, min, max) {
    const guardado = Number(localStorage.getItem(clave));
    if (guardado) poner(Math.max(min, Math.min(max, guardado)));
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const caja = $e('#editor-modo');
      const r = caja.getBoundingClientRect();
      const mover = (ev) => {
        const v = eje === 'x' ? ev.clientX - r.left : r.bottom - ev.clientY;
        const lim = Math.max(min, Math.min(eje === 'y' ? window.innerHeight - 160 : max, v));
        poner(lim);
        localStorage.setItem(clave, String(Math.round(lim)));
        ajustar();
      };
      const soltar = () => { el.removeEventListener('pointermove', mover); el.removeEventListener('pointerup', soltar); };
      el.addEventListener('pointermove', mover);
      el.addEventListener('pointerup', soltar);
    });
  }

  function estado(txt, malo = false) {
    const s = $e('#editor-modo .em-estado');
    if (!s) return;
    s.textContent = txt;
    s.classList.toggle('mal', malo);
    clearTimeout(estado.t);
    if (txt) estado.t = setTimeout(() => { s.textContent = ''; }, malo ? 8000 : 3500);
  }

  // ------------------------------------------------------------ abrir y cerrar

  async function abrir() {
    const caja = construir();
    const pid = proyecto();
    if (!pid) { alert('Elige primero un proyecto.'); return; }
    caja.hidden = false;
    document.body.classList.add('con-editor');
    if (proyectoAbierto !== pid) {
      // Otro proyecto: otro arbol. Las consolas y pestañas del anterior se cierran.
      if ([...pestanas.values()].some((p) => p.sucio) && !confirm('Hay archivos sin guardar del otro proyecto. ¿Descartarlos?')) {
        caja.hidden = true; document.body.classList.remove('con-editor'); return;
      }
      for (const r of [...pestanas.keys()]) cerrarPestana(r, true);
      while (consolas.length) cerrarConsola(consolas[0]);
      proyectoAbierto = pid;
      abiertas.clear(); abiertas.add('');
      seleccion = { ruta: '', dir: true };
      try {
        raiz = await pedir('raiz');
      } catch (e) {
        $e('.em-arbol', caja).innerHTML = `<p class="em-error">${esc(e.message)}</p>`;
        return;
      }
      $e('.em-nombre', caja).textContent = raiz.nombre;
      $e('.em-carpeta', caja).textContent = raiz.carpeta;
      await pintarArbol();
    }
    estado('cargando el editor…');
    try {
      await cargarLibrerias();
      estado('');
    } catch (e) {
      estado(`No se pudo cargar el editor: ${e.message}`, true);
      return;
    }
    crearEditor();
    if (!consolas.length) nuevaConsola();
    if (caja.classList.contains('con-vista')) mostrarVista(true);
    ajustar();
  }

  function cerrar() {
    const caja = $e('#editor-modo');
    if (caja) caja.hidden = true;
    document.body.classList.remove('con-editor');
    if (window.vistaPrevia) window.vistaPrevia.ocultar();
  }

  /** La pestaña «Vista previa» en lugar del archivo abierto. */
  function mostrarVista(si) {
    const caja = $e('#editor-modo');
    if (!caja || !window.vistaPrevia) return;
    caja.classList.toggle('con-vista', !!si);
    $e('.em-vista-btn', caja).classList.toggle('activa', !!si);
    if (si) {
      window.vistaPrevia.mostrar(proyectoAbierto);
      document.querySelectorAll('#editor-modo .em-pest.activa').forEach((x) => x.classList.remove('activa'));
    } else window.vistaPrevia.ocultar();
    ajustar();
  }

  /** «Arrancar» de la vista previa: una consola nueva que ejecuta el comando del proyecto. */
  function consolaConComando(cmd) {
    const c = nuevaConsola();
    if (!c || !c.ws) return false;
    const caja = $e('#editor-modo');
    if (caja.classList.contains('consola-plegada')) { caja.classList.remove('consola-plegada'); localStorage.setItem('v4-em-consola-plegada', '0'); }
    const enviar = () => { try { c.ws.send(JSON.stringify({ t: 'd', d: `${cmd}\r` })); } catch { /* cerrada */ } };
    if (c.ws.readyState === 1) enviar(); else c.ws.addEventListener('open', () => setTimeout(enviar, 300), { once: true });
    ajustar();
    return true;
  }

  function ajustar() {
    if (ed) ed.layout();
    for (const c of consolas) if (c.caja.classList.contains('activa')) try { c.fit.fit(); } catch { /* oculta */ }
  }

  // ------------------------------------------------------------ arbol

  async function pintarArbol() {
    const arbol = $e('#editor-modo .em-arbol');
    arbol.innerHTML = '';
    const nodo = await carpetaHtml('', 0);
    arbol.appendChild(nodo);
  }

  async function carpetaHtml(ruta, nivel) {
    const ul = document.createElement('div');
    ul.className = 'em-lista';
    let d;
    try { d = await pedir(`listar?ruta=${encodeURIComponent(ruta)}`); } catch (e) {
      ul.innerHTML = `<p class="em-error" style="padding-left:${nivel * 12 + 8}px">${esc(e.message)}</p>`;
      return ul;
    }
    for (const en of d.entradas) {
      const fila = document.createElement('div');
      fila.className = `em-nodo${en.dir ? ' dir' : ''}${seleccion.ruta === en.ruta ? ' sel' : ''}${activa === en.ruta ? ' activo' : ''}`;
      fila.dataset.ruta = en.ruta;
      fila.style.paddingLeft = `${nivel * 12 + 6}px`;
      fila.title = en.ruta + (en.enlace ? ' (enlace)' : '');
      fila.innerHTML = `<span class="em-flecha">${en.dir ? (abiertas.has(en.ruta) ? '▾' : '▸') : ''}</span><span class="em-ico">${en.dir ? '📁' : icono(en.nombre)}</span><span class="em-n">${esc(en.nombre)}</span>`;
      ul.appendChild(fila);
      let hijos = null;
      if (en.dir && abiertas.has(en.ruta)) { hijos = await carpetaHtml(en.ruta, nivel + 1); ul.appendChild(hijos); }
      fila.onclick = async () => {
        seleccionar(en.ruta, en.dir);
        if (!en.dir) return abrirArchivo(en.ruta);
        if (abiertas.has(en.ruta)) {
          abiertas.delete(en.ruta);
          if (hijos) hijos.remove();
          hijos = null;
        } else {
          abiertas.add(en.ruta);
          hijos = await carpetaHtml(en.ruta, nivel + 1);
          fila.after(hijos);
        }
        $e('.em-flecha', fila).textContent = abiertas.has(en.ruta) ? '▾' : '▸';
      };
    }
    if (d.recortado) ul.insertAdjacentHTML('beforeend', `<p class="muted" style="padding-left:${nivel * 12 + 8}px">… más archivos no mostrados</p>`);
    if (!d.entradas.length) ul.insertAdjacentHTML('beforeend', `<p class="muted em-vacia" style="padding-left:${nivel * 12 + 24}px">(vacía)</p>`);
    return ul;
  }

  function icono(nombre) {
    const ext = nombre.split('.').pop().toLowerCase();
    if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx'].includes(ext)) return '🟨';
    if (['json', 'yml', 'yaml', 'toml', 'ini', 'env'].includes(ext)) return '⚙';
    if (['md', 'txt', 'log'].includes(ext)) return '📝';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico'].includes(ext)) return '🖼';
    if (['html', 'css', 'scss'].includes(ext)) return '🌐';
    if (['sh', 'py', 'php', 'rb', 'go', 'rs', 'java', 'sql'].includes(ext)) return '📜';
    return '📄';
  }

  function seleccionar(ruta, dir) {
    seleccion = { ruta, dir };
    document.querySelectorAll('#editor-modo .em-nodo.sel').forEach((n) => n.classList.remove('sel'));
    const n = document.querySelector(`#editor-modo .em-nodo[data-ruta="${CSS.escape(ruta)}"]`);
    if (n) n.classList.add('sel');
  }

  const carpetaDeSeleccion = () => (seleccion.dir ? seleccion.ruta : seleccion.ruta.split('/').slice(0, -1).join('/'));
  const unir = (a, b) => (a ? `${a}/${b}` : b);

  async function herramienta(h) {
    try {
      if (h === 'refrescar') { await pintarArbol(); return; }
      if (h === 'archivo' || h === 'carpeta') {
        const base = carpetaDeSeleccion();
        const nombre = prompt(`${h === 'archivo' ? 'Nuevo archivo' : 'Nueva carpeta'} en /${base}`, '');
        if (!nombre) return;
        const ruta = unir(base, nombre.trim());
        await pedir('crear', { method: 'POST', body: JSON.stringify({ ruta, carpeta: h === 'carpeta' }) });
        if (base) abiertas.add(base);
        await pintarArbol();
        if (h === 'archivo') abrirArchivo(ruta);
        return;
      }
      if (!seleccion.ruta) { estado('Selecciona antes un archivo o carpeta del árbol.', true); return; }
      if (h === 'renombrar') {
        const nuevo = prompt('Nuevo nombre o ruta (relativa al proyecto):', seleccion.ruta);
        if (!nuevo || nuevo === seleccion.ruta) return;
        const d = await pedir('renombrar', { method: 'POST', body: JSON.stringify({ de: seleccion.ruta, a: nuevo.trim() }) });
        const p = pestanas.get(seleccion.ruta);
        if (p) cerrarPestana(seleccion.ruta, true);
        seleccion = { ruta: d.ruta, dir: seleccion.dir };
        await pintarArbol();
        if (p && !seleccion.dir) abrirArchivo(d.ruta);
        return;
      }
      if (h === 'borrar') {
        if (!confirm(`¿Borrar ${seleccion.dir ? 'la carpeta' : 'el archivo'} «${seleccion.ruta}»${seleccion.dir ? ' con todo lo que contiene' : ''}? No se puede deshacer.`)) return;
        await pedir('borrar', { method: 'POST', body: JSON.stringify({ ruta: seleccion.ruta }) });
        for (const r of [...pestanas.keys()]) if (r === seleccion.ruta || r.startsWith(`${seleccion.ruta}/`)) cerrarPestana(r, true);
        seleccion = { ruta: '', dir: true };
        await pintarArbol();
      }
    } catch (e) {
      estado(e.message, true);
    }
  }

  async function buscar(q) {
    const caja = $e('#editor-modo');
    const res = $e('.em-resultados', caja);
    const arbol = $e('.em-arbol', caja);
    if (!q || q.trim().length < 2) { res.hidden = true; arbol.hidden = false; return; }
    res.hidden = false; arbol.hidden = true;
    res.innerHTML = '<p class="muted">buscando…</p>';
    try {
      const d = await pedir(`buscar?q=${encodeURIComponent(q.trim())}`);
      res.innerHTML = `<button type="button" class="em-volver-arbol">← Volver al árbol</button>
        <p class="muted">${d.resultados.length} coincidencias${d.recortado ? ' (hay más: afina la búsqueda)' : ''}</p>`
        + d.resultados.map((r, i) => `<div class="em-res" data-i="${i}"><b>${esc(r.ruta)}:${r.linea}</b><code>${esc(r.texto)}</code></div>`).join('');
      $e('.em-volver-arbol', res).onclick = () => { res.hidden = true; arbol.hidden = false; };
      res.querySelectorAll('.em-res').forEach((el) => {
        el.onclick = () => { const r = d.resultados[Number(el.dataset.i)]; abrirArchivo(r.ruta, r.linea); };
      });
    } catch (e) {
      res.innerHTML = `<p class="em-error">${esc(e.message)}</p>`;
    }
  }

  // ------------------------------------------------------------ tema
  // El editor, la revisión (revision.js) y las consolas siguen el tema de la
  // app (html[data-tema]: oscuro | claro | matrix) y cambian al momento.

  let temaMatrix = false;
  const temaApp = () => document.documentElement.dataset.tema || 'oscuro';

  function temaMonaco() {
    const t = temaApp();
    if (t === 'claro') return 'vs';
    if (t === 'matrix' && window.monaco) {
      if (!temaMatrix) {
        window.monaco.editor.defineTheme('codex-matrix', {
          base: 'vs-dark', inherit: true,
          rules: [
            { token: '', foreground: '8cffb9' }, { token: 'comment', foreground: '3f8f63' },
            { token: 'string', foreground: '7bff9e' }, { token: 'keyword', foreground: '2bd4a0' },
            { token: 'number', foreground: 'c6ffdc' }
          ],
          colors: {
            'editor.background': '#000500', 'editor.foreground': '#8cffb9',
            'editorLineNumber.foreground': '#3f8f63', 'editorLineNumber.activeForeground': '#8cffb9',
            'editor.selectionBackground': '#0d3a1c', 'editor.lineHighlightBackground': '#031007',
            'editorCursor.foreground': '#2bd4a0', 'minimap.background': '#000500'
          }
        });
        temaMatrix = true;
      }
      return 'codex-matrix';
    }
    if (t !== 'oscuro' && window.monaco && window.CODEX_TEMAS) {
      // Temas sin tabla propia: Monaco toma los colores de las variables del tema.
      const css = getComputedStyle(document.documentElement);
      const g = (n) => css.getPropertyValue(n).trim();
      const nombre = 'codex-' + t;
      window.monaco.editor.defineTheme(nombre, {
        base: window.CODEX_TEMAS.porId(t).claro ? 'vs' : 'vs-dark', inherit: true, rules: [],
        colors: {
          'editor.background': g('--bg'), 'editor.foreground': g('--fg'),
          'editorLineNumber.foreground': g('--muted'), 'editorLineNumber.activeForeground': g('--fg'),
          'editor.selectionBackground': g('--line'), 'editor.lineHighlightBackground': g('--bg2'),
          'editorCursor.foreground': g('--accent'), 'minimap.background': g('--bg')
        }
      });
      return nombre;
    }
    return 'vs-dark';
  }

  function temaConsola() {
    const t = temaApp();
    if (t === 'claro') return { background: '#ffffff', foreground: '#1a1f29', cursor: '#1f6feb', cursorAccent: '#ffffff', selectionBackground: '#cfe0ff' };
    if (t === 'matrix') return { background: '#000500', foreground: '#8cffb9', cursor: '#2bd4a0', cursorAccent: '#000500', selectionBackground: '#0d3a1c' };
    if (t !== 'oscuro' && window.CODEX_TEMAS) return window.CODEX_TEMAS.consolaDesdeCss(getComputedStyle(document.documentElement));
    return { background: '#0d1117', foreground: '#e6e9ef', cursor: '#5b9dff', cursorAccent: '#0d1117', selectionBackground: '#264f78' };
  }

  function aplicarTemaEditor() {
    if (window.monaco) window.monaco.editor.setTheme(temaMonaco());   // también la revisión: el tema de Monaco es uno solo
    for (const c of consolas) c.term.options.theme = temaConsola();
  }
  new MutationObserver(aplicarTemaEditor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-tema'] });
  window.temaMonaco = temaMonaco;

  // ------------------------------------------------------------ editor

  function crearEditor() {
    if (ed) return;
    ed = window.monaco.editor.create($e('#editor-modo .em-editor'), {
      theme: temaMonaco(),
      automaticLayout: false,
      fontSize: 13,
      minimap: { enabled: true },
      scrollBeyondLastLine: false,
      renderWhitespace: 'selection',
      tabSize: 2
    });
    ed.addCommand(window.monaco.KeyMod.CtrlCmd | window.monaco.KeyCode.KeyS, () => guardar());
    ed.setModel(null);
    pintarPestanas();
  }

  async function abrirArchivo(ruta, linea) {
    if (!ed) return;
    if (!pestanas.has(ruta)) {
      let d;
      try { d = await pedir(`leer?ruta=${encodeURIComponent(ruta)}`); } catch (e) { estado(e.message, true); return; }
      if (d.binario || d.grande) {
        pestanas.set(ruta, { especial: d.binario ? 'Archivo binario: no se edita aquí.' : `Archivo de ${(d.tam / 1048576).toFixed(1)} MB: demasiado grande para el editor (máx. 5 MB). Usa la consola.`, mtime: d.mtime });
      } else {
        const uri = window.monaco.Uri.parse(`file:///${ruta.split('/').map(encodeURIComponent).join('/')}`);
        const viejo = window.monaco.editor.getModel(uri);
        if (viejo) viejo.dispose();
        const modelo = window.monaco.editor.createModel(d.contenido, undefined, uri);
        const p = { modelo, mtime: d.mtime, sucio: false, base: modelo.getAlternativeVersionId(), aviso: null };
        modelo.onDidChangeContent(() => {
          const sucio = modelo.getAlternativeVersionId() !== p.base;
          if (sucio !== p.sucio) { p.sucio = sucio; pintarPestanas(); }
          if (sucio && !p.recargando) programarAutoguardado(ruta);
        });
        pestanas.set(ruta, p);
      }
    }
    activar(ruta);
    if (linea && pestanas.get(ruta).modelo) {
      ed.revealLineInCenter(linea);
      ed.setPosition({ lineNumber: linea, column: 1 });
      ed.focus();
    }
  }

  function activar(ruta) {
    activa = ruta;
    if ($e('#editor-modo.con-vista')) mostrarVista(false);
    const p = pestanas.get(ruta);
    const caja = $e('#editor-modo');
    const vacio = $e('.em-vacio', caja);
    if (!p) {
      ed.setModel(null);
      vacio.hidden = false;
      vacio.textContent = 'Abre un archivo del árbol de la izquierda. Ctrl+S guarda.';
    } else if (p.especial) {
      ed.setModel(null);
      vacio.hidden = false;
      vacio.textContent = p.especial;
    } else {
      vacio.hidden = true;
      ed.setModel(p.modelo);
      ed.focus();
    }
    document.querySelectorAll('#editor-modo .em-nodo.activo').forEach((n) => n.classList.remove('activo'));
    const n = ruta && document.querySelector(`#editor-modo .em-nodo[data-ruta="${CSS.escape(ruta)}"]`);
    if (n) n.classList.add('activo');
    pintarAviso();
    pintarPestanas();
    ajustar();
  }

  function pintarPestanas() {
    const barra = $e('#editor-modo .em-pestanas');
    if (!barra) return;
    pintarBotonGuardar();
    barra.innerHTML = [...pestanas.entries()].map(([ruta, p]) => `<div class="em-pest${ruta === activa && !$e('#editor-modo.con-vista') ? ' activa' : ''}${p.aviso ? ' avisa' : ''}" data-ruta="${esc(ruta)}" title="${esc(ruta)}" role="tab">
      <span>${esc(ruta.split('/').pop())}</span>${p.sucio ? '<i class="em-sucio" title="Sin guardar">●</i>' : ''}<button type="button" class="em-x" aria-label="Cerrar">×</button></div>`).join('');
    barra.querySelectorAll('.em-pest').forEach((el) => {
      el.onclick = (e) => {
        if (e.target.classList.contains('em-x')) { cerrarPestana(el.dataset.ruta); return; }
        activar(el.dataset.ruta);
      };
      el.onauxclick = (e) => { if (e.button === 1) cerrarPestana(el.dataset.ruta); };
    });
  }

  function cerrarPestana(ruta, sinPreguntar = false) {
    const p = pestanas.get(ruta);
    if (!p) return;
    if (!sinPreguntar && p.sucio && !confirm(`«${ruta}» tiene cambios sin guardar. ¿Cerrar y descartarlos?`)) return;
    if (p.modelo) p.modelo.dispose();
    pestanas.delete(ruta);
    if (activa === ruta) activar([...pestanas.keys()].pop() || null);
    else pintarPestanas();
  }

  /**
   * Guarda una pestaña (por defecto la activa). `auto` = autoguardado: si el
   * archivo cambio en el disco no pregunta nada, solo deja el aviso, para no
   * pisar lo que haya hecho un especialista.
   */
  async function guardar({ forzar = false, ruta = activa, auto = false } = {}) {
    const p = ruta && pestanas.get(ruta);
    if (!p || !p.modelo || p.guardando) return;
    if (auto && (!p.sucio || p.aviso)) return;
    // Lo que se escribe mientras viaja la peticion sigue contando como cambio.
    const version = p.modelo.getAlternativeVersionId();
    p.guardando = true;
    pintarBotonGuardar();
    try {
      const d = await pedir('guardar', { method: 'POST', body: JSON.stringify({ ruta, contenido: p.modelo.getValue(), mtime: p.mtime, forzar }) });
      p.mtime = d.mtime;
      p.base = version;
      p.sucio = p.modelo.getAlternativeVersionId() !== version;
      p.aviso = null;
      pintarAviso();
      pintarPestanas();
      estado(`${auto ? 'autoguardado' : 'guardado'} ${ruta.split('/').pop()}`);
    } catch (e) {
      if (e.status === 409) {
        if (!auto && confirm(`«${ruta}» cambió en el disco desde que lo abriste (quizá lo tocó un especialista).\n\nAceptar: sobrescribir con tu versión.\nCancelar: no guardar (puedes recargar la del disco desde el aviso).`)) {
          p.guardando = false;
          return guardar({ forzar: true, ruta });
        }
        p.aviso = 'disco';
        pintarAviso();
        pintarPestanas();
        if (auto) estado('No se autoguardó: el archivo cambió en el disco. Elige en el aviso.', true);
        return;
      }
      estado(`No se guardó: ${e.message}`, true);
    } finally {
      p.guardando = false;
      pintarBotonGuardar();
    }
  }

  // ------------------------------------------------------------ boton y autoguardado

  const CLAVE_AUTO = 'v4-em-autoguardado';
  const autoActivo = () => localStorage.getItem(CLAVE_AUTO) !== '0';   // activo por defecto
  const temporizadores = new Map();

  /** 1,5 s despues de la ultima tecla, si el autoguardado esta activo. */
  function programarAutoguardado(ruta) {
    if (!autoActivo()) return;
    clearTimeout(temporizadores.get(ruta));
    temporizadores.set(ruta, setTimeout(() => {
      temporizadores.delete(ruta);
      if (autoActivo()) guardar({ ruta, auto: true });   // puede haberse apagado mientras esperaba
    }, 1500));
  }

  function pintarBotonGuardar() {
    const b = $e('#editor-modo .em-guardar');
    if (!b) return;
    const p = activa && pestanas.get(activa);
    const hay = !!(p && p.modelo && p.sucio);
    b.disabled = !hay || !!(p && p.guardando);
    b.textContent = p && p.guardando ? 'Guardando…' : '💾 Guardar';
    b.classList.toggle('pendiente', hay);
  }


  async function recargarDelDisco(ruta) {
    const p = pestanas.get(ruta);
    if (!p || !p.modelo) return;
    try {
      const d = await pedir(`leer?ruta=${encodeURIComponent(ruta)}`);
      if (d.contenido == null) { estado('Ya no se puede abrir como texto.', true); return; }
      clearTimeout(temporizadores.get(ruta));
      temporizadores.delete(ruta);
      p.recargando = true;              // el contenido del disco no se autoguarda
      try { p.modelo.setValue(d.contenido); } finally { p.recargando = false; }
      p.mtime = d.mtime;
      p.base = p.modelo.getAlternativeVersionId();
      p.sucio = false;
      p.aviso = null;
      pintarAviso();
      pintarPestanas();
    } catch (e) { estado(e.message, true); }
  }

  function pintarAviso() {
    const av = $e('#editor-modo .em-aviso');
    const p = activa && pestanas.get(activa);
    if (!av) return;
    if (!p || !p.aviso) { av.hidden = true; ajustar(); return; }
    av.hidden = false;
    av.innerHTML = p.aviso === 'borrado'
      ? 'Este archivo ya no existe en el disco. Guarda (Ctrl+S) para volver a crearlo.'
      : '⚠ El archivo cambió en el disco (quizá un especialista) y aquí tienes cambios sin guardar. <button type="button" class="em-recargar">Cargar la versión del disco</button> <button type="button" class="em-sobrescribir">Guardar la mía encima</button>';
    const rec = $e('.em-recargar', av);
    if (rec) rec.onclick = () => recargarDelDisco(activa);
    const sob = $e('.em-sobrescribir', av);
    if (sob) sob.onclick = () => guardar({ forzar: true });
    ajustar();
  }

  /** Si un especialista cambia el archivo abierto: sin cambios propios se
   *  recarga solo; con cambios, se avisa y decide el usuario. */
  async function vigilar() {
    const caja = $e('#editor-modo');
    if (!caja || caja.hidden || !activa) return;
    const ruta = activa;
    const p = pestanas.get(ruta);
    if (!p || !p.modelo || p.guardando) return;   // guardando: el mtime nuevo es nuestro
    let d;
    try { d = await pedir(`leer?ruta=${encodeURIComponent(ruta)}&stat=1`); } catch (e) {
      if (e.status === 404 && p.aviso !== 'borrado') { p.aviso = 'borrado'; pintarAviso(); pintarPestanas(); }
      return;
    }
    if (Math.abs(d.mtime - p.mtime) <= 1) return;
    if (!p.sucio) {
      await recargarDelDisco(ruta);
      estado(`«${ruta.split('/').pop()}» se actualizó desde el disco`);
    } else if (p.aviso !== 'disco') {
      p.aviso = 'disco';
      pintarAviso();
      pintarPestanas();
    }
  }
  setInterval(vigilar, 4000);

  // ------------------------------------------------------------ consolas

  function nuevaConsola() {
    if (!window.Terminal) return;
    const caja = $e('#editor-modo');
    const cont = document.createElement('div');
    cont.className = 'em-term';
    $e('.em-consolas', caja).appendChild(cont);
    const term = new window.Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'Consolas, "Cascadia Mono", Menlo, monospace',
      scrollback: 5000,
      theme: temaConsola()
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(cont);
    const c = { term, fit, caja: cont, ws: null, fin: false, n: (consolas.reduce((m, x) => Math.max(m, x.n), 0) + 1) };
    consolas.push(c);
    const boton = document.createElement('button');
    boton.type = 'button';
    boton.className = 'em-cpest';
    boton.innerHTML = `<span>bash ${c.n}</span><i class="em-x" title="Cerrar esta consola">×</i>`;
    boton.onclick = (e) => {
      if (e.target.classList.contains('em-x')) { cerrarConsola(c); return; }
      activarConsola(c);
    };
    c.boton = boton;
    $e('.em-consola-pestanas', caja).appendChild(boton);
    activarConsola(c);
    conectar(c);
    return c;
  }

  function conectar(c) {
    try { c.fit.fit(); } catch { /* aun sin tamaño */ }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    if (window.prepararTerminal) window.prepararTerminal();
    const ws = new WebSocket(`${proto}://${location.host}/api/terminal?projectId=${encodeURIComponent(proyectoAbierto)}&cols=${c.term.cols}&rows=${c.term.rows}`);
    ws.binaryType = 'arraybuffer';
    c.ws = ws;
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') { c.term.write(new Uint8Array(ev.data)); return; }
      let o;
      try { o = JSON.parse(ev.data); } catch { return; }
      if (o.t === 'hola' && o.sinPty) c.term.writeln('\x1b[33m(consola sin pty: solo para pruebas en Windows)\x1b[0m');
      if (o.t === 'fin') {
        c.fin = true;
        c.term.writeln(`\r\n\x1b[90m[la consola terminó${o.error ? `: ${o.error}` : o.codigo != null ? ` (código ${o.codigo})` : ''}. Pulsa Enter para abrir otra]\x1b[0m`);
      }
    };
    ws.onclose = () => {
      if (!c.fin) c.term.writeln('\r\n\x1b[90m[conexión cerrada. Pulsa Enter para reconectar]\x1b[0m');
      c.fin = true;
    };
    if (!c.datos) {
      c.datos = c.term.onData((d) => {
        if (c.fin) { if (d === '\r') { c.fin = false; c.term.reset(); conectar(c); } return; }
        if (c.ws && c.ws.readyState === 1) c.ws.send(JSON.stringify({ t: 'd', d }));
      });
      c.term.onResize(({ cols, rows }) => {
        if (c.ws && c.ws.readyState === 1) c.ws.send(JSON.stringify({ t: 'r', cols, rows }));
      });
      new ResizeObserver(() => { if (c.caja.classList.contains('activa')) try { c.fit.fit(); } catch { /* oculta */ } }).observe(c.caja);
    }
  }

  function activarConsola(c) {
    consolaActiva = c;
    for (const x of consolas) {
      x.caja.classList.toggle('activa', x === c);
      x.boton.classList.toggle('activa', x === c);
    }
    requestAnimationFrame(() => { try { c.fit.fit(); } catch { /* oculta */ } c.term.focus(); });
  }

  function cerrarConsola(c) {
    try { c.ws && c.ws.close(); } catch { /* ya cerrada */ }
    c.term.dispose();
    c.caja.remove();
    c.boton.remove();
    consolas.splice(consolas.indexOf(c), 1);
    if (consolaActiva === c && consolas.length) activarConsola(consolas[consolas.length - 1]);
  }

  window.abrirEditor = abrir;
  // La revision de un turno (revision.js) usa el mismo Monaco: cargarlo dos
  // veces, o antes que xterm, romperia las consolas del editor.
  window.cargarLibreriasEditor = cargarLibrerias;
  const boton = document.getElementById('editor-open');
  if (boton) boton.onclick = abrir;
})();

/* Vista previa y modo diseño en el modo editor (fase 6 de
 * docs/PLAN_PRODUCTIVIDAD.md). La web del proyecto se ve en un iframe aislado
 * (el servidor manda «Content-Security-Policy: sandbox …» sin allow-same-origin
 * en todo lo que sirve bajo /vista/; no se usa el atributo sandbox del iframe
 * porque algunos navegadores integrados bloquean esos marcos): corre en un
 * origen opaco y solo habla con nosotros por
 * postMessage, con el script que src/vista.js le inyecta (vista-diseno.js).
 *
 * «Seleccionar elemento»: haces clic en algo de la pagina y su HTML, sus
 * estilos y su selector van como adjunto al chat, con tu peticion.
 */
(function () {
  'use strict';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let caja = null;          // .em-vista
  let proyecto = null;
  let conf = null;          // { puerto, comando, prefijo, vivo, marca }
  let ruta = '/';
  let marcaVista = null;    // la marca con la que se cargo la pagina
  let sondeo = null;
  let visible = false;
  let consolaConComando = null;
  let eligiendo = false;
  let seleccion = null;

  async function api(url, opts = {}) {
    const r = await fetch(url, { ...opts, headers: { 'content-type': 'application/json', 'x-v4-token': (typeof TOKEN !== 'undefined' ? TOKEN : ''), ...(opts.headers || {}) } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }

  function construir(contenedor) {
    caja = document.createElement('div');
    caja.className = 'em-vista';
    caja.hidden = true;
    caja.innerHTML = `
      <div class="vp-barra">
        <button type="button" class="vp-recargar" title="Recargar la vista previa">⟳</button>
        <form class="vp-dir"><input class="vp-ruta" value="/" aria-label="Ruta de la página" title="Ruta dentro de la web del proyecto (Enter para ir)"></form>
        <button type="button" class="vp-elegir" title="Haz clic en un elemento de la página: su HTML, estilos y selector van al chat con tu petición">🎯 Seleccionar elemento</button>
        <span class="vp-estado muted"></span>
        <button type="button" class="vp-arrancar" title="Abre una consola nueva y ejecuta el comando declarado del proyecto" hidden>▶ Arrancar</button>
        <button type="button" class="vp-ajustes" title="Puerto y comando de la vista previa">⚙</button>
        <a class="vp-fuera" target="_blank" rel="noopener" title="Abrir en una pestaña aparte">↗</a>
      </div>
      <form class="vp-config" hidden>
        <label>Puerto local <input class="vp-puerto" placeholder="5173" size="14" title="El de su servidor de desarrollo, en esta máquina (localhost)"></label>
        <label>Comando para arrancarlo <input class="vp-comando" placeholder="npm run dev" size="28"></label>
        <button type="submit">Guardar</button>
        <span class="muted">Solo puertos de esta máquina. Se ve a través de la app; nada se abre fuera.</span>
      </form>
      <div class="vp-sel" hidden></div>
      <div class="vp-vacio muted" hidden></div>
      <iframe class="vp-marco" referrerpolicy="unsafe-url" title="Vista previa de la web del proyecto"></iframe>`;
    contenedor.appendChild(caja);
    q('.vp-recargar').onclick = () => cargar(true);
    q('.vp-dir').onsubmit = (e) => { e.preventDefault(); ruta = normalizar(q('.vp-ruta').value); cargar(true); };
    q('.vp-elegir').onclick = () => elegir(!eligiendo);
    q('.vp-ajustes').onclick = () => { q('.vp-config').hidden = !q('.vp-config').hidden; };
    q('.vp-config').onsubmit = (e) => { e.preventDefault(); guardarConfig(); };
    q('.vp-arrancar').onclick = arrancar;
    window.addEventListener('message', recibir);
  }

  const q = (s) => caja.querySelector(s);
  const normalizar = (r) => { const s = String(r || '/').trim(); return s.startsWith('/') ? s : `/${s}`; };
  const marco = () => q('.vp-marco');

  async function leer() {
    conf = await api(`/api/vista?projectId=${encodeURIComponent(proyecto)}`);
    return conf;
  }

  function pintarEstado() {
    const e = q('.vp-estado');
    if (!conf.puerto) { e.textContent = 'sin puerto declarado'; q('.vp-arrancar').hidden = true; return; }
    e.innerHTML = conf.vivo ? `<span class="vp-vivo">●</span> localhost:${conf.puerto}` : `<span class="vp-parado">○</span> localhost:${conf.puerto} parado`;
    q('.vp-arrancar').hidden = conf.vivo || !conf.comando;
    q('.vp-fuera').href = conf.prefijo.slice(0, -1) + ruta;
  }

  /** Carga (o recarga) la pagina en el iframe. */
  async function cargar(forzar = false) {
    try { await leer(); } catch (e) { mostrarVacio(`No se pudo leer la configuración: ${e.message}`); return; }
    q('.vp-puerto').value = conf.puerto || '';
    q('.vp-comando').value = conf.comando || '';
    pintarEstado();
    if (!conf.puerto) {
      q('.vp-config').hidden = false;
      mostrarVacio('Declara el puerto local de la web del proyecto (el de su servidor de desarrollo, por ejemplo 5173) y, si quieres, el comando que lo arranca.');
      return;
    }
    mostrarVacio(null);
    const url = conf.prefijo.slice(0, -1) + ruta;
    marcaVista = conf.marca;
    if (forzar || marco().dataset.url !== url) {
      marco().dataset.url = url;
      marco().src = url;
    }
    if (eligiendo) elegir(false);
  }

  function mostrarVacio(texto) {
    q('.vp-vacio').hidden = !texto;
    q('.vp-vacio').textContent = texto || '';
    marco().hidden = !!texto;
  }

  async function guardarConfig() {
    try {
      conf = await api('/api/vista', { method: 'POST', body: JSON.stringify({ projectId: proyecto, puerto: q('.vp-puerto').value, comando: q('.vp-comando').value }) });
      q('.vp-config').hidden = !!conf.puerto;
      cargar(true);
    } catch (e) { alert(`No se guardó: ${e.message}`); }
  }

  function arrancar() {
    if (!conf || !conf.comando) { q('.vp-config').hidden = false; return; }
    if (!consolaConComando || !consolaConComando(conf.comando)) { alert('No se pudo abrir la consola del editor.'); return; }
    q('.vp-estado').textContent = `arrancando «${conf.comando}»…`;
  }

  /** Cada 4 s: si el servidor arranco o un turno termino con cambios, recarga. */
  async function vigilar() {
    if (!visible || !proyecto || !conf || !conf.puerto) return;
    const antes = conf;
    try { await leer(); } catch { return; }
    pintarEstado();
    if ((conf.vivo && !antes.vivo) || (conf.vivo && marcaVista && conf.marca !== marcaVista)) {
      marcaVista = conf.marca;
      marco().src = conf.prefijo.slice(0, -1) + ruta;
      const e = q('.vp-estado');
      e.insertAdjacentHTML('beforeend', ' <span class="vp-recargado">· recargada</span>');
    }
  }

  // ------------------------------------------------------------ modo diseño

  function elegir(si) {
    eligiendo = !!si;
    q('.vp-elegir').classList.toggle('activo', eligiendo);
    q('.vp-elegir').textContent = eligiendo ? '✕ Cancelar selección' : '🎯 Seleccionar elemento';
    try { marco().contentWindow.postMessage({ v4: 'diseno', activo: eligiendo }, '*'); } catch { /* sin pagina */ }
  }

  function recibir(e) {
    if (!caja || e.source !== marco().contentWindow || !e.data || typeof e.data !== 'object') return;
    const d = e.data;
    if (d.v4 === 'lista') {
      ruta = normalizar(d.ruta);
      q('.vp-ruta').value = ruta;
      if (conf) q('.vp-fuera').href = conf.prefijo.slice(0, -1) + ruta;
      if (eligiendo) elegir(true);       // la pagina nueva no sabe que estabamos eligiendo
    } else if (d.v4 === 'diseno-fin') {
      elegir(false);
    } else if (d.v4 === 'seleccion' && d.datos) {
      eligiendo = false;
      elegir(false);
      mostrarSeleccion(d.datos);
    }
  }

  const destino = () => (typeof window.destinoChat === 'function' ? window.destinoChat() : null);

  function mostrarSeleccion(datos) {
    seleccion = datos;
    const panel = q('.vp-sel');
    const quien = destino();
    panel.hidden = false;
    panel.innerHTML = `
      <div class="vp-sel-cab"><b>🎯 ${esc(datos.nombre)}</b> <code>${esc(datos.selector)}</code> <span class="muted">${esc(datos.ruta)}</span>
        <button type="button" class="vp-sel-x" title="Descartar">×</button></div>
      ${datos.texto ? `<div class="vp-sel-texto muted">«${esc(datos.texto.slice(0, 120))}»</div>` : ''}
      <textarea class="vp-peticion" rows="2" placeholder="¿Qué cambio quieres? Ej.: hazlo más grande y que destaque"></textarea>
      <div class="vp-sel-botones">
        <button type="button" class="vp-enviar">Enviar a ${esc(quien ? quien.name : 'Jefe Maestro')}</button>
        <button type="button" class="vp-adjuntar" title="Se añade como adjunto al cuadro de texto del chat; escribes allí">Solo adjuntar al chat</button>
      </div>`;
    q('.vp-sel-x').onclick = () => { panel.hidden = true; seleccion = null; };
    q('.vp-enviar').onclick = () => adjuntar(true);
    q('.vp-adjuntar').onclick = () => adjuntar(false);
    q('.vp-peticion').focus();
  }

  /** El adjunto: lo que el especialista necesita para encontrar el elemento sin que se lo expliques. */
  function documento(d) {
    const estilos = Object.entries(d.estilos || {}).map(([k, v]) => `  ${k}: ${v};`).join('\n');
    return `# Elemento señalado en la vista previa

- Página: ${d.ruta}${d.titulo ? ` («${d.titulo}»)` : ''}
- Selector: \`${d.selector}\`
- Elemento: ${d.nombre}, ${d.caja.ancho}×${d.caja.alto} px en (${d.caja.x}, ${d.caja.y}); ventana de ${d.viewport}
${d.texto ? `- Texto: «${d.texto}»\n` : ''}
Busca en el código del proyecto el componente o la plantilla que genera este HTML y cambia ahí lo que se pide.

## HTML

\`\`\`html
${d.html}
\`\`\`

## Estilos calculados (los que no son los de por defecto)

\`\`\`css
${d.selector} {
${estilos}
}
\`\`\`
`;
  }

  async function adjuntar(enviarYa) {
    if (!seleccion || typeof window.adjuntarAlChat !== 'function') return;
    const peticion = q('.vp-peticion').value.trim();
    if (enviarYa && !peticion) { q('.vp-peticion').focus(); q('.vp-peticion').placeholder = 'Escribe primero qué cambio quieres'; return; }
    const nombre = `elemento-${seleccion.nombre.replace(/[^\w.-]+/g, '-').slice(0, 40)}.md`;
    const archivo = new File([documento(seleccion)], nombre, { type: 'text/markdown' });
    const botones = caja.querySelectorAll('.vp-sel-botones button');
    botones.forEach((b) => { b.disabled = true; });
    try {
      const r = await window.adjuntarAlChat(archivo, peticion ? `${peticion} (el elemento va adjunto: ${seleccion.selector})` : '', { enviar: enviarYa });
      q('.vp-sel').innerHTML = `<div class="vp-sel-ok">✓ ${enviarYa ? `Enviado a ${esc(r && r.nombre)}` : `Adjuntado al chat de ${esc(r && r.nombre)}: vuelve al chat y escribe tu petición`}.</div>`;
      setTimeout(() => { if (q('.vp-sel-ok')) q('.vp-sel').hidden = true; }, 6000);
      seleccion = null;
    } catch (e) {
      alert(`No se pudo adjuntar: ${e.message}`);
      botones.forEach((b) => { b.disabled = false; });
    }
  }

  // ------------------------------------------------------------ uso desde el editor

  window.vistaPrevia = {
    /** Una vez, al construir el editor. */
    montar(contenedor, { consola }) { if (!caja) construir(contenedor); consolaConComando = consola; },
    mostrar(pid) {
      if (!caja) return;
      if (proyecto !== pid) { proyecto = pid; ruta = '/'; q('.vp-ruta').value = '/'; marco().removeAttribute('src'); delete marco().dataset.url; q('.vp-sel').hidden = true; }
      visible = true;
      caja.hidden = false;
      cargar(false);
      clearInterval(sondeo);
      sondeo = setInterval(vigilar, 4000);
    },
    ocultar() {
      visible = false;
      if (caja) caja.hidden = true;
      clearInterval(sondeo);
      if (eligiendo) elegir(false);
    },
    get visible() { return visible; }
  };
})();

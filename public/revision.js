/* Revision de un turno (fase 3 de docs/PLAN_PRODUCTIVIDAD.md).
 *
 * Que cambio exactamente un especialista en un turno: la lista de archivos a
 * la izquierda y, en el PC, el editor de diferencias de Monaco (dos columnas
 * o en linea). Pulsando el numero de una linea se le deja un comentario; al
 * final «Enviar comentarios» se los manda todos juntos al especialista.
 * «Aprobar» lo marca como revisado y «Descartar este turno» devuelve solo
 * sus archivos a como estaban (el servidor se niega si algo posterior los
 * toco). En el movil: diferencias en linea, de solo lectura, sin Monaco.
 */
(function () {
  'use strict';
  const $r = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LETRA = { A: ['A', 'nuevo'], M: ['M', 'cambiado'], T: ['M', 'cambiado'], D: ['B', 'borrado'] };

  let estado = null;   // { projectId, punto, archivo, comentarios, enLinea, alCambiar }
  let diff = null;     // editor de diferencias de Monaco
  let modelos = [];
  let decoraciones = null;

  async function pedir(ruta, cuerpo) {
    const token = { 'x-v4-token': (typeof TOKEN !== 'undefined' ? TOKEN : '') };   // con requireAuth, sin ella: «token invalido»
    const opts = cuerpo ? { method: 'POST', headers: { 'content-type': 'application/json', ...token }, body: JSON.stringify(cuerpo) } : { headers: token };
    const r = await fetch(ruta, opts);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.mensaje || d.error || `HTTP ${r.status}`), { status: r.status, datos: d });
    return d;
  }
  const qs = (extra = {}) => new URLSearchParams({ projectId: estado.projectId, id: String(estado.punto.id), ...extra }).toString();
  const movil = () => (typeof esMovil === 'function' ? esMovil() : window.innerWidth < 800);
  // Entrando por HTTP (sin contexto seguro) Monaco pinta mal el diff: sin
  // numeros de linea ni colores. Ahi se usa la vista en linea, como en el movil.
  const sinEditor = () => movil() || !window.isSecureContext;

  function construir() {
    let caja = $r('#revision');
    if (caja) return caja;
    caja = document.createElement('div');
    caja.id = 'revision';
    caja.className = 'revision';
    caja.hidden = true;
    caja.innerHTML = `
      <header class="rv-barra">
        <b class="rv-titulo"></b>
        <span class="rv-estado"></span>
        <span class="rv-hueco"></span>
        <button type="button" class="rv-modo" title="Cambiar entre dos columnas y en línea">⇆ En línea</button>
        <button type="button" class="rv-aprobar" title="Marcar este turno como revisado">✓ Aprobar</button>
        <button type="button" class="rv-descartar" title="Devolver solo los archivos de este turno a como estaban">✕ Descartar este turno</button>
        <button type="button" class="rv-enviar" disabled title="Mandar todos los comentarios al especialista que hizo el turno">Enviar comentarios (0)</button>
        <button type="button" class="rv-cerrar" title="Cerrar la revisión">Cerrar</button>
      </header>
      <div class="rv-cuerpo">
        <aside class="rv-lista"></aside>
        <section class="rv-principal">
          <div class="rv-revisor"></div>
          <div class="rv-ayuda muted"></div>
          <div class="rv-aviso" hidden></div>
          <div class="rv-editor"></div>
          <pre class="rv-unificado" hidden></pre>
          <div class="rv-nuevo" hidden>
            <span class="rv-nuevo-donde"></span>
            <textarea rows="2" maxlength="4000" placeholder="Esto no, usa…"></textarea>
            <button type="button" class="rv-nuevo-ok">Añadir comentario</button>
            <button type="button" class="rv-nuevo-no">Cancelar</button>
          </div>
          <ul class="rv-comentarios"></ul>
        </section>
      </div>`;
    document.body.appendChild(caja);
    $r('.rv-cerrar', caja).onclick = cerrar;
    $r('.rv-modo', caja).onclick = () => {
      estado.enLinea = !estado.enLinea;
      if (diff) diff.updateOptions({ renderSideBySide: !estado.enLinea });
      pintarBarra();
    };
    $r('.rv-aprobar', caja).onclick = aprobar;
    $r('.rv-descartar', caja).onclick = descartar;
    $r('.rv-enviar', caja).onclick = enviarComentarios;
    $r('.rv-nuevo-no', caja).onclick = () => { $r('.rv-nuevo', caja).hidden = true; };
    $r('.rv-nuevo-ok', caja).onclick = anadirComentario;
    $r('.rv-nuevo textarea', caja).onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) anadirComentario(); };
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !caja.hidden && $r('.rv-nuevo', caja).hidden) cerrar(); });
    return caja;
  }

  function pintarBarra() {
    const caja = $r('#revision');
    const p = estado.punto;
    $r('.rv-titulo', caja).textContent = `🔍 ${p.agent_name || 'Especialista'} · ${p.turn_id ? `turno #${p.turn_id}` : `punto #${p.id}`} · ${p.n} ${p.n === 1 ? 'archivo' : 'archivos'}`;
    const ESTADOS = { aprobado: '✓ Revisado', descartado: '✕ Descartado' };
    const e = $r('.rv-estado', caja);
    e.textContent = ESTADOS[p.revision] || 'Sin revisar';
    e.className = `rv-estado rv-${p.revision || 'pendiente'}`;
    $r('.rv-modo', caja).hidden = sinEditor();
    $r('.rv-modo', caja).textContent = estado.enLinea ? '⇆ Dos columnas' : '⇆ En línea';
    $r('.rv-aprobar', caja).disabled = p.revision === 'aprobado' || p.revision === 'descartado';
    $r('.rv-descartar', caja).disabled = p.revision === 'descartado';
    const n = estado.comentarios.length;
    const enviar = $r('.rv-enviar', caja);
    enviar.hidden = sinEditor();
    enviar.disabled = !n;
    enviar.textContent = `Enviar comentarios (${n})`;
  }

  function pintarLista() {
    const caja = $r('#revision');
    const lista = $r('.rv-lista', caja);
    lista.innerHTML = estado.punto.archivos.map((a) => {
      const [l, txt] = LETRA[a.estado] || LETRA.M;
      const n = estado.comentarios.filter((c) => c.ruta === a.ruta).length;
      const nh = hallazgosVivos().filter((h) => h.ruta === a.ruta).length;
      return `<button type="button" class="rv-archivo${estado.archivo === a.ruta ? ' activo' : ''}" data-ruta="${esc(a.ruta)}" title="${txt}">
        <span class="vs-letra vs-${l}">${l}</span><span class="rv-ruta">${esc(a.ruta)}</span>${nh ? `<span class="rv-n rv-n-hallazgo" title="Hallazgos del revisor">⚠${nh}</span>` : ''}${n ? `<span class="rv-n">💬${n}</span>` : ''}</button>`;
    }).join('') + (estado.punto.n > estado.punto.archivos.length ? `<p class="muted">… y ${estado.punto.n - estado.punto.archivos.length} sin listar</p>` : '');
    lista.querySelectorAll('.rv-archivo').forEach((b) => { b.onclick = () => abrirArchivo(b.dataset.ruta); });
    lista.hidden = sinEditor();
  }

  function pintarComentarios() {
    const caja = $r('#revision');
    const ul = $r('.rv-comentarios', caja);
    ul.innerHTML = estado.comentarios.map((c, i) => `<li><span class="rv-donde">${esc(c.ruta)}:${c.linea}${c.lado === 'antes' ? ' (antes)' : ''}</span>
      <span class="rv-texto">${esc(c.texto)}</span><button type="button" data-quitar="${i}" title="Quitar este comentario">×</button></li>`).join('');
    ul.querySelectorAll('[data-quitar]').forEach((b) => {
      b.onclick = () => { estado.comentarios.splice(Number(b.dataset.quitar), 1); pintarComentarios(); pintarLista(); pintarBarra(); marcarLineas(); };
    });
  }

  function limpiarModelos() {
    if (diff) diff.setModel(null);
    modelos.forEach((m) => m.dispose());
    modelos = [];
  }

  async function asegurarEditor() {
    if (diff) return diff;
    if (typeof window.cargarLibreriasEditor !== 'function') throw new Error('el editor no está cargado');
    await window.cargarLibreriasEditor();
    const monaco = window.monaco;
    diff = monaco.editor.createDiffEditor($r('#revision .rv-editor'), {
      readOnly: true, originalEditable: false, automaticLayout: true, theme: window.temaMonaco ? window.temaMonaco() : 'vs-dark',
      renderSideBySide: !estado.enLinea, glyphMargin: true, fontSize: 13, minimap: { enabled: false }
    });
    const alPulsar = (editor, lado) => editor.onMouseDown((e) => {
      const T = monaco.editor.MouseTargetType;
      if (![T.GUTTER_LINE_NUMBERS, T.GUTTER_GLYPH_MARGIN].includes(e.target.type) || !e.target.position) return;
      const linea = e.target.position.lineNumber;
      const modelo = editor.getModel();
      if (!modelo || !modelo.getValue()) return;
      pedirComentario(lado, linea, modelo.getLineContent(linea));
    });
    alPulsar(diff.getModifiedEditor(), 'despues');
    alPulsar(diff.getOriginalEditor(), 'antes');
    return diff;
  }

  function pedirComentario(lado, linea, codigo) {
    const caja = $r('#revision');
    const box = $r('.rv-nuevo', caja);
    box.dataset.lado = lado;
    box.dataset.linea = String(linea);
    box.dataset.codigo = codigo.trim().slice(0, 300);
    $r('.rv-nuevo-donde', caja).textContent = `${estado.archivo}:${linea}${lado === 'antes' ? ' (versión anterior)' : ''}`;
    box.hidden = false;
    $r('textarea', box).focus();
  }

  function anadirComentario() {
    const caja = $r('#revision');
    const box = $r('.rv-nuevo', caja);
    const texto = $r('textarea', box).value.trim();
    if (!texto) { $r('textarea', box).focus(); return; }
    estado.comentarios.push({ ruta: estado.archivo, linea: Number(box.dataset.linea), lado: box.dataset.lado, codigo: box.dataset.codigo, texto });
    $r('textarea', box).value = '';
    box.hidden = true;
    pintarComentarios(); pintarLista(); pintarBarra(); marcarLineas();
  }

  function marcarLineas() {
    if (!diff || !window.monaco) return;
    const ed = diff.getModifiedEditor();
    const lineas = estado.comentarios.filter((c) => c.ruta === estado.archivo && c.lado === 'despues').map((c) => c.linea);
    const nuevas = lineas.map((l) => ({ range: new window.monaco.Range(l, 1, l, 1), options: { isWholeLine: true, glyphMarginClassName: 'rv-glifo', className: 'rv-linea-comentada' } }));
    const total = ed.getModel() ? ed.getModel().getLineCount() : 0;
    for (const h of hallazgosVivos()) {
      if (h.ruta !== estado.archivo || !h.linea || h.linea > total) continue;
      nuevas.push({ range: new window.monaco.Range(h.linea, 1, h.linea, 1), options: { isWholeLine: true, glyphMarginClassName: `rv-glifo-hallazgo rv-g-${h.gravedad}`,
        className: `rv-linea-hallazgo rv-l-${h.gravedad}`, glyphMarginHoverMessage: { value: `Revisor (${h.gravedad}): ${h.texto}` } } });
    }
    if (decoraciones) decoraciones.set(nuevas);
    else decoraciones = ed.createDecorationsCollection(nuevas);
  }

  // ---------------------------------------------------------------- revisor
  // Fase 4: lo que encontro el especialista revisor en este turno.
  const hallazgosVivos = () => ((estado && estado.revisor && estado.revisor.hallazgos) || []).filter((h) => h.estado === 'pendiente');
  const GRAV = { alta: '🔴 alta', media: '🟠 media', baja: '🟡 baja' };

  async function cargarRevisor() {
    clearTimeout(estado.sondeo);
    const punto = estado.punto.id;
    let d;
    try { d = await pedir(`/api/puntos/hallazgos?${qs()}`); } catch (e) { estado.revisor = { error: e.message, hallazgos: [] }; pintarRevisor(); return; }
    if (!estado || estado.punto.id !== punto) return;
    estado.revisor = d;
    pintarRevisor(); pintarLista(); marcarLineas();
    // Mientras revisa, se mira cada pocos segundos (solo con la revision abierta).
    if (d.revision && d.revision.estado === 'en_cola' && !$r('#revision').hidden) estado.sondeo = setTimeout(cargarRevisor, 4000);
  }

  function pintarRevisor() {
    const box = $r('#revision .rv-revisor');
    const d = estado.revisor || {};
    if (d.error) { box.innerHTML = `<div class="rv-rev-cab muted">🔍 Revisor: no se pudo leer (${esc(d.error)})</div>`; return; }
    const cfg = d.config || {};
    const r = d.revision;
    const nombre = (r && r.revisor_name) || (cfg.revisor && cfg.revisor.name) || 'el revisor';
    const ESTADO = {
      en_cola: `⏳ ${esc(nombre)} está revisando este turno…`,
      hecha: r && r.resumen ? esc(r.resumen) : 'Revisión hecha.',
      mal_formada: r && esc(r.motivo),
      error: r && esc(r.motivo),
      sin_cupo: r && esc(r.motivo),
      omitida: r && esc(r.motivo)
    };
    const linea = r ? `<span class="rv-rev-estado rv-rev-${r.estado}">${ESTADO[r.estado] || esc(r.estado)}</span>`
      : cfg.revisor ? `<span class="muted">Este turno aún no tiene revisión de ${esc(cfg.revisor.name)}.</span>`
        : '<span class="muted">No hay revisor en este proyecto: elígelo arriba de «Versiones».</span>';
    const puede = cfg.revisor && !(r && r.estado === 'en_cola');
    const pendientes = hallazgosVivos();
    const items = (d.hallazgos || []).map((h) => `<li class="rv-hallazgo rv-h-${h.estado}" data-h="${h.id}">
        <span class="rv-grav rv-grav-${h.gravedad}">${GRAV[h.gravedad] || esc(h.gravedad)}</span>
        ${h.ruta ? `<button type="button" class="rv-h-ir" data-ruta="${esc(h.ruta)}" data-linea="${h.linea || 0}" title="Ver esa línea">${esc(h.ruta)}${h.linea ? `:${h.linea}` : ''}</button>` : '<span class="muted">(general)</span>'}
        <span class="rv-h-texto">${esc(h.texto)}</span>
        ${h.estado === 'pendiente'
          ? `<span class="rv-h-acciones"><button type="button" data-h-enviar="${h.id}" title="Mandárselo como tarea a quien hizo el turno">Enviar al autor</button><button type="button" data-h-ignorar="${h.id}">Ignorar</button></span>`
          : `<span class="rv-h-hecho">${h.estado === 'enviado' ? '✓ enviado al autor' : 'ignorado'}</span>`}
      </li>`).join('');
    box.innerHTML = `<div class="rv-rev-cab">🔍 <b>Revisor</b> ${linea}
        <button type="button" class="rv-pedir"${puede ? '' : ' disabled'} title="${cfg.revisor ? `Que ${esc(cfg.revisor.name)} revise este turno (solo lectura)` : 'Elige un revisor arriba de «Versiones»'}">${r ? 'Pedir otra revisión' : 'Pedir revisión'}</button>
        ${pendientes.length > 1 ? `<button type="button" class="rv-enviar-todos">Enviar los ${pendientes.length} al autor</button>` : ''}</div>
      ${r && r.estado === 'mal_formada' && r.texto ? `<pre class="rv-crudo">${esc(r.texto)}</pre>` : ''}
      ${items ? `<ul class="rv-hallazgos">${items}</ul>` : r && r.estado === 'hecha' ? '<div class="muted rv-sin">Sin hallazgos.</div>' : ''}`;
    const pedirBtn = $r('.rv-pedir', box);
    if (pedirBtn) pedirBtn.onclick = pedirRevision;
    const todos = $r('.rv-enviar-todos', box);
    if (todos) todos.onclick = () => accionHallazgos('enviar', pendientes.map((h) => h.id));
    box.querySelectorAll('[data-h-enviar]').forEach((b) => { b.onclick = () => accionHallazgos('enviar', [Number(b.dataset.hEnviar)]); });
    box.querySelectorAll('[data-h-ignorar]').forEach((b) => { b.onclick = () => accionHallazgos('ignorar', [Number(b.dataset.hIgnorar)]); });
    box.querySelectorAll('.rv-h-ir').forEach((b) => { b.onclick = () => irALinea(b.dataset.ruta, Number(b.dataset.linea)); });
  }

  async function irALinea(ruta, linea) {
    if (sinEditor() || !estado.punto.archivos.some((a) => a.ruta === ruta)) return;
    if (estado.archivo !== ruta) await abrirArchivo(ruta);
    if (!diff || !linea) return;
    const ed = diff.getModifiedEditor();
    ed.revealLineInCenter(linea);
    ed.setPosition({ lineNumber: linea, column: 1 });
  }

  async function pedirRevision() {
    try {
      const r = await pedir('/api/puntos/pedir-revision', { projectId: estado.projectId, id: estado.punto.id });
      if (r.estado !== 'en_cola' && r.motivo) alert(r.motivo);
    } catch (e) { alert(`No se pudo pedir la revisión: ${e.message}`); }
    await cargarRevisor();
    avisarCambio();
  }

  async function accionHallazgos(accion, ids) {
    try {
      const r = await pedir('/api/puntos/hallazgo', { projectId: estado.projectId, id: estado.punto.id, accion, ids });
      if (accion === 'enviar') alert(`Enviado a ${r.autor}: ${r.n} ${r.n === 1 ? 'hallazgo' : 'hallazgos'}. Le llega como una tarea nueva; la verás en «Trabajo y avisos».`);
    } catch (e) { alert(`No se pudo: ${e.message}`); }
    await cargarRevisor();
    avisarCambio();
  }

  async function abrirArchivo(ruta) {
    estado.archivo = ruta;
    pintarLista();
    const caja = $r('#revision');
    const aviso = $r('.rv-aviso', caja);
    const editor = $r('.rv-editor', caja);
    $r('.rv-nuevo', caja).hidden = true;
    aviso.hidden = true;
    let d;
    try { d = await pedir(`/api/puntos/archivo?${qs({ ruta })}`); } catch (e) { aviso.textContent = `No se pudo leer: ${e.message}`; aviso.hidden = false; editor.hidden = true; return; }
    if (estado.archivo !== ruta) return;
    if (d.binario || d.grande) {
      const kb = (n) => `${Math.round(n / 1024)} KB`;
      aviso.textContent = `${d.binario ? 'Archivo binario' : 'Archivo demasiado grande para mostrarlo'}: antes ${d.antes.existe ? kb(d.antes.bytes) : 'no existía'}, después ${d.despues.existe ? kb(d.despues.bytes) : 'borrado'}.`;
      aviso.hidden = false;
      editor.hidden = true;
      return;
    }
    editor.hidden = false;
    let ed;
    // La primera vez Monaco tarda unos segundos en llegar: que no parezca vacio.
    if (!diff) { aviso.textContent = 'Cargando el editor de diferencias…'; aviso.hidden = false; }
    try { ed = await asegurarEditor(); } catch (e) { aviso.textContent = `No se pudo abrir el editor: ${e.message}`; aviso.hidden = false; return; }
    aviso.hidden = true;
    if (estado.archivo !== ruta) return;
    limpiarModelos();
    decoraciones = null;
    const monaco = window.monaco;
    const uri = (lado) => monaco.Uri.parse(`file:///revision-${estado.punto.id}-${lado}/${ruta.split('/').map(encodeURIComponent).join('/')}`);
    const a = monaco.editor.createModel(d.antes.texto || '', undefined, uri('a'));
    const b = monaco.editor.createModel(d.despues.texto || '', undefined, uri('b'));
    modelos = [a, b];
    ed.setModel({ original: a, modified: b });
    if (!d.antes.existe) { aviso.textContent = 'Archivo nuevo en este turno.'; aviso.hidden = false; }
    if (!d.despues.existe) { aviso.textContent = 'Archivo borrado en este turno (a la izquierda, cómo era).'; aviso.hidden = false; }
    marcarLineas();
  }

  async function pintarUnificado() {
    const caja = $r('#revision');
    const pre = $r('.rv-unificado', caja);
    pre.hidden = false;
    $r('.rv-editor', caja).hidden = true;
    pre.textContent = 'Cargando…';
    let d;
    try { d = await pedir(`/api/puntos/unificado?${qs()}`); } catch (e) { pre.textContent = `No se pudo leer: ${e.message}`; return; }
    const clase = (l) => (l.startsWith('diff --git') ? 'rv-u-arch' : l.startsWith('@@') ? 'rv-u-pos'
      : l.startsWith('+++') || l.startsWith('---') ? 'rv-u-meta' : l.startsWith('+') ? 'rv-u-mas' : l.startsWith('-') ? 'rv-u-menos' : '');
    pre.innerHTML = d.texto.split('\n').map((l) => `<span class="${clase(l)}">${esc(l)}</span>`).join('\n')
      + (d.recortado ? '\n<span class="rv-u-meta">… recortado: abre la revisión en el PC para verlo entero.</span>' : '');
  }

  async function aprobar() {
    try {
      await pedir('/api/puntos/revisar', { projectId: estado.projectId, id: estado.punto.id });
      estado.punto.revision = 'aprobado';
      pintarBarra();
      avisarCambio();
    } catch (e) { alert(`No se pudo aprobar: ${e.message}`); }
  }

  async function descartar() {
    const p = estado.punto;
    const QUE = { A: 'se borra', M: 'vuelve a como estaba', T: 'vuelve a como estaba', D: 'se recupera' };
    const lineas = p.archivos.slice(0, 15).map((a) => `  ${QUE[a.estado] || 'vuelve a como estaba'}: ${a.ruta}`).join('\n');
    if (!confirm(`Descartar el turno #${p.turn_id || p.id} de ${p.agent_name || 'este especialista'}.\n\n${p.n === 1 ? 'Solo se toca su archivo' : `Solo se tocan sus ${p.n} archivos`}:\n${lineas}${p.n > 15 ? `\n  … y ${p.n - 15} más` : ''}\n\nEl resto del proyecto se queda como está. Antes se guarda el estado actual: se puede deshacer desde «Versiones».`)) return;
    try {
      const r = await pedir('/api/puntos/descartar', { projectId: estado.projectId, id: p.id });
      p.revision = 'descartado';
      pintarBarra();
      avisarCambio();
      alert(`Turno descartado: ${r.escritos === 1 ? '1 archivo devuelto a como estaba' : `${r.escritos} archivos devueltos a como estaban`}, ${r.borrados} ${r.borrados === 1 ? 'borrado' : 'borrados'}.`);
    } catch (e) {
      const c = e.datos && e.datos.conflictos;
      if (c) alert(`${e.message}\n\n${c.slice(0, 15).map((x) => `  ${x}`).join('\n')}${c.length > 15 ? `\n  … y ${c.length - 15} más` : ''}\n\nSi quieres deshacerlo todo, usa «Volver a antes de este turno» en «Versiones».`);
      else alert(`No se pudo descartar: ${e.message}`);
    }
  }

  async function enviarComentarios() {
    const n = estado.comentarios.length;
    if (!n) return;
    try {
      const r = await pedir('/api/puntos/comentarios', { projectId: estado.projectId, id: estado.punto.id, comentarios: estado.comentarios });
      estado.comentarios = [];
      pintarComentarios(); pintarLista(); pintarBarra(); marcarLineas();
      avisarCambio();
      alert(`Enviados ${r.n} comentario(s) a ${r.autor}. Le llegan como una tarea nueva; la verás en «Trabajo y avisos».`);
    } catch (e) { alert(`No se pudieron enviar: ${e.message}`); }
  }

  function avisarCambio() { try { estado.alCambiar && estado.alCambiar(); } catch { /* solo refresca */ } }

  function cerrar() {
    const caja = $r('#revision');
    if (!caja || caja.hidden) return;
    if (estado && estado.comentarios.length && !confirm(`Tienes ${estado.comentarios.length} comentario(s) sin enviar. ¿Cerrar y perderlos?`)) return;
    caja.hidden = true;
    clearTimeout(estado && estado.sondeo);
    limpiarModelos();
    avisarCambio();
  }

  /** Abre la revision del punto `puntoId`. `alCambiar` se llama tras aprobar, descartar o enviar. */
  async function abrir(projectId, puntoId, { alCambiar = null } = {}) {
    const d = await pedir(`/api/puntos?projectId=${encodeURIComponent(projectId)}`);
    const punto = (d.puntos || []).find((x) => x.id === Number(puntoId));
    if (!punto) throw new Error('ese turno ya no está en la lista de versiones');
    const caja = construir();
    estado = { projectId, punto, archivo: null, comentarios: [], enLinea: false, alCambiar, revisor: null, sondeo: null };
    caja.classList.toggle('rv-movil', sinEditor());
    $r('.rv-ayuda', caja).textContent = movil()
      ? 'Vista de solo lectura. Para comentar línea a línea, ábrelo en el PC.'
      : !window.isSecureContext
        ? 'Vista de solo lectura: entrando por HTTP el editor de diferencias no funciona. Para comentar línea a línea, entra por la dirección HTTPS.'
        : 'Pulsa el número de una línea para dejarle un comentario. «Enviar comentarios» se los manda todos juntos al especialista.';
    $r('.rv-unificado', caja).hidden = true;
    $r('.rv-aviso', caja).hidden = true;
    $r('.rv-editor', caja).hidden = sinEditor();
    caja.hidden = false;
    pintarBarra(); pintarLista(); pintarComentarios();
    $r('.rv-revisor', caja).innerHTML = '';
    cargarRevisor();
    if (sinEditor()) return pintarUnificado();
    if (punto.archivos.length) abrirArchivo(punto.archivos[0].ruta);
  }

  window.abrirRevision = abrir;
})();

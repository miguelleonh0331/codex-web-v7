'use strict';
/**
 * Ensamblador del panel. Esto es presentacion: nunca decide sala/estado por
 * su cuenta (eso es board-datos.js), solo pide datos, los pasa al derivador
 * y pinta lo que sale. Real y demostracion pasan por el MISMO renderBoard:
 * lo unico que cambia es de donde viene el tablero.
 */
const $ = (sel) => document.querySelector(sel);
let TOKEN = localStorage.getItem('v4token') || new URL(location.href).searchParams.get('token') || '';

async function peticion(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', 'x-v4-token': TOKEN, ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

const ESTADO_EXPR = { idle: 'normal', queued: 'normal', running: 'piensa', review: 'escucha', meeting: 'escucha', waiting: 'curioso', human: 'alerta', quota: 'alerta', error: 'error' };
// Mismos tres estados que ya cuentan como "en marcha" en el mapa de flujo: si hay
// 2+ en la misma sala, se conectan con una linea de datos (ver pintarEnlaces).
const ESTADOS_GIRANDO = new Set(['running', 'review', 'meeting']);
const ESTADO_TXT = { idle: 'En base', queued: 'Convocado', running: 'Ejecutando', review: 'Jefe Maestro coordina', meeting: 'Reunión', waiting: 'Esperando dependencia', human: 'Necesita tu respuesta', quota: 'Cuota agotada', error: 'Intento fallido' };
const ROOM_TITULOS = { work: 'TRABAJO / EJECUCIÓN', sync: 'REUNIÓN / SYNC', archive: 'ARCHIVO / DEPENDENCIAS', blocked: 'ATENCIÓN / BLOQUEOS' };

let modo = 'real';
let proyectoId = new URL(location.href).searchParams.get('projectId') || localStorage.getItem('orq-proyecto') || null;
let seleccionado = null;
let ultimoTablero = null;
let nodosBot = new Map();
let nodo3dPorId = new Map();
let salasDom = new Map();
let relojSondeo = null, ritmoActual = -1;
let demoIndice = 0, demoJugando = true, demoTimer = null;
const historialLog = [];
let rutaListado = null, rutaEditando = null, cursorActividad = 0;

function registrar(texto) {
  historialLog.push({ hora: new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' }), texto });
  if (historialLog.length > 40) historialLog.shift();
  $('#log').replaceChildren(...historialLog.slice(-6).reverse().map((e) => {
    const div = document.createElement('div'); div.className = 'event';
    const small = document.createElement('small'); small.textContent = e.hora;
    div.append(small, document.createTextNode(e.texto)); return div;
  }));
}

// --------------------------------------------------------- modo y arranque

document.querySelectorAll('input[name=modo]').forEach((r) => r.onchange = () => {
  modo = $('#modo-real').checked ? 'real' : 'demo';
  $('#demo-controles').hidden = modo !== 'demo';
  $('#selector-proyecto').disabled = modo !== 'real';
  seleccionado = null;
  cerrarChatJefe();
  if (modo === 'demo') {
    registrar('Modo demostración: datos de ejemplo, ningún agente real se toca.');
    demoIndice = 0; demoJugando = true;
    pintarDemo(); actualizarBotonDemo(); demoProgramar(); arrancarSondeo();
  }
  else { registrar('Modo real: leyendo el estado del orquestador.'); refrescarReal(); arrancarSondeo(); }
});

const reducido = matchMedia('(prefers-reduced-motion: reduce)').matches;
$('#reducir-movimiento').checked = reducido || localStorage.getItem('orq-reducido') === '1';
document.body.classList.toggle('reducido', $('#reducir-movimiento').checked);
$('#reducir-movimiento').onchange = () => {
  localStorage.setItem('orq-reducido', $('#reducir-movimiento').checked ? '1' : '0');
  document.body.classList.toggle('reducido', $('#reducir-movimiento').checked);
};

function aplicarInspectorOculto(oculto) {
  document.querySelector('.workspace').classList.toggle('sin-inspector', oculto);
  $('#inspector-toggle').textContent = oculto ? 'Mostrar inspector' : 'Ocultar inspector';
}
aplicarInspectorOculto(localStorage.getItem('orq-inspector-oculto') === '1');
$('#inspector-toggle').onclick = () => {
  const oculto = !document.querySelector('.workspace').classList.contains('sin-inspector');
  localStorage.setItem('orq-inspector-oculto', oculto ? '1' : '0');
  aplicarInspectorOculto(oculto);
};

// ------------------------------------------------------------- emergencia
//
// Un solo clic: para de verdad (mata el proceso) a todos los especialistas
// activos del proyecto -Jefe Maestro no se toca- y le manda el mensaje del
// usuario de inmediato. No hace falta ninguna cola de prioridad: al no
// quedar nadie mas compitiendo por el cupo de turnos concurrentes, el turno
// de Jefe Maestro entra en el siguiente ciclo del planificador.

$('#emergencia-abrir').onclick = () => {
  $('#emergencia-panel').hidden = false;
  $('#emergencia-estado').textContent = '';
  $('#emergencia-texto').focus();
};
$('#emergencia-cancelar').onclick = () => {
  $('#emergencia-panel').hidden = true;
  $('#emergencia-texto').value = ''; $('#emergencia-estado').textContent = '';
};
$('#emergencia-enviar').onclick = async () => {
  const texto = $('#emergencia-texto').value.trim();
  const estado = $('#emergencia-estado'), boton = $('#emergencia-enviar');
  if (!texto) { estado.textContent = 'Escribe el mensaje primero.'; return; }
  if (modo !== 'real') { estado.textContent = 'Cambia a modo Real: en Demostración no hay nada que parar de verdad.'; return; }
  const jefe = ultimoTablero?.agentes.find((a) => a.esArquitecto);
  if (!jefe) { estado.textContent = 'No encuentro a Jefe Maestro en este proyecto.'; return; }

  boton.disabled = true;
  try {
    estado.textContent = 'Deteniendo especialistas…';
    const pausa = await peticion(`/api/projects/${encodeURIComponent(proyectoId)}/pausar`, { method: 'POST' });
    estado.textContent = `Detenidos ${pausa.especialistas} especialista(s) (${pausa.total_en_curso} en curso, ${pausa.total_en_cola} en cola). Enviando…`;
    await peticion(`/api/agents/${encodeURIComponent(jefe.id)}/messages`, {
      method: 'POST', body: JSON.stringify({ text: '🛑 INTERRUPCIÓN DEL USUARIO (prioridad): ' + texto })
    });
    estado.textContent = 'Enviado. Jefe Maestro tiene el cupo libre para responder ya.';
    registrar('🛑 Emergencia: ' + pausa.especialistas + ' especialista(s) pausado(s), mensaje enviado a Jefe Maestro.');
    $('#emergencia-texto').value = '';
    refrescarReal();
    setTimeout(() => { $('#emergencia-panel').hidden = true; estado.textContent = ''; }, 2500);
  } catch (e) {
    estado.textContent = 'Error: ' + e.message;
  } finally { boton.disabled = false; }
};

async function cargarProyectos() {
  try {
    const { projects } = await peticion('/api/projects');
    const sel = $('#selector-proyecto');
    sel.replaceChildren(...projects.map((p) => Object.assign(document.createElement('option'), { value: p.id, textContent: p.name })));
    if (!proyectoId || !projects.some((p) => p.id === proyectoId)) proyectoId = projects[0]?.id || null;
    if (proyectoId) sel.value = proyectoId;
    sel.onchange = () => {
      proyectoId = sel.value; localStorage.setItem('orq-proyecto', proyectoId); seleccionado = null; rutaEditando = null;
      $('#archivos-editor-cabecera').textContent = 'Selecciona un archivo.';
      $('#archivos-contenido').hidden = true; $('#archivos-aviso').hidden = true; $('#archivos-guardar-barra').hidden = true;
      reiniciarVistaWeb();
      cerrarChatJefe();
      refrescarReal(); cargarCarpeta();
    };
  } catch (e) { registrar('No se pudo listar proyectos: ' + e.message); }
}

// ------------------------------------------------------------- sondeo real

function ritmoDeseado() {
  if (document.hidden || modo !== 'real') return 0;
  if (!ultimoTablero) return 2500;
  return ultimoTablero.agentes.some((a) => a.room !== 'base') ? 2500 : 8000;
}
function arrancarSondeo() {
  const quiero = ritmoDeseado();
  if (quiero === ritmoActual) return;
  ritmoActual = quiero;
  if (relojSondeo) { clearInterval(relojSondeo); relojSondeo = null; }
  if (quiero > 0) relojSondeo = setInterval(() => (modo === 'real' ? refrescarReal() : null), quiero);
}
document.addEventListener('visibilitychange', () => { arrancarSondeo(); if (!document.hidden && modo === 'real') refrescarReal(); });

async function refrescarReal() {
  if (!proyectoId) return;
  try {
    const [estado, flujo, correo, proveedores] = await Promise.all([
      peticion(`/api/state?projectId=${encodeURIComponent(proyectoId)}`),
      peticion(`/api/workflow/state?projectId=${encodeURIComponent(proyectoId)}`),
      peticion('/api/mailbox?limit=200').catch(() => ({ mailbox: [] })),
      peticion(`/api/providers?projectId=${encodeURIComponent(proyectoId)}`).catch(() => null)
    ]);
    const datos = {
      agents: estado.agents, tasks: flujo.tasks, notices: flujo.notices,
      mailbox: correo.mailbox || [], claims: estado.claims || [], esperando: estado.esperando || [],
      umbralCompactar: estado.ajustes?.compactarAlPorcentaje || 0
    };
    const tablero = BoardDatos.construirTablero(datos);
    tablero._rawTasks = flujo.tasks; tablero._rawNotices = flujo.notices;
    tablero._limites = proveedores?.proveedores?.[0]?.limites || [];
    renderBoard(tablero);
    cargarGit();
    arrancarSondeo();
  } catch (e) { registrar('Error leyendo el estado real: ' + e.message); }
}

// -------------------------------------------------------------------- git

async function cargarGit() {
  if (!proyectoId) return;
  try { pintarGit(await peticion(`/api/projects/${encodeURIComponent(proyectoId)}/git`)); }
  catch (e) { $('#git-cuerpo').textContent = 'Error: ' + e.message; }
}

function pintarGit(g) {
  const badge = $('#git-badge'), cuerpo = $('#git-cuerpo');
  if (!g.esGit) {
    badge.className = ''; badge.textContent = '';
    cuerpo.textContent = 'Esta ruta no tiene repositorio git.';
    return;
  }
  const avisos = [];
  if (g.ahead > 0) avisos.push(`⬆ ${g.ahead} commit(s) sin subir`);
  if (g.behind > 0) avisos.push(`⬇ ${g.behind} commit(s) detrás del remoto`);
  if (g.archivosSucios > 0) avisos.push(`${g.archivosSucios} archivo(s) sin confirmar`);
  if (!g.tieneRemoto) avisos.push('sin remoto configurado');
  const limpio = avisos.length === 0;
  badge.className = limpio ? 'ok' : 'aviso';
  badge.textContent = limpio ? '✓ al día' : avisos.length + ' aviso(s)';

  const etiquetas = [`rama: ${g.rama || '?'}`, ...avisos].map((t, i) => {
    const el = document.createElement('span'); el.className = 'git-tag' + (i === 0 ? '' : limpio ? ' ok' : ' aviso');
    el.textContent = t; return el;
  });
  const commitTxt = document.createElement('span'); commitTxt.className = 'commit';
  commitTxt.textContent = g.ultimoCommit ? `último commit: ${g.ultimoCommit.hash} · ${g.ultimoCommit.mensaje} · ${g.ultimoCommit.relativo}` : 'sin commits todavía';
  cuerpo.replaceChildren(...etiquetas, commitTxt);
}

// ------------------------------------------------------------ modo demo

function pintarDemo() {
  const foto = OrquestadorDemo.fotos[demoIndice];
  const tablero = BoardDatos.construirTablero(foto.datos);
  tablero._rawTasks = foto.datos.tasks; tablero._rawNotices = foto.datos.notices; tablero._limites = [];
  tablero._demoTitulo = foto.titulo; tablero._demoTexto = foto.texto;
  renderBoard(tablero);
}
function demoAvanzar() {
  if (demoIndice >= OrquestadorDemo.fotos.length - 1) { demoJugando = false; actualizarBotonDemo(); return; }
  demoIndice++; registrar('[DEMO] ' + OrquestadorDemo.fotos[demoIndice].titulo); pintarDemo(); demoProgramar();
}
function demoProgramar() {
  clearTimeout(demoTimer);
  if (demoJugando && demoIndice < OrquestadorDemo.fotos.length - 1) demoTimer = setTimeout(demoAvanzar, 4000);
}
function actualizarBotonDemo() {
  $('#demo-play').textContent = demoJugando ? 'Pausar' : 'Reproducir';
  $('#demo-play').disabled = demoIndice >= OrquestadorDemo.fotos.length - 1 && !demoJugando;
}
$('#demo-play').onclick = () => { demoJugando = !demoJugando; actualizarBotonDemo(); demoProgramar(); };

// ---------------------------------------------------------------- pintado

function renderBoard(tablero) {
  ultimoTablero = tablero;
  pintarTareas(tablero);
  pintarCierre(tablero);
  pintarSalas(tablero);
  if (seleccionado) renderInspector();
  $('#footer-estado').textContent = modo === 'demo'
    ? `[SIMULACIÓN] paso ${demoIndice + 1}/${OrquestadorDemo.fotos.length} · ${tablero._demoTitulo}`
    : `proyecto activo · ${new Date().toLocaleTimeString('es')}`;
}

function pintarTareas(tablero) {
  const tareas = tablero._rawTasks || [];
  $('#task-count').textContent = tareas.length + ' tarea(s)';
  $('#task-empty').hidden = tareas.length > 0;
  $('#task-list').replaceChildren(...tareas.map((t) => {
    const row = document.createElement('div'); row.className = 'task-row'; row.dataset.status = t.status;
    const dep = (t.dependencies || []).length ? ' · depende: ' + t.dependencies.join(', ') : '';
    const owner = (ultimoTablero.agentes.find((a) => a.id === t.owner_id) || {}).name || t.owner_id;
    row.textContent = `${t.title} · ${owner} · ${BoardDatos.TASK_LABELS[t.status] || t.status}${t.nivel ? ' · ' + t.nivel : ''}${dep}`;
    return row;
  }));
}

function pintarCierre(tablero) {
  const el = $('#cierre');
  el.classList.toggle('ok', tablero.cierre.terminado);
  if (tablero.cierre.terminado) { el.innerHTML = '✓ Encargo cerrado: validado y todo el equipo en base.'; return; }
  if (!tablero.cierre.motivos.length) { el.textContent = 'Sin actividad todavía.'; return; }
  el.innerHTML = '<strong>Qué falta para cerrar:</strong><ul>' + tablero.cierre.motivos.map((m) => `<li>${escapeHtml(m)}</li>`).join('') + '</ul>';
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// Animaciones hechas a mano (GIF propios) que reemplazan el render 3D para
// un agente+estado concreto. Hoy: solo Jefe Maestro, en "piensa" (corriendo
// su propio turno), "escucha" (coordinando -su estado mas frecuente-) y
// "normal" (en base). Para sumar otra, agregar una entrada aqui -no hace
// falta tocar nada mas-.
function gifPersonalizado(agente, estadoExpr) {
  if (agente.esArquitecto && (estadoExpr === 'piensa' || estadoExpr === 'escucha' || estadoExpr === 'normal')) return '/animaciones/jefe-maestro-piensa.gif';
  return null;
}

function nodoBot(agente) {
  let n = nodosBot.get(agente.id);
  if (!n) {
    n = document.createElement('button'); n.type = 'button'; n.className = 'bot'; n.dataset.id = agente.id;
    n.innerHTML = '<span class="avatar"><span class="avatar-3d"></span><img class="avatar-gif" alt="" hidden></span><strong></strong><small></small><span class="ctx" hidden><span></span></span>';
    n.onclick = () => {
      seleccionado = agente.id; pintarSeleccion(); renderInspector();
      if (agente.esArquitecto && modo === 'real') abrirChatJefe(agente.id);
      else cerrarChatJefe();
    };
    nodosBot.set(agente.id, n);
    if (typeof Node3D !== 'undefined') nodo3dPorId.set(agente.id, Node3D.crear(n.querySelector('.avatar-3d'), { tam: 40, cerebro: !!agente.esArquitecto }));
  }
  return n;
}

function pintarSeleccion() {
  for (const [id, n] of nodosBot) { n.classList.toggle('selected', id === seleccionado); n.setAttribute('aria-pressed', String(id === seleccionado)); }
}

function pintarBot(n, agente) {
  n.style.setProperty('--bot', agente.avatarColor || '#7fd4ff');
  n.dataset.estado = agente.estado;
  const estadoExpr = ESTADO_EXPR[agente.estado] || 'normal';
  const gif = gifPersonalizado(agente, estadoExpr);
  const elGif = n.querySelector('.avatar-gif'), el3d = n.querySelector('.avatar-3d');
  if (gif) {
    if (elGif.getAttribute('src') !== gif) elGif.src = gif;
    elGif.hidden = false; el3d.hidden = true;
  } else {
    elGif.hidden = true; el3d.hidden = false;
    const nodo = nodo3dPorId.get(agente.id);
    if (nodo && typeof Node3D !== 'undefined') {
      Node3D.actualizar(nodo, { estado: estadoExpr, color: agente.avatarColor, esOro: !!agente.esArquitecto });
    }
  }
  n.querySelector('strong').textContent = agente.name + (agente.esArquitecto ? ' ★' : '');
  n.querySelector('small').textContent = ESTADO_TXT[agente.estado] || agente.estado;
  const ctx = n.querySelector('.ctx');
  if (agente.contexto && agente.contexto.pct != null) {
    ctx.hidden = false; ctx.classList.toggle('alto', !!agente.contextoAlto);
    ctx.querySelector('span').style.width = agente.contexto.pct + '%';
    ctx.title = 'Contexto: ' + agente.contexto.pct + '%';
  } else ctx.hidden = true;
  n.setAttribute('aria-label', `${agente.name}: ${agente.room}, ${ESTADO_TXT[agente.estado] || agente.estado}`);
}

// Agentes que trabajan juntos (misma sala, 2+ activos a la vez): se pintan
// como bots normales -con su nombre debajo, como siempre- y ADEMAS se
// conectan con una linea que lleva una particula viajando (pintarEnlaces,
// mas abajo). No hace falta que se toquen ni se superpongan: es una red,
// no un engranaje.
function pintarGrupo(contenedor, agentes) {
  contenedor.replaceChildren(...agentes.map((a) => { const n = nodoBot(a); pintarBot(n, a); return n; }));
  pintarEnlaces(contenedor, agentes.filter((a) => ESTADOS_GIRANDO.has(a.estado)));
}

function svgEnlaces(contenedor) {
  let svg = contenedor.querySelector('svg.enlaces');
  if (!svg) {
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'enlaces');
    contenedor.prepend(svg);
  }
  return svg;
}

// Si hay un Jefe Maestro entre los activos, todos se conectan a el (estrella:
// asi se lee como "coordina a"); si no, se conectan en cadena simple.
function pintarEnlaces(contenedor, activos) {
  const svg = svgEnlaces(contenedor);
  if (activos.length < 2) { svg.replaceChildren(); return; }
  const base = contenedor.getBoundingClientRect();
  const centro = (a) => {
    const n = nodosBot.get(a.id);
    const r = n.querySelector('.avatar').getBoundingClientRect();
    return { x: r.left + r.width / 2 - base.left, y: r.top + r.height / 2 - base.top, color: a.avatarColor || '#7fd4ff' };
  };
  const jefe = activos.find((a) => a.esArquitecto);
  const pares = jefe
    ? activos.filter((a) => a !== jefe).map((a) => [jefe, a])
    : activos.slice(1).map((a, i) => [activos[i], a]);

  svg.replaceChildren();
  for (const [a, b] of pares) {
    const pa = centro(a), pb = centro(b);
    const ns = 'http://www.w3.org/2000/svg';
    const linea = document.createElementNS(ns, 'line');
    linea.setAttribute('x1', pa.x); linea.setAttribute('y1', pa.y);
    linea.setAttribute('x2', pb.x); linea.setAttribute('y2', pb.y);
    linea.setAttribute('stroke', pb.color);
    svg.append(linea);

    const particula = document.createElementNS(ns, 'circle');
    particula.setAttribute('class', 'particula'); particula.setAttribute('r', '2.4');
    particula.setAttribute('fill', pb.color); particula.setAttribute('style', `color:${pb.color}`);
    const anim = document.createElementNS(ns, 'animateMotion');
    anim.setAttribute('dur', (1.1 + Math.random() * 0.6).toFixed(2) + 's');
    anim.setAttribute('repeatCount', 'indefinite');
    anim.setAttribute('path', `M${pa.x},${pa.y} L${pb.x},${pb.y}`);
    particula.append(anim);
    svg.append(particula);
  }
}

function pintarSalas(tablero) {
  const base = $('#bots-base');
  const enBase = tablero.agentes.filter((a) => a.room === 'base');
  pintarGrupo(base, enBase);

  const necesarias = tablero.salas;
  for (const [key, el] of salasDom) if (!necesarias.has(key)) { el.remove(); salasDom.delete(key); registrar('Sala cerrada: ' + ROOM_TITULOS[key]); }
  for (const key of necesarias) {
    if (salasDom.has(key)) continue;
    const el = document.createElement('div'); el.className = 'office-room' + (key === 'blocked' ? ' room-blocked' : '');
    el.innerHTML = `<div class="office-room-title"><span>[ ${ROOM_TITULOS[key]} ]</span><span class="n"></span></div><div class="dock-bots"></div>`;
    $('#room-host').append(el); salasDom.set(key, el); registrar('Sala abierta: ' + ROOM_TITULOS[key]);
  }
  for (const key of necesarias) {
    const el = salasDom.get(key);
    const aqui = tablero.agentes.filter((a) => a.room === key);
    el.querySelector('.n').textContent = aqui.length + ' bot(s)';
    pintarGrupo(el.querySelector('.dock-bots'), aqui);
  }
  $('#room-count').textContent = necesarias.size + ' sala(s) abierta(s)';
  $('#empty-site').hidden = (tablero._rawTasks || []).length > 0;
  pintarSeleccion();
}

// -------------------------------------------------------------- inspector

function campo(dt, valor) {
  const d1 = document.createElement('dt'); d1.textContent = dt;
  const d2 = document.createElement('dd');
  if (valor === null || valor === undefined || valor === '') { d2.textContent = 'No disponible'; d2.className = 'nodisp'; }
  else d2.textContent = valor;
  return [d1, d2];
}

async function renderInspector() {
  const tablero = ultimoTablero;
  const agente = tablero && tablero.agentes.find((a) => a.id === seleccionado);
  if (!agente) { $('#agent-name').textContent = 'Ninguno'; $('#detail').textContent = 'Pulsa un bot para inspeccionarlo.'; $('#campos').replaceChildren(); $('#question').hidden = true; return; }

  $('#bot-id').textContent = agente.id;
  $('#agent-name').textContent = agente.name;
  $('#detail').textContent = `Sala: ${ROOM_TITULOS[agente.room] || 'Base'} · ${ESTADO_TXT[agente.estado] || agente.estado}`;

  const campos = [];
  campos.push(campo('IDENTIDAD', `${agente.name}${agente.esArquitecto ? ' (Jefe Maestro)' : ''}`));
  campos.push(campo('ROL', agente.area));
  campos.push(campo('PROVEEDOR / MODELO', [agente.proveedor, agente.model, agente.effort].filter(Boolean).join(' · ') || null));
  campos.push(campo('TAREA ACTUAL', agente.tareaFoco ? `${agente.tareaFoco.title} (${BoardDatos.TASK_LABELS[agente.tareaFoco.status] || agente.tareaFoco.status})` : null));
  campos.push(campo('OBJETIVO DE LA TAREA', agente.tareaFoco ? agente.tareaFoco.acceptance : null));
  campos.push(campo('ESTADO Y UBICACIÓN', `${ESTADO_TXT[agente.estado] || agente.estado} · ${agente.room}`));
  campos.push(campo('DEPENDENCIAS / BLOQUEO', agente.bloqueo));
  campos.push(campo('REUNIÓN EN CURSO', agente.detalle));
  campos.push(campo('CONTEXTO', agente.contexto ? `${agente.contexto.usado ?? '?'} / ${agente.contexto.ventana ?? '?'} (${agente.contexto.pct ?? '?'}%)` : null));
  campos.push(campo('EVIDENCIA / RESULTADO', agente.tareaFoco ? (agente.tareaFoco.evidence || agente.tareaFoco.result) : null));
  campos.push(campo('ÚLTIMA ACTUALIZACIÓN DE LA TAREA', agente.tareaFoco ? agente.tareaFoco.actualizada : null));
  campos.push(campo('RESERVAS DE ARCHIVO', agente.reservas.length ? agente.reservas.map((r) => r.path).join('\n') : null));

  let operacion = null, salida = null;
  if (modo === 'real') {
    try {
      const act = await peticion(`/api/agents/${encodeURIComponent(agente.id)}/cli?desde=0`);
      const ultimas = (act.lineas || []).slice(-6);
      operacion = ultimas.filter((l) => l.clase === 'herramienta').map((l) => l.orden || `${l.verbo || ''} ${l.ruta || ''}`.trim()).slice(-1)[0] || null;
      salida = ultimas.map((l) => `[${l.clase}] ${l.texto}`).join('\n') || null;
    } catch { /* sin consola en vivo para este agente ahora mismo */ }
  } else { operacion = '[SIMULACIÓN] sin consola real que leer.'; }
  campos.push(campo('OPERACIÓN EN EJECUCIÓN', operacion));
  campos.push(campo('ÚLTIMA SALIDA', salida));

  $('#campos').replaceChildren(...campos.flat());

  const q = $('#question');
  if (agente.pregunta) {
    q.hidden = false; $('#question-body').textContent = agente.pregunta.body;
    const opciones = agente.pregunta.opciones || [];
    const cont = $('#question-opciones'); cont.replaceChildren();
    if (opciones.length) {
      for (const op of opciones) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = op;
        if (modo === 'demo') { b.disabled = true; b.title = 'Simulación: sin acción real.'; }
        else b.onclick = async () => { b.disabled = true; try { await peticion('/api/workflow/notice?projectId=' + encodeURIComponent(proyectoId), { method: 'POST', body: JSON.stringify({ id: agente.pregunta.id, response: op }) }); registrar('Respondido: ' + op); refrescarReal(); } catch (e) { registrar('Error al responder: ' + e.message); b.disabled = false; } };
        cont.append(b);
      }
    }
  } else q.hidden = true;
}

// ----------------------------------------------------------- vista web

let vistaWebEstado = null, vistaWebTimer = null, capturaEnCurso = false;
let colaEntradaWeb = Promise.resolve();

function navegadorApi(id = proyectoId) { return `/api/projects/${encodeURIComponent(id)}/navegador`; }

function pintarVistaWeb(d) {
  vistaWebEstado = d;
  const imagen = $('#vista-web-imagen');
  if (!d.abierto) {
    imagen.hidden = true;
    imagen.removeAttribute('src');
    $('#vista-web-estado').textContent = 'Introduce la URL de una aplicación para comenzar.';
    return;
  }
  if (document.activeElement !== $('#vista-web-ruta')) $('#vista-web-ruta').value = d.url;
  $('#vista-web-estado').textContent = d.titulo || d.url;
  if (d.imagenBase64) { imagen.src = `data:${d.mimeType};base64,${d.imagenBase64}`; imagen.hidden = false; }
}

async function actualizarVistaWeb() {
  if (capturaEnCurso || !proyectoId || document.hidden || $('#tab-web').hidden) return;
  const id = proyectoId;
  capturaEnCurso = true;
  try {
    const d = await peticion(navegadorApi(id));
    if (id !== proyectoId || $('#tab-web').hidden) return;
    pintarVistaWeb(d);
    if (d.dialogo) {
      let texto = '', aceptar = true;
      if (d.dialogo.tipo === 'prompt') { texto = prompt(d.dialogo.mensaje, d.dialogo.valor); aceptar = texto !== null; }
      else if (d.dialogo.tipo === 'confirm') aceptar = confirm(d.dialogo.mensaje);
      else alert(d.dialogo.mensaje);
      await enviarAccionWeb({ accion: 'dialogo', aceptar, texto: texto || '' });
    }
  } catch (e) {
    if (id === proyectoId) $('#vista-web-estado').textContent = 'Navegador: ' + e.message;
  } finally { capturaEnCurso = false; }
}

function enviarAccionWeb(datos) {
  const id = proyectoId;
  if (!id) return Promise.resolve();
  const trabajo = colaEntradaWeb.catch(() => {}).then(async () => {
    if (id !== proyectoId) return;
    const d = await peticion(navegadorApi(id), { method: 'POST', body: JSON.stringify(datos) });
    if (id === proyectoId) pintarVistaWeb(d);
  });
  colaEntradaWeb = trabajo.catch((e) => {
    if (id === proyectoId) $('#vista-web-estado').textContent = 'Navegador: ' + e.message;
  });
  return colaEntradaWeb;
}

function mostrarTabArchivos(web) {
  $('#tab-archivos').hidden = web;
  $('#tab-web').hidden = !web;
  for (const [id, activo] of [['archivos', !web], ['web', web]]) {
    const boton = $('#tab-btn-' + id);
    boton.classList.toggle('activo', activo);
    boton.setAttribute('aria-pressed', String(activo));
  }
  if (vistaWebTimer) clearInterval(vistaWebTimer);
  vistaWebTimer = null;
  if (web) {
    actualizarVistaWeb();
    vistaWebTimer = setInterval(actualizarVistaWeb, 800);
  }
}

async function cargarVistaWeb() {
  if (!proyectoId) return;
  const ruta = $('#vista-web-ruta').value.trim() || 'index.html';
  let url;
  try {
    if (/^https?:\/\//i.test(ruta)) url = new URL(ruta);
    else if (/^[a-z][a-z0-9+.-]*:/i.test(ruta)) throw new Error('usa una dirección http o https');
    else {
      const base = `/api/projects/${encodeURIComponent(proyectoId)}/vista/`;
      url = new URL(base + ruta.split('/').map(encodeURIComponent).join('/'), location.origin);
    }
    if (url.username || url.password) throw new Error('no incluyas contraseñas en la dirección');
  } catch (e) { $('#vista-web-estado').textContent = e.message; return; }
  $('#vista-web-estado').textContent = 'Abriendo aplicación…';
  await enviarAccionWeb({ accion: 'ir', url: url.href });
  actualizarVistaWeb();
}

function reiniciarVistaWeb() {
  pintarVistaWeb({ abierto: false });
  $('#vista-web-ruta').value = '';
  if (!$('#tab-web').hidden) actualizarVistaWeb();
}

$('#tab-btn-archivos').onclick = () => mostrarTabArchivos(false);
$('#tab-btn-web').onclick = () => mostrarTabArchivos(true);
$('#vista-web-ir').onclick = cargarVistaWeb;
$('#vista-web-recargar').onclick = () => enviarAccionWeb({ accion: 'recargar' });
$('#vista-web-atras').onclick = () => enviarAccionWeb({ accion: 'atras' });
$('#vista-web-adelante').onclick = () => enviarAccionWeb({ accion: 'adelante' });
$('#vista-web-cerrar').onclick = () => enviarAccionWeb({ accion: 'cerrar' });
$('#vista-web-externo').onclick = () => {
  const url = vistaWebEstado?.url;
  if (!url || !/^https?:\/\//i.test(url)) return;
  const destino = new URL(url);
  if (/^(localhost|127\..*|0\.0\.0\.0|\[::1\])$/i.test(destino.hostname) && destino.hostname !== location.hostname) {
    $('#vista-web-estado').textContent = 'La dirección es local al servidor. Usa la URL de acceso de la aplicación para abrirla desde tu PC.';
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
};
$('#vista-web-ruta').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); cargarVistaWeb(); }
});

const pantallaWeb = $('#vista-web-pantalla');
function posicionWeb(e) {
  const r = $('#vista-web-imagen').getBoundingClientRect();
  return { x: Math.max(0, Math.min(vistaWebEstado.width, (e.clientX - r.left) * vistaWebEstado.width / r.width)),
    y: Math.max(0, Math.min(vistaWebEstado.height, (e.clientY - r.top) * vistaWebEstado.height / r.height)) };
}
pantallaWeb.addEventListener('click', (e) => {
  if (!vistaWebEstado?.abierto || $('#vista-web-imagen').hidden) return;
  pantallaWeb.focus({ preventScroll: true });
  enviarAccionWeb({ accion: 'click', ...posicionWeb(e), doble: e.detail === 2 });
});
pantallaWeb.addEventListener('keydown', (e) => {
  if (!vistaWebEstado?.abierto || e.isComposing || ['Control', 'Alt', 'Meta', 'Shift'].includes(e.key)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return; // paste lo entrega como texto, sin leer el portapapeles por nuestra cuenta.
  const teclas = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault(); enviarAccionWeb({ accion: 'texto', texto: e.key });
  } else if (teclas.has(e.key) || e.key.length === 1) {
    e.preventDefault();
    const modificadores = [['Control', e.ctrlKey], ['Meta', e.metaKey], ['Alt', e.altKey], ['Shift', e.shiftKey]].filter(([, activo]) => activo).map(([nombre]) => nombre);
    enviarAccionWeb({ accion: 'tecla', tecla: [...modificadores, e.key === ' ' ? 'Space' : e.key].join('+') });
  }
});
pantallaWeb.addEventListener('paste', (e) => {
  if (!vistaWebEstado?.abierto) return;
  e.preventDefault(); enviarAccionWeb({ accion: 'texto', texto: e.clipboardData.getData('text') });
});
pantallaWeb.addEventListener('wheel', (e) => {
  if (!vistaWebEstado?.abierto) return;
  e.preventDefault(); enviarAccionWeb({ accion: 'scroll', dx: Math.max(-4000, Math.min(4000, e.deltaX)), dy: Math.max(-4000, Math.min(4000, e.deltaY)) });
}, { passive: false });

// ----------------------------------------------------------- chat de Jefe Maestro

let chatJefeId = null, chatJefeTimer = null, chatLeyendo = false, chatFirma = '';
const chatBorradores = new Map();

function cerrarChatJefe() {
  if (chatJefeId) chatBorradores.set(chatJefeId, $('#chat-jefe-texto').value);
  chatJefeId = null; chatFirma = '';
  $('#chat-jefe').hidden = true;
  document.querySelector('.inspector-content').hidden = false;
  if (chatJefeTimer) clearInterval(chatJefeTimer);
  chatJefeTimer = null;
}

async function abrirChatJefe(id) {
  if (!id) id = ultimoTablero?.agentes.find(a => a.esArquitecto)?.id;
  if (!id || modo !== 'real') { registrar('Selecciona un proyecto real con Jefe Maestro.'); return; }
  if (chatJefeId !== id) {
    if (chatJefeId) chatBorradores.set(chatJefeId, $('#chat-jefe-texto').value);
    $('#chat-jefe-texto').value = chatBorradores.get(id) || '';
    chatFirma = ''; $('#chat-jefe-mensajes').replaceChildren();
  }
  chatJefeId = id;
  aplicarInspectorOculto(false);
  $('#chat-jefe').hidden = false;
  document.querySelector('.inspector-content').hidden = true;
  if (chatJefeTimer) clearInterval(chatJefeTimer);
  chatJefeTimer = setInterval(refrescarChatJefe, 2500);
  await refrescarChatJefe();
  $('#chat-jefe-texto').focus({ preventScroll: true });
}

async function refrescarChatJefe() {
  if (!chatJefeId || chatLeyendo || document.hidden) return;
  const id = chatJefeId;
  chatLeyendo = true;
  try {
    const d = await peticion(`/api/agents/${encodeURIComponent(id)}/messages?conversation=user&limite=120`);
    if (id !== chatJefeId) return;
    const firma = d.messages.map(m => m.id).join(',');
    if (firma !== chatFirma) {
      const caja = $('#chat-jefe-mensajes');
      const abajo = caja.scrollHeight - caja.scrollTop - caja.clientHeight < 60 || !chatFirma;
      caja.replaceChildren(...d.messages.map((m) => {
        const fila = document.createElement('div'); fila.className = 'chat-jefe-mensaje' + (m.role === 'user' ? ' usuario' : '');
        const quien = document.createElement('strong'); quien.textContent = m.role === 'user' ? 'Tú' : m.role === 'assistant' ? 'Jefe Maestro' : 'Sistema';
        const texto = document.createElement('span'); texto.textContent = m.body;
        fila.append(quien, texto); return fila;
      }));
      chatFirma = firma;
      if (abajo) caja.scrollTop = caja.scrollHeight;
    }
    $('#chat-jefe-estado').textContent = d.status === 'working' ? 'Jefe Maestro está trabajando. Puedes enviarle otra orden o usar Emergencia.' : d.status === 'queued' ? 'Orden en cola.' : '';
  } catch (e) { if (id === chatJefeId) $('#chat-jefe-estado').textContent = e.message; }
  finally { chatLeyendo = false; }
}

$('#chat-jefe-abrir').onclick = () => abrirChatJefe();
$('#chat-jefe-cerrar').onclick = cerrarChatJefe;
$('#chat-jefe-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = chatJefeId, area = $('#chat-jefe-texto'), texto = area.value.trim();
  if (!id || !texto || $('#chat-jefe-enviar').disabled) return;
  $('#chat-jefe-enviar').disabled = true;
  try {
    const contexto = vistaWebEstado?.abierto ? '\n\n[El navegador compartido del proyecto está abierto. Usa la herramienta navegador con accion ver para mirar la misma sesión antes de actuar sobre la página.]' : '';
    await peticion(`/api/agents/${encodeURIComponent(id)}/messages`, { method: 'POST', body: JSON.stringify({ text: texto + contexto, conversation: 'user' }) });
    if (chatBorradores.get(id)?.trim() === texto) chatBorradores.delete(id);
    if (id === chatJefeId && area.value.trim() === texto) area.value = '';
    await refrescarChatJefe();
  } catch (err) { if (id === chatJefeId) $('#chat-jefe-estado').textContent = 'No se pudo enviar: ' + err.message; }
  finally { $('#chat-jefe-enviar').disabled = false; }
});

// ----------------------------------------------------------- navegador de archivos
//
// Dos paneles independientes: la LISTA (izquierda, navega carpetas) y el
// EDITOR (derecha, muestra/edita el archivo que hayas clicado). Antes era
// una sola funcion que los pisaba -al abrir un archivo desaparecia la
// lista-; ahora cada uno vive en su propio estado y no se estorban.

async function cargarCarpeta(ruta) {
  if (!proyectoId) return;
  try {
    const q = ruta ? '&ruta=' + encodeURIComponent(ruta) : '';
    const d = await peticion(`/api/projects/${encodeURIComponent(proyectoId)}/archivos?x=1${q}`);
    if (d.tipo !== 'directorio') return;
    rutaListado = d.ruta;
    $('#archivos-ruta').textContent = d.ruta;
    $('#archivos-lista').replaceChildren(...d.entradas.map((e) => {
      const div = document.createElement('div');
      const rutaHija = d.ruta.replace(/\/$/, '') + '/' + e.nombre;
      const nombre = document.createElement('span'); nombre.textContent = (e.tipo === 'directorio' ? '📁 ' : '📄 ') + e.nombre;
      const tam = document.createElement('span'); tam.className = 'tam'; tam.textContent = e.tamano != null ? Math.round(e.tamano / 1024) + ' KB' : '';
      div.append(nombre, tam);
      div.dataset.ruta = rutaHija;
      div.classList.toggle('activo', rutaHija === rutaEditando);
      div.onclick = () => (e.tipo === 'directorio' ? cargarCarpeta(rutaHija) : abrirArchivo(rutaHija));
      return div;
    }));
  } catch (e) { registrar('No se pudo listar la carpeta: ' + e.message); }
}
$('#archivos-arriba').onclick = () => { if (rutaListado) cargarCarpeta(rutaListado.split('/').slice(0, -1).join('/') || '/'); };

async function abrirArchivo(ruta) {
  if (!proyectoId) return;
  $('#archivos-editor-cabecera').textContent = ruta;
  $('#archivos-aviso').hidden = true;
  $('#archivos-contenido').hidden = true;
  $('#archivos-guardar-barra').hidden = true;
  try {
    const d = await peticion(`/api/projects/${encodeURIComponent(proyectoId)}/archivos?x=1&ruta=` + encodeURIComponent(ruta));
    if (d.tipo !== 'archivo') return;
    rutaEditando = d.ruta;
    $('#archivos-editor-cabecera').textContent = d.ruta;
    $('#archivos-lista').querySelectorAll('div').forEach((div) => div.classList.toggle('activo', div.dataset.ruta === rutaEditando));
    if (d.contenido == null) { $('#archivos-aviso').hidden = false; $('#archivos-aviso').textContent = d.motivo || 'Sin vista previa.'; }
    else {
      const area = $('#archivos-contenido');
      area.hidden = false; area.value = d.contenido; area.dataset.original = d.contenido;
      $('#archivos-guardar-barra').hidden = false;
      $('#archivos-guardar').disabled = true;
      $('#archivos-guardar-estado').className = ''; $('#archivos-guardar-estado').textContent = '';
    }
  } catch (e) { $('#archivos-aviso').hidden = false; $('#archivos-aviso').textContent = e.message; }
}

$('#archivos-contenido').addEventListener('input', () => {
  const area = $('#archivos-contenido');
  $('#archivos-guardar').disabled = area.value === area.dataset.original;
  $('#archivos-guardar-estado').className = ''; $('#archivos-guardar-estado').textContent = '';
});
$('#archivos-guardar').onclick = async () => {
  const area = $('#archivos-contenido');
  const boton = $('#archivos-guardar'); const estado = $('#archivos-guardar-estado');
  boton.disabled = true; estado.className = ''; estado.textContent = 'Guardando…';
  try {
    await peticion(`/api/projects/${encodeURIComponent(proyectoId)}/archivos`, {
      method: 'PUT', body: JSON.stringify({ ruta: rutaEditando, contenido: area.value })
    });
    area.dataset.original = area.value;
    estado.className = 'ok'; estado.textContent = 'Guardado.';
    registrar('Archivo editado: ' + rutaEditando);
  } catch (e) {
    boton.disabled = false; estado.className = 'err'; estado.textContent = 'Error: ' + e.message;
  }
};

// --------------------------------------------------------------- arranque

(async function iniciar() {
  await cargarProyectos();
  await refrescarReal();
  await cargarCarpeta();
  arrancarSondeo();
})();

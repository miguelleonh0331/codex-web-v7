'use strict';
let workState = { tasks: [], notices: [] };
let workProject = null;
let workSignature = '';
let workNoticeSignature = '';
let workTask = null;
let workCursor = 0;
const workSeen = new Set();
const workLabels = { pending: 'Esperando dependencias', queued: 'En cola de ejecución', blocked: 'Bloqueada por dependencia', running: 'Ejecutando', review: 'Jefe Maestro está coordinando',
  validating: 'Validando entrega', attention: 'Necesita tu prueba', done: 'Completada', error: 'Intento fallido', interrupted: 'Recuperando tras reinicio' };
const workNiveles = { rapido: 'rápido · trabajo mecánico', normal: 'normal', profundo: 'profundo · más capacidad' };
const workQuery = () => '?projectId=' + encodeURIComponent(pisoActual || '');

let conversationRows = [];
let conversationSignature = '';

function closeConversationInbox() {
  $('#conversation-inbox').hidden = true;
  $('#agent-list').hidden = false;
  $('#conversation-open').setAttribute('aria-expanded', 'false');
}

function resetConversations() {
  closeConversationInbox();
  conversationRows = [];
  conversationSignature = '';
  $('#conversation-list').replaceChildren();
  $('#conversation-bar').hidden = true;
}

function updateConversations(data) {
  conversationRows = data.conversations || [];
  const agent = agents.find(a => a.id === selected);
  $('#conversation-owner').textContent = agent?.name || '';
  const current = conversationRows.find(c => c.id === activeConversation);
  $('#conversation-current').textContent = current?.name || '';
  $('#conversation-readonly').hidden = activeConversation === 'user';
  $('#conversation-bar').hidden = false;
  const signature = JSON.stringify([selected, activeConversation, conversationRows]);
  if (signature === conversationSignature) return;
  conversationSignature = signature;
  $('#conversation-list').replaceChildren(...conversationRows.map(c => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'conversation-item';
    button.setAttribute('aria-current', c.id === activeConversation ? 'true' : 'false');
    const name = document.createElement('strong'); name.textContent = c.name;
    const detail = document.createElement('small');
    detail.textContent = c.id === 'user' ? 'Tu conversación' : c.id === 'legacy' ? 'Historial · solo lectura' : 'Canal interno · solo lectura';
    button.append(name, detail);
    button.onclick = async () => {
      activeConversation = c.id;
      ultimoMsgId = 0;
      $('#messages').replaceChildren();
      ajustarCompositor();
      updateConversations({ conversations: conversationRows });
      setView('chat');
      await renderMessages(true);
    };
    return button;
  }));
}

$('#conversation-open').onclick = () => {
  if (!selected) return;
  $('#agent-list').hidden = true;
  $('#conversation-inbox').hidden = false;
  $('#conversation-open').setAttribute('aria-expanded', 'true');
  setView('agents');
  const current = $('#conversation-list [aria-current="true"]');
  (current || $('#conversation-back')).focus();
};
$('#conversation-back').onclick = () => {
  closeConversationInbox();
  $('#agent-list .sel')?.scrollIntoView({ block: 'nearest' });
};

function openWork() { $('#work-panel').hidden = false; refreshWorkflow(); }
$('#work-open').onclick = openWork;
// En el movil y en la aplicacion instalada se abre en la misma ventana: una
// pestana nueva sacaria al usuario de la PWA al navegador. La pagina abierta
// tiene su boton de volver.
function abrirPagina(url) {
  const app = matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
  if (app || matchMedia('(max-width: 900px)').matches) location.assign(url);
  else window.open(url, '_blank', 'noopener');
}
$('#orquestador-open').onclick = () => {
  if (!pisoActual) return;
  abrirPagina('/orquestador.html?projectId=' + encodeURIComponent(pisoActual));
};
// Chat de sistema: agente autonomo con root, sin proyecto ni especialistas.
$('#sistema-open').onclick = () => { abrirPagina('/sistema.html'); };
$('#work-close').onclick = () => { $('#work-panel').hidden = true; };
$('#work-banner').onclick = openWork;

async function refreshWorkflow() {
  if (!pisoActual) return;
  const pid = pisoActual;
  try {
    const data = await api('/api/workflow/state' + workQuery());
    if (pid !== pisoActual) return;
    if (workProject !== pid) {
      workProject = pid; workTask = null; workCursor = 0; workSignature = '';
      $('#work-output').textContent = 'Selecciona una tarea para ver comandos y resultados.';
    }
    workState = data;
    const attention = data.notices.filter(n => n.kind === 'attention');
    // Las aprobaciones se piden de una en una: «en_espera» son las que van detras de la primera.
    const enCola = attention.filter(n => n.en_espera).length;
    const banner = $('#work-banner');
    // El banner solo sale cuando el usuario tiene que intervenir (pedido
    // 2026-12-11). Lo que termina bien ya no avisa (2026-12-12); lo que Jefe
    // Maestro esta revisando sigue en «Trabajo y avisos».
    banner.hidden = !attention.length;
    banner.classList.toggle('needs-attention', attention.length > 0);
    banner.textContent = attention.length ? `🟠 Una prueba necesita tu respuesta${enCola ? ` (y ${enCola} más en cola)` : ''} — abrir bandeja` : '';
    // El boton flotante es un icono: el texto va en title/aria-label (y en
    // data-texto, que movil.js copia al menu «Más»); el numero, en una insignia.
    const trabajo = $('#work-open');
    const textoTrabajo = attention.length ? `🟠 Necesita tu prueba${enCola ? ` (+${enCola} en cola)` : ''}` : 'Trabajo y avisos' + (data.notices.length ? ` (${data.notices.length})` : '');
    const cuenta = attention.length || data.notices.length;
    trabajo.innerHTML = `<span aria-hidden="true">📋</span>${cuenta ? `<b class="insignia" aria-hidden="true">${cuenta}</b>` : ''}`;
    trabajo.title = `${textoTrabajo} · Arrástralo para moverlo · clic derecho: devolverlo a su sitio`;   // como en botonesMovibles (app.js)
    trabajo.setAttribute('aria-label', textoTrabajo);
    trabajo.dataset.texto = textoTrabajo;
    trabajo.classList.toggle('needs-attention', attention.length > 0);
    for (const n of data.notices) {
      // Suena cuando una prueba pasa a ser la que toca contestar, no cuando entra en la cola.
      const clave = n.id + (n.en_espera ? '|espera' : '');
      if (!workSeen.has(clave)) { workSeen.add(clave); if (n.kind === 'attention' && !n.en_espera) sonar('error'); }
    }
    pintarAprobacionEnChat();
    const signature = JSON.stringify(data);
    if (JSON.stringify(data.notices) !== workNoticeSignature) {
      // Keep a response draft while task statuses change in the background.
      const drafts = new Map([...document.querySelectorAll('#work-notices textarea')].map(el => [el.dataset.id, el.value]));
      workNoticeSignature = JSON.stringify(data.notices);
      $('#work-notices').replaceChildren(...data.notices.map(n => noticeCard(n, drafts.get(n.id) || '')));
    }
    if (signature !== workSignature) {
      workSignature = signature;
      renderWorkMap(data.tasks, data.project || null);
    }
    if (workTask && !$('#work-panel').hidden) await refreshWorkOutput();
  } catch (e) { $('#work-error').textContent = e.message; }
}

/** Envía la respuesta de un aviso y refresca. Compartido por botones y texto. */
async function responderAviso(n, respuesta, boton) {
  boton.disabled = true;
  try {
    await api('/api/workflow/notice' + workQuery(), { method: 'POST', body: JSON.stringify({ id: n.id, response: respuesta }) });
    $('#work-error').textContent = ''; await refreshWorkflow();
  } catch (e) { $('#work-error').textContent = e.message; } finally { boton.disabled = false; }
}

// ----------------------------------------- aprobacion dentro del chat
// La prueba (o el plan) que Jefe Maestro espera de ti sale ABAJO DEL CHAT, con
// sus botones, en vez de en otra ventana. Solo una a la vez: las demas esperan
// detras y salen cuando contestas esta (el servidor lo impone: workflow.js).
let aprobFirma = '';
let aprobBorrador = { id: null, texto: '' };

function pintarAprobacionEnChat() {
  const caja = document.getElementById('aprobacion-chat');
  if (!caja) return;
  const avisos = (workState && workState.notices) || [];
  const cabeza = chiefSelected() && (typeof activeConversation === 'undefined' || activeConversation === 'user')
    ? avisos.find(n => (n.kind === 'attention' || n.kind === 'plan') && !n.en_espera) : null;
  const detras = avisos.filter(n => (n.kind === 'attention' || n.kind === 'plan') && n.en_espera).length;
  // Sin nada que contestar: se esconde siempre (aunque la firma no cambie, p. ej. tras contestar la ultima).
  if (!cabeza) { aprobFirma = ''; caja.hidden = true; caja.replaceChildren(); return; }
  const firma = JSON.stringify([cabeza.id, detras, pisoActual]);
  if (firma === aprobFirma) return;      // sin cambios: no se repinta (se perderia lo que estas escribiendo ni el foco)
  aprobFirma = firma;

  const card = document.createElement('article');
  card.className = 'aprobacion-tarjeta ' + cabeza.kind;
  const cab = document.createElement('div'); cab.className = 'aprobacion-cab';
  cab.textContent = cabeza.kind === 'plan' ? '📝 Plan para aprobar' : '🟠 Necesito tu respuesta';
  const titulo = document.createElement('strong'); titulo.textContent = cabeza.title;
  const cuerpo = document.createElement('p'); cuerpo.className = 'aprobacion-cuerpo'; cuerpo.textContent = cabeza.body;
  const error = document.createElement('div'); error.className = 'aprobacion-error'; error.setAttribute('role', 'alert');
  card.append(cab, titulo, cuerpo);

  const bloquear = (v) => card.querySelectorAll('button,textarea').forEach(x => { x.disabled = v; });
  const enviar = async (ruta, cuerpoPeticion) => {
    bloquear(true); error.textContent = '';
    try {
      await api(ruta + workQuery(), { method: 'POST', body: JSON.stringify(cuerpoPeticion) });
      aprobBorrador = { id: null, texto: '' };
      aprobFirma = '';
      await refreshWorkflow();
      if (typeof actualizarTarjetasPlan === 'function') actualizarTarjetasPlan(true);
    } catch (e) { error.textContent = e.message; bloquear(false); }
  };
  const caja2 = document.createElement('textarea');
  caja2.rows = 2; caja2.maxLength = 8000;
  caja2.value = aprobBorrador.id === cabeza.id ? aprobBorrador.texto : '';
  caja2.oninput = () => { aprobBorrador = { id: cabeza.id, texto: caja2.value }; };

  if (cabeza.kind === 'attention') {
    if (cabeza.opciones && cabeza.opciones.length) {
      const fila = document.createElement('div'); fila.className = 'work-opciones';
      for (const opcion of cabeza.opciones) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'work-opcion'; b.textContent = opcion;
        b.onclick = () => enviar('/api/workflow/notice', { id: cabeza.id, response: opcion });
        fila.append(b);
      }
      card.append(fila);
    }
    caja2.placeholder = cabeza.opciones && cabeza.opciones.length ? 'o escribe otra respuesta…' : 'Resultado de tu prueba, detalles o error observado…';
    caja2.setAttribute('aria-label', 'Tu respuesta');
    const mandar = document.createElement('button'); mandar.type = 'button'; mandar.className = 'aprobacion-enviar'; mandar.textContent = 'Enviar y continuar';
    mandar.onclick = () => {
      if (!caja2.value.trim()) { caja2.focus(); error.textContent = 'Escribe tu respuesta o pulsa una de las opciones.'; return; }
      enviar('/api/workflow/notice', { id: cabeza.id, response: caja2.value.trim() });
    };
    card.append(caja2, mandar);
  } else {
    caja2.placeholder = 'Si pides cambios, ¿qué cambiarías del plan?';
    caja2.setAttribute('aria-label', 'Cambios que pides al plan');
    const fila = document.createElement('div'); fila.className = 'work-opciones';
    const boton = (texto, accion) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'work-opcion'; b.textContent = texto; b.onclick = accion; fila.append(b); return b; };
    boton('✓ Aprobar y ejecutar', () => enviar('/api/workflow/plan', { taskId: cabeza.task_id, accion: 'aprobar' }));
    boton('✎ Pedir cambios', () => {
      if (!caja2.value.trim()) { caja2.focus(); error.textContent = 'Escribe qué quieres cambiar del plan.'; return; }
      enviar('/api/workflow/plan', { taskId: cabeza.task_id, accion: 'cambios', comentario: caja2.value.trim() });
    });
    boton('✕ Cancelar', () => { if (confirm('¿Cancelar este plan? No se ejecutará nada.')) enviar('/api/workflow/plan', { taskId: cabeza.task_id, accion: 'cancelar' }); });
    card.append(fila, caja2);
  }
  card.append(error);
  if (detras) {
    const pie = document.createElement('div'); pie.className = 'aprobacion-pie';
    pie.textContent = detras === 1 ? '＋ 1 aprobación más espera detrás de esta; saldrá cuando contestes.' : `＋ ${detras} aprobaciones más esperan detrás de esta; saldrán de una en una.`;
    card.append(pie);
  }
  caja.replaceChildren(card);
  caja.hidden = false;
  // Visible sin tener que buscarla: si estabas leyendo abajo, el chat sigue anclado.
  const msgs = document.getElementById('messages');
  if (msgs && msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 200) msgs.scrollTop = msgs.scrollHeight;
}

function noticeCard(n, draft) {
  const card = document.createElement('article');
  card.className = 'work-notice ' + n.kind;
  const title = document.createElement('strong'); title.textContent = n.title;
  if (n.en_espera) {
    // Va detras de otra aprobacion: se muestra pero no se contesta todavia.
    card.classList.add('en-espera');
    const espera = document.createElement('p'); espera.className = 'muted';
    espera.textContent = '⏳ En cola: te la pediré cuando contestes la anterior.';
    card.append(title, espera);
    return card;
  }
  const text = document.createElement('p'); text.textContent = n.body;
  card.append(title, text);

  // Respuestas cerradas: un clic en vez de teclear lo que el especialista ya
  // sabe nombrar. El cuadro de texto sigue debajo porque la respuesta correcta
  // a veces no es ninguna de las que ofrecio.
  let input;
  if (n.kind === 'attention' && n.opciones?.length) {
    const fila = document.createElement('div');
    fila.className = 'work-opciones';
    for (const opcion of n.opciones) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'work-opcion'; b.textContent = opcion;
      b.onclick = () => responderAviso(n, opcion, b);
      fila.append(b);
    }
    card.append(fila);
  }
  if (n.kind === 'attention') {
    input = document.createElement('textarea'); input.dataset.id = n.id;
    input.placeholder = n.opciones?.length
      ? 'o escribe otra respuesta…'
      : 'Resultado de tu prueba, detalles o error observado…';
    input.value = draft;
    input.setAttribute('aria-label', 'Resultado de la prueba solicitada'); card.append(input);
  }
  const taskButton = document.createElement('button'); taskButton.textContent = 'Ver tarea y ejecución';
  taskButton.onclick = () => selectWorkTask(n.task_id); card.append(taskButton);
  const button = document.createElement('button'); button.textContent = input ? 'Enviar resultado y continuar' : 'Marcar leído';
  button.onclick = () => responderAviso(n, input?.value || '', button);
  card.append(button); return card;
}

// --------------------------------------------------------- mapa de flujo
// El panel de Jefe Maestro muestra el trabajo como un mapa en vez de una
// lista: cada tarea es un nodo con la cara de su especialista, las lineas
// bajan del encargo a sus subtareas y las discontinuas marcan dependencias.
// Los nodos se reutilizan entre refrescos para que las animaciones de los
// que estan trabajando no se reinicien cada vez que llega el sondeo.

const SVG_NS = 'http://www.w3.org/2000/svg';
// Cada estado del backend se traduce a una expresion del robot ya existente.
const workFaces = { running: 'piensa', review: 'escucha', validating: 'curioso', done: 'feliz',
  attention: 'alerta', error: 'error', interrupted: 'alerta', pending: 'normal', queued: 'normal', blocked: 'normal' };
const workActive = new Set(['running', 'review', 'validating']);
const NODE_W = 200, NODE_HALF = 46, GAP_X = 26, ROW_H = 152;
let workMapShape = '';
const workMapNodes = new Map();
const workDone = new Map();
let workMapHostId = '';

/** ¿Es Jefe Maestro el especialista que se esta mirando? */
function chiefSelected() {
  const agent = agents.find(a => a.id === selected);
  return !!(agent && agent.es_arquitecto);
}

// El mapa vive en «Trabajo y avisos»: sobre el chat de Jefe Maestro va el
// panel del proyecto (indicadores y atajos), que es lo que sirve alli.
function workMapHost() { return $('#work-tasks'); }

/** Al cambiar de especialista el mapa se recoloca ya, sin esperar al sondeo. */
function updateChiefMap() { renderWorkMap(workState.tasks || [], workState.project || null); aprobFirma = ''; pintarAprobacionEnChat(); }

/** Profundidad de cada tarea siguiendo parent_id, a prueba de ciclos. */
function workLevels(tasks) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const level = new Map();
  const walk = (task, seen) => {
    if (level.has(task.id)) return level.get(task.id);
    if (seen.has(task.id)) return 0;            // ciclo: lo tratamos como raiz
    seen.add(task.id);
    const parent = task.parent_id ? byId.get(task.parent_id) : null;
    const depth = parent ? walk(parent, seen) + 1 : 0;
    level.set(task.id, depth);
    return depth;
  };
  for (const t of tasks) walk(t, new Set());
  return level;
}

/**
 * Arbol ordenado: primero se reparten las hojas y luego cada encargo se
 * centra sobre sus subtareas, subiendo nivel a nivel. Asi las lineas caen
 * rectas desde Jefe Maestro en vez de cruzarse.
 */
function workLayout(tasks) {
  const level = workLevels(tasks);
  const rows = new Map();
  for (const t of tasks) {
    const d = level.get(t.id) || 0;
    if (!rows.has(d)) rows.set(d, []);
    rows.get(d).push(t);
  }
  const depths = [...rows.keys()].sort((a, b) => a - b);
  const children = new Map();
  for (const t of tasks) {
    if (!t.parent_id) continue;
    if (!children.has(t.parent_id)) children.set(t.parent_id, []);
    children.get(t.parent_id).push(t.id);
  }
  const STEP = NODE_W + GAP_X;
  const x = new Map();
  for (const depth of [...depths].reverse()) {
    const row = rows.get(depth);
    let next = 0;
    for (const t of row) {
      const kids = (children.get(t.id) || []).filter(id => x.has(id));
      // Un encargo se coloca sobre el centro de sus subtareas; una hoja toma
      // el siguiente hueco libre de su fila.
      x.set(t.id, kids.length
        ? kids.reduce((sum, id) => sum + x.get(id), 0) / kids.length
        : next);
      next = Math.max(next, x.get(t.id)) + STEP;
    }
    // Separa lo que haya quedado encimado tras centrar.
    row.slice().sort((a, b) => x.get(a.id) - x.get(b.id)).forEach((t, i, sorted) => {
      if (!i) return;
      const previous = x.get(sorted[i - 1].id);
      if (x.get(t.id) < previous + STEP) x.set(t.id, previous + STEP);
    });
  }
  const min = Math.min(...x.values()), max = Math.max(...x.values());
  const width = (max - min) + NODE_W + GAP_X * 2;
  const pos = new Map();
  for (const t of tasks) {
    pos.set(t.id, [x.get(t.id) - min + NODE_W / 2 + GAP_X, (level.get(t.id) || 0) * ROW_H + 70]);
  }
  // El hueco de abajo deja sitio a las dependencias laterales, que bajan.
  return { pos, width, height: (depths.length - 1) * ROW_H + 70 + NODE_HALF + 70 };
}

function workEdgePath(from, to, sibling) {
  const [x1, y1] = from, [x2, y2] = to;
  if (sibling) {                                 // dependencia lateral: baja y vuelve
    const dip = Math.max(y1, y2) + NODE_HALF + 42;
    return `M${x1},${y1 + NODE_HALF} C${x1},${dip} ${x2},${dip} ${x2},${y2 + NODE_HALF}`;
  }
  const start = y1 + NODE_HALF, end = y2 - NODE_HALF, mid = (start + end) / 2;
  return `M${x1},${start} C${x1},${mid} ${x2},${mid} ${x2},${end}`;
}

function workNode(task) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'work-node';
  node.dataset.task = task.id;
  node.innerHTML = '<span class="work-node-face"></span><span class="work-node-text">'
    + '<strong class="work-node-title"></strong><small class="work-node-owner"></small></span>'
    + '<span class="work-node-state"><i></i><span class="work-node-label"></span></span>';
  node.onclick = () => selectWorkTask(task.id);
  return node;
}

/** Refresca un nodo ya existente sin recrearlo, para no cortar animaciones. */
function paintWorkNode(node, task) {
  const owner = agents.find(a => a.id === task.owner_id);
  const face = workFaces[task.status] || 'normal';
  if (node.dataset.face !== face || node.dataset.owner !== (task.owner_id || '')) {
    node.dataset.face = face;
    node.dataset.owner = task.owner_id || '';
    node.querySelector('.work-node-face').innerHTML = owner
      ? avatar(owner, 34, face)
      : (typeof robotSvg === 'function' ? robotSvg(task.owner_id || task.id, face, 34) : '');
  }
  node.querySelector('.work-node-title').textContent = task.title;
  node.querySelector('.work-node-owner').textContent = owner ? owner.name : 'Especialista';
  // En marcha: lo que hace su especialista ahora mismo, en palabras.
  const ahora = task.status === 'running' && workState.ahora && workState.ahora[task.owner_id];
  node.querySelector('.work-node-label').textContent = ahora ? ahora.frase : (workLabels[task.status] || task.status);
  node.title = `${task.title}\n${owner ? owner.name : 'Especialista'} · ${workLabels[task.status] || task.status}`
    + (ahora ? `\nAhora: ${ahora.frase}` : '')
    + (task.dependencies.length ? `\nEspera ${task.dependencies.length} dependencia(s)` : '');

  if (node.dataset.status !== task.status) {
    // Al entrar en Completada se muestra una confirmacion breve, una sola vez.
    if (task.status === 'done' && node.dataset.status) {
      node.classList.add('just-done');
      clearTimeout(workDone.get(task.id));
      workDone.set(task.id, setTimeout(() => node.classList.remove('just-done'), 1800));
    }
    node.dataset.status = task.status;
  }
  node.className = 'work-node is-' + task.status
    + (workActive.has(task.status) ? ' is-active' : '')
    + (owner && owner.es_arquitecto ? ' is-chief' : '')
    + (task.id === workTask ? ' selected' : '')
    + (node.classList.contains('just-done') ? ' just-done' : '');
}

function renderWorkMap(tasks, project) {
  const box = workMapHost();
  const inChat = box.id === 'chief-map';
  // Al mudarse de contenedor hay que rehacer el grafo: los nodos guardados
  // cuelgan del sitio anterior. Y en el que se deja queda dicho donde esta.
  if (box.id !== workMapHostId) {
    workMapHostId = box.id;
    workMapShape = '';
    workMapNodes.clear();
    const other = inChat ? $('#work-tasks') : $('#chief-map');
    other.replaceChildren(...(inChat ? [Object.assign(document.createElement('p'),
      { className: 'work-map-empty', textContent: 'El mapa está en el chat de Jefe Maestro.' })] : []));
  }
  // En el chat solo asoma si hay trabajo que dibujar; vacio seria estorbo.
  $('#chief-map').hidden = !inChat || !tasks.length;
  box.classList.add('work-map');
  if (!tasks.length) {
    workMapShape = ''; workMapNodes.clear();
    box.replaceChildren(Object.assign(document.createElement('p'),
      { className: 'work-map-empty', textContent: 'Sin tareas todavia. Pide un encargo a Jefe Maestro y el mapa se dibuja solo.' }));
    return;
  }

  const { pos, width, height } = workLayout(tasks);
  // Solo se reconstruye cuando cambia la forma del grafo, no en cada sondeo.
  const shape = JSON.stringify(tasks.map(t => [t.id, t.parent_id, t.owner_id, t.dependencies]));
  if (shape !== workMapShape) {
    workMapShape = shape;
    workMapNodes.clear();
    const canvas = document.createElement('div');
    canvas.className = 'work-map-canvas';
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'work-map-edges');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const byId = new Map(tasks.map(t => [t.id, t]));
    const level = workLevels(tasks);
    const edges = [];
    for (const t of tasks) {
      if (t.parent_id && pos.has(t.parent_id)) edges.push([t.parent_id, t.id, 'parent']);
      for (const dep of t.dependencies) if (pos.has(dep)) edges.push([dep, t.id, 'dep']);
    }
    for (const [from, to, kind] of edges) {
      const sibling = kind === 'dep' && level.get(from) === level.get(to);
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('class', 'work-edge ' + kind);
      path.setAttribute('d', workEdgePath(pos.get(from), pos.get(to), sibling));
      // La linea se enciende cuando el origen ya entrego y el destino trabaja.
      const source = byId.get(from), target = byId.get(to);
      if (source && target && source.status === 'done' && workActive.has(target.status)) path.classList.add('live');
      svg.append(path);
    }
    canvas.append(svg);

    for (const t of tasks) {
      const node = workNode(t);
      const [x, y] = pos.get(t.id);
      node.style.left = x + 'px';
      node.style.top = y + 'px';
      canvas.append(node);
      workMapNodes.set(t.id, node);
    }

    const head = document.createElement('div');
    head.className = 'work-map-head';
    const label = document.createElement('span');
    label.textContent = `${tasks.length} tarea(s) · ${tasks.filter(t => workActive.has(t.status)).length} en marcha`;
    head.append(providerBadge(project), label);

    const scroll = document.createElement('div');
    scroll.className = 'work-map-scroll';
    scroll.append(canvas);
    box.replaceChildren(head, scroll);
  } else {
    const live = tasks.filter(t => workActive.has(t.status)).length;
    const label = box.querySelector('.work-map-head span:last-child');
    if (label) label.textContent = `${tasks.length} tarea(s) · ${live} en marcha`;
  }

  for (const t of tasks) {
    const node = workMapNodes.get(t.id);
    if (node) paintWorkNode(node, t);
  }
}

/** Insignia del proveedor del proyecto (es del proyecto, no de cada agente). */
function providerBadge(project) {
  const span = document.createElement('span');
  span.className = 'work-provider';
  const who = (project && project.proveedor)
    || (typeof PROYECTO !== 'undefined' && PROYECTO && PROYECTO.proveedor) || '';
  const claude = /claude|anthropic/i.test(who);
  const codex = /codex|openai|gpt/i.test(who);
  if (who === 'deepseek') { span.textContent = 'DS'; span.title = 'Proyecto sobre DeepSeek'; return span; }
  if (!claude && !codex) { span.hidden = true; return span; }
  span.classList.add(claude ? 'claude' : 'openai');
  span.innerHTML = claude
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.4 13.9 8l5.7-2-3.6 4.8 5.6 2.1-5.9.8 2.3 5.5-4.6-3.7-3.4 4.8.4-6-5.9 1.3 4.3-4.2L3.1 8.3l6 .7z"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a5.1 5.1 0 0 1 4.4 2.5 5.1 5.1 0 0 1 4 7.5 5.1 5.1 0 0 1-4.4 7.5A5.1 5.1 0 0 1 12 22a5.1 5.1 0 0 1-4.4-2.5 5.1 5.1 0 0 1-4-7.5 5.1 5.1 0 0 1 4.4-7.5A5.1 5.1 0 0 1 12 2Zm0 2.6a2.6 2.6 0 0 0-2.6 2.5v4l2.6 1.5 2.6-1.5v-4A2.6 2.6 0 0 0 12 4.6Z"/></svg>';
  span.title = claude ? 'Proyecto sobre Claude' : 'Proyecto sobre ChatGPT · Codex';
  return span;
}

async function selectWorkTask(id) {
  // El detalle y la consola en vivo viven en el panel: pulsar un nodo desde el
  // chat lo abre, o el clic no llevaria a ninguna parte.
  $('#work-panel').hidden = false;
  workTask = id; workCursor = 0; $('#work-output').textContent = ''; workSignature = '';
  // El resaltado no espera al siguiente sondeo.
  for (const [taskId, node] of workMapNodes) node.classList.toggle('selected', taskId === id);
  await refreshWorkOutput();
  $('#work-task-title').scrollIntoView({ block: 'start', behavior: 'smooth' });
}

async function refreshWorkOutput() {
  const taskId = workTask; const pid = pisoActual;
  const d = await api('/api/workflow/output' + workQuery() + '&taskId=' + encodeURIComponent(taskId) + '&after=' + workCursor);
  if (taskId !== workTask || pid !== pisoActual) return;
  const task = d.task;
  const dependencyText = task.dependencies.map(id => { const dep = workState.tasks.find(t => t.id === id); return dep ? dep.title + ': ' + (workLabels[dep.status] || dep.status) : id; }).join('; ');
  $('#work-task-title').textContent = task.title + ' · ' + (workLabels[task.status] || task.status);
  // Lo que ha costado de verdad. Sin esto no hay forma de saber si el nivel
  // que eligió Jefe Maestro era el que tocaba.
  const g = d.gasto;
  const gasto = g && g.turnos
    ? `Gasto: ${g.turnos} turno(s) · ${g.tokens.toLocaleString('es')} tokens`
      + (g.coste > 0 ? ` · ${g.coste.toFixed(2)} $` : '') + '\n'
    : '';
  $('#work-task-details').textContent = (task.nivel ? `Nivel: ${workNiveles[task.nivel] || task.nivel}\n` : '')
    + gasto
    + `Aceptación: ${task.acceptance}\n`
    + (task.checkpoint ? 'Progreso: ' + task.checkpoint + '\n' : '')
    + (task.evidence ? 'Validación: ' + task.evidence + '\n' : '')
    + (task.result ? 'Resultado: ' + task.result : '');
  const box = $('#work-output');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  for (const line of d.output) {
    const item = document.createElement('div'); item.className = 'work-line ' + line.kind;
    item.textContent = `[${new Date(line.created_at).toLocaleTimeString()} · turno ${line.turn_id}] ${line.kind === 'command' ? '$ ' : ''}${line.text}`;
    box.append(item); workCursor = Math.max(workCursor, line.id);
  }
  while (box.children.length > 600) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}

// Push navigation carries project/task identity; it never opens the wrong project's specialist.
async function openWorkNotification(data) {
  if (data.proyecto) { pisoActual = data.proyecto; localStorage.setItem(PISO_KEY, pisoActual); }
  await refreshAll(); openWork();
  if (data.tarea) await selectWorkTask(data.tarea);
}
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => {
  if (e.data?.tipo === 'abrir-trabajo') openWorkNotification(e.data);
});
const workLocation = window.WORK_NAV || {};
if (workLocation.tarea) {
  const navigation = { proyecto: workLocation.proyecto, tarea: workLocation.tarea };
  setTimeout(() => openWorkNotification(navigation), 1000);
}

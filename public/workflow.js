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
    const complete = data.notices.filter(n => n.kind === 'completed');
    const banner = $('#work-banner');
    banner.hidden = !data.notices.length;
    banner.classList.toggle('needs-attention', attention.length > 0);
    banner.textContent = attention.length ? `🟠 ${attention.length} prueba(s) necesitan tu respuesta — abrir bandeja`
      : complete.length ? `🟢 ${complete.length} trabajo(s) completados al 100 % — ver resultados`
      : 'Hay trabajos bloqueados: ver seguimiento de Jefe Maestro';
    $('#work-open').textContent = attention.length ? `🟠 Necesita tu prueba (${attention.length})` : complete.length ? `🟢 Completado al 100 % (${complete.length})` : 'Trabajo y avisos' + (data.notices.length ? ` (${data.notices.length})` : '');
    $('#work-open').classList.toggle('needs-attention', attention.length > 0);
    for (const n of data.notices) {
      if (!workSeen.has(n.id)) { workSeen.add(n.id); if (n.kind === 'attention' || n.kind === 'completed') sonar(n.kind === 'completed' ? 'fin' : 'error'); }
    }
    const signature = JSON.stringify(data);
    if (JSON.stringify(data.notices) !== workNoticeSignature) {
      // Keep a response draft while task statuses change in the background.
      const drafts = new Map([...document.querySelectorAll('#work-notices textarea')].map(el => [el.dataset.id, el.value]));
      workNoticeSignature = JSON.stringify(data.notices);
      $('#work-notices').replaceChildren(...data.notices.map(n => noticeCard(n, drafts.get(n.id) || '')));
    }
    if (signature !== workSignature) {
      workSignature = signature;
      $('#work-tasks').replaceChildren(...data.tasks.map(taskCard));
    }
    if (workTask && !$('#work-panel').hidden) await refreshWorkOutput();
  } catch (e) { $('#work-error').textContent = e.message; }
}

function noticeCard(n, draft) {
  const card = document.createElement('article');
  card.className = 'work-notice ' + n.kind;
  const title = document.createElement('strong'); title.textContent = n.title;
  const text = document.createElement('p'); text.textContent = n.body;
  card.append(title, text);
  let input;
  if (n.kind === 'attention') {
    input = document.createElement('textarea'); input.dataset.id = n.id;
    input.placeholder = 'Resultado de tu prueba, detalles o error observado…'; input.value = draft;
    input.setAttribute('aria-label', 'Resultado de la prueba solicitada'); card.append(input);
  }
  const taskButton = document.createElement('button'); taskButton.textContent = 'Ver tarea y ejecución';
  taskButton.onclick = () => selectWorkTask(n.task_id); card.append(taskButton);
  const button = document.createElement('button'); button.textContent = input ? 'Enviar resultado y continuar' : 'Marcar leído';
  button.onclick = async () => {
    button.disabled = true;
    try {
      await api('/api/workflow/notice' + workQuery(), { method: 'POST', body: JSON.stringify({ id: n.id, response: input?.value || '' }) });
      $('#work-error').textContent = ''; await refreshWorkflow();
    } catch (e) { $('#work-error').textContent = e.message; } finally { button.disabled = false; }
  };
  card.append(button); return card;
}

function taskCard(t) {
  const button = document.createElement('button'); button.className = 'work-task' + (t.id === workTask ? ' selected' : '');
  const owner = agents.find(a => a.id === t.owner_id)?.name || 'Especialista';
  button.textContent = `${t.parent_id ? '↳ ' : ''}${t.title}\n${owner} · ${workLabels[t.status] || t.status}`
    + (t.dependencies.length ? ` · espera ${t.dependencies.length} dependencia(s)` : '');
  button.onclick = () => selectWorkTask(t.id); return button;
}

async function selectWorkTask(id) {
  workTask = id; workCursor = 0; $('#work-output').textContent = ''; workSignature = '';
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
  $('#work-task-details').textContent = `Aceptación: ${task.acceptance}\n`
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

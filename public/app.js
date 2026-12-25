'use strict';

const $ = (sel) => document.querySelector(sel);
let TOKEN = localStorage.getItem('v4token') || new URL(location.href).searchParams.get('token') || '';
let selected = null;
let activeConversation = 'user';
let ultimoMsgId = 0;        // hasta donde se ha pintado la conversacion
let hayAnteriores = false;  // si queda historial por encima
let agents = [];
let PROYECTO = null;        // proyecto activo; el mapa de flujo lee su proveedor
let lastEventId = 0;
let editing = null;

// El navegador no deja poner cabeceras en un WebSocket: el terminal (editor y
// CLI) recibe el token en la cookie v4token, solo para este sitio. Sin token
// (servidor sin requireAuth) no hace falta.
window.prepararTerminal = () => {
  if (!TOKEN) return;
  document.cookie = `v4token=${encodeURIComponent(TOKEN)}; path=/api/terminal; SameSite=Strict${location.protocol === 'https:' ? '; Secure' : ''}`;
};
let OPCIONES = null;
let NOMBRE_APP = (document.getElementById('app-nombre') || {}).textContent || 'codex-web-v7';
let ACCESO_SEGURO = null;   // direccion https de esta instalacion, si la hay
let PROVEEDORES = [];       // quien puede ejecutar turnos en este servidor

// ------------------------------------------------------------- pisos (proyectos)
const PISO_KEY = 'v4-piso';
let pisoActual = localStorage.getItem(PISO_KEY) || null;
let PISOS = [];    // la lista completa, para el selector

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', 'x-v4-token': TOKEN, ...(options.headers || {}) }
  });
  if (res.status === 401) { logout(); throw new Error('token invalido'); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function logout() {
  localStorage.removeItem('v4token');
  document.cookie = 'v4token=; path=/api/terminal; max-age=0';
  TOKEN = '';
  // Cuando el servidor no exige token, el documento ni siquiera trae pantalla de acceso.
  if (!$('#login')) return;
  $('#login').hidden = false;
  $('#app').hidden = true;
}

// ----------------------------------------------------------------- arranque

if ($('#login-form')) $('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  TOKEN = $('#token-input').value.trim();
  try {
    await api('/api/state');
    localStorage.setItem('v4token', TOKEN);
    start();
  } catch (err) {
    $('#login-error').textContent = 'Token invalido';
  }
});

async function boot() {
  // Si el documento no trae pantalla de acceso, el servidor no pide token.
  if (!$('#login')) return start();
  try {
    const h = await (await fetch('/api/health')).json();
    if (h && h.auth === false) return start();
  } catch { /* si health falla, caemos al flujo con token */ }

  if (!TOKEN) return;
  try { await api('/api/state'); localStorage.setItem('v4token', TOKEN); start(); }
  catch { logout(); }
}

function start() {
  $('#sonido').checked = sonidoActivo;
  $('#sonido-icono').textContent = sonidoActivo ? '🔔' : '🔕';
  if ($('#login')) $('#login').hidden = true;
  $('#app').hidden = false;
  if (history.replaceState) history.replaceState({}, '', location.pathname);
  setView(esMovil() ? 'agents' : 'agents');
  MATRIZ.iniciar();
  ajustarPistaEscribir();
  prepararPush();
  pintarVacioChat();
  refreshAll();
  arrancarSondeo();
  vigilarProveedor();
  setInterval(vigilarProveedor, 60000);
  vigilarVersion();
  setInterval(vigilarVersion, 30000);
}

/**
 * Sondeo adaptativo.
 *
 * Con la pestana oculta no se pide nada: antes seguia preguntando cada 2,5
 * segundos aunque no estuvieras mirando, y con varias pestanas abiertas eso
 * se multiplica. Al volver se refresca de inmediato, asi que no se nota.
 *
 * Y cuando nadie trabaja se espaciar: mirar cada dos segundos y medio una
 * lista que no cambia no aporta nada.
 */
let relojSondeo = null;
let ritmoActual = 0;

function ritmoDeseado() {
  if (document.hidden) return 0;                       // parado
  return agents.some((a) => a.status === 'working' || a.status === 'queued') ? 2500 : 8000;
}

function arrancarSondeo() {
  const quiero = ritmoDeseado();
  if (quiero === ritmoActual) return;
  ritmoActual = quiero;
  if (relojSondeo) { clearInterval(relojSondeo); relojSondeo = null; }
  if (quiero > 0) relojSondeo = setInterval(refreshAll, quiero);
}

document.addEventListener('visibilitychange', () => {
  arrancarSondeo();
  // Al volver, ponerse al dia sin esperar al siguiente ciclo.
  if (!document.hidden) refreshAll();
});

// ----------------------------------------------------------------- datos

// Si un ciclo tarda mas de los 2,5 s del intervalo, el siguiente arrancaba
// encima y los dos pintaban lo mismo. Solo corre un ciclo a la vez.
let refrescando = false;
async function refreshAll() {
  if (refrescando) return;
  refrescando = true;
  try { await refreshAllInterno(); } finally { refrescando = false; }
}

async function refreshAllInterno() {
  try {
    const q = pisoActual ? `?projectId=${encodeURIComponent(pisoActual)}` : '';
    const state = await api(`/api/state${q}`);
    agents = state.agents;
    // Task notices, rather than individual turns, own completion alerts.
    if (selected) marcarVisto(selected);
    renderAgents();
    pintarCompactando();         // tambien si el abierto se borro: la capa se va
    // Tres cifras con icono en una sola linea; el texto largo va en el titulo.
    const cap = state.capacity?.project || '?';
    $('#status-line').innerHTML = `
      <span class="cifra" title="Especialistas del proyecto">👥 <b>${agents.length}</b></span>
      <span class="cifra ${state.running ? 'activa' : ''}" title="Trabajando ahora / máximo a la vez">▶ <b>${state.running}</b>/${cap}</span>
      <span class="cifra" title="Trabajos en cola">⏳ <b>${state.pending}</b></span>`;
    $('#status-line').title = `${agents.length} especialistas · ${state.running}/${cap} en ejecución · ${state.pending} en cola`;
    pintarSelectorPisos(state.projects || [], state.project || null);
    pintarPanelProyecto();
    PROYECTO = state.project || null;
    if (state.project && state.project.name) {
      $('#project-label').textContent = state.project.name;
    }
    if (Array.isArray(state.proveedores)) PROVEEDORES = state.proveedores;
    if (state.app && state.app.zona) ZONA = state.app.zona;
    if (state.app && state.app.ahora) {
      // El navegador puede ir desajustado; manda el reloj del servidor.
      DESFASE_MS = new Date(state.app.ahora).getTime() - Date.now();
    }
    arrancarSondeo();            // acelera si alguien empieza a trabajar
    actualizarEspera(state.esperando);
    // La pestana del guardia avisa si alguien toco algo protegido.
    const tg = document.querySelector('.tab[data-tab="guardia"]');
    if (tg) tg.classList.toggle('avisa', !!(state.guardia && state.guardia.length));
    pintarReloj();
    if (state.app && state.app.acceso !== undefined && state.app.acceso !== ACCESO_SEGURO) {
      ACCESO_SEGURO = state.app.acceso;
      avisarOrigenInseguro();
    }
    if (state.app && state.app.nombre && state.app.nombre !== NOMBRE_APP) {
      NOMBRE_APP = state.app.nombre;
      if ($('#app-nombre-edit').hidden) $('#app-nombre').textContent = NOMBRE_APP;
    }
    if (state.opciones) {
      OPCIONES = state.opciones;
      const selEsf = document.querySelector('#agent-form [name=effort] option[value=""]');
      if (selEsf) selEsf.textContent = `por defecto (${OPCIONES.esfuerzoPorDefecto || 'el del CLI'})`;
    }
    await refrescarActividad(false);
    if (selected) {
      const act = agents.find((x) => x.id === selected);
      if (act) {
        $('#chat-face').innerHTML = avatar(act, 42);
        $('#chat-area').textContent = resumenAgente(act);
        $('#parar').hidden = act.status !== 'working';
        // Aqui y no solo al pintar mensajes: el especialista puede ponerse a
        // trabajar o terminar sin que llegue ni un mensaje nuevo, y entonces
        // pintarMensajes sale antes de tiempo y no se enteraria nadie.
        ajustarCompositor();
        pintarTrabajando();
        await refrescarTira();
        refrescarNarracion();
      }
      await renderMessages();
      pintarRespuestas();
    }
    await renderPanel();
    if (typeof refreshWorkflow === 'function') await refreshWorkflow();
  } catch (err) { /* reintenta en el siguiente ciclo */ }
}

/**
 * Mientras un especialista trabaja, su linea de area se convierte en una cinta
 * con sus propias palabras clave pasando. Son las suyas, no relleno: salen del
 * campo "area" del agente.
 */
/**
 * Barra de contexto con el dato A LA VISTA.
 *
 * Antes era solo una linea de tres pixeles y el numero vivia en el tooltip,
 * que en el movil no existe. Enterarse tarde de que un especialista se queda
 * sin contexto venia de ahi tanto como de medirlo tarde.
 */
function barraContexto(c) {
  // Sin ventana conocida (Codex: ningun evento suyo la informa) se enseñan
  // los tokens tal cual, sin barra ni porcentaje: inventar una ventana
  // para calcularlos daria un numero que parece preciso y no lo es.
  if (c.ventana == null) {
    return `<span class="ctx-caja" title="Codex no informa el tamaño de su ventana de contexto; aqui va el conteo real de tokens, sin porcentaje">
        <span class="ctx-num">${c.usado.toLocaleString()} tokens</span>
      </span>`;
  }
  const nivel = c.pct >= 90 ? 'alto' : c.pct >= 70 ? 'medio' : '';
  const turnos = c.ritmo && c.ritmo.turnosRestantes !== null ? c.ritmo.turnosRestantes : null;

  // Lo que se dice al lado del numero, por orden de utilidad: cuantos turnos
  // le quedan (lo accionable) y, si no se sabe aun, cuando se compactara solo.
  let nota = '';
  if (turnos !== null && c.pct >= 40) {
    nota = turnos === 0 ? 'se llena ya' : `~${turnos} ${turnos === 1 ? 'turno' : 'turnos'}`;
  } else if (c.compactaAl && c.pct >= c.compactaAl) {
    nota = 'compacta ya';
  }

  const detalle = `contexto ${c.usado.toLocaleString()} / ${c.ventana.toLocaleString()} (${c.pct}%)`
    + (turnos !== null ? ` · le quedan unos ${turnos} turnos a este ritmo` : '')
    + (c.compactaAl ? ` · se compacta solo al ${c.compactaAl}%` : '');

  return `<span class="ctx-caja ${nivel}" title="${escapeHtml(detalle)}">
      <span class="ctx"><i style="width:${c.pct}%"></i></span>
      <span class="ctx-num">${c.pct}%${nota ? ` <em>${escapeHtml(nota)}</em>` : ''}</span>
    </span>`;
}

function cintaTrabajando(a) {
  const palabras = String(a.area || '')
    .split(/[,;·]+/).map((x) => x.trim()).filter(Boolean);
  if (!palabras.length) palabras.push('trabajando');

  // Se repite la lista hasta que la cinta sea mas larga que la fila, para que
  // el bucle no muestre un hueco al volver al principio.
  const suficientes = [];
  while (suficientes.length < 14) suficientes.push(...palabras);

  const tramo = suficientes.map((w, i) =>
    `<span class="w${i % 3}">${escapeHtml(w)}</span>`).join('');

  return `<span class="cinta" aria-label="trabajando">
      <span class="fila">${tramo}${tramo}</span>
      <span class="hilo"></span>
    </span>`;
}

// ------------------------------------------------------- avisos y sonido

const VISTOS = 'v4-vistos';
let vistos = {};
try { vistos = JSON.parse(localStorage.getItem(VISTOS) || '{}'); } catch { vistos = {}; }
let sonidoActivo = localStorage.getItem('v4-sonido') !== '0';
let audio = null;

function guardarVistos() { localStorage.setItem(VISTOS, JSON.stringify(vistos)); }

function marcarVisto(id) {
  const a = agents.find((x) => x.id === id);
  if (a && a.ultimo_mensaje) { vistos[id] = a.ultimo_mensaje.id; guardarVistos(); }
}

function tienePendiente(a) {
  if (!a.ultimo_mensaje) return false;
  if (a.ultimo_mensaje.rol === 'user') return false;   // lo ultimo lo escribiste tu
  return a.ultimo_mensaje.id > (vistos[a.id] || 0);
}

/**
 * Dos notas cortas, sintetizadas al vuelo: no hace falta ningun archivo de
 * sonido y por tanto tampoco una descarga ni un permiso extra.
 */
function sonar(tipo = 'fin') {
  if (!sonidoActivo) return;
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    const notas = tipo === 'error' ? [392, 294] : [660, 880];
    notas.forEach((hz, i) => {
      const osc = audio.createOscillator();
      const vol = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = hz;
      const t0 = audio.currentTime + i * 0.13;
      vol.gain.setValueAtTime(0.0001, t0);
      vol.gain.exponentialRampToValueAtTime(0.16, t0 + 0.02);
      vol.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.26);
      osc.connect(vol); vol.connect(audio.destination);
      osc.start(t0); osc.stop(t0 + 0.3);
    });
  } catch { /* si el navegador no deja sonar, el aviso visual sigue */ }
}

$('#sonido').addEventListener('change', (e) => {
  sonidoActivo = e.target.checked;
  localStorage.setItem('v4-sonido', sonidoActivo ? '1' : '0');
  $('#sonido-icono').textContent = sonidoActivo ? '🔔' : '🔕';
  if (sonidoActivo) sonar();          // confirma que se oye y desbloquea el audio
});

/** Compara el estado nuevo con el anterior y avisa de lo que acaba de terminar. */
let ultimoEstado = new Map();
function detectarFinales(lista) {
  let huboFinal = false;
  let huboError = false;
  for (const a of lista) {
    const previo = ultimoEstado.get(a.id);
    const idUlt = a.ultimo_mensaje ? a.ultimo_mensaje.id : 0;
    if (previo !== undefined && idUlt > previo.id && a.ultimo_mensaje) {
      if (a.ultimo_mensaje.rol === 'assistant' || a.ultimo_mensaje.rol === 'peer') huboFinal = true;
      if (a.ultimo_mensaje.rol === 'system') huboError = true;
      // Habla solo cuando el especialista termina su propio trabajo: ni al
      // recibir correo de otro, ni en cada paso intermedio.
      if (a.ultimo_mensaje.rol === 'assistant' && previo.estado === 'working') {
        VOZ.anuncia(a.name, a.ultimo_mensaje.resumen || 'ha terminado');
      }
    }
    ultimoEstado.set(a.id, { id: idUlt, estado: a.status });
  }
  if (huboError) sonar('error');
  else if (huboFinal) sonar('fin');

  const pendientes = lista.filter(tienePendiente).length;
  document.title = pendientes ? `(${pendientes}) ${NOMBRE_APP}` : NOMBRE_APP;
}

/**
 * Orden de la lista: delante lo que esta pasando.
 *
 * Jefe Maestro siempre primero. Después quien trabaja o está esperando
 * cuota, luego quien tiene respuesta sin leer, y al final los parados.
 * Dentro de cada grupo se respeta el orden de siempre: reordenar de mas
 * formas haria que la lista bailara y se pulsara al que no es.
 */
function prioridad(a) {
  if (a.es_arquitecto) return -1;
  if (a.status === 'working') return 0;
  if (a.status === 'queued' || a.status === 'esperando_cuota') return 1;
  if (tienePendiente(a) && selected !== a.id) return 2;
  return 3;
}

function agentesOrdenados() {
  // El indice original desempata, asi que el orden dentro del grupo no cambia.
  return agents
    .map((a, i) => ({ a, i }))
    .sort((x, y) => prioridad(x.a) - prioridad(y.a) || x.i - y.i)
    .map((x) => x.a);
}

/** En que esta un especialista, en una palabra y un color. */
function estadoVisual(a) {
  if (a.status === 'working') return { clase: 'trabaja', texto: 'Trabajando' };
  if (a.status === 'queued') return { clase: 'cola', texto: 'En cola' };
  if (a.te_espera) return { clase: 'espera', texto: 'Te espera' };
  if (a.ultimo_turno === 'error' || a.ultimo_turno === 'timeout') return { clase: 'error', texto: 'Falló su último trabajo' };
  if (a.ultimo_turno === 'esperando_cuota') return { clase: 'espera', texto: 'Esperando cuota' };
  return { clase: 'libre', texto: 'Libre' };
}

// Una linea de «que hace ahora» por especialista, que sobrevive al repintado
// de la lista: asi no se cierra al desplegarla y el lector la anuncia.
const lineasAhora = new Map();
function lineaAhora(id) {
  let l = lineasAhora.get(id);
  if (!l && typeof ActividadUI !== 'undefined') { l = ActividadUI.crear(); lineasAhora.set(id, l); }
  return l;
}

function renderAgents() {
  const box = $('#agent-list');
  box.innerHTML = '';
  if (!agents.length) {
    box.innerHTML = `<div class="vacio-lista"><p class="muted">Este proyecto aún no tiene especialistas.</p>
      <button type="button" class="primary" id="vacio-nuevo">+ Crear el primero</button></div>`;
    $('#vacio-nuevo').onclick = () => $('#new-agent').click();
    return;
  }
  // La pantalla vacia se pinto antes de tener el equipo: con Jefe Maestro ya
  // cargado ofrece hablar con el.
  if (!selected && $('.vacio-chat') && !$('#vacio-jefe') && agents.some((a) => a.es_arquitecto)) pintarVacioChat();
  for (const a of agentesOrdenados()) {
    const el = document.createElement('div');
    const pendiente = tienePendiente(a) && selected !== a.id;
    const est = estadoVisual(a);
    el.className = 'agent' + (selected === a.id ? ' sel' : '') + (pendiente ? ' pendiente' : '') + ` est-${est.clase}`;
    el.title = est.texto;
    // El estado se ve en el anillo del avatar: verde trabaja, ambar te espera,
    // rojo fallo, gris libre. No hace falta leer nada para saber como va.
    const sub = a.status === 'working' ? cintaTrabajando(a)
      : est.clase !== 'libre' ? `<span class="a est-txt">${escapeHtml(est.texto)}</span>`
      : a.area ? `<span class="a">${escapeHtml(a.area)}</span>`
      : a.es_arquitecto ? '<span class="a">Dirige el equipo</span>' : '';
    el.innerHTML = `<span class="anillo">${avatar(a, 36)}</span>
      <span class="txt">
        <span class="n"><i class="pill ${a.status}"></i>${escapeHtml(a.name)}</span>
        ${sub}
        ${a.contexto ? barraContexto(a.contexto) : ''}
        ${(a.model || a.effort) ? `<span class="meta">
           ${a.model ? `<span class="tag">${escapeHtml(a.model)}</span>` : ''}
           ${a.effort ? `<span class="tag">${escapeHtml(a.effort)}</span>` : ''}</span>` : ''}
      </span>`;
    // Debajo de la cinta animada, que hace ahora mismo, en palabras.
    if (a.status === 'working' && a.ahora && a.ahora.frase && typeof ActividadUI !== 'undefined') {
      const linea = lineaAhora(a.id);
      ActividadUI.pintar(linea, a.ahora);
      const cinta = el.querySelector('.cinta');
      if (cinta) cinta.after(linea); else el.querySelector('.txt').appendChild(linea);
    }
    if (pendiente) {
      const b = document.createElement('span');
      b.className = 'aviso';
      b.textContent = '!';
      b.title = 'Hay respuesta sin revisar';
      el.appendChild(b);
    }
    el.onclick = () => selectAgent(a.id);
    box.appendChild(el);
  }
}

// Lo escrito y sin enviar, por especialista, guardado en el servidor (borradores.js).
let borradorChat = null;
function borradorTexto() {
  return borradorChat || (borradorChat = BORRADOR({
    campo: $('#send-text'),
    url: () => (selected ? `/api/agents/${encodeURIComponent(selected)}/borrador` : null),
    cabeceras: () => ({ 'x-v4-token': TOKEN }),
    alCargar: () => ajustarCompositor()
  }));
}

async function selectAgent(id) {
  selected = id;
  borradorTexto().abrir();  // guarda el del anterior y trae el de este
  refrescarUso();           // el widget de uso sigue al proveedor de este especialista
  activeConversation = 'user';
  if (typeof resetConversations === 'function') resetConversations();
  const a = agents.find((x) => x.id === id);
  $('#chat-name').textContent = a ? a.name : '';
  $('#chat-area').textContent = a ? resumenAgente(a) : '';
  $('#chat-face').innerHTML = a ? avatar(a, 42) : '';
  $('#edit-agent').hidden = false;
  $('#reset-session').hidden = false;
  $('#compactar').hidden = false;
  $('#notas').hidden = false;
  marcarBotonNotas(a);
  $('#parar').hidden = !a || a.status !== 'working';
  // Otro especialista, otra situacion: el cuadro se decide de nuevo.
  composerForzado = false;
  ajustarCompositor();
  refrescarTira();
  ultimoMsgId = 0;          // conversacion nueva: se pinta de cero
  await refrescarActividad(true);
  marcarVisto(id);
  renderAgents();
  if (typeof updateChiefMap === 'function') updateChiefMap();
  pintarPanelProyecto(true);
  setView('chat');
  setTimeout(() => MATRIZ.remedir(), 50);   // el lienzo cambia de tamano al abrir el chat
  await renderMessages(true);
  respDe = null;
  pintarRespuestas();
}

// ------------------------------------------------- trabajando / compositor

// El usuario pidio ver el cuadro de escribir aunque el especialista trabaje.
// Se olvida en cuanto termina: es una excepcion para este rato, no un ajuste.
let composerForzado = false;

/**
 * Mientras trabaja, el cuadro de escribir estorba: ocupa un tercio de la
 * pantalla para algo que no se puede hacer aun. Se esconde y su sitio lo
 * ocupa el aviso de que esta trabajando, que es la informacion que falta.
 *
 * Con una excepcion que manda sobre todo lo demas: si hay algo escrito sin
 * enviar, no se esconde. Tapar lo que alguien acaba de teclear es perderlo
 * de vista sin avisar, y eso no lo arregla ningun boton.
 */
function ajustarCompositor() {
  pintarCompactando();      // si compacta, su chat queda bloqueado bajo la capa
  ajustarPistaEscribir();   // el gris (ultimo mensaje o la ayuda) segun movil o PC
  $('#compactar').hidden = activeConversation !== 'user';
  $('#reset-session').hidden = activeConversation !== 'user';
  if (activeConversation !== 'user') { $('#send-form').hidden = true; $('#ver-compositor').hidden = true; return; }
  const a = agents.find((x) => x.id === selected);
  const trabajando = !!a && a.status === 'working';
  if (!trabajando) composerForzado = false;

  const campo = $('#send-text');
  const borrador = !!campo && campo.value.trim().length > 0;
  const conAdjuntos = Array.isArray(adjuntos) && adjuntos.length > 0;

  $('#send-form').hidden = !a || (trabajando && !composerForzado && !borrador && !conAdjuntos);
  // La tira ocupa el hueco del cuadro: o uno, o la otra, nunca las dos.
  // Se decide aqui, sin esperar a la peticion, para que no parpadee.
  const tira = $('#tira-cli');
  if (tira) tira.hidden = !(trabajando && $('#send-form').hidden);

  const btn = $('#ver-compositor');
  if (btn) {
    // Solo aparece mientras trabaja: el resto del tiempo no esconde nada.
    btn.hidden = !trabajando;
    const abierto = !$('#send-form').hidden;
    btn.classList.toggle('activo', abierto);
    const txt = abierto ? 'Ocultar el cuadro de escribir' : 'Escribir mientras trabaja';
    btn.title = txt;
    btn.setAttribute('aria-label', txt);
  }
}

// ------------------------------------------------ compactando: chat bloqueado

// Lo que queda debajo de la capa no se puede tocar mientras compacta: inert
// quita tambien el foco del teclado, no solo el raton. Lo escrito sin enviar
// no se pierde: sigue en el cuadro y vuelve a estar a mano al terminar.
const BAJO_LA_CAPA = ['messages', 'aprobacion-chat', 'tira-cli', 'send-form'];
let relojCompactando = null;

/**
 * Mientras el especialista abierto compacta, su chat entero queda bloqueado
 * bajo una capa con una animacion: lo que hay detras es una conversacion que
 * se esta resumiendo, y escribirle ahora no tendria respuesta hasta que acabe.
 * La cabecera queda fuera de la capa: Parar sigue a mano.
 */
function pintarCompactando() {
  const capa = $('#compactando');
  if (!capa) return;
  const a = selected ? agents.find((x) => x.id === selected) : null;
  const c = a && activeConversation === 'user' ? a.compactando : null;

  if (!c) {
    if (!capa.hidden) {
      capa.hidden = true;
      BAJO_LA_CAPA.forEach((id) => { const el = $(`#${id}`); if (el) el.inert = false; });
    }
    if (relojCompactando) { clearInterval(relojCompactando); relojCompactando = null; }
    return;
  }

  // Desde arriba de los mensajes hasta el fondo: tapa el hilo y el cuadro de
  // escribir, deja la cabecera. Se mide porque en el movil la cabecera se
  // reparte en varias filas y su alto no es fijo.
  const chat = capa.parentElement;
  const msgs = $('#messages');
  if (chat && msgs) {
    const top = msgs.getBoundingClientRect().top - chat.getBoundingClientRect().top;
    capa.style.top = `${Math.max(0, Math.round(top))}px`;
  }
  $('#compactando-quien').textContent = a.name;
  capa.dataset.desde = c.desde || '';
  capa.dataset.antes = a.contexto && a.contexto.usado ? String(a.contexto.usado) : '';
  capa.hidden = false;
  BAJO_LA_CAPA.forEach((id) => { const el = $(`#${id}`); if (el) el.inert = true; });
  ticCompactando();
  if (!relojCompactando) relojCompactando = setInterval(ticCompactando, 1000);
}

/** El dato de debajo: cuanto lleva y de cuanto venia. */
function ticCompactando() {
  const capa = $('#compactando');
  if (!capa || capa.hidden) return;
  const partes = [];
  const desde = Date.parse(capa.dataset.desde || '');
  if (Number.isFinite(desde)) {
    const s = Math.max(0, Math.round((Date.now() + DESFASE_MS - desde) / 1000));
    partes.push(`lleva ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
  }
  const antes = Number(capa.dataset.antes);
  if (antes > 0) partes.push(`venía de ${antes.toLocaleString()} tokens`);
  $('#compactando-dato').textContent = partes.join(' · ');
}

// ------------------------------------------------ la tira de lo que lanza

// Cursor propio: la pestaña de detalle tiene el suyo y van a ritmos
// distintos. Compartirlo haria que quien preguntase primero se llevara las
// lineas y el otro se quedara en blanco.
let tiraDesde = 0;
let tiraDeQuien = null;
let tiraEnVuelo = false;
let tiraQuieto = null;

/** Reloj de "sin novedad" de la tira. Corre solo, sin pedir nada. */
setInterval(() => {
  const el = $('#tira-quieto');
  if (!el || !tiraQuieto) return;
  const s = Math.round((Date.now() - tiraQuieto.base) / 1000 + tiraQuieto.ms / 1000);
  el.textContent = s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s sin novedad` : `${s} s sin novedad`;
  el.classList.toggle('alarma', s >= 60);
}, 1000);

function filaTira(l) {
  const el = document.createElement('div');
  el.className = 'tl';
  if (l.orden != null) {
    // La orden va TAL CUAL, con sus saltos: en un python -c de varias lineas
    // es ahi dentro donde se ve lo que intenta hacer.
    el.innerHTML = `<span class="sig">$</span><span class="cmd"></span>`;
    el.querySelector('.cmd').textContent = l.orden;
  } else {
    el.classList.add('fich');
    el.innerHTML = `<span class="verbo"></span><span class="ruta"></span>`;
    el.querySelector('.verbo').textContent = l.verbo || '';
    el.querySelector('.ruta').textContent = l.ruta || '';
  }
  return el;
}

/**
 * Lo que el especialista esta lanzando ahora mismo.
 *
 * Solo la orden, nunca su salida: fue el encargo literal. Y por eso tampoco
 * aparece lo que el modelo piensa ni lo que le devuelven las herramientas.
 */
async function refrescarTira() {
  const caja = $('#tira-lineas');
  if (!caja) return;
  const a = agents.find((x) => x.id === selected);
  const visible = !!a && a.status === 'working' && $('#send-form').hidden;
  if (!visible) { tiraQuieto = null; return; }

  if (tiraDeQuien !== selected) {
    tiraDeQuien = selected;
    tiraDesde = 0;
    caja.innerHTML = '';
  }
  if (tiraEnVuelo) return;
  tiraEnVuelo = true;
  try {
    const d = await api(`/api/agents/${selected}/cli?solo=ordenes&desde=${tiraDesde}`);
    if (selected !== tiraDeQuien) return;
    tiraQuieto = { ms: d.quietoMs || 0, base: Date.now() };
    for (const l of d.lineas) {
      tiraDesde = Math.max(tiraDesde, l.seq);
      caja.appendChild(filaTira(l));
    }
    while (caja.children.length > 40) caja.removeChild(caja.firstChild);
    if (d.lineas.length) caja.scrollTop = caja.scrollHeight;
  } catch { /* se reintenta en el siguiente ciclo */ }
  finally { tiraEnVuelo = false; }
}

// ---------------------------------------------- estirar la tira a mano

const TIRA_ALTO = 'v4-tira-alto';
const TIRA_MIN = 52;       // por debajo no cabe ni la cabecera

/** Tope de arriba: la conversacion no puede quedarse sin sitio. */
function tiraMax() {
  const chat = document.querySelector('.chat');
  const h = chat ? chat.clientHeight : window.innerHeight;
  return Math.max(TIRA_MIN + 40, Math.round(h * 0.8));
}

function aplicarAltoTira(px) {
  const t = $('#tira-cli');
  if (!t) return;
  if (px == null) {
    t.style.height = '';
    t.classList.remove('medida');
    try { localStorage.removeItem(TIRA_ALTO); } catch { /* sin almacenamiento */ }
    return;
  }
  const alto = Math.min(tiraMax(), Math.max(TIRA_MIN, Math.round(px)));
  t.style.height = `${alto}px`;
  t.classList.add('medida');
  try { localStorage.setItem(TIRA_ALTO, String(alto)); } catch { /* sin almacenamiento */ }
}

(function estirarTira() {
  const asa = $('#tira-asa');
  const tira = $('#tira-cli');
  if (!asa || !tira) return;

  // El alto elegido sobrevive a recargar: se mira una vez una pantalla
  // comoda y no hay que volver a ajustarla en cada turno.
  let guardado = null;
  try { guardado = Number(localStorage.getItem(TIRA_ALTO)) || null; } catch { guardado = null; }
  if (guardado) aplicarAltoTira(guardado);

  let y0 = 0;
  let h0 = 0;

  asa.addEventListener('pointerdown', (e) => {
    y0 = e.clientY;
    h0 = tira.getBoundingClientRect().height;
    // Captura: el puntero puede salirse del asa (son 12 px) y sin esto el
    // arrastre se pierde a medio camino. Vale igual para raton y para dedo.
    asa.setPointerCapture(e.pointerId);
    document.body.classList.add('estirando');
    e.preventDefault();
  });

  asa.addEventListener('pointermove', (e) => {
    if (!asa.hasPointerCapture(e.pointerId)) return;
    // Hacia arriba crece: el borde que se arrastra es el de arriba.
    aplicarAltoTira(h0 + (y0 - e.clientY));
  });

  const soltar = (e) => {
    if (asa.hasPointerCapture(e.pointerId)) asa.releasePointerCapture(e.pointerId);
    document.body.classList.remove('estirando');
  };
  asa.addEventListener('pointerup', soltar);
  asa.addEventListener('pointercancel', soltar);

  // Doble clic: vuelve al alto de siempre. Estirar sin forma de deshacer
  // deja la ventana rara para siempre y sin pista de como arreglarla.
  asa.addEventListener('dblclick', () => aplicarAltoTira(null));

  // Y con el teclado, porque arrastrar no le sirve a todo el mundo.
  asa.addEventListener('keydown', (e) => {
    const paso = e.shiftKey ? 60 : 20;
    const h = tira.getBoundingClientRect().height;
    if (e.key === 'ArrowUp') { aplicarAltoTira(h + paso); e.preventDefault(); }
    else if (e.key === 'ArrowDown') { aplicarAltoTira(h - paso); e.preventDefault(); }
    else if (e.key === 'Home') { aplicarAltoTira(null); e.preventDefault(); }
  });

  // Si la ventana encoge, un alto guardado de una pantalla grande podria
  // comerse la conversacion entera.
  window.addEventListener('resize', () => {
    if (!tira.classList.contains('medida')) return;
    aplicarAltoTira(tira.getBoundingClientRect().height);
  });
})();

/**
 * Aviso de "esta trabajando" debajo del ultimo mensaje.
 *
 * Se reubica al final en cada pintada en vez de crearse una sola vez: los
 * mensajes se anaden por abajo, y si no se moviera quedaria enterrado entre
 * la conversacion.
 */
function pintarTrabajando() {
  const box = $('#messages');
  if (!box) return;
  const a = agents.find((x) => x.id === selected);
  const activo = !!a && a.status === 'working';
  let el = box.querySelector('.trabajando');

  if (!activo) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.className = 'trabajando';
    el.setAttribute('role', 'status');      // los lectores de pantalla lo anuncian
    el.innerHTML = '<span class="puntos"><i></i><i></i><i></i></span>'
      + '<span class="trab-txt"><span class="quien"></span>'
      + '<span class="narra" aria-live="off" title="Resumen automático (Groq) de lo último que lanzó" hidden></span></span>';
    box.appendChild(el);
  } else if (el !== box.lastElementChild) {
    box.appendChild(el);
  }
  // textContent y no innerHTML: el nombre lo pone el usuario.
  el.querySelector('.quien').textContent = `${a.name} esta trabajando…`;
  pintarNarracion(el);
  // Y en que, en palabras, con lo ultimo del turno al pulsar.
  if (typeof ActividadUI !== 'undefined') {
    let linea = el.querySelector('.ahora');
    if (!linea) { linea = ActividadUI.crear(); linea.classList.add('en-chat'); el.appendChild(linea); }
    ActividadUI.pintar(linea, a.ahora);
  }
}

// --------------------------------------- resumen en vivo de lo que hace
//
// Una o dos frases (Groq) con el analisis tecnico en curso, debajo de «esta
// trabajando…». El servidor decide cuando vale la pena pedir otro resumen;
// aqui solo se pregunta en cada ciclo y se pinta lo ultimo que haya.
let narra = { de: null, texto: null, disponible: true, resumiendo: false };
let narraEnVuelo = false;

function pintarNarracion(el) {
  const span = el && el.querySelector('.narra');
  if (!span) return;
  let txt = '';
  if (narra.de === selected) {
    if (narra.texto) txt = `🔍 ${narra.texto}`;
    else if (!narra.disponible) txt = 'Resumen en vivo apagado: falta la clave de Groq (se pone en LILIT).';
    else if (narra.resumiendo) txt = 'Resumiendo lo que está haciendo…';
  }
  span.textContent = txt;
  span.hidden = !txt;
  span.classList.toggle('viejo', !!narra.resumiendo && !!narra.texto);
}

async function refrescarNarracion() {
  const a = agents.find((x) => x.id === selected);
  if (!a || a.status !== 'working' || narraEnVuelo) return;
  if (narra.de !== selected) narra = { de: selected, texto: null, disponible: true, resumiendo: false };
  narraEnVuelo = true;
  try {
    const d = await api(`/api/agents/${selected}/narracion`);
    if (narra.de !== selected) return;
    narra = { de: selected, texto: d.texto, disponible: d.disponible, resumiendo: d.resumiendo || d.pendiente };
    pintarNarracion(document.querySelector('#messages .trabajando'));
  } catch { /* se reintenta en el siguiente ciclo */ }
  finally { narraEnVuelo = false; }
}

function resumenAgente(a) {
  const trozos = [a.area, a.model, a.effort].filter(Boolean);
  const miles = (n) => n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n);
  if (a.contexto && a.contexto.ventana != null) {
    trozos.push(`contexto ${miles(a.contexto.usado)} / ${miles(a.contexto.ventana)} · ${a.contexto.pct}%`);
  } else if (a.contexto) {
    // Codex: sin ventana conocida, se muestran los tokens solos.
    trozos.push(`${miles(a.contexto.usado)} tokens`);
  }
  return trozos.join(' · ');
}

// ------------------------------------------------------------ actividad

let actividadDesde = 0;
let agenteActividad = null;   // de quien es lo que hay pintado ahora

function pestanaActiva() {
  const t = document.querySelector('.tab.active');
  return t ? t.dataset.tab : 'mailbox';
}

// Dos ciclos solapados (el refresco cada 2,5 s y el clic en la pestana) pedian
// lo mismo con el mismo "desde" y cada uno pintaba el mismo bloque: la salida
// salia duplicada. El candado impide el solape y el conjunto de seq vistos
// impide repetir una linea aunque llegue dos veces.
let actividadEnVuelo = false;
const actividadVistos = new Set();

// Tope de lineas EN PANTALLA. El encargo fue explicito: ver lo ultimo que
// esta ejecutando, no un scroll con todo el historial. El servidor ya solo
// guarda el turno en curso; esto recorta ademas por arriba.
const CLI_LINEAS = 100;
let cliQuieto = null;      // ultimo dato de "cuanto lleva callado"
let cliTrabajando = false;

/** Reloj del aviso de atasco: se repinta cada segundo, sin pedir nada. */
setInterval(() => {
  const av = $('#cli-quieto');
  if (!av || !cliQuieto) return;
  const s = Math.round((Date.now() - cliQuieto.base) / 1000 + cliQuieto.ms / 1000);
  av.textContent = cliTrabajando
    ? (s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s sin novedad` : `${s} s sin novedad`)
    : 'parado';
  av.classList.toggle('alarma', cliTrabajando && s >= 60);
}, 1000);

function filaCli(l) {
  const el = document.createElement('div');
  el.className = `cli ${l.clase}`;
  const hora = new Date(l.t).toLocaleTimeString('es', { hour12: false });
  el.innerHTML = `<span class="hora">${escapeHtml(hora)}</span>`
    + `<span class="que">${escapeHtml(l.texto)}</span>`;
  if (l.detalle) {
    const q = el.querySelector('.que');
    q.classList.add('hay-mas');
    q.title = 'pulsa para ver el detalle completo';
    q.onclick = () => {
      q.classList.toggle('abierto');
      q.textContent = q.classList.contains('abierto') ? l.detalle : l.texto;
    };
  }
  return el;
}

/**
 * Consola del CLI en vivo.
 *
 * Sustituye al listado de herramientas que habia antes. Aquel solo mostraba
 * la LLAMADA a cada herramienta, acumulada desde el primer turno: dos
 * ordenes identicas se pintaban igual, no se veia lo que devolvian ni lo que
 * el modelo estaba pensando, y no habia reloj. Con eso era imposible saber
 * si algo estaba atascado, que era justo para lo que se miraba.
 */
async function refrescarActividad(reiniciar) {
  if (pestanaActiva() !== 'salida') return;
  if (actividadEnVuelo && !reiniciar) return;
  const caja = $('#cli-lineas');
  if (!caja) return;
  if (!selected) {
    caja.innerHTML = '<div class="vacia">Elige un especialista para ver lo que ejecuta.</div>';
    cliQuieto = null;
    return;
  }
  if (reiniciar || agenteActividad !== selected) {
    actividadDesde = 0;
    agenteActividad = selected;
    actividadVistos.clear();
    caja.innerHTML = '';
  }
  actividadEnVuelo = true;
  try {
    const d = await api(`/api/agents/${selected}/cli?desde=${actividadDesde}`);
    // Si se cambio de especialista mientras llegaba, se descarta: pintarlo
    // mezclaria la consola de uno con la de otro.
    if (selected !== agenteActividad) return;

    cliTrabajando = !!d.trabajando;
    cliQuieto = { ms: d.quietoMs || 0, base: Date.now() };
    const turno = $('#cli-turno');
    if (turno) {
      turno.textContent = d.turno ? `turno ${d.turno}` : '';
    }

    if (d.vacio && !caja.children.length) {
      caja.innerHTML = '<div class="vacia">Sin salida todavia. Aparecera aqui en cuanto arranque un turno.</div>';
      return;
    }
    if (!d.lineas.length) return;
    const vacia = caja.querySelector('.vacia');
    if (vacia) vacia.remove();

    const abajo = caja.scrollHeight - caja.scrollTop - caja.clientHeight < 60;
    for (const l of d.lineas) {
      actividadDesde = Math.max(actividadDesde, l.seq);
      if (actividadVistos.has(l.seq)) continue;
      actividadVistos.add(l.seq);
      caja.appendChild(filaCli(l));
    }
    // Se tira lo de arriba: en pantalla nunca hay mas de CLI_LINEAS.
    while (caja.children.length > CLI_LINEAS) caja.removeChild(caja.firstChild);
    if (abajo) caja.scrollTop = caja.scrollHeight;
  } catch { /* se reintenta en el siguiente ciclo */ }
  finally { actividadEnVuelo = false; }
}

function pintarVacioChat() {
  if (typeof resetConversations === 'function') resetConversations();
  // Una pantalla vacia ofrece lo siguiente que se puede hacer: casi siempre
  // es pedirle algo a Jefe Maestro, que reparte el trabajo.
  const jefe = (agents || []).find((a) => a.es_arquitecto);
  $('#messages').innerHTML = `
    <div class="vacio-chat">
      <p>${jefe ? '¿Qué necesitas? Pídeselo a Jefe Maestro y él reparte el trabajo al equipo.'
        : 'No hay ningún especialista abierto.'}</p>
      ${jefe ? '<button type="button" id="vacio-jefe" class="primary">Hablar con Jefe Maestro</button>' : ''}
      <button type="button" id="ir-a-especialistas">Ver especialistas</button>
    </div>`;
  const b = $('#ir-a-especialistas');
  if (b) b.onclick = () => setView('agents');
  const j = $('#vacio-jefe');
  if (j) j.onclick = async () => {
    await selectAgent(jefe.id);
    if (typeof setView === 'function') setView('chat');
    $('#send-text').focus();
  };
}

function roleLabel(m) {
  if (m.role === 'user') return 'tu';
  if (m.role === 'assistant') return 'especialista';
  if (m.role === 'peer') return `mensaje de ${m.meta && m.meta.from ? m.meta.from : 'otro agente'}`;
  return 'sistema';
}

/**
 * Pinta la conversacion.
 *
 * Con force se carga de cero —al abrir un especialista—; sin force solo se
 * piden los mensajes posteriores al ultimo que ya hay y se anaden al final.
 * Antes se pedia el historial entero cada 2,5 segundos y se repintaba todo,
 * que es lo que hacia pesada una conversacion larga.
 */
let pintandoMensajes = false;

async function renderMessages(force) {
  if (!selected) return;
  // Sin marcador todavia, la conversacion aun no se ha pintado: hay que
  // cargarla de cero. Pedir "lo posterior a cero" devolveria los ultimos 120
  // y se anadirian a lo que hubiera en pantalla, duplicando o mezclando.
  if (!ultimoMsgId) force = true;

  // Dos pintados a la vez se pisan: selectAgent y el ciclo automatico pueden
  // coincidir, porque entre medias hay esperas.
  if (pintandoMensajes) return;
  pintandoMensajes = true;
  try {
    await pintarMensajes(force);
  } finally {
    pintandoMensajes = false;
  }
}

async function pintarMensajes(force) {
  const box = $('#messages');
  const deQuien = selected;
  const channel = activeConversation;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;

  const ruta = force
    ? `/api/agents/${deQuien}/messages`
    : `/api/agents/${deQuien}/messages?desde=${ultimoMsgId}`;

  let datos;
  try { datos = await api(ruta + (ruta.includes('?') ? '&' : '?') + 'conversation=' + encodeURIComponent(channel)); } catch { return; }
  // Si se cambio de especialista mientras llegaba la respuesta, se descarta:
  // pintarla meteria los mensajes de uno en la conversacion de otro.
  if (selected !== deQuien || activeConversation !== channel) return;

  if (typeof updateConversations === 'function') updateConversations(datos);
  const nuevos = datos.messages || [];
  actualizarTarjetasPlan();   // el estado de un plan cambia aunque no lleguen mensajes
  actualizarBotonesRevision();
  if (!force && !nuevos.length) return;          // nada que hacer: ni un repintado

  const actual = agents.find((x) => x.id === selected);
  if (force) {
    box.innerHTML = '';
    hayAnteriores = !!datos.hayAnteriores;
    if (hayAnteriores) box.appendChild(botonAnteriores());
  }
  for (const m of nuevos) {
    box.appendChild(filaMensaje(m, actual));
    if (m.id > ultimoMsgId) ultimoMsgId = m.id;
  }
  // Antes de bajar del todo: el aviso tiene alto propio y colocarlo despues
  // dejaria el scroll justo por encima de el.
  pintarTrabajando();
  actualizarTarjetasPlan();
  actualizarBotonesRevision();
  if (force || atBottom) box.scrollTop = box.scrollHeight;
}

// ------------------------------------------- modo plan (fase 2 del plan)
//
// «Planear primero»: el primer turno es de solo lectura y acaba en un plan.
// Debajo del plan, una tarjeta con «Aprobar y ejecutar», «Pedir cambios» y
// «Cancelar». El estado se lee de las tareas del proyecto: solo el ultimo
// plan de una tarea que sigue esperando muestra los botones.

function planPrimeroActivo() { return localStorage.getItem('v4-plan-primero') === '1'; }

function pintarBotonPlan() {
  const b = $('#btn-plan');
  if (!b) return;
  const si = planPrimeroActivo();
  b.setAttribute('aria-pressed', si ? 'true' : 'false');
  b.classList.toggle('activo', si);
  const enviar = $('#send-form button[type="submit"]');
  if (enviar) enviar.textContent = si ? 'Planear' : 'Enviar';
}

function tarjetaPlan(taskId) {
  return `<div class="plan-tarjeta" data-task="${escapeHtml(taskId)}">
    <div class="plan-estado muted">📝 Plan · comprobando…</div>
    <div class="plan-botones" hidden>
      <button type="button" class="plan-aprobar">✓ Aprobar y ejecutar</button>
      <button type="button" class="plan-cambios">✎ Pedir cambios</button>
      <button type="button" class="plan-cancelar">✕ Cancelar</button>
    </div>
    <div class="plan-comentario" hidden>
      <textarea rows="2" maxlength="8000" placeholder="¿Qué cambiarías del plan?"></textarea>
      <button type="button" class="plan-enviar-cambios">Enviar cambios</button>
    </div>
  </div>`;
}

let cacheTareasPlan = { t: 0, proyecto: null, tareas: [] };
async function tareasParaPlan(forzar) {
  if (!forzar && cacheTareasPlan.proyecto === pisoActual && Date.now() - cacheTareasPlan.t < 4000) return cacheTareasPlan.tareas;
  const d = await api(`/api/workflow/state?projectId=${encodeURIComponent(pisoActual || '')}`);
  cacheTareasPlan = { t: Date.now(), proyecto: pisoActual, tareas: d.tasks || [], avisos: d.notices || [] };
  return cacheTareasPlan.tareas;
}

/** Pone cada tarjeta de plan en su estado: botones solo en el ultimo plan que espera. */
async function actualizarTarjetasPlan(forzar) {
  const tarjetas = [...document.querySelectorAll('#messages .plan-tarjeta')];
  if (!tarjetas.length || !pisoActual) return;
  let tareas;
  try { tareas = await tareasParaPlan(forzar); } catch { return; }
  const ultima = {};
  for (const c of tarjetas) {
    const id = Number(c.closest('.msg').dataset.id);
    if (!ultima[c.dataset.task] || id > ultima[c.dataset.task]) ultima[c.dataset.task] = id;
  }
  for (const c of tarjetas) {
    const t = tareas.find((x) => x.id === c.dataset.task);
    const esUltima = Number(c.closest('.msg').dataset.id) === ultima[c.dataset.task];
    const pendiente = !!t && t.status === 'plan' && esUltima;
    // Las aprobaciones se piden de una en una: si hay otra antes, este plan aun no se puede decidir.
    const enCola = pendiente && (cacheTareasPlan.avisos || []).some((a) => a.kind === 'plan' && a.task_id === t.id && a.en_espera);
    const espera = pendiente && !enCola;
    let texto;
    if (enCola) texto = '⏳ Plan en cola: antes hay otra aprobación pendiente (la de abajo del chat). Saldrá en cuanto la contestes.';
    else if (espera) texto = '📝 Plan listo: nada se ha cambiado todavía. ¿Lo ejecuto?';
    else if (!t) texto = '📝 Plan';
    else if (!esUltima || t.plan_estado === 'cambios') texto = '✎ Pediste cambios: este plan se sustituyó por uno nuevo.';
    else if (t.plan_estado === 'cancelado' || t.status === 'cancelled') texto = '✕ Plan cancelado: no se ejecutó nada.';
    else if (t.plan_estado === 'aprobado') texto = t.status === 'done' ? '✓ Plan aprobado y terminado.' : '✓ Plan aprobado: en ejecución.';
    else texto = '📝 Plan en preparación…';
    c.querySelector('.plan-estado').textContent = texto;
    c.classList.toggle('esperando', espera);
    c.querySelector('.plan-botones').hidden = !espera;
    if (!espera) c.querySelector('.plan-comentario').hidden = true;
  }
}

function enlazarTarjetaPlan(el) {
  const c = el.querySelector('.plan-tarjeta');
  const decidir = async (accion, comentario) => {
    c.querySelectorAll('button,textarea').forEach((x) => { x.disabled = true; });
    try {
      await api(`/api/workflow/plan?projectId=${encodeURIComponent(pisoActual || '')}`, {
        method: 'POST', body: JSON.stringify({ taskId: c.dataset.task, accion, comentario })
      });
      c.querySelector('.plan-comentario textarea').value = '';
    } catch (e) { alert(e.message); }
    c.querySelectorAll('button,textarea').forEach((x) => { x.disabled = false; });
    await actualizarTarjetasPlan(true);
  };
  c.querySelector('.plan-aprobar').onclick = () => decidir('aprobar');
  c.querySelector('.plan-cancelar').onclick = () => { if (confirm('¿Cancelar este plan? No se ejecutará nada.')) decidir('cancelar'); };
  c.querySelector('.plan-cambios').onclick = () => {
    const caja = c.querySelector('.plan-comentario');
    caja.hidden = !caja.hidden;
    if (!caja.hidden) caja.querySelector('textarea').focus();
  };
  c.querySelector('.plan-enviar-cambios').onclick = () => {
    const nota = c.querySelector('.plan-comentario textarea').value.trim();
    if (!nota) { c.querySelector('.plan-comentario textarea').focus(); return; }
    decidir('cambios', nota);
  };
}

/** Boton para traer lo anterior, arriba del todo. */
function botonAnteriores() {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'cargar-antes';
  b.textContent = '↑ cargar mensajes anteriores';
  b.onclick = async () => {
    const box = $('#messages');
    const primera = box.querySelector('.msg');
    const antes = primera ? Number(primera.dataset.id) : 0;
    if (!antes) return;
    b.disabled = true;
    b.textContent = 'cargando…';
    try {
      const d = await api(`/api/agents/${selected}/messages?antes=${antes}&limite=100&conversation=${encodeURIComponent(activeConversation)}`);
      const actual = agents.find((x) => x.id === selected);
      // Se conserva la posicion de lectura: insertar arriba sin esto
      // empujaria el texto y se perderia de vista lo que se estaba leyendo.
      const altoAntes = box.scrollHeight;
      for (const m of (d.messages || []).reverse()) box.insertBefore(filaMensaje(m, actual), b.nextSibling);
      box.scrollTop += box.scrollHeight - altoAntes;
      if (!d.messages || !d.messages.length) b.remove();
      else { b.disabled = false; b.textContent = '↑ cargar mensajes anteriores'; }
    } catch {
      b.disabled = false;
      b.textContent = '↑ cargar mensajes anteriores';
    }
  };
  return b;
}

/** Construye la fila de un mensaje. Se saca aparte para poder anadir de uno
 *  en uno sin repintar la conversacion entera. */
function filaMensaje(m, actual) {
  if (activeConversation !== 'user' && m.role === 'assistant') actual = agents.find(a => a.id === m.agent_id) || actual;
  {
    const el = document.createElement('div');
    el.className = `msg ${m.role}`;

    // Quien habla y de que color: el especialista usa el suyo, para poder
    // seguir una conversacion de tres sin leer los nombres.
    let quien = 'tu';
    let color = '#2bd4a0';

    if (m.role === 'assistant' && actual) {
      quien = actual.name;
      color = colorDe(actual.avatar_seed || actual.id, actual.avatar_color);
    } else if (m.role === 'peer') {
      const de = (m.meta && m.meta.from) || 'otro agente';
      const emisor = agents.find((x) => x.name === de);
      quien = de;
      color = emisor ? colorDe(emisor.avatar_seed || emisor.id, emisor.avatar_color) : '#b98cff';
    } else if (m.role === 'system') {
      quien = 'sistema';
      color = '#ffb020';
    }

    const adj = (m.meta && m.meta.attachments) || [];

    // Una sola linea: "nombre > texto". El color ya dice quien habla, asi que
    // no hace falta ningun simbolo delante, y el texto no se parte en dos.
    // El texto va dentro de un bloque propio: la franja de color ocupa toda la
    // fila, pero lo escrito mantiene un ancho legible.
    el.innerHTML = `<span class="linea">` +
      `<span class="quien" style="color:${color}">${escapeHtml(quien)}</span>` +
      `<span class="sep">&gt;</span>` +
      `<span class="dicho">${formatearCuerpo(m.body)}</span>` +
      (m.meta && m.meta.plan_primero ? '<span class="plan-etiqueta" title="Se pidió un plan antes de ejecutar">📝 plan primero</span>' : '') +
      `<span class="hora">${new Date(m.created_at).toLocaleTimeString()}</span>` +
      `<button type="button" class="copiar-msg" title="Copiar este mensaje">⧉</button>` +
      (adj.length ? `<span class="adjuntos">${adj.map((f) => `
        <a class="adj" href="${f.url}" target="_blank" rel="noopener">
          ${esImagen(f.nombre) ? `<img src="${f.url}" alt="">` : '<span>📄</span>'}
          <span class="nom">${escapeHtml(f.nombre)}</span>
          <span class="peso">${pesoLegible(f.bytes || 0)}</span>
        </a>`).join('')}</span>` : '') + `</span>` +
      (m.role === 'system' && /^Hay que volver a iniciar sesión en la cuenta/.test(m.body)
        ? '<button type="button" class="reconectar-cuenta">↻ Reconectar cuenta</button>' : '') +
      (m.meta && m.meta.plan_task ? tarjetaPlan(m.meta.plan_task) : '');
    const reconectar = el.querySelector('.reconectar-cuenta');
    if (reconectar) reconectar.onclick = () => abrirPagina('/orquestador.html?reconectar=1&projectId=' + encodeURIComponent(pisoActual || ''));
    el.style.setProperty('--color-quien', color);
    el.dataset.id = m.id;
    if (m.meta && m.meta.plan_task) enlazarTarjetaPlan(el);
    if (m.role === 'assistant' && m.meta && m.meta.turn_id) el.dataset.turn = m.meta.turn_id;
    return el;
  }
}

let notaAbierta = null;    // {titulo, carpeta} mientras se lee una nota
let diasInforme = 7;       // periodo del informe de gasto

async function pintarIndiceVault() {
  const caja = $('#tab-vault');
  if (!pisoActual) { caja.innerHTML = '<p class="muted">Elige un proyecto primero: el vault es de cada piso.</p>'; return; }
  const { notas, raiz } = await api(`/api/vault?projectId=${encodeURIComponent(pisoActual)}`);
  const html = notas.length
    ? `<p class="muted" style="font-size:.72rem">${escapeHtml(raiz)}</p>` + notas.map((n) => `
        <div class="item nota" data-t="${escapeHtml(n.titulo)}" data-c="${escapeHtml(n.carpeta)}">
          <div class="hdr"><span>${escapeHtml(n.titulo)}</span>
          <span>${escapeHtml(n.carpeta || 'raiz')}</span></div>
          <div class="body">${n.bytes} bytes · ${n.editada ? new Date(n.editada).toLocaleString() : ''}</div>
        </div>`).join('')
    : '<p class="muted">El vault esta vacio. Los especialistas escriben aqui lo que vale para manana.</p>';
  // Solo se toca el DOM si cambio: repintar cada 2,5 s cerraria cualquier
  // seleccion de texto que estuvieras haciendo.
  if (caja.dataset.firma !== html.length + ':' + notas.length) {
    caja.innerHTML = html;
    caja.dataset.firma = html.length + ':' + notas.length;
    caja.querySelectorAll('.nota').forEach((el) => {
      el.onclick = () => {
        notaAbierta = { titulo: el.dataset.t, carpeta: el.dataset.c };
        caja.dataset.firma = '';
        pintarNota(notaAbierta);
      };
    });
  }
}

async function pintarNota(ref) {
  const caja = $('#tab-vault');
  let n;
  try {
    n = await api(`/api/vault?projectId=${encodeURIComponent(pisoActual)}&titulo=${encodeURIComponent(ref.titulo)}`
      + `&carpeta=${encodeURIComponent(ref.carpeta || '')}`);
  } catch {
    notaAbierta = null;
    caja.dataset.firma = '';
    return pintarIndiceVault();
  }
  const atras = (n.retroenlaces || []).map((r) => r.titulo);
  // Se quita la cabecera YAML: es util en Obsidian, ruido aqui.
  const cuerpo = n.texto.replace(/^---\n[\s\S]*?\n---\n/, '');
  const html = `
    <button type="button" id="vault-volver">‹ todas las notas</button>
    <div class="item"><div class="hdr"><span>${escapeHtml(n.titulo)}</span>
    <span>${escapeHtml(n.carpeta || 'raiz')}</span></div>
    <div class="body" style="white-space:pre-wrap">${escapeHtml(cuerpo)}</div></div>
    ${n.enlaces.length ? `<div class="item"><div class="hdr"><span>enlaza a</span></div>
      <div class="body enlaces">${n.enlaces.map((e) =>
        `<a href="#" data-ir="${escapeHtml(e)}">${escapeHtml(e)}</a>`).join(' · ')}</div></div>` : ''}
    ${atras.length ? `<div class="item"><div class="hdr"><span>la enlazan</span></div>
      <div class="body enlaces">${atras.map((e) =>
        `<a href="#" data-ir="${escapeHtml(e)}">${escapeHtml(e)}</a>`).join(' · ')}</div></div>` : ''}`;
  if (caja.dataset.firma === 'nota:' + html.length) return;
  caja.innerHTML = html;
  caja.dataset.firma = 'nota:' + html.length;
  $('#vault-volver').onclick = () => {
    notaAbierta = null;
    caja.dataset.firma = '';
    pintarIndiceVault();
  };
  // Navegar por los enlaces es lo que convierte esto en un mapa y no en
  // una lista de ficheros.
  caja.querySelectorAll('[data-ir]').forEach((a) => {
    a.onclick = (e) => {
      e.preventDefault();
      notaAbierta = { titulo: a.dataset.ir, carpeta: '' };
      caja.dataset.firma = '';
      pintarNota(notaAbierta);
    };
  });
}

async function renderPanel() {
  const active = pestanaActiva();
  // El avance se pide siempre, aunque la pestaña no este a la vista: el
  // contador de la pestaña avisa, y el servidor necesita muestras seguidas
  // para saber si un comando sigue vivo.
  await refrescarAvance(active === 'avance');
  if (active === 'avance') return;
  if (active === 'versiones') return pintarVersiones();
  if (active === 'programadas') return window.pintarProgramadas && window.pintarProgramadas();
  if (active === 'salida') return refrescarActividad(false);

  if (active === 'mailbox') {
    const { mailbox } = await api('/api/mailbox?limit=60');
    avisarCorreo(mailbox.length);
    $('#tab-mailbox').innerHTML = mailbox.length
      ? mailbox.map((m) => `
        <div class="item ${m.status === 'blocked' ? 'blocked' : ''}">
          <div class="hdr"><span class="caritas">${caraDe(m.from_agent, m.from_name)}<span class="flow">${escapeHtml(m.from_name)} → ${escapeHtml(m.to_name)}</span>${caraDe(m.to_agent, m.to_name)}</span>
          <span>${m.status}</span></div>
          <div class="body">${escapeHtml(m.body)}</div>
          ${m.reason ? `<div class="hdr">${escapeHtml(m.reason)}</div>` : ''}
        </div>`).join('')
      : '<p class="muted">Todavia no hay mensajes entre especialistas.</p>';
  }

  if (active === 'claims') {
    const { claims } = await api('/api/claims');
    $('#tab-claims').innerHTML = claims.length
      ? claims.map((c) => `<div class="item"><div class="hdr"><span class="caritas">${caraDe(c.agent_id, c.agent_name)}<span class="flow">${escapeHtml(c.agent_name)}</span></span>
         <span>${new Date(c.created_at).toLocaleTimeString()}</span></div>
         <div class="body">${escapeHtml(c.path)}${c.note ? `\n${escapeHtml(c.note)}` : ''}</div></div>`).join('')
      : '<p class="muted">Ningun archivo reservado.</p>';
  }

  if (active === 'vault') {
    // El panel se repinta solo cada pocos segundos. Si hay una nota abierta
    // hay que volver a pintarla: antes la lista la borraba al instante y
    // parecia que no se podia abrir nada.
    if (notaAbierta) await pintarNota(notaAbierta);
    else await pintarIndiceVault();
  }

  if (active === 'guardia') {
    const { vigilando, incidentes } = await api('/api/guardia');
    const cab = vigilando.length
      ? `<p class="muted" style="font-size:.74rem">Vigilando: ${vigilando.map(escapeHtml).join(', ')}</p>`
      : '<p class="muted">Sin rutas protegidas. Anade rutasProtegidas en la configuracion para vigilar lo que no debe cambiar sin que te enteres.</p>';
    $('#tab-guardia').innerHTML = cab + (incidentes.length ? incidentes.map((i) => `
      <div class="item ${i.revertido ? '' : 'blocked'}">
        <div class="hdr"><span>${escapeHtml(i.nombre)}</span>
        <span>${new Date(i.created_at).toLocaleString()}</span></div>
        <div class="body">${i.cambios.map((c) => `${c.cambio}: ${escapeHtml(c.ruta)}`).join('\n')}</div>
        ${i.revertido
          ? '<div class="hdr"><span>deshecho</span></div>'
          : `<menu style="justify-content:flex-start;margin:.4rem 0 0">
               <button type="button" class="peligro" data-rev="${i.id}">Deshacer</button>
               <button type="button" data-visto="${i.id}">Visto</button>
             </menu>`}
      </div>`).join('') : '<p class="muted">Nadie ha tocado nada protegido.</p>');

    $('#tab-guardia').querySelectorAll('[data-rev]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Deshacer estos cambios y volver al estado anterior al turno?')) return;
        b.disabled = true;
        try {
          const r = await api(`/api/guardia/${b.dataset.rev}/revertir`, { method: 'POST' });
          alert(`Deshechos ${r.hecho.length}. Fallos: ${r.fallos.length}.`);
        } catch (e) { alert(e.message); }
        renderPanel();
      };
    });
    $('#tab-guardia').querySelectorAll('[data-visto]').forEach((b) => {
      b.onclick = async () => {
        await api(`/api/guardia/${b.dataset.visto}/visto`, { method: 'POST' }).catch(() => {});
        renderPanel();
      };
    });
  }

  if (active === 'lilit') {
    if (!pisoActual) { $('#tab-lilit').innerHTML = '<p class="muted">Abre un proyecto para ver su estado.</p>'; return; }
    // Si estas escribiendo una respuesta en la checklist, el refresco no la borra.
    const tab = $('#tab-lilit');
    const escribiendo = tab.contains(document.activeElement) && document.activeElement.matches('input,textarea,select');
    if (escribiendo || [...tab.querySelectorAll('.lilit-resp-nota')].some((x) => x.value.trim())) return;
    // Todo es del proyecto abierto. Este GET no marca nada como visto: solo
    // el boton Estado (o "Marcar como visto") lo hace.
    const parte = await api(`/api/lilit/parte?projectId=${encodeURIComponent(pisoActual)}`);
    const diario = await api(`/api/lilit/diario?projectId=${encodeURIComponent(pisoActual)}`).catch(() => null);
    const silencio = await lilitEstadoAvisos();
    const { hallazgos, modelo, actividad, checklist } = parte;
    const act = actividad || {};
    const horaCorta = (iso) => {
      const f = new Date(iso);
      return isNaN(f) ? '' : `${fechaCorta(iso)} ${f.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
    };
    const visto = parte.vistoEn ? `contado por última vez ${escapeHtml(horaCorta(parte.vistoEn))}` : 'aún no te he dado el parte de este proyecto';
    const novedades = [...parte.novedades, ...parte.hallazgosNuevos.map((h) => h.texto)];
    // Lo que el boton Estado acaba de contar se sigue viendo resaltado un rato.
    const reciente = lilitRecienContado && lilitRecienContado.projectId === pisoActual && Date.now() < lilitRecienContado.hasta
      ? lilitRecienContado.parte : null;
    const contado = reciente ? [...reciente.novedades, ...reciente.hallazgosNuevos.map((h) => h.texto)] : [];
    if (reciente) {
      const ids = new Set(Object.values(reciente.checklist).flat().filter((i) => i && i.nuevo).map((i) => i.id));
      for (const g of [checklist.tuyo, checklist.enCurso, checklist.hecho]) for (const i of g) if (ids.has(i.id)) i.nuevo = true;
    }
    const hoy = parte.hoy || { terminadas: 0, gastoUsd: 0 };
    const horas = ['off', '06:00', '07:00', '08:00', '09:00', '10:00', '12:00', '18:00', '20:00', '22:00'];
    if (diario && !horas.includes(diario.hora)) horas.push(diario.hora);
    const cabDiario = diario ? `
      <div class="lilit-diario">
        <div class="hdr"><strong>Resumen del día</strong>${diario.ultimo ? `<span class="muted">${escapeHtml(diario.ultimo.dia)}</span>` : ''}</div>
        <p>${diario.ultimo ? escapeHtml(diario.ultimo.texto) : 'Aún no hay resumen. Se hace solo cada día a la hora elegida.'}</p>
        <div class="lilit-diario-ops">
          <label class="muted">Cada día a las <select id="lilit-diario-hora">${horas.map((h) =>
            `<option value="${h}" ${h === diario.hora ? 'selected' : ''}>${h === 'off' ? 'nunca' : h}</option>`).join('')}</select></label>
          <button type="button" id="lilit-diario-ya">Hacerlo ahora</button>
        </div>
      </div>` : '';
    const cabNovedades = `
      <div class="lilit-proy">
        <div><strong>${escapeHtml(parte.proyecto || '')}</strong><span class="muted"> · ${visto}</span></div>
        ${parte.hayNovedades ? '<button type="button" id="lilit-visto">Marcar como visto</button>' : ''}
      </div>
      <div class="lilit-hoy">
        <span title="Tareas terminadas hoy">☑ <b>${hoy.terminadas}</b> hoy</span>
        <span title="Gasto de hoy en este proyecto">$ <b>${hoy.gastoUsd.toFixed(2)}</b></span>
        ${silencio ? `<button type="button" id="lilit-avisos" class="${silencio.silenciado ? '' : 'on'}"
          title="Avisos al teléfono de este proyecto">${silencio.silenciado ? '🔕 Avisos apagados' : '🔔 Avisos activos'}</button>` : ''}
      </div>
      ${cabDiario}
      ${contado.length ? `<h4 class="lilit-jefe-tit">Lo que te acabo de contar</h4>
        <ul class="lilit-novedades">${contado.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>` : ''}
      <h4 class="lilit-jefe-tit">${reciente ? 'Novedades desde entonces' : 'Novedades'}</h4>
      ${novedades.length ? `<ul class="lilit-novedades">${novedades.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`
        : `<p class="muted">Sin novedades${parte.vistoEn ? ' desde ' + escapeHtml(horaCorta(parte.vistoEn)) : ''}.</p>`}
      ${parte.otros.length ? `<div class="lilit-otros"><span class="muted">Otros proyectos:</span> ${parte.otros.map((o) =>
        `<button type="button" class="lilit-otro${o.nuevo ? ' nuevo' : ''}" data-proyecto="${escapeHtml(o.projectId)}">${escapeHtml(o.nombre)} <b>${o.n}</b></button>`).join('')}</div>` : ''}`;

    // Checklist: sale de las tareas de Jefe Maestro, en tres grupos.
    const fila = (i, marca) => `
      <li class="lilit-check ${i.nuevo ? 'nuevo' : ''} ${i.subtarea ? 'sub' : ''}">
        <button type="button" class="lilit-check-btn" ${i.agente ? `data-agente="${escapeHtml(i.agente)}"` : `data-tarea="${escapeHtml(i.id)}"`}>
          <span class="marca" aria-hidden="true">${marca}</span>
          <span class="txt">${escapeHtml(i.titulo)}${i.nuevo ? ' <em>nuevo</em>' : ''}
            <small>${escapeHtml([i.etiqueta, i.quien].filter(Boolean).join(' · '))}</small></span>
        </button>
        ${marca === '☐' ? lilitResponder(i) : ''}
      </li>`;
    const grupo = (titulo, items, marca, vacio, extra = '') => `
      <h4 class="lilit-jefe-tit">${titulo} <span class="muted">${items.length}${extra}</span></h4>
      ${items.length ? `<ul class="lilit-checklist">${items.map((i) => fila(i, marca)).join('')}</ul>` : `<p class="muted">${vacio}</p>`}`;
    const lista = grupo('Pendiente de ti', checklist.tuyo, '☐', 'Nada espera tu respuesta.')
      + grupo('En curso', checklist.enCurso, '◔', 'Nadie tiene tareas abiertas.')
      + grupo('Hecho', checklist.hecho, '☑', 'Todavía no hay tareas terminadas.',
        checklist.hechasTotal > checklist.hecho.length ? ` de ${checklist.hechasTotal}` : '');

    const cab = `
      <h4 class="lilit-jefe-tit">Ahora mismo</h4>
      <div class="item ${act.trabajando && act.trabajando.length ? 'activo' : ''}">
        <div class="hdr"><span>${escapeHtml(parte.proyecto || '')}</span>
        <span>${act.inactivos ?? 0} de ${act.total ?? 0} libres</span></div>
        <div class="body">${escapeHtml(act.texto || '')}</div>
      </div>
      <p class="muted" style="font-size:.74rem">
      Vigila el equipo y avisa por voz. ${modelo ? `Redaccion natural con ${escapeHtml(modelo)}.` : 'Sin modelo externo: frases propias.'}
      </p>`;
    const avisos = hallazgos.length ? hallazgos.map((h) => `
      <div class="item ${h.nivel === 'urgente' ? 'blocked' : ''}">
        <div class="hdr"><span>${escapeHtml(h.tipo)}${h.global ? ' · todo el servidor' : ''}</span><span>${escapeHtml(h.nivel)}</span></div>
        <div class="body">${escapeHtml(h.texto)}</div>
      </div>`).join('') : '<p class="muted">Todo en orden. LILIT calla cuando no hay nada que contar.</p>';

    // Lo que ha respondido Jefe Maestro, explicado en sencillo.
    let jefe = '';
    try {
      const d = await api(`/api/lilit/resumenes?limite=10&projectId=${encodeURIComponent(pisoActual)}`);
      const hora = (iso) => {
        const f = new Date(iso);
        return isNaN(f) ? '' : `${fechaCorta(iso)} ${f.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
      };
      jefe = `<h4 class="lilit-jefe-tit">Jefe Maestro, en sencillo</h4>` + (d.resumenes.length ? d.resumenes.map((r) => `
        <div class="item lilit-jefe">
          <div class="hdr"><span>${escapeHtml(r.proyecto || 'sin proyecto')} · ${escapeHtml(hora(r.en))}</span>
          <span>${r.estado === 'pendiente' ? 'resumiendo…' : r.origen === 'groq' ? 'resumen Groq' : 'extracto'}</span></div>
          <div class="body">${escapeHtml(r.resumen || 'Resumiendo la respuesta…')}</div>
          ${r.estado === 'listo' && r.origen !== 'groq' && d.modelo
            ? `<button type="button" class="lilit-rehacer" data-id="${r.id}">Resumir con Groq</button>` : ''}
          ${r.error && r.origen !== 'groq' ? `<div class="muted lilit-error">Groq: ${escapeHtml(r.error)}</div>` : ''}
        </div>`).join('')
        : `<p class="muted">Aún no hay respuestas nuevas de Jefe Maestro. ${d.modelo
          ? 'Cuando responda, aquí verás lo que hizo explicado en sencillo.'
          : 'Sin clave de Groq verás un extracto de su respuesta; con clave, una explicación en sencillo.'}</p>`);
    } catch { /* la pestana sigue sirviendo sin esto */ }

    $('#tab-lilit').innerHTML = cabNovedades + lista + cab + jefe + '<h4 class="lilit-jefe-tit">Avisos</h4>' + avisos;
    const btnVisto = $('#lilit-visto');
    if (btnVisto) btnVisto.onclick = async () => {
      btnVisto.disabled = true;
      await lilitMarcarParte(parte);
      renderPanel();
    };
    lilitEnlazarRespuestas($('#tab-lilit'));
    const selHora = $('#lilit-diario-hora');
    if (selHora) selHora.onchange = async () => {
      await api('/api/lilit/diario/hora', { method: 'POST', body: JSON.stringify({ hora: selHora.value }) }).catch((e) => alert(e.message));
      selHora.blur();
      renderPanel();
    };
    const btnDiario = $('#lilit-diario-ya');
    if (btnDiario) btnDiario.onclick = async () => {
      btnDiario.disabled = true;
      await api('/api/lilit/diario/generar', { method: 'POST', body: JSON.stringify({ projectId: pisoActual }) }).catch((e) => alert(e.message));
      renderPanel();
    };
    const btnAvisos = $('#lilit-avisos');
    if (btnAvisos) btnAvisos.onclick = async () => {
      btnAvisos.disabled = true;
      await api('/api/push/silenciar', { method: 'POST',
        body: JSON.stringify({ endpoint: silencio.endpoint, projectId: pisoActual, silenciar: !silencio.silenciado }) }).catch((e) => alert(e.message));
      renderPanel();
    };
    $('#tab-lilit').querySelectorAll('.lilit-check-btn').forEach((btn) => {
      btn.onclick = () => {
        if (btn.dataset.agente) selectAgent(btn.dataset.agente);
        else if (typeof openWorkNotification === 'function') openWorkNotification({ proyecto: pisoActual, tarea: btn.dataset.tarea });
      };
    });
    $('#tab-lilit').querySelectorAll('.lilit-otro').forEach((btn) => {
      btn.onclick = () => {
        const sel = $('#piso-select');
        if (!sel) return;
        sel.value = btn.dataset.proyecto;
        sel.dispatchEvent(new Event('change'));
      };
    });
    $('#tab-lilit').querySelectorAll('.lilit-rehacer').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        btn.textContent = 'resumiendo…';
        try {
          const { resumen } = await api(`/api/lilit/resumenes/${btn.dataset.id}/rehacer`, { method: 'POST' });
          const caja = btn.closest('.item');
          caja.querySelector('.body').textContent = resumen.resumen || '';
          caja.querySelector('.hdr span:last-child').textContent = resumen.origen === 'groq' ? 'resumen Groq' : 'extracto';
          const err = caja.querySelector('.lilit-error');
          if (err) err.remove();
          if (resumen.origen === 'groq') btn.remove();
          else {
            btn.disabled = false;
            btn.textContent = 'Reintentar con Groq';
            const e = document.createElement('div');
            e.className = 'muted lilit-error';
            e.textContent = `Groq: ${resumen.error || 'no respondió'}`;
            caja.appendChild(e);
          }
        } catch (e) {
          btn.disabled = false;
          btn.textContent = 'Resumir con Groq';
          alert(`No se pudo resumir: ${e.message}`);
        }
      };
    });
  }

  if (active === 'gasto') {
    const d = await api(`/api/informe?dias=${diasInforme}&projectId=${encodeURIComponent(pisoActual)}`);
    const mil = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
    const dolar = (n) => `$${n.toFixed(n < 1 ? 4 : 2)}`;

    // El mayor gasto marca la escala de las barras: comparar entre
    // especialistas es justo para lo que se mira esto.
    const tope = Math.max(...d.porAgente.map((a) => a.coste), 0.0001);

    $('#tab-gasto').innerHTML = `
      <div class="periodo">
        ${[1, 7, 30].map((n) => `<button type="button" data-dias="${n}"
          class="${n === diasInforme ? 'sel' : ''}">${n === 1 ? 'hoy' : `${n} dias`}</button>`).join('')}
      </div>
      <div class="item">
        <div class="hdr"><span>total</span><span>${d.total.turnos} turnos</span></div>
        <div class="body">${dolar(d.total.coste)} · entrada ${mil(d.total.entrada)} ·
          cache ${mil(d.total.cache)} · salida ${mil(d.total.salida)}</div>
      </div>
      ${d.porAgente.length ? d.porAgente.map((a) => `
        <div class="item gasto-fila">
          <div class="hdr">
            <span>${escapeHtml(a.name)} <small class="muted">${escapeHtml(a.prov)}</small></span>
            <span>${a.costeConocido ? dolar(a.coste) : '<em class="muted">sin coste informado</em>'}</span>
          </div>
          <div class="barra"><i style="width:${Math.max(2, (a.coste / tope) * 100)}%"></i></div>
          <div class="body">${a.turnos} turnos · ${a.costeConocido ? `${dolar(a.costePorTurno)} por turno · ` : ''}${mil(a.tokens)} tokens</div>
        </div>`).join('') : '<p class="muted">Sin actividad en el periodo.</p>'}
      ${d.sinMedir ? `<p class="muted" style="font-size:.72rem">
        ${d.sinMedir} turnos anteriores a esta version tienen coste pero no tokens:
        se midieron antes de que se guardaran.</p>` : ''}
      ${d.porDia.length ? `<div class="item"><div class="hdr"><span>por dia</span></div>
        <div class="body">${d.porDia.map((x) =>
          `${x.dia.slice(5)}  ${dolar(x.coste).padStart(8)}  ${x.turnos} turnos`).join('\n')}</div></div>` : ''}`;

    $('#tab-gasto').querySelectorAll('[data-dias]').forEach((b) => {
      b.onclick = () => { diasInforme = Number(b.dataset.dias); renderPanel(); };
    });
  }

  if (active === 'activity') {
    const { events } = await api('/api/events?since=0');
    $('#tab-activity').innerHTML = events.slice(0, 50).map((e) => `
      <div class="item"><div class="hdr"><span>${escapeHtml(e.kind)}</span>
      <span>${new Date(e.created_at).toLocaleTimeString()}</span></div>
      <div class="body">${escapeHtml(e.agent_name || '')}</div></div>`).join('');
  }
}

// Pantalla completa para el panel: la salida y los eventos del sistema se leen
// fatal en una columna de 320px. Escape devuelve el panel a su sitio.
const botonAncho = $('#panel-ancho');
if (botonAncho) {
  const anchoOn = () => document.body.classList.contains('panel-ancho');
  const ponerAncho = (v) => {
    document.body.classList.toggle('panel-ancho', v);
    botonAncho.textContent = v ? '\u2715' : '\u26f6';
    botonAncho.title = v ? 'Volver al panel lateral' : 'Ver a pantalla completa';
  };
  botonAncho.onclick = () => ponerAncho(!anchoOn());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && anchoOn()) ponerAncho(false); });
}

// Las pestañas del panel como desplegable. Refleja lo que muestran los
// botones (contador de Avance, aviso ●) y pulsa el boton elegido, asi que
// toda la logica de pestañas sigue igual.
(function pestanasDesplegable() {
  const sel = $('#tab-select');
  if (!sel) return;
  const tabs = [...document.querySelectorAll('.tabs .tab')];
  const sincronizar = () => {
    const activa = document.querySelector('.tabs .tab.active');
    sel.innerHTML = tabs.map((t) => {
      const txt = t.textContent.replace(/\s+/g, ' ').trim() + (t.classList.contains('avisa') ? ' ●' : '');
      return `<option value="${escapeHtml(t.dataset.tab)}">${escapeHtml(txt)}</option>`;
    }).join('');
    if (activa) sel.value = activa.dataset.tab;
    const av = document.querySelector('.tabs .tab[data-tab="avance"]');
    sel.classList.toggle('av-lento', !!av && av.classList.contains('av-lento'));
    sel.classList.toggle('av-atascado', !!av && av.classList.contains('av-atascado'));
  };
  sel.onchange = () => { const t = tabs.find((x) => x.dataset.tab === sel.value); if (t) t.click(); };
  let pendiente = false;
  // Se observa cada boton, no la barra: el propio desplegable esta en la
  // barra y reescribirlo dispararia el observador otra vez, sin fin.
  const obs = new MutationObserver(() => {
    if (pendiente) return;
    pendiente = true;
    requestAnimationFrame(() => { pendiente = false; sincronizar(); });
  });
  tabs.forEach((t) => obs.observe(t, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'], characterData: true, childList: true }));
  sincronizar();
})();

// Ocultar la columna derecha: el chat se queda con el espacio (util con la
// ventana partida en varias). Se recuerda por servidor. En el movil no
// aplica: alli el panel ya es una vista aparte.
(function ocultarPanel() {
  const CLAVE = 'v4-sin-panel';
  const ocultar = $('#panel-ocultar');
  const mostrar = $('#panel-mostrar');
  if (!ocultar || !mostrar) return;
  const poner = (v) => {
    document.body.classList.toggle('sin-panel', v);
    if (v) document.body.classList.remove('panel-ancho');
    mostrar.hidden = !v;
    try { if (v) localStorage.setItem(CLAVE, '1'); else localStorage.removeItem(CLAVE); } catch { /* sin almacenamiento */ }
    setTimeout(() => MATRIZ.remedir(), 50);
  };
  let guardado = false;
  try { guardado = localStorage.getItem(CLAVE) === '1'; } catch { /* sin almacenamiento */ }
  poner(guardado);
  // El icono de la cabecera se perdia (la cabecera lo recorta): un asa
  // propia, colgada del body y encima de todo, en el borde derecho.
  const asa = document.createElement("button");
  asa.type = "button";
  asa.className = "panel-asa";
  asa.title = "Mostrar la columna derecha (Avance, Entre agentes, Salida…)";
  asa.innerHTML = "<b>◀</b>";   // solo el signo: el texto va en title
  asa.setAttribute("aria-label", "Mostrar la columna derecha");
  asa.onclick = () => poner(false);
  document.body.appendChild(asa);
  ocultar.onclick = () => poner(true);
  mostrar.onclick = () => poner(false);
})();

// Tamaño de letra solo del chat: A− / A+ en su cabecera. Cinco pasos; el
// normal (1) es el de siempre. Se recuerda por servidor.
(function letraChat() {
  const CLAVE = 'v4-chat-letra';
  const PASOS = [0.8, 0.9, 1, 1.1, 1.25];
  const menos = $('#letra-menos'), mas = $('#letra-mas');
  if (!menos || !mas) return;
  let i = PASOS.indexOf(1);
  try { const g = Number(localStorage.getItem(CLAVE)); if (PASOS.includes(g)) i = PASOS.indexOf(g); } catch { /* sin almacenamiento */ }
  const poner = () => {
    const caja = document.querySelector('.messages');
    const alFinal = caja && caja.scrollHeight - caja.scrollTop - caja.clientHeight < 40;
    document.documentElement.style.setProperty('--chat-zoom', String(PASOS[i]));
    if (alFinal) caja.scrollTop = caja.scrollHeight;   // si estabas al final, sigues al final
    menos.disabled = i === 0;
    mas.disabled = i === PASOS.length - 1;
    const pct = `${Math.round(PASOS[i] * 100)} %`;
    menos.title = `Letra del chat más pequeña (ahora ${pct})`;
    mas.title = `Letra del chat más grande (ahora ${pct})`;
    try { if (PASOS[i] === 1) localStorage.removeItem(CLAVE); else localStorage.setItem(CLAVE, String(PASOS[i])); } catch { /* sin almacenamiento */ }
  };
  menos.onclick = () => { if (i > 0) { i--; poner(); } };
  mas.onclick = () => { if (i < PASOS.length - 1) { i++; poner(); } };
  poner();
})();

// Lo mismo con la columna izquierda (nombre, proyecto, especialistas): el
// boton vive en la propia columna para tenerlo a mano aunque la cabecera del
// chat quede recortada (ventana partida). Al ocultarla, un asa en el borde
// izquierdo la devuelve. Se recuerda por servidor; en el movil no aplica.
(function ocultarLateral() {
  const CLAVE = 'v4-sin-lateral';
  const ocultar = $('#lateral-ocultar');
  if (!ocultar) return;
  const asa = document.createElement('button');
  asa.type = 'button';
  asa.className = 'lateral-asa';
  asa.title = 'Mostrar la columna de especialistas';
  asa.innerHTML = "<b>▶</b>";   // solo el signo: el texto va en title
  asa.setAttribute("aria-label", "Mostrar la columna de especialistas");
  document.body.appendChild(asa);
  const poner = (v) => {
    document.body.classList.toggle('sin-lateral', v);
    try { if (v) localStorage.setItem(CLAVE, '1'); else localStorage.removeItem(CLAVE); } catch { /* sin almacenamiento */ }
    setTimeout(() => MATRIZ.remedir(), 50);
  };
  let guardado = false;
  try { guardado = localStorage.getItem(CLAVE) === '1'; } catch { /* sin almacenamiento */ }
  poner(guardado);
  ocultar.onclick = () => poner(true);
  asa.onclick = () => poner(false);
})();

document.querySelectorAll('.tab').forEach((t) => {
  t.onclick = () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
    t.classList.add('active');
    ['avance', 'versiones', 'programadas', 'mailbox', 'salida', 'claims', 'vault', 'guardia', 'lilit', 'gasto', 'activity'].forEach((n) => { $(`#tab-${n}`).hidden = n !== t.dataset.tab; });
    renderPanel();
  };
});

// ----------------------------------------------------------------- acciones

// ------------------------------------------------------------ menciones

let menOpciones = [];
let menIndice = 0;
let menInicio = -1;      // posicion del @ que se esta escribiendo

/** Nombres que el texto menciona de verdad, de mas largo a mas corto. */
function mencionesEn(texto) {
  return [...agents]
    .sort((a, b) => b.name.length - a.name.length)
    .filter((a) => a.id !== selected &&
      new RegExp(`@${a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(texto));
}

function cerrarMenciones() {
  $('#menciones').hidden = true;
  menOpciones = [];
  menInicio = -1;
}

function pintarMenciones() {
  const caja = $('#menciones');
  if (!menOpciones.length) return cerrarMenciones();
  caja.innerHTML = menOpciones.map((a, i) => `
    <div class="op ${i === menIndice ? 'sel' : ''}" data-i="${i}">
      ${avatar(a, 26, 'normal')}
      <span><b>${escapeHtml(a.name)}</b><br><span class="a">${escapeHtml(a.area || '')}</span></span>
    </div>`).join('');
  caja.hidden = false;
  caja.querySelectorAll('.op').forEach((el) => {
    el.onmousedown = (e) => { e.preventDefault(); elegirMencion(Number(el.dataset.i)); };
  });
}

function elegirMencion(i) {
  const a = menOpciones[i];
  if (!a) return;
  const ta = $('#send-text');
  const antes = ta.value.slice(0, menInicio);
  const despues = ta.value.slice(ta.selectionStart);
  ta.value = `${antes}@${a.name} ${despues}`;
  const pos = (antes + '@' + a.name + ' ').length;
  ta.setSelectionRange(pos, pos);
  cerrarMenciones();
  ta.focus();
}

/** Se dispara al escribir: busca el @ mas cercano antes del cursor. */
function buscarMencion() {
  const ta = $('#send-text');
  const hasta = ta.value.slice(0, ta.selectionStart);
  const m = hasta.match(/@([^@\n]{0,40})$/);
  if (!m) return cerrarMenciones();

  menInicio = hasta.length - m[0].length;
  const filtro = m[1].toLowerCase();
  menOpciones = agents
    .filter((a) => a.id !== selected && a.name.toLowerCase().includes(filtro))
    .slice(0, 8);
  menIndice = 0;
  pintarMenciones();
}

$('#send-text').addEventListener('input', buscarMencion);
$('#send-text').addEventListener('blur', () => setTimeout(cerrarMenciones, 120));

// ------------------------------------------------------------- adjuntos

let adjuntos = [];   // {nombre, ruta, bytes, url, esImagen}

const esImagen = (n) => /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(n);
const pesoLegible = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(1)} MB`;

function pintarAdjuntos() {
  const caja = $('#adjuntos-pendientes');
  caja.hidden = adjuntos.length === 0;
  caja.innerHTML = adjuntos.map((f, i) => `
    <div class="adj ${f.subiendo ? 'subiendo' : ''}">
      ${f.url && esImagen(f.nombre) ? `<img src="${f.url}" alt="">` : '<span>📄</span>'}
      <span class="nom">${escapeHtml(f.nombre)}</span>
      <span class="peso">${f.subiendo ? '…' : pesoLegible(f.bytes)}</span>
      <button type="button" class="quitar-adj" data-i="${i}" title="Quitar">×</button>
    </div>`).join('');
  caja.querySelectorAll('.quitar-adj').forEach((b) => {
    b.onclick = () => { adjuntos.splice(Number(b.dataset.i), 1); pintarAdjuntos(); };
  });
}

async function subir(archivos) {
  if (!selected) return;
  for (const file of archivos) {
    const pendiente = { nombre: file.name || 'captura.png', bytes: file.size, subiendo: true };
    adjuntos.push(pendiente);
    pintarAdjuntos();
    try {
      const res = await fetch(`/api/agents/${selected}/attachments`, {
        method: 'POST',
        headers: { 'x-v4-token': TOKEN, 'x-v4-filename': encodeURIComponent(pendiente.nombre) },
        body: file
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'no se pudo subir');
      Object.assign(pendiente, out, { subiendo: false });
    } catch (err) {
      adjuntos = adjuntos.filter((x) => x !== pendiente);
      alert(`No se pudo adjuntar ${pendiente.nombre}: ${err.message}`);
    }
    pintarAdjuntos();
  }
}

// Modo diseño de la vista previa (fase 6, public/vista-previa.js): a quién va
// el elemento señalado (el especialista abierto, o Jefe Maestro) y cómo llega.
window.destinoChat = () => (agents || []).find((a) => a.id === selected) || (agents || []).find((a) => a.es_arquitecto) || null;
window.adjuntarAlChat = async (archivo, texto, { enviar = false } = {}) => {
  const quien = window.destinoChat();
  if (!quien) throw new Error('no hay ningún especialista en este proyecto');
  if (selected !== quien.id) await selectAgent(quien.id);
  const antes = adjuntos.length;
  await subir([archivo]);
  if (adjuntos.length === antes) throw new Error('no se subió el archivo');
  const caja = $('#send-text');
  if (texto) caja.value = caja.value.trim() ? `${caja.value.trim()}\n${texto}` : texto;
  if (enviar) $('#send-form').requestSubmit();
  return { nombre: quien.name, id: quien.id };
};

// pegar: lo habitual para una captura de pantalla
$('#send-text').addEventListener('paste', (e) => {
  const archivos = [...(e.clipboardData?.files || [])];
  if (archivos.length) { e.preventDefault(); subir(archivos); }
});

// arrastrar y soltar sobre el cuadro de escritura
const composer = $('#send-form');
['dragenter', 'dragover'].forEach((ev) => composer.addEventListener(ev, (e) => {
  e.preventDefault(); composer.classList.add('arrastrando');
}));
['dragleave', 'drop'].forEach((ev) => composer.addEventListener(ev, (e) => {
  e.preventDefault(); composer.classList.remove('arrastrando');
}));
composer.addEventListener('drop', (e) => {
  const archivos = [...(e.dataTransfer?.files || [])];
  if (archivos.length) subir(archivos);
});

$('#btn-adjuntar').onclick = () => $('#file-input').click();
$('#file-input').onchange = (e) => { subir([...e.target.files]); e.target.value = ''; };

$('#send-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#send-text').value.trim();
  const listos = adjuntos.filter((f) => !f.subiendo);
  if ((!text && !listos.length) || !selected) return;
  if (adjuntos.some((f) => f.subiendo)) return alert('Espera a que terminen de subir los archivos.');

  // Un nombre mal escrito costaria un turno entero para acabar en "no existe".
  const sueltas = (text.match(/@[\w][\w .-]{0,30}/g) || [])
    .filter((tok) => !agents.some((a) => tok.toLowerCase().startsWith(`@${a.name.toLowerCase()}`)));
  if (sueltas.length && !confirm(
    `No reconozco ${sueltas.map((x) => `"${x.trim()}"`).join(', ')} como especialista.\n\n¿Enviar igualmente?`)) return;

  $('#send-text').value = '';
  if (text) { guardarUltimoEnviado(text); ajustarPistaEscribir(); }
  cerrarMenciones();
  adjuntos = [];
  pintarAdjuntos();
  const submitted = await api(`/api/agents/${selected}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text, conversation: activeConversation, planPrimero: planPrimeroActivo(), attachments: listos.map((f) => ({ nombre: f.nombre, ruta: f.ruta, url: f.url, bytes: f.bytes })) })
  });
  borradorTexto().enviado();
  if (submitted.chief_id && submitted.chief_id !== selected) await selectAgent(submitted.chief_id);
  // Enviado y sin borrador: ya puede esconderse si el especialista arranca.
  composerForzado = false;
  ajustarCompositor();
  await renderMessages(true);
});

// Trae de vuelta el cuadro de escribir mientras trabaja, para dejar la
// siguiente tarea en cola sin esperar. El mismo boton lo vuelve a esconder.
// «Planear primero»: se queda puesto hasta que lo quites (el boton se ilumina
// y «Enviar» pasa a decir «Planear»).
$('#btn-plan').onclick = () => {
  localStorage.setItem('v4-plan-primero', planPrimeroActivo() ? '0' : '1');
  pintarBotonPlan();
};
pintarBotonPlan();

$('#ver-compositor').onclick = () => {
  composerForzado = !composerForzado;
  ajustarCompositor();
  refrescarTira();
  if (composerForzado) $('#send-text').focus();
};

// Si escribes con el cuadro abierto a mano, deja de ser una excepcion: ya
// hay un borrador y esconderlo seria perderlo de vista.
$('#send-text').addEventListener('input', () => {
  const btn = $('#ver-compositor');
  if (btn && !btn.hidden) ajustarCompositor();
});

/*
 * Ultimo mensaje que enviaste (uno solo, a quien fuera: los mensajes a un
 * especialista acaban en el chat de Jefe Maestro). Se ve en gris dentro del
 * cuadro vacio y Tab lo escribe entero. En cuanto escribes algo, el gris desaparece
 * (es el placeholder) y sigues con texto nuevo. Se guarda en este navegador.
 */
// Literal y no const: ajustarPistaEscribir() se llama al arrancar, antes de
// que el script llegue a esta linea.
function ultimoEnviado() {
  try { return localStorage.getItem('v4-ultimo-enviado') || ''; } catch { return ''; }
}
function guardarUltimoEnviado(texto) {
  if (!texto) return;
  try { localStorage.setItem('v4-ultimo-enviado', texto.slice(0, 20000)); } catch { /* sin espacio: no pasa nada */ }
}

/**
 * En el movil Enter hace salto de linea (es lo que ofrece el teclado virtual)
 * y se envia con el boton, asi que el texto de ayuda no puede prometer lo
 * contrario. Se recalcula tambien al girar el telefono.
 *
 * En el PC, si ya enviaste algo, el gris es tu
 * ultimo mensaje (en una linea) y Tab lo escribe entero.
 */
function ajustarPistaEscribir() {
  const t = $('#send-text');
  if (!t) return;
  const ultimo = esMovil() ? '' : ultimoEnviado();
  if (ultimo) {
    const linea = ultimo.replace(/\s+/g, ' ').trim();
    t.placeholder = `⇥ Tab: ${linea.length > 220 ? linea.slice(0, 220) + '…' : linea}`;
    t.title = 'Tab escribe tu último mensaje';
    return;
  }
  t.removeAttribute('title');
  t.placeholder = esMovil()
    ? 'Escribe una tarea…  @ para mencionar · pulsa ➤ para enviar'
    : 'Escribe una tarea…  @ para mencionar · Enter envia · Mayus+Enter salta de linea';
}
window.addEventListener('resize', ajustarPistaEscribir);

$('#send-text').addEventListener('keydown', (e) => {
  // Con la lista de menciones abierta, las flechas y el Enter son suyos.
  if (!$('#menciones').hidden && menOpciones.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); menIndice = (menIndice + 1) % menOpciones.length; return pintarMenciones(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); menIndice = (menIndice - 1 + menOpciones.length) % menOpciones.length; return pintarMenciones(); }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return elegirMencion(menIndice); }
    if (e.key === 'Escape') { e.preventDefault(); return cerrarMenciones(); }
  }
  // Cuadro vacio + Tab: escribe el ultimo mensaje enviado. Con texto, o con
  // Mayus+Tab, Tab sigue moviendo el foco como siempre.
  if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.target.value) {
    const ultimo = ultimoEnviado();
    if (ultimo) {
      e.preventDefault();
      e.target.value = ultimo;
      e.target.setSelectionRange(ultimo.length, ultimo.length);
      e.target.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return;
  }
  if (e.key !== 'Enter') return;
  // Enter envia; Mayus+Enter hace salto de linea. En movil manda el boton:
  // el Enter del teclado virtual es el salto de linea de toda la vida.
  if (e.shiftKey || e.isComposing) return;
  if (esMovil() && !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  $('#send-form').requestSubmit();
});

// ----------------------------------------------------------- proveedor

// Los limites se refrescan solos: guardamos el instante en que llegaron y
// descontamos en local, para que el reloj corra sin castigar al servidor.
let LIMITES = { datos: [], recibido: 0 };

function formatoReloj(seg) {
  if (seg === null || seg === undefined) return '—';
  if (seg <= 0) return 'ya';
  const h = Math.floor(seg / 3600), m = Math.floor((seg % 3600) / 60), s2 = seg % 60;
  if (seg >= 86400) { const d = Math.floor(seg / 86400); return `${d} d ${Math.floor((seg % 86400) / 3600)} h`; }
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m}:${String(s2).padStart(2, '0')}`;
}

function restante(l) {
  if (l.faltan_seg === null || l.faltan_seg === undefined) return null;
  return Math.max(0, l.faltan_seg - Math.floor((Date.now() - LIMITES.recibido) / 1000));
}

function pintarLimites() {
  const caja = $('#prov-limites');
  if (!caja) return;
  if (!LIMITES.datos.length) {
    caja.innerHTML = '<p class="muted" style="font-size:.78rem">Todavia no hay datos de uso. Llegan del propio Claude cuando un especialista trabaja.</p>';
    return;
  }
  caja.innerHTML = LIMITES.datos.map((l) => {
    const seg = restante(l);
    const pct = l.usado_pct;
    return `<div class="lim ${l.sobreuso ? 'sobreuso' : ''}">
      <div class="cab"><b>Ventana de ${escapeHtml(l.etiqueta)}</b>
        <span class="reloj">reinicia en ${formatoReloj(seg)}</span></div>
      ${pct === null
        ? '<div class="nota">Claude solo informa del porcentaje cuando te acercas al limite.</div>'
        : `<div class="barra ${pct >= 80 ? 'alto' : ''}"><i style="width:${Math.min(100, pct)}%"></i></div>
           <div class="nota">${pct}% consumido</div>`}
      <div class="nota">estado: ${escapeHtml(l.estado || '—')}${l.sobreuso ? ' · usando sobreconsumo' : ''}</div>
    </div>`;
  }).join('');
}

function pintarUsoMini() {
  const mini = $('#proveedor-uso');
  if (!mini) return;
  if (!LIMITES.datos.length) { mini.textContent = ''; return; }

  // Solo el tiempo que queda: poner "5h" junto a "3 h 26 min" se leia como dos
  // tiempos distintos. Que ventana es se ve al abrir el proveedor.
  const proxima = LIMITES.datos
    .filter((l) => restante(l) !== null)
    .sort((a, b) => restante(a) - restante(b))[0];
  if (!proxima) { mini.textContent = ''; return; }

  const pct = proxima.usado_pct;
  mini.textContent = `${pct !== null ? pct + '% · ' : ''}${formatoReloj(restante(proxima))} para reiniciar`;
  mini.title = `Ventana de ${proxima.etiqueta}`;
}

setInterval(() => { pintarUsoMini(); if ($('#proveedor-dialog').open) pintarLimites(); }, 1000);

async function pintarProveedor() {
  const caja = $('#proveedor-estado');
  if (!pisoActual) { caja.textContent = 'Elige un proyecto primero: la cuenta es de cada piso.'; return; }
  try {
    const { proveedores } = await api(`/api/providers?projectId=${encodeURIComponent(pisoActual)}`);
    const p = proveedores[0];
    LIMITES = { datos: p.limites || [], recibido: Date.now() };
    pintarLimites();
    pintarUsoMini();
    const cad = p.credenciales && p.credenciales.expiraIso
      ? new Date(p.credenciales.expiraIso).toLocaleString() : '—';
    const vigente = p.credenciales && p.credenciales.vigente;

    caja.innerHTML = `
      <div class="fila"><span class="k">Proveedor</span><span>${NOMBRE_PROVEEDOR}</span></div>
      <div class="fila"><span class="k">Estado</span>
        <span class="${p.conectado && vigente ? 'bien' : 'mal'}">
          ${p.conectado ? (vigente ? 'conectado' : 'sesion caducada') : 'sin sesion'}</span></div>
      <div class="fila"><span class="k">Cuenta</span><span>${escapeHtml(p.cuenta || '—')}</span></div>
      <div class="fila"><span class="k">Plan</span><span>${escapeHtml(p.plan || '—')}</span></div>
      <div class="fila"><span class="k">Caduca</span><span>${escapeHtml(cad)}</span></div>
      <div class="fila"><span class="k">Sesion en</span><span style="font-size:.72rem">${escapeHtml(p.sessionDir || '')}</span></div>
      ${p.disponible ? '' : `<div class="fila mal">${escapeHtml(p.motivo || 'Claude Code no disponible')}</div>`}`;

    const boton = $('#btn-proveedor');
    const malo = !(p.conectado && vigente);
    boton.classList.toggle('aviso', malo);
    etiquetaProveedores(proveedores, malo);
    $('#prov-logout').hidden = !p.conectado;
  } catch (e) {
    caja.textContent = `No se pudo consultar el proveedor: ${e.message}`;
  }
}

// ---------------------------------------------------- conectar con Codex

/**
 * Codex usa codigo de dispositivo: se muestran enlace y codigo, y el propio
 * CLI termina solo cuando el usuario autoriza en el navegador. Por eso aqui
 * no hay nada que pegar de vuelta; solo hay que preguntar si ya esta.
 */
let relojCodex = null;

/** Gasto del dia y su tope, dentro del dialogo de proveedor. */
async function pintarGasto() {
  const el = $('#gasto-hoy');
  if (!el) return;
  try {
    const st = await api('/api/state' + (pisoActual ? '?projectId=' + encodeURIComponent(pisoActual) : ''));
    const g = st.gasto || {};
    const tope = Number(g.tope) || 0;
    el.textContent = tope
      ? `$${(g.total || 0).toFixed(4)} de $${tope.toFixed(2)} · ${g.turnos || 0} turnos`
      : `$${(g.total || 0).toFixed(4)} · ${g.turnos || 0} turnos · sin tope`;
    el.className = g.frenado ? 'mal' : '';
    if (document.activeElement !== $('#tope-gasto')) $('#tope-gasto').value = tope || 0;
    if (g.frenado) $('#tope-estado').textContent = 'alcanzado: este proyecto no lanza turnos nuevos';

    // Umbral de compactacion automatica. Comparte pantalla con el tope porque
    // los dos son frenos de gasto, solo que uno corta y el otro abarata.
    const aj = st.ajustes || {};
    const campo = $('#compactar-pct');
    if (campo && document.activeElement !== campo) campo.value = aj.compactarAlPorcentaje || 0;
    if ($('#compactar-estado') && !$('#compactar-estado').textContent) {
      $('#compactar-estado').textContent = aj.compactarAlPorcentaje
        ? (aj.rtk ? 'rtk disponible' : 'sin rtk: los especialistas reconocen sin filtro')
        : 'desactivado';
    }
  } catch (e) {
    el.textContent = `no se pudo consultar: ${e.message}`;
  }
}

if ($('#compactar-guardar')) {
  $('#compactar-guardar').onclick = async () => {
    const v = Number($('#compactar-pct').value);
    const av = Number($('#aviso-ctx-pct').value);
    $('#compactar-estado').textContent = 'guardando…';
    try {
      await api('/api/app', {
        method: 'PATCH',
        body: JSON.stringify({ compactarAlPorcentaje: v, avisoContextoPorcentaje: av })
      });
      $('#compactar-estado').textContent = v
        ? `guardado: aviso al ${Math.round(av)}%, compacta al ${Math.round(v)}%`
        : 'guardado: no se compacta solo';
      await pintarGasto();
    } catch (e) {
      $('#compactar-estado').textContent = e.message;
    }
  };
}

if ($('#tope-guardar')) {
  $('#tope-guardar').onclick = async () => {
    const v = Number($('#tope-gasto').value);
    $('#tope-estado').textContent = 'guardando…';
    try {
      if (!pisoActual) throw new Error('Selecciona un proyecto');
      await api(`/api/projects/${pisoActual}`, {
        method: 'PATCH', body: JSON.stringify({ topeGasto: v })
      });
      $('#tope-estado').textContent = v ? 'tope del proyecto guardado' : 'proyecto sin tope';
      await pintarGasto();
    } catch (e) {
      $('#tope-estado').textContent = e.message;
    }
  };
}

/** Agentes de otras maquinas: credenciales y su estado. */
/** Clave del modelo externo de LILIT. Nunca se muestra entera. */
async function pintarClaveLilit() {
  const el = $('#lilit-clave-estado');
  if (!el) return;
  try {
    const d = await api('/api/lilit/clave');
    el.textContent = d.configurada
      ? `configurada (termina en ${d.cola}) · ${d.modelo}`
      : 'sin clave: usa sus propias frases';
    el.className = d.configurada ? 'bien' : 'muted';
    $('#lilit-clave-borrar').hidden = !d.configurada;
    $('#lilit-clave').placeholder = d.configurada ? 'pega otra para reemplazarla' : 'gsk_…';
  } catch (e) {
    el.textContent = e.message;
    el.className = 'mal';
  }
}

if ($('#lilit-clave-guardar')) {
  $('#lilit-clave-guardar').onclick = async () => {
    const campo = $('#lilit-clave');
    const err = $('#lilit-clave-error');
    err.textContent = '';
    if (!campo.value.trim()) { err.textContent = 'pega la clave'; return; }
    $('#lilit-clave-guardar').disabled = true;
    $('#lilit-clave-guardar').textContent = 'comprobando…';
    try {
      // Se comprueba contra el servicio ANTES de guardar: una clave mala
      // dejaria a LILIT con el diccionario para siempre sin decir por que.
      const r = await api('/api/lilit/clave', { method: 'POST', body: JSON.stringify({ clave: campo.value.trim() }) });
      campo.value = '';
      err.textContent = '';
      $('#lilit-clave-estado').textContent =
        `guardada · ${r.modelos} modelos${r.tieneElNuestro ? '' : ' (OJO: no incluye el que usamos)'}`;
      $('#lilit-clave-estado').className = r.tieneElNuestro ? 'bien' : 'mal';
      await pintarClaveLilit();
    } catch (e) {
      err.textContent = e.message;
    }
    $('#lilit-clave-guardar').disabled = false;
    $('#lilit-clave-guardar').textContent = 'Comprobar y guardar';
  };

  $('#lilit-clave-borrar').onclick = async () => {
    if (!confirm('Quitar la clave? LILIT seguira avisando con sus propias frases.')) return;
    await api('/api/lilit/clave', { method: 'DELETE' }).catch(() => {});
    await pintarClaveLilit();
  };
}

async function pintarExternos() {
  const caja = $('#externos-lista');
  if (!caja) return;
  try {
    const { externos, recepcion } = await api('/api/externos');
    $('#externos-resumen').textContent = recepcion.length
      ? `atiende: ${recepcion.map((r) => r.nombre).join(', ')}`
      : 'nadie atiende la puerta';
    $('#externos-resumen').className = recepcion.length ? 'muted' : 'mal';
    caja.innerHTML = externos.length ? externos.map((e) => `
      <div class="fila">
        <span class="k">${escapeHtml(e.nombre)}${e.activo ? '' : ' (revocado)'}</span>
        <span>
          ${e.pendientes ? `${e.pendientes} sin recoger · ` : ''}
          ${e.ultimo_visto ? new Date(e.ultimo_visto).toLocaleString() : 'nunca conectado'}
          ${e.activo ? `<button type="button" class="enlace" data-rev="${e.id}">revocar</button>` : ''}
          <button type="button" class="enlace" data-del="${e.id}">borrar</button>
        </span>
      </div>`).join('') : '<p class="muted" style="font-size:.74rem">Ninguno todavia.</p>';

    caja.querySelectorAll('[data-rev]').forEach((b) => {
      b.onclick = async () => {
        await api(`/api/externos/${b.dataset.rev}`, { method: 'POST' }).catch(() => {});
        pintarExternos();
      };
    });
    caja.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Borrar esta credencial y su cola de mensajes?')) return;
        await api(`/api/externos/${b.dataset.del}`, { method: 'DELETE' }).catch(() => {});
        pintarExternos();
      };
    });
  } catch (e) {
    caja.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
  }
}

if ($('#externo-crear')) {
  $('#externo-crear').onclick = async () => {
    const nombre = $('#externo-nombre').value.trim();
    $('#externo-error').textContent = '';
    if (!nombre) { $('#externo-error').textContent = 'ponle un nombre'; return; }
    try {
      const r = await api('/api/externos', { method: 'POST', body: JSON.stringify({ nombre }) });
      // Se ensena una sola vez: solo se guarda su huella.
      $('#externo-token-valor').textContent = r.token;
      $('#externo-token').hidden = false;
      $('#externo-copiado').textContent = '';
      // Copiar importa mas que de costumbre: es la unica vez que se ve.
      $('#externo-copiar').onclick = async () => {
        try {
          await navigator.clipboard.writeText(r.token);
          $('#externo-copiado').textContent = 'copiado';
        } catch {
          $('#externo-copiado').textContent = 'el navegador no dejo copiar: seleccionalo a mano';
        }
      };
      $('#externo-nombre').value = '';
      await pintarExternos();
    } catch (e) {
      $('#externo-error').textContent = e.message;
    }
  };
}

async function pintarCodex() {
  const est = $('#codex-estado');
  if (!est) return;
  if (!pisoActual) { est.textContent = 'elige un proyecto primero'; return; }
  try {
    const { proveedores } = await api(`/api/providers?projectId=${encodeURIComponent(pisoActual)}`);
    const c = proveedores.find((x) => x.proveedor === 'codex') || {};
    if (!c.instalado) {
      est.textContent = 'no instalado en este servidor';
      est.className = 'mal';
      $('#codex-login').disabled = true;
      return;
    }
    est.textContent = c.conectado ? 'conectado' : 'sin sesion';
    est.className = c.conectado ? 'bien' : 'mal';

    // Misma ficha que Claude. El CLI de Codex no publica nada de esto: sale
    // del id_token de la sesion, que es un JWT y se puede leer.
    const ficha = $('#codex-ficha');
    if (ficha) {
      if (!c.conectado) { ficha.innerHTML = ''; } else {
        const cad = c.expiraIso ? new Date(c.expiraIso).toLocaleString() : '—';
        ficha.innerHTML = `
          <div class="fila"><span class="k">Cuenta</span><span>${escapeHtml(c.cuenta || '—')}</span></div>
          <div class="fila"><span class="k">Titular</span><span>${escapeHtml(c.nombre || '—')}</span></div>
          <div class="fila"><span class="k">Plan</span><span>${escapeHtml(c.plan || '—')}</span></div>
          <div class="fila"><span class="k">Credencial</span>
            <span class="${c.vigente ? 'bien' : ''}">${escapeHtml(cad)}${c.vigente ? '' : ' · se renovara sola'}</span></div>
          <div class="fila"><span class="k">Sesion en</span>
            <span style="font-size:.72rem">${escapeHtml(c.sessionDir || '')}</span></div>
          <div class="fila muted" style="font-size:.74rem">
            <span>Consumo de la ventana: Codex no lo publica. Aparecera aqui si lo informa durante un turno.</span></div>`;
      }
    }
    $('#codex-logout').hidden = !c.conectado;
    $('#codex-login').hidden = c.conectado;
    if (c.conectado) pararEsperaCodex();
  } catch (e) {
    est.textContent = `no se pudo consultar: ${e.message}`;
    est.className = 'mal';
  }
}

function pararEsperaCodex() {
  if (relojCodex) { clearInterval(relojCodex); relojCodex = null; }
  $('#codex-paso').hidden = true;
  $('#codex-cancelar').hidden = true;
  $('#codex-login').disabled = false;
  $('#codex-login').textContent = 'Conectar ChatGPT';
}

// Interruptor de voz. Se prueba al encenderlo: ademas de confirmar que se
// oye, muchos navegadores exigen un gesto del usuario antes de dejar hablar.
// Escuchar como suena un especialista antes de guardarlo. Util porque la
// voz sale de su nombre: cambiar el nombre cambia la voz.
if ($('#voz-probar')) {
  const nota = $('#voz-prueba-nota');
  $('#voz-probar').onclick = () => {
    if (!VOZ.soportado) { nota.textContent = 'este navegador no sabe hablar'; return; }
    const n = ($('#agent-form').elements.name.value || '').trim() || 'Sin nombre';
    nota.textContent = VOZ.cuantas
      ? `${n} · ${VOZ.cuantas} voces disponibles`
      : 'sin voces instaladas en el sistema';
    VOZ.prueba(n);
  };
}

if ($('#voz-on')) {
  const caja = $('#voz-caja');
  if (!VOZ.soportado) { caja.hidden = true; } else {
    $('#voz-on').checked = VOZ.activa;
    $('#voz-on').onchange = (e) => {
      VOZ.activa = e.target.checked;
      if (VOZ.activa) VOZ.prueba(NOMBRE_APP.split('·')[0].trim() || 'Equipo');
    };
  }
}

if ($('#codex-login')) {
  $('#codex-login').onclick = async () => {
    if (!pisoActual) { $('#codex-error').textContent = 'elige un proyecto primero'; return; }
    $('#codex-error').textContent = '';
    $('#codex-login').disabled = true;
    $('#codex-login').textContent = 'Pidiendo codigo…';
    try {
      const r = await api('/api/providers/codex/login', { method: 'POST', body: JSON.stringify({ projectId: pisoActual }) });
      $('#codex-url').href = r.url;
      $('#codex-url').textContent = r.url;
      $('#codex-codigo').textContent = r.codigo;
      $('#codex-paso').hidden = false;
      $('#codex-cancelar').hidden = false;
      $('#codex-login').textContent = 'Esperando autorizacion…';

      let restan = r.expiraEn || 900;
      const tic = async () => {
        restan -= 3;
        const m = Math.max(0, Math.floor(restan / 60));
        const sg = Math.max(0, restan % 60);
        $('#codex-espera').textContent = `El codigo caduca en ${m}:${String(sg).padStart(2, '0')}`;
        try {
          const est = await api(`/api/providers/codex/check?projectId=${encodeURIComponent(pisoActual)}`);
          if (est.listo) {
            pararEsperaCodex();
            await pintarCodex();
            await refreshAll();
          } else if (est.error) {
            $('#codex-error').textContent = est.error;
            pararEsperaCodex();
          }
        } catch { /* se reintenta en el siguiente ciclo */ }
        if (restan <= 0) { $('#codex-error').textContent = 'El codigo caduco. Vuelve a empezar.'; pararEsperaCodex(); }
      };
      relojCodex = setInterval(tic, 3000);
    } catch (e) {
      $('#codex-error').textContent = e.message;
      pararEsperaCodex();
    }
  };

  $('#codex-cancelar').onclick = async () => {
    await api('/api/providers/codex/cancel', { method: 'POST' }).catch(() => {});
    pararEsperaCodex();
  };

  $('#codex-logout').onclick = async () => {
    if (!confirm('Desconectar ChatGPT? Los especialistas asignados a Codex dejaran de poder trabajar.')) return;
    await api('/api/providers/codex/logout', { method: 'POST', body: JSON.stringify({ projectId: pisoActual }) }).catch(() => {});
    await pintarCodex();
  };
}

// ---------------------------------------------------------------------------
// Temas. Un tema es un juego de variables CSS; aqui solo se elige cual.
// Se guarda en el navegador, no en el servidor: es como TU ves el sistema, y
// en el movil querras uno distinto que en el escritorio.

const TEMAS = CODEX_TEMAS.lista;   // temas.js

// Al arrancar: deja la etiqueta de color del navegador acorde al tema que
// el script de la cabecera ya aplico.
function temaActual() {
  try { return localStorage.getItem('v4-tema') || 'oscuro'; } catch { return 'oscuro'; }
}

function aplicarTema(id) {
  if (id === 'oscuro') delete document.documentElement.dataset.tema;
  else document.documentElement.dataset.tema = id;
  try { localStorage.setItem('v4-tema', id); } catch { /* sin almacenamiento */ }

  // El color de la barra del navegador y del movil sale de esta etiqueta: sin
  // actualizarla, en claro quedaria una franja negra arriba.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.content = getComputedStyle(document.documentElement)
      .getPropertyValue('--bg').trim() || '#080a0d';
  }
  const t = TEMAS.find((x) => x.id === id);
  if ($('#tema-nombre')) $('#tema-nombre').textContent = t ? t.nombre : id;
  pintarTemas();
}

function pintarTemas() {
  const caja = $('#temas');
  if (!caja) return;
  const actual = temaActual();
  caja.innerHTML = TEMAS.map((t) => `
    <button type="button" data-tema="${t.id}" class="${t.id === actual ? 'sel' : ''}">
      <span class="muestra">${t.colores.map((c) => `<i style="background:${c}"></i>`).join('')}</span>
      ${escapeHtml(t.nombre)}${t.fondo ? '<span class="anima" title="Con animacion de fondo">✦</span>' : ''}
    </button>`).join('');
  for (const b of caja.querySelectorAll('button')) {
    b.onclick = () => aplicarTema(b.dataset.tema);
  }
}

// ---------------------------------------------------------------------------
// Icono de la aplicacion. Se dibuja en el servidor a partir de una semilla,
// asi que elegir es solo decidir que semilla se guarda.

let iconoElegido = null;

function pintarIconos(d) {
  iconoElegido = d.actual;
  const r = d.receta || {};
  $('#icono-desc').textContent = r.forma ? `${r.forma}, ${r.nodos} nodos` : '';
  $('#icono-opciones').innerHTML = d.opciones.map((s) => {
    const sel = s === d.actual ? ' sel' : '';
    return `<button type="button" class="op${sel}" data-semilla="${escapeHtml(s)}"
      title="${s === d.actual ? 'el actual' : 'usar este'}">
      <img src="/icons/icon-192-${encodeURIComponent(s)}.png" alt="" loading="lazy"></button>`;
  }).join('');

  for (const b of $('#icono-opciones').querySelectorAll('button')) {
    b.onclick = async () => {
      const semilla = b.dataset.semilla;
      if (semilla === iconoElegido) return;
      $('#icono-error').textContent = '';
      $('#icono-estado').textContent = 'guardando…';
      try {
        const out = await api('/api/iconos', {
          method: 'POST', body: JSON.stringify({ semilla })
        });
        iconoElegido = out.actual;
        for (const o of $('#icono-opciones').querySelectorAll('button')) {
          o.classList.toggle('sel', o.dataset.semilla === out.actual);
        }
        $('#icono-desc').textContent = `${out.receta.forma}, ${out.receta.nodos} nodos`;
        // El icono de la pestana se cambia en caliente; el de la aplicacion
        // instalada lo refresca el sistema cuando le toca.
        const link = document.querySelector('link[rel="icon"]');
        if (link) link.href = `/icons/icon-192-${encodeURIComponent(out.actual)}.png`;
        $('#icono-estado').textContent = 'guardado. Si la tienes instalada, reinstalala para verlo ahi.';
      } catch (e) {
        $('#icono-error').textContent = e.message;
        $('#icono-estado').textContent = '';
      }
    };
  }
}

async function pintarIconosCaja(otras) {
  if (!$('#icono-opciones')) return;
  try {
    pintarIconos(await api('/api/iconos?n=' + (otras ? 12 : 8)));
  } catch (e) {
    $('#icono-error').textContent = e.message;
  }
}

if ($('#icono-otros')) {
  $('#icono-otros').onclick = async () => {
    $('#icono-estado').textContent = '';
    await pintarIconosCaja(true);
  };
}

// ---------------------------------------------------------------------------
// Actualizar desde la web. Lo unico que hace esta parte es mirar y pulsar: el
// trabajo corre en el servidor, en un proceso que sobrevive al reinicio.

let actEstado = null;
let actRelojId = null;

const ACT_ICONOS = {
  inicio: '•', copia: '🗃', traer: '↓', aplicar: '⤓', revisar: '🔍',
  reiniciar: '↻', comprobar: '✓', deshacer: '↺', fin: '●', sucio: '!'
};

function fechaCorta(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function pintarProgresoAct(pr) {
  const caja = $('#act-progreso');
  if (!pr || !pr.pasos.length) { caja.hidden = true; caja.innerHTML = ''; return; }
  caja.hidden = false;
  caja.innerHTML = pr.pasos.map((p, i) => {
    // Los pasos "curso" que ya tienen otro detras estan hechos; el ultimo es
    // el que esta ocurriendo ahora mismo.
    const esUltimo = i === pr.pasos.length - 1;
    const clase = p.estado === 'curso' ? (esUltimo && !pr.terminado ? 'curso' : 'hecho') : p.estado;
    const ic = p.estado === 'listo' ? '✓'
      : (p.estado === 'error' || p.estado === 'revertido') ? '✕'
      : p.estado === 'aviso' ? '⚠'
      : (clase === 'hecho' ? '✓' : (ACT_ICONOS[p.paso] || '•'));
    return `<div class="p ${clase}"><span class="ic">${ic}</span>`
      + `<span>${escapeHtml(p.mensaje)}</span></div>`;
  }).join('');
}

function pintarActualizacion(e) {
  if (!e) return;
  actEstado = e;

  $('#act-version').textContent = e.version
    ? `${e.version}${e.fecha ? ' · ' + fechaCorta(e.fecha) : ''}`
    : 'desconocida';
  $('#act-titulo').textContent = e.titulo || '';

  const corriendo = e.enCurso || (e.progreso && !e.progreso.terminado);

  // Lista de cambios que entrarian al instalar.
  const nov = $('#act-novedades');
  if (e.hayNuevos && !corriendo) {
    nov.hidden = false;
    nov.innerHTML = e.nuevos.map((c) =>
      `<div class="cambio"><code>${escapeHtml(c.sha)}</code>${escapeHtml(c.titulo)}</div>`).join('');
  } else {
    nov.hidden = true;
    nov.innerHTML = '';
  }

  pintarProgresoAct(e.progreso);

  const nota = $('#act-nota');
  const err = $('#act-error');
  err.textContent = '';

  if (corriendo) {
    nota.textContent = 'Instalando. Puedes cerrar esta ventana: el trabajo no se para.';
  } else if (e.progreso && e.progreso.estado === 'error') {
    nota.textContent = 'No se instalo nada. Tu version sigue intacta.';
  } else if (e.progreso && e.progreso.estado === 'revertido') {
    nota.textContent = 'Se volvio sola a la version anterior.';
  } else if (!e.limpio) {
    nota.innerHTML = `<span class="act-hay">Hay ${e.sucio} archivo(s) editados en el servidor.</span> `
      + 'Actualizar los machacaria, asi que el boton esta desactivado.';
  } else if (e.hayNuevos) {
    const n = e.nuevos.length;
    nota.innerHTML = `<span class="act-hay">${n} cambio${n === 1 ? '' : 's'} nuevo${n === 1 ? '' : 's'} esperando.</span>`
      + (e.trabajando.length
        ? ` Ojo: ${escapeHtml(e.trabajando.join(', '))} esta${e.trabajando.length === 1 ? '' : 'n'} trabajando y el reinicio les cortaria el turno.`
        : '');
  } else {
    nota.innerHTML = `<span class="act-dia">Estas al dia.</span>`
      + (e.comprobado ? ` Mirado el ${fechaCorta(e.comprobado)}.` : '');
  }

  $('#act-instalar').hidden = !(e.hayNuevos && e.limpio) || corriendo;
  $('#act-buscar').disabled = corriendo;
  $('#act-revertir').hidden = !e.anterior || corriendo;
  if (e.anterior && e.tituloAnterior) {
    $('#act-revertir').title = 'Volver a ' + e.tituloAnterior;
  }

  // Mientras instala, refrescamos para ver avanzar los pasos. Al terminar
  // dejamos de molestar al servidor.
  if (corriendo && !actRelojId) {
    actRelojId = setInterval(refrescarActualizacion, 2000);
  } else if (!corriendo && actRelojId) {
    clearInterval(actRelojId); actRelojId = null;
    // Si acabo de instalarse algo, la pagina que tienes cargada es la vieja.
    if (e.progreso && e.progreso.estado === 'listo' && e.progreso.pasos.length > 1) {
      $('#aviso-version').hidden = false;
    }
  }
}

async function refrescarActualizacion() {
  try { pintarActualizacion(await api('/api/actualizacion')); }
  catch { /* si el servicio esta reiniciandose, el siguiente intento lo coge */ }
}

if ($('#act-buscar')) {
  $('#act-buscar').onclick = async () => {
    const b = $('#act-buscar');
    b.disabled = true; b.textContent = 'Preguntando a GitHub…';
    $('#act-error').textContent = '';
    try {
      pintarActualizacion(await api('/api/actualizacion/buscar', { method: 'POST', body: '{}' }));
    } catch (e) {
      $('#act-error').textContent = e.message;
    }
    b.disabled = false; b.textContent = 'Buscar actualizacion';
  };

  $('#act-instalar').onclick = async () => {
    const b = $('#act-instalar');
    const ocupados = (actEstado && actEstado.trabajando) || [];
    if (ocupados.length && !confirm(
      `${ocupados.join(', ')} esta${ocupados.length === 1 ? '' : 'n'} trabajando ahora mismo.\n\n`
      + 'Al reiniciar se les corta el turno a medias y habra que volver a pedirlo.\n\n'
      + '¿Instalar de todos modos?')) return;

    b.disabled = true; b.textContent = 'Lanzando…';
    $('#act-error').textContent = '';
    try {
      await api('/api/actualizacion/aplicar', {
        method: 'POST', body: JSON.stringify({ aunqueTrabajen: ocupados.length > 0 })
      });
      await refrescarActualizacion();
    } catch (e) {
      $('#act-error').textContent = e.message;
      b.disabled = false; b.textContent = 'Instalar';
    }
  };

  $('#act-revertir').onclick = async () => {
    const a = actEstado && actEstado.tituloAnterior;
    if (!confirm(`Volver a la version anterior${a ? ':\n\n' + a : ''}\n\n`
      + 'Tus conversaciones y especialistas no se tocan.\n\n¿Seguir?')) return;
    const b = $('#act-revertir');
    b.disabled = true; b.textContent = 'Volviendo…';
    $('#act-error').textContent = '';
    try {
      await api('/api/actualizacion/revertir', { method: 'POST', body: '{}' });
      await refrescarActualizacion();
    } catch (e) {
      $('#act-error').textContent = e.message;
      b.disabled = false; b.textContent = 'Volver atras';
    }
  };
}

$('#btn-proveedor').onclick = async () => {
  $('#prov-paso-url').hidden = true;
  $('#prov-acciones').hidden = false;
  $('#prov-error').textContent = '';
  $('#prov-codigo').value = '';
  $('#proveedor-dialog').showModal();
  await pintarProveedor();
  pintarTemas();
  await pintarIconosCaja();
  await refrescarActualizacion();
  await pintarGasto();
  await pintarClaveLilit();
  await pintarExternos();
  await pintarCodex();
};
$('#prov-cerrar').onclick = () => $('#proveedor-dialog').close();

$('#prov-login').onclick = async () => {
  if (!pisoActual) { alert('Elige un proyecto primero: la cuenta es de cada piso.'); return; }
  $('#prov-login').disabled = true;
  $('#prov-login').textContent = 'Pidiendo enlace…';
  try {
    const out = await api('/api/providers/claude/login', { method: 'POST', body: JSON.stringify({ projectId: pisoActual }) });
    $('#prov-url').href = out.url;
    $('#prov-url').textContent = out.url;
    $('#prov-paso-url').hidden = false;
    $('#prov-acciones').hidden = true;
    $('#prov-codigo').focus();
  } catch (e) {
    $('#proveedor-estado').innerHTML += `<div class="fila mal">${escapeHtml(e.message)}</div>`;
  }
  $('#prov-login').disabled = false;
  $('#prov-login').textContent = 'Iniciar sesion';
};

$('#prov-confirmar').onclick = async () => {
  const codigo = $('#prov-codigo').value.trim();
  if (!codigo) return;
  $('#prov-error').textContent = '';
  $('#prov-confirmar').disabled = true;
  $('#prov-confirmar').textContent = 'Comprobando…';
  try {
    const out = await api('/api/providers/claude/code', { method: 'POST', body: JSON.stringify({ codigo, projectId: pisoActual }) });
    $('#prov-paso-url').hidden = true;
    $('#prov-acciones').hidden = false;
    await pintarProveedor();
    alert(`Sesion iniciada como ${out.cuenta || 'tu cuenta'}.`);
  } catch (e) {
    $('#prov-error').textContent = e.message;
  }
  $('#prov-confirmar').disabled = false;
  $('#prov-confirmar').textContent = 'Confirmar codigo';
};

$('#prov-cancelar').onclick = async () => {
  await api('/api/providers/claude/cancel', { method: 'POST' }).catch(() => {});
  $('#prov-paso-url').hidden = true;
  $('#prov-acciones').hidden = false;
};

$('#prov-logout').onclick = async () => {
  if (!confirm('Se cerrara la sesion y los especialistas dejaran de poder trabajar hasta que inicies otra. Continuar?')) return;
  await api('/api/providers/claude/logout', { method: 'POST', body: JSON.stringify({ projectId: pisoActual }) }).catch((e) => alert(e.message));
  await pintarProveedor();
};

// Aviso permanente en la barra lateral si la sesion no sirve.
async function vigilarVersion() {
  try {
    const h = await (await fetch('/api/health', { cache: 'no-store' })).json();
    if (window.V4_VERSION && h.ui && String(h.ui) !== String(window.V4_VERSION)) {
      $('#aviso-version').hidden = false;
    }
  } catch { /* se reintenta */ }
}
if ($('#recargar-ya')) $('#recargar-ya').onclick = async () => {
  // Una recarga normal puede seguir sirviendo lo cacheado: se limpia antes.
  try {
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
    if (navigator.serviceWorker) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch { /* da igual: recargamos igualmente */ }
  location.reload(true);
};

async function vigilarProveedor() {
  if (!pisoActual) return;
  try {
    const { proveedores } = await api(`/api/providers?projectId=${encodeURIComponent(pisoActual)}`);
    const p = proveedores[0];
    LIMITES = { datos: p.limites || [], recibido: Date.now() };
    pintarUsoMini();
    const malo = !(p.conectado && p.credenciales && p.credenciales.vigente);
    $('#btn-proveedor').classList.toggle('aviso', malo);
    etiquetaProveedores(proveedores, malo);
  } catch { /* se reintenta */ }
}

// Renombrar la instalacion desde la propia barra: con varios servidores,
// saber en cual estas no deberia exigir editar un archivo por SSH.
// ------------------------------------------------------------- fondo matrix

/**
 * Animacion de fondo detras de la conversacion. Cada tema trae la suya (lluvia
 * de caracteres, brasas, estrellas...: ver temas.js y fondos.js); aqui solo se
 * monta el lienzo y se mantiene el nombre MATRIZ que usa el resto de la app.
 */
const MATRIZ = (() => {
  let fondo = null;
  return {
    iniciar() {
      fondo = FONDOS.montar({ lienzo: document.getElementById('matrix'), casilla: document.getElementById('matrix-on') });
    },
    remedir() { if (fondo) fondo.remedir(); }
  };
})();

// ------------------------------------------------- exportar e importar

$('#exportar').onclick = async () => {
  try {
    const datos = await api('/api/export');
    const blob = new Blob([JSON.stringify(datos, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const sello = new Date().toISOString().slice(0, 10);
    a.download = `equipo-${(datos.instalacion || 'v4').replace(/[^\w.-]+/g, '-')}-${sello}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } catch (e) { alert(`No se pudo exportar: ${e.message}`); }
};

$('#importar').onclick = () => $('#importar-archivo').click();

$('#importar-archivo').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;

  let datos;
  try { datos = JSON.parse(await file.text()); }
  catch { return alert('Ese archivo no es un JSON valido.'); }

  try {
    // Primero un ensayo: nada se toca hasta que tu lo confirmes.
    const previa = await api('/api/import', { method: 'POST', body: JSON.stringify({ ...datos, dryRun: true }) });

    const lineas = [];
    lineas.push(`Nuevos: ${previa.nuevos.length}${previa.nuevos.length ? ` (${previa.nuevos.slice(0, 6).join(', ')}${previa.nuevos.length > 6 ? '…' : ''})` : ''}`);
    lineas.push(`Ya existen: ${previa.existentes.length}`);
    if (previa.invalidos.length) lineas.push(`Descartados por incompletos: ${previa.invalidos.join(', ')}`);

    const rutaOrigen = previa.proyecto_origen && previa.proyecto_origen.ruta;
    const rutaActual = previa.proyecto_actual && previa.proyecto_actual.ruta;
    if (rutaOrigen && rutaActual && rutaOrigen !== rutaActual) {
      lineas.push('');
      lineas.push('AVISO: el equipo venia de un proyecto en');
      lineas.push(`  ${rutaOrigen}`);
      lineas.push('y aqui el proyecto esta en');
      lineas.push(`  ${rutaActual}`);
      lineas.push('Sus instrucciones apuntaran a rutas que no existen hasta que las revises.');
    }

    let modo = 'saltar';
    if (previa.existentes.length) {
      modo = confirm(`${lineas.join('\n')}\n\n¿Actualizar tambien los ${previa.existentes.length} que ya existen?\n\nAceptar = actualizarlos · Cancelar = dejarlos como estan`)
        ? 'actualizar' : 'saltar';
    } else if (!confirm(`${lineas.join('\n')}\n\n¿Importar?`)) {
      return;
    }

    const out = await api('/api/import', { method: 'POST', body: JSON.stringify({ ...datos, modo, dryRun: false }) });
    await refreshAll();
    alert(`Importado.\n\nCreados: ${out.creados.length}\nActualizados: ${out.actualizados.length}\nSin tocar: ${out.saltados.length}` +
      (out.invalidos.length ? `\nDescartados: ${out.invalidos.length}` : ''));
  } catch (err) {
    alert(`No se pudo importar: ${err.message}`);
  }
};

$('#app-nombre').onclick = () => {
  const campo = $('#app-nombre-edit');
  campo.value = NOMBRE_APP;
  campo.hidden = false;
  $('#app-nombre').hidden = true;
  campo.focus();
  campo.select();
};

async function guardarNombreApp() {
  const campo = $('#app-nombre-edit');
  const nombre = campo.value.trim();
  campo.hidden = true;
  $('#app-nombre').hidden = false;
  if (!nombre || nombre === NOMBRE_APP) return;
  try {
    const out = await api('/api/app', { method: 'PATCH', body: JSON.stringify({ nombre }) });
    NOMBRE_APP = out.nombre;
    $('#app-nombre').textContent = NOMBRE_APP;
    document.title = NOMBRE_APP;
  } catch (e) {
    alert(`No se pudo renombrar: ${e.message}`);
  }
}

$('#app-nombre-edit').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); guardarNombreApp(); }
  if (e.key === 'Escape') { $('#app-nombre-edit').hidden = true; $('#app-nombre').hidden = false; }
});
$('#app-nombre-edit').addEventListener('blur', guardarNombreApp);

$('#new-agent').onclick = () => openDialog(null);

if ($('#ask-team')) $('#ask-team').onclick = () => {
  $('#broadcast-error').textContent = '';
  $('#broadcast-form').elements.text.value = '';
  $('#broadcast-dialog').showModal();
};
if ($('#broadcast-cancel')) $('#broadcast-cancel').onclick = () => $('#broadcast-dialog').close();

if ($('#broadcast-form')) $('#broadcast-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = e.target.elements.text.value.trim();
  if (!text) return;
  try {
    const out = await api('/api/broadcast', { method: 'POST', body: JSON.stringify({ text, projectId: pisoActual }) });
    $('#broadcast-dialog').close();
    await refreshAll();
    alert(`Preguntado a ${out.total} especialistas. Cada uno respondera en su conversacion.`);
  } catch (err) {
    $('#broadcast-error').textContent = err.message;
  }
});
// --------------------------------------------------------------- pisos

/**
 * Pinta el selector de proyecto. Solo reconstruye las opciones si la
 * lista cambio (comparando ids): reconstruirlo en cada sondeo de 2,5s
 * perderia el foco si alguien tiene el desplegable abierto.
 */
let pisosIdsPintados = '';
function pintarSelectorPisos(proyectos, activo) {
  PISOS = proyectos;
  const sel = $('#piso-select');
  if (!sel) return;
  const firma = proyectos.map((p) => p.id).join(',');
  if (firma !== pisosIdsPintados) {
    pisosIdsPintados = firma;
    sel.innerHTML = proyectos.length
      ? proyectos.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('')
      : '<option value="">(crea el primer proyecto)</option>';
  }
  if (activo && sel.value !== activo.id) sel.value = activo.id;
  if (activo && pisoActual !== activo.id) {
    // El servidor eligio el proyecto (primer arranque, sin seleccion
    // guardada aun): se adopta y se recuerda para la proxima vez.
    pisoActual = activo.id;
    localStorage.setItem(PISO_KEY, pisoActual);
  }
}

if ($('#piso-select')) $('#piso-select').addEventListener('change', (e) => {
  pisoActual = e.target.value || null;
  if (pisoActual) localStorage.setItem(PISO_KEY, pisoActual); else localStorage.removeItem(PISO_KEY);
  selected = null;          // el especialista abierto puede ser de otro piso
  pintarVacioChat();
  refreshAll();
  refrescarUso();           // el widget de uso es de la cuenta de este piso
});

/** Una fila "ruta/servicio + quitar", para los botones "+" del formulario. */
function filaPiso(contenedorId, placeholder) {
  const cont = $(`#${contenedorId}`);
  const fila = document.createElement('div');
  fila.className = 'fila';
  fila.innerHTML = `<input placeholder="${placeholder}"><button type="button" title="Quitar">×</button>`;
  fila.querySelector('button').onclick = () => fila.remove();
  cont.appendChild(fila);
  fila.querySelector('input').focus();
}

if ($('#piso-ruta-add')) $('#piso-ruta-add').onclick = () => filaPiso('piso-rutas', '/opt/otra-ruta-del-proyecto');
if ($('#piso-servicio-add')) $('#piso-servicio-add').onclick = () => filaPiso('piso-servicios', 'mi-servicio.service');

if ($('#piso-nuevo')) $('#piso-nuevo').onclick = () => {
  $('#piso-error').textContent = '';
  $('#piso-form').reset();
  $('#piso-rutas').innerHTML = '';
  $('#piso-servicios').innerHTML = '';
  $('#piso-dialog').showModal();
};
if ($('#piso-cancel')) $('#piso-cancel').onclick = () => $('#piso-dialog').close();

if ($('#piso-form')) $('#piso-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const c = e.target.elements;
  const rutasSecundarias = [...document.querySelectorAll('#piso-rutas input')]
    .map((i) => i.value.trim()).filter(Boolean);
  const servicios = [...document.querySelectorAll('#piso-servicios input')]
    .map((i) => i.value.trim()).filter(Boolean);
  const payload = {
    name: c.name.value.trim(),
    rutaPrincipal: c.rutaPrincipal.value.trim(),
    proveedor: c.proveedor.value,
    rutasSecundarias, servicios
  };
  const guardar = e.target.querySelector('button[value=ok]');
  guardar.disabled = true;
  try {
    const nuevo = await api('/api/projects', { method: 'POST', body: JSON.stringify(payload) });
    $('#piso-dialog').close();
    pisoActual = nuevo.id;
    localStorage.setItem(PISO_KEY, pisoActual);
    pisosIdsPintados = '';   // fuerza a repintar el selector con el nuevo
    await refreshAll();
    alert(`Proyecto "${nuevo.name}" creado. Su arquitecto es ${nuevo.arquitecto.name}: dile que descubra el proyecto cuando quieras empezar.`);
  } catch (err) {
    $('#piso-error').textContent = err.message;
  } finally {
    guardar.disabled = false;
  }
});

// ------------------------------------------------- editar el proyecto activo

/** Una fila de ruta ya existente, con su estado y sus acciones. */
function filaRutaExistente(proj, r) {
  const el = document.createElement('div');
  el.className = 'pe-fila';
  const esPrincipal = !!r.principal;
  el.innerHTML = `<span class="ruta" title="${escapeHtml(r.ruta)}">${escapeHtml(r.ruta)}${esPrincipal ? ' (principal)' : ''}</span>`
    + `<span class="estado ${r.concedida ? 'si' : 'no'}">${r.concedida ? 'acceso concedido' : 'solo declarada'}</span>`;
  if (!r.concedida) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = 'Dar acceso';
    b.title = 'Concede acceso REAL de sistema a esta ruta, via el ayudante de root';
    b.onclick = async () => {
      b.disabled = true; b.textContent = 'Concediendo…';
      try {
        const out = await api(`/api/projects/${proj.id}/paths/${r.id}/conceder`, { method: 'POST' });
        if (out.ok) { await abrirEditorPiso(proj.id); }
        else { $('#pe-error').textContent = out.error || 'no se pudo conceder'; b.disabled = false; b.textContent = 'Dar acceso'; }
      } catch (e) { $('#pe-error').textContent = e.message; b.disabled = false; b.textContent = 'Dar acceso'; }
    };
    el.appendChild(b);
  }
  if (!esPrincipal) {
    const hp = document.createElement('button');
    hp.type = 'button'; hp.textContent = 'Hacer principal';
    hp.title = 'Que esta sea la carpeta principal: donde trabajan los especialistas, la que abre el editor y donde viven los contratos';
    hp.onclick = async () => {
      if (!confirm(`¿Hacer principal «${r.ruta}»?\n\n`
        + '· Los especialistas trabajarán en esa carpeta y el editor abrirá esa.\n'
        + '· Los contratos legibles se escriben allí (los datos de los contratos no cambian).\n'
        + '· El historial y las versiones de la carpeta anterior se quedan en ella: en la nueva, «Activar historial» si quieres.\n'
        + '· La ruta anterior queda como una más: la puedes quitar después.')) return;
      hp.disabled = true;
      try { await api(`/api/projects/${proj.id}/paths/${r.id}/principal`, { method: 'POST' }); await abrirEditorPiso(proj.id); }
      catch (e) { $('#pe-error').textContent = e.message; hp.disabled = false; }
    };
    el.appendChild(hp);
    const q = document.createElement('button');
    q.type = 'button'; q.className = 'quitar'; q.textContent = 'Quitar'; q.title = 'Quita la ruta de la declaracion (no retira un acceso ya concedido)';
    q.onclick = async () => {
      try { await api(`/api/projects/${proj.id}/paths/${r.id}`, { method: 'DELETE' }); await abrirEditorPiso(proj.id); }
      catch (e) { $('#pe-error').textContent = e.message; }
    };
    el.appendChild(q);
  }
  return el;
}

function filaServicioExistente(proj, s) {
  const el = document.createElement('div');
  el.className = 'pe-fila';
  el.innerHTML = `<span class="ruta">${escapeHtml(s.servicio)}</span>`;
  const q = document.createElement('button');
  q.type = 'button'; q.className = 'quitar'; q.textContent = 'Quitar';
  q.onclick = async () => {
    try { await api(`/api/projects/${proj.id}/services/${s.id}`, { method: 'DELETE' }); await abrirEditorPiso(proj.id); }
    catch (e) { $('#pe-error').textContent = e.message; }
  };
  el.appendChild(q);
  return el;
}

async function abrirEditorPiso(projectId) {
  $('#pe-error').textContent = '';
  const proj = await api(`/api/projects/${projectId}`);
  $('#pe-nombre').textContent = proj.name;
  $('#pe-principal').textContent = proj.ruta_principal;
  $('#piso-editar-form').elements.proveedor.value = proj.proveedor;
  $('#piso-editar-form').elements.maxTurnos.value = proj.max_turnos || '';
  $('#piso-editar-form').elements.maxTurnos.placeholder = '10 por proyecto';
  $('#piso-editar-form').elements.topeGasto.value = proj.tope_gasto || '';
  const cajaR = $('#pe-rutas'); cajaR.innerHTML = '';
  for (const r of proj.paths) cajaR.appendChild(filaRutaExistente(proj, r));
  const cajaS = $('#pe-servicios'); cajaS.innerHTML = '';
  for (const s of proj.services) cajaS.appendChild(filaServicioExistente(proj, s));
  $('#piso-editar-dialog').dataset.projectId = projectId;
  $('#piso-editar-dialog').showModal();
}

if ($('#piso-editar')) $('#piso-editar').onclick = () => {
  if (!pisoActual) { alert('Crea primero un proyecto.'); return; }
  abrirEditorPiso(pisoActual);
};
if ($('#pe-cancel')) $('#pe-cancel').onclick = () => $('#piso-editar-dialog').close();

if ($('#pe-ruta-add')) $('#pe-ruta-add').onclick = async () => {
  const campo = $('#pe-ruta-nueva');
  const ruta = campo.value.trim();
  if (!ruta) return;
  const pid = $('#piso-editar-dialog').dataset.projectId;
  try { await api(`/api/projects/${pid}/paths`, { method: 'POST', body: JSON.stringify({ ruta }) }); campo.value = ''; await abrirEditorPiso(pid); }
  catch (e) { $('#pe-error').textContent = e.message; }
};
if ($('#pe-servicio-add')) $('#pe-servicio-add').onclick = async () => {
  const campo = $('#pe-servicio-nueva');
  const servicio = campo.value.trim();
  if (!servicio) return;
  const pid = $('#piso-editar-dialog').dataset.projectId;
  try { await api(`/api/projects/${pid}/services`, { method: 'POST', body: JSON.stringify({ servicio }) }); campo.value = ''; await abrirEditorPiso(pid); }
  catch (e) { $('#pe-error').textContent = e.message; }
};

if ($('#piso-editar-form')) $('#piso-editar-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pid = $('#piso-editar-dialog').dataset.projectId;
  const c = e.target.elements;
  const payload = {
    proveedor: c.proveedor.value,
    maxTurnos: c.maxTurnos.value ? Number(c.maxTurnos.value) : null,
    topeGasto: c.topeGasto.value ? Number(c.topeGasto.value) : null
  };
  try {
    await api(`/api/projects/${pid}`, { method: 'PATCH', body: JSON.stringify(payload) });
    $('#piso-editar-dialog').close();
    await refreshAll();
  } catch (err) {
    $('#pe-error').textContent = err.message;
  }
});

$('#edit-agent').onclick = () => openDialog(agents.find((a) => a.id === selected));
$('#dialog-cancel').onclick = () => $('#agent-dialog').close();

$('#eliminar').onclick = async () => {
  if (!editing) return;
  const purgar = $('#eliminar-purgar').checked;
  const aviso = purgar
    ? `Se eliminara "${editing.name}" Y SU CONVERSACION ENTERA, sin vuelta atras.\n\n¿Seguro?`
    : `Se eliminara "${editing.name}" de la lista.\n\nSu conversacion se conserva en la base por si hiciera falta.\n\n¿Seguro?`;
  if (!confirm(aviso)) return;

  const b = $('#eliminar');
  b.disabled = true;
  const previo = b.textContent;
  b.textContent = 'Eliminando…';
  try {
    // Si estaba trabajando, primero se le para: borrarlo a media faena
    // dejaria un proceso suelto gastando cuota.
    await api(`/api/agents/${editing.id}/stop`, { method: 'POST' }).catch(() => {});
    await api(`/api/agents/${editing.id}${purgar ? '?purgar=1' : ''}`, { method: 'DELETE' });

    if (selected === editing.id) {
      selected = null;
      pintarVacioChat();
      $('#chat-name').textContent = 'Selecciona un especialista';
      $('#chat-area').textContent = '';
      $('#chat-face').innerHTML = '';
      ['send-form', 'edit-agent', 'reset-session', 'compactar', 'parar', 'notas',
        'ver-compositor', 'tira-cli']
        .forEach((id) => { const el = $(`#${id}`); if (el) el.hidden = true; });
    }
    editing = null;
    $('#agent-dialog').close();
    await refreshAll();
  } catch (e) {
    $('#dialog-error').textContent = `No se pudo eliminar: ${e.message}`;
  }
  b.disabled = false;
  b.textContent = previo;
};

$('#parar').onclick = async () => {
  if (!selected) return;
  const b = $('#parar');
  b.disabled = true;
  try {
    const out = await api(`/api/agents/${selected}/stop`, { method: 'POST' });
    const partes = [];
    if (out.en_curso) partes.push(`${out.en_curso} turno en marcha`);
    if (out.en_cola) partes.push(`${out.en_cola} en cola`);
    if (!partes.length) partes.push('no habia nada que parar');
    $('#chat-area').textContent = `detenido: ${partes.join(' y ')}`;
    await refreshAll();
    await renderMessages(true);
  } catch (e) { alert(`No se pudo parar: ${e.message}`); }
  b.disabled = false;
};

$('#compactar').onclick = async () => {
  if (!selected) return;
  const b = $('#compactar');
  // Es un boton de icono: cambiarle el texto borraba el dibujo para siempre.
  // El aviso de que compacta lo da ahora la capa sobre el chat.
  b.disabled = true;
  try {
    await api(`/api/agents/${selected}/compact`, { method: 'POST' });
    await refreshAll();
    await renderMessages(true);
  } catch (e) {
    alert(`No se pudo compactar: ${e.message}`);
  }
  b.disabled = false;
};

$('#reset-session').onclick = async () => {
  if (!selected) return;
  if (!confirm('¿Empezar una conversación nueva? El especialista olvida el contexto y el chat se limpia. Lo anterior no se borra: se puede volver a ver con «cargar mensajes anteriores».')) return;
  await api(`/api/agents/${selected}/reset`, { method: 'POST' });
  // Como un clear: se repinta desde la marca de reinicio.
  ultimoMsgId = 0;
  respDe = null;
  await renderMessages(true);
  pintarRespuestas();
};

const NOMBRE_PROVEEDOR = 'Claudio';   // como se llama de cara al usuario

/**
 * Texto del boton de la barra lateral.
 *
 * Con un solo proveedor bastaba su nombre. Con dos, llamarlo "Claudio"
 * escondia que ahi dentro tambien se conecta ChatGPT: habia que saberlo de
 * antemano para encontrarlo. Ahora resume quien esta conectado.
 */
function etiquetaProveedores(lista, claudeMal) {
  // El boton se llama «Ajustes» (peticion del usuario, 2026-12-11). Si alguna
  // sesion falla se marca con ⚠ y el detalle va en el title.
  const el = $('#proveedor-etiqueta');
  if (!el) return;
  const codex = (lista || []).find((x) => x.proveedor === 'codex');
  const codexMal = !!(codex && codex.instalado && !codex.conectado);
  el.textContent = claudeMal || codexMal ? 'Ajustes ⚠' : 'Ajustes';
  const b = $('#btn-proveedor');
  if (b) b.title = claudeMal || codexMal
    ? `Ajustes · ${[claudeMal && `${NOMBRE_PROVEEDOR} sin sesión`, codexMal && 'ChatGPT sin sesión'].filter(Boolean).join(' · ')}`
    : 'Ajustes: proveedor de modelo, sesión, tema, icono y versión';
}
const COLORES = ['#5b9dff','#2bd4a0','#b98cff','#ffb020','#ff6b6b','#ff8fc7','#4fd1e8','#9ad14b','#c0893f','#8b93a7'];

function expresionDe(estado) {
  return estado === 'working' ? 'piensa' : 'normal';
}

/** Un unico punto para dibujar a un especialista, mire donde se mire. */
function avatar(a, tam, estado) {
  if (!a) return '';
  return robotSvg(a.avatar_seed || a.id, estado || expresionDe(a.status), tam, a.avatar_color || null);
}

function caraDe(id, nombre) {
  const a = agents.find((x) => x.id === id) || agents.find((x) => x.name === nombre);
  return a ? avatar(a, 22, 'normal') : robotSvg(id || nombre || '?', 'normal', 22);
}

let semillaActual = null;
let colorActual = null;

function pintarPreview() {
  $('#face-preview').innerHTML = robotSvg(semillaActual, 'normal', 74, colorActual);
  const d = listaDioses().find((x) => x.clave === String(semillaActual).toLowerCase());
  $('#avatar-nombre').textContent = d ? d.nombre : 'Propio';
  document.querySelectorAll('#galeria-avatares button').forEach((b) => {
    b.classList.toggle('sel', b.dataset.clave === semillaActual);
  });
  document.querySelectorAll('#colores button[data-color]').forEach((b) => {
    b.classList.toggle('sel', b.dataset.color === colorActual);
  });
  if ($('#color-libre')) $('#color-libre').value = colorActual || '#5b9dff';
}

function montarSelector() {
  const g = $('#galeria-avatares');
  if (g && !g.children.length) {
    g.innerHTML = listaDioses().map((d) =>
      `<button type="button" data-clave="${d.clave}" title="${d.nombre}">${robotSvg(d.clave, 'normal', 38)}</button>`).join('');
    g.querySelectorAll('button').forEach((b) => {
      b.onclick = () => { semillaActual = b.dataset.clave; pintarPreview(); };
    });
  }
  const c = $('#colores');
  if (c && !c.children.length) {
    c.innerHTML = COLORES.map((col) =>
      `<button type="button" data-color="${col}" style="background:${col}" title="${col}"></button>`).join('') +
      `<input type="color" id="color-libre" title="Color a medida">` +
      `<button type="button" class="quitar" id="color-quitar">por defecto</button>`;
    c.querySelectorAll('button[data-color]').forEach((b) => {
      b.onclick = () => { colorActual = b.dataset.color; pintarPreview(); };
    });
    $('#color-libre').oninput = (e) => { colorActual = e.target.value; pintarPreview(); };
    $('#color-quitar').onclick = () => { colorActual = null; pintarPreview(); };
  }
}

const OTRO = '__otro__';

/**
 * Rellena el selector de modelo. Antes era un campo con lista, y una lista
 * filtra por lo ya escrito: con "sonnet" dentro, el desplegable solo ofrecia
 * "sonnet" y no habia forma de cambiarlo sin vaciar el campo a mano.
 */
/**
 * Proveedor del especialista. Los modelos dependen de el, asi que al
 * cambiarlo se vuelven a montar: ofrecer modelos de Claude a un especialista
 * que corre sobre Codex solo lleva a un turno fallido.
 */
function montarProveedores(actual) {
  const sel = $('#sel-proveedor');
  if (!sel) return;
  const lista = PROVEEDORES.length ? PROVEEDORES : [{ nombre: 'claude', etiqueta: 'Claude', instalado: true, reanuda: true }];
  sel.innerHTML = lista.map((p) =>
    `<option value="${escapeHtml(p.nombre)}"${p.instalado ? '' : ' disabled'}>`
    + `${escapeHtml(p.etiqueta)}${p.instalado ? '' : ' — no instalado'}</option>`).join('');
  sel.value = actual || (lista.find((p) => p.instalado) || lista[0]).nombre;
  notaProveedor();
  sel.onchange = () => { notaProveedor(); montarModelos(''); };
}

function notaProveedor() {
  const sel = $('#sel-proveedor');
  const nota = $('#prov-nota');
  if (!sel || !nota) return;
  const p = PROVEEDORES.find((x) => x.nombre === sel.value);
  const avisos = [];
  if (p && !p.instalado) avisos.push('no esta instalado en este servidor');
  if (p && !p.reanuda) avisos.push('no conserva la conversacion entre turnos');
  nota.textContent = avisos.join(' · ');
  nota.style.color = avisos.length ? '#e8b84b' : '';
}

function montarModelos(actual) {
  const sel = $('#sel-modelo');
  if (!sel) return;
  // Los modelos son los del proveedor elegido, no una lista fija.
  const nomProv = ($('#sel-proveedor') && $('#sel-proveedor').value) || 'claude';
  const prov = PROVEEDORES.find((p) => p.nombre === nomProv);
  const sugeridos = (prov && prov.modelos)
    || (OPCIONES && OPCIONES.modelos) || ['haiku', 'sonnet', 'opus', 'opusplan', 'fable'];
  // El "por defecto" es el del proveedor elegido. Antes decia siempre
  // "sonnet", el de Claude, incluso con Codex seleccionado.
  const porDefecto = prov
    ? (prov.modeloPorDefecto || 'el que elija el CLI')
    : ((OPCIONES && OPCIONES.modeloPorDefecto) || 'sonnet');

  const opciones = [`<option value="">por defecto (${escapeHtml(porDefecto)})</option>`]
    .concat(sugeridos.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`));

  // Un modelo guardado que no este en la lista tambien debe poder verse.
  if (actual && !sugeridos.includes(actual)) {
    opciones.push(`<option value="${escapeHtml(actual)}">${escapeHtml(actual)}</option>`);
  }
  opciones.push(`<option value="${OTRO}">otro…</option>`);
  sel.innerHTML = opciones.join('');
  sel.value = actual || '';

  const otro = $('#modelo-otro');
  sel.onchange = () => {
    const libre = sel.value === OTRO;
    otro.hidden = !libre;
    if (libre) { otro.value = ''; otro.focus(); }
  };
  otro.hidden = true;
}

function openDialog(agent) {
  editing = agent || null;
  montarSelector();
  const dioses = listaDioses();
  semillaActual = agent ? (agent.avatar_seed || agent.id)
                        : dioses[Math.floor(Math.random() * dioses.length)].clave;
  colorActual = agent ? (agent.avatar_color || null) : null;
  pintarPreview();
  const c = $('#agent-form').elements;
  $('#dialog-title').textContent = agent ? `Editar ${agent.name}` : 'Nuevo especialista';
  c.name.value = agent ? agent.name : '';
  c.area.value = agent ? (agent.area || '') : '';
  c.instructions.value = agent ? agent.instructions : PLANTILLA;
  if ($('#agent-form').elements.recepcion) {
    $('#agent-form').elements.recepcion.checked = !!(agent && agent.recepcion);
  }
  montarProveedores(agent ? (agent.proveedor || '') : '');
  montarModelos(agent ? (agent.model || '') : '');
  c.effort.value = agent ? (agent.effort || '') : '';
  $('#dialog-error').textContent = '';
  // Solo se puede eliminar lo que ya existe.
  $('#eliminar').hidden = !agent;
  $('#purgar-caja').hidden = !agent;
  $('#eliminar-purgar').checked = false;
  $('#agent-dialog').showModal();
}

$('#agent-form').addEventListener('submit', async (e) => {
  // Primero cortar el envio: el dialogo es method="dialog" y, si algo falla
  // mas abajo, se cerraria solo y el cambio se perderia en silencio.
  e.preventDefault();

  // Siempre por f.elements: f.name no es el campo "name", es el nombre del
  // formulario, y leer .value sobre el rompe el guardado entero.
  const c = e.target.elements;
  const payload = {
    name: c.name.value.trim(),
    area: c.area.value.trim(),
    instructions: c.instructions.value.trim(),
    model: (c.model.value === OTRO ? c.modelOtro.value.trim() : c.model.value.trim()) || null,
    effort: c.effort.value || null,
    proveedor: (c.proveedor && c.proveedor.value) || null,
    recepcion: !!(c.recepcion && c.recepcion.checked),
    avatarSeed: semillaActual,
    avatarColor: colorActual
  };
  // Solo al crear, no al editar: un especialista ya tiene su proyecto y
  // nunca cambia de piso.
  if (!editing) payload.projectId = pisoActual;
  const guardar = $('#dialog-save');
  guardar.disabled = true;
  const textoPrevio = guardar.textContent;
  guardar.textContent = 'Guardando…';
  try {
    const guardado = editing
      ? await api(`/api/agents/${editing.id}`, { method: 'PATCH', body: JSON.stringify(payload) })
      : await api('/api/agents', { method: 'POST', body: JSON.stringify(payload) });
    selected = guardado.id;

    // Se confirma contra lo que devolvio el servidor, no contra lo que creiamos
    // haber enviado: si no cuadra, es mejor saberlo aqui que descubrirlo luego.
    if ((guardado.model || null) !== (payload.model || null) ||
        (guardado.effort || null) !== (payload.effort || null)) {
      $('#dialog-error').textContent =
        `El servidor guardo modelo="${guardado.model || 'por defecto'}" y esfuerzo="${guardado.effort || 'por defecto'}". Revisa.`;
      guardar.disabled = false;
      guardar.textContent = textoPrevio;
      return;
    }

    $('#agent-dialog').close();
    await refreshAll();
    if (selected) selectAgent(selected);
  } catch (err) {
    // Cualquier fallo, incluido uno de programacion, se ve aqui.
    $('#dialog-error').textContent = `No se guardo: ${err && err.message ? err.message : err}`;
    console.error('[v4] fallo al guardar el especialista', err);
  }
  guardar.disabled = false;
  guardar.textContent = textoPrevio;
});

const PLANTILLA = `Tu responsabilidad es [ALCANCE].
El codigo que te corresponde esta en [RUTA REAL].
Antes de editar, lee las instrucciones del repositorio y revisa el estado de Git.
Reserva los archivos con claim_files antes de tocarlos.
Coordina con [OTROS ESPECIALISTAS] cuando el cambio afecte sus areas.
Valida con [COMANDO O PRUEBA].
Entrega: resultado, archivos cambiados, validacion y pendientes.
No despliegues ni administres servicios salvo que la tarea lo autorice.`;

// ------------------------------------------------------------- movil / PWA

const ANCHO_MOVIL = 900;
const esMovil = () => window.matchMedia(`(max-width:${ANCHO_MOVIL}px)`).matches;
let vista = 'agents';

/**
 * Marca en <body> que vista toca en el movil.
 *
 * Se tocan solo las clases view-*: asignar body.className entero borraba
 * cualquier otra clase puesta por otra parte de la interfaz (por ejemplo
 * panel-ancho), que desaparecia sola al cambiar de pestana.
 */
function aplicarVista(v) {
  const movil = esMovil();
  for (const c of ['view-agents', 'view-chat', 'view-panel']) {
    document.body.classList.toggle(c, movil && c === `view-${v}`);
  }
}

function setView(v) {
  vista = v;
  aplicarVista(v);
  document.querySelectorAll('.mobile-nav button').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === v);
    if (b.dataset.view === v) b.classList.remove('avisa');
  });
  if (v === 'panel') renderPanel();
}

// Solo los botones que son vistas: Estado y Mas los maneja movil.js.
document.querySelectorAll('.mobile-nav button[data-view]').forEach((b) => {
  b.onclick = () => setView(b.dataset.view);
});

window.addEventListener('resize', () => aplicarVista(vista));

// Aviso en la pestana del equipo cuando llega correo entre agentes estando en otra vista.
let ultimoCorreo = 0;
function avisarCorreo(n) {
  if (n > ultimoCorreo && ultimoCorreo !== 0 && vista !== 'panel') {
    const b = document.querySelector('.mobile-nav button[data-view="panel"]');
    if (b) b.classList.add('avisa');
  }
  ultimoCorreo = n;
}

// ------------------------------------------------------------- reloj

/**
 * Hora en la zona del servidor, junto al nombre de la instalacion.
 *
 * Importa que sea la del servidor y no la del navegador: el aviso de cuota
 * dice "resets 6:10pm (America/Lima)", y un reloj en otra zona obligaria a
 * hacer la cuenta justo cuando hay prisa. Debajo, cuanto falta para que
 * vuelva la cuota, si es que se agoto.
 */
let ZONA = 'America/Lima';
let DESFASE_MS = 0;     // diferencia entre el reloj del navegador y el del servidor

function pintarReloj() {
  const el = $('#reloj');
  if (!el) return;
  const ahora = new Date(Date.now() + DESFASE_MS);
  let hora;
  try {
    hora = ahora.toLocaleTimeString('es', { timeZone: ZONA, hour: '2-digit', minute: '2-digit' });
  } catch { hora = ahora.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }); }
  const corta = ZONA.split('/').pop().replace(/_/g, ' ');
  // Solo la hora. El aviso de cuota tiene su propia linea: metido aqui no
  // cabia en la cabecera y se comia el nombre de la instalacion.
  el.textContent = `${hora} ${corta}`;
  el.classList.toggle('esperando', !!ESPERA_CUOTA.length);
  pintarAvisoCuota();
}

let ESPERA_CUOTA = [];

/** Hora de pared del servidor para un instante, sin la fecha. */
function horaDe(iso) {
  const d = new Date(iso);
  try {
    return d.toLocaleTimeString('es', { timeZone: ZONA, hour: '2-digit', minute: '2-digit' });
  } catch { return d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }); }
}

function pintarAvisoCuota() {
  const caja = $('#aviso-cuota');
  if (!caja) return;
  if (!ESPERA_CUOTA.length) { caja.hidden = true; return; }
  const proximo = ESPERA_CUOTA.reduce((a, b) => (a.proximo < b.proximo ? a : b));
  const n = ESPERA_CUOTA.length;
  caja.hidden = false;
  // Se da la hora ademas de la cuenta atras: "en 14m" obliga a mirar el
  // reloj y sumar, y estos avisos se leen de reojo.
  caja.innerHTML = `Sin cuota: ${n} ${n === 1 ? 'trabajo espera' : 'trabajos esperan'}.`
    + ` Reanuda <b>${escapeHtml(horaDe(proximo.proximo))}</b> (${escapeHtml(faltan(proximo.proximo))}).`;
}

function faltan(iso) {
  const ms = new Date(iso).getTime() - (Date.now() + DESFASE_MS);
  if (ms <= 0) return 'ya';
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

function actualizarEspera(lista) {
  ESPERA_CUOTA = Array.isArray(lista) ? lista : [];
  pintarAvisoCuota();
}

setInterval(pintarReloj, 1000);

// -------------------------------------------------------------- notas

/**
 * Libreta privada por especialista.
 *
 * Sirve para dejar preparada una serie de ordenes y pegarlas a medida que
 * el especialista va terminando. El texto se guarda en el servidor, no en
 * el navegador, porque se entra desde el movil y desde el escritorio.
 *
 * No llega al modelo por ningun camino: no esta en las instrucciones, ni en
 * el prompt del turno, ni en el contexto. Es un margen, no parte de la
 * conversacion.
 */
async function abrirNotas() {
  if (!selected) return;
  const a = agents.find((x) => x.id === selected);
  $('#notas-quien').textContent = a ? a.name : '';
  $('#notas-estado').textContent = '';
  const caja = $('#notas-texto');
  caja.value = 'cargando…';
  caja.disabled = true;
  $('#notas-dialog').showModal();
  try {
    const { notas } = await api(`/api/agents/${selected}/notas`);
    caja.value = notas || '';
  } catch (e) {
    caja.value = '';
    $('#notas-estado').textContent = `No se pudieron cargar: ${e.message}`;
  }
  caja.disabled = false;
}

async function guardarNotas() {
  if (!selected) return;
  const texto = $('#notas-texto').value;
  try {
    await api(`/api/agents/${selected}/notas`, { method: 'PUT', body: JSON.stringify({ notas: texto }) });
    const a = agents.find((x) => x.id === selected);
    if (a) a.tiene_notas = !!texto.trim();
    marcarBotonNotas(a);
  } catch (e) {
    $('#notas-estado').textContent = `No se pudieron guardar: ${e.message}`;
  }
}

function marcarBotonNotas(a) {
  const b = $('#notas');
  if (b) b.classList.toggle('tiene', !!(a && a.tiene_notas));
}

if ($('#notas')) $('#notas').onclick = abrirNotas;
if ($('#notas-form')) {
  $('#notas-form').addEventListener('submit', () => { guardarNotas(); });
  $('#notas-cerrar').onclick = () => $('#notas-dialog').close();
  $('#notas-copiar').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('#notas-texto').value);
      $('#notas-estado').textContent = 'Copiado.';
    } catch { $('#notas-estado').textContent = 'El navegador no dejo copiar.'; }
  };
  $('#notas-al-mensaje').onclick = () => {
    // Se añade a lo que ya hubiera escrito en vez de pisarlo.
    const caja = $('#send-text');
    const previo = caja.value.trim();
    caja.value = previo ? `${previo}\n${$('#notas-texto').value}` : $('#notas-texto').value;
    $('#notas-dialog').close();
    caja.focus();
  };
}

// ----------------------------------------------------------- LILIT

/**
 * Auditora: mira el estado cada minuto y habla solo si hay algo nuevo.
 *
 * Lo importante es lo que NO hace: no repite lo que ya dijo. Un aviso que
 * se repite cada minuto se deja de escuchar al segundo dia, y entonces no
 * sirve para nada.
 */
let LILIT_ACTIVA = localStorage.getItem('v4-lilit') === '1';
const lilitDichos = new Set();
let lilitReloj = null;
let lilitRecienContado = null;

/**
 * Lo que ha respondido Jefe Maestro, ya resumido en lenguaje sencillo.
 * Se cuentan como mucho tres de viva voz; el resto queda en la pestana.
 */
function lilitTextoResumenes(resumenes, pendientes = 0) {
  if (!resumenes.length) {
    return pendientes ? `Jefe Maestro acaba de responder y lo estoy resumiendo.` : '';
  }
  const varios = new Set(resumenes.map((r) => r.proyecto)).size > 1;
  const ultimos = resumenes.slice(-3);
  const partes = [resumenes.length === 1 ? 'Novedad de Jefe Maestro.' : `Novedades de Jefe Maestro: ${resumenes.length}.`];
  for (const r of ultimos) partes.push(`${varios && r.proyecto ? `En ${r.proyecto}: ` : ''}${r.resumen}`);
  if (resumenes.length > ultimos.length) {
    partes.push(`Hay ${resumenes.length - ultimos.length} más en la pestaña de LILIT.`);
  }
  if (pendientes) partes.push(`Me queda ${pendientes === 1 ? 'otra respuesta' : `${pendientes} respuestas`} por resumir.`);
  return partes.join(' ');
}

async function lilitMarcarOidos(resumenes) {
  if (!resumenes.length) return;
  try {
    await api('/api/lilit/resumenes/oidos', { method: 'POST', body: JSON.stringify({ ids: resumenes.map((r) => r.id) }) });
  } catch { /* se volveran a contar: mejor eso que perderlos */ }
}

/** Da por contado el parte: resumenes oidos y marca guardada en el servidor. */
async function lilitMarcarParte(parte) {
  await lilitMarcarOidos(parte.resumenes || []);
  for (const h of parte.hallazgos || []) lilitDichos.add(h.clave);
  try {
    await api('/api/lilit/parte/visto', { method: 'POST', body: JSON.stringify({ projectId: parte.projectId, marca: parte.marca }) });
  } catch { /* la proxima vez se repetira: mejor eso que perderlo */ }
}

async function lilitMirar() {
  if (!LILIT_ACTIVA || !pisoActual) return;
  let hallazgos = [];
  let resumenes = [];
  // Solo el proyecto abierto: lo de los demas lo cuenta Estado como una cifra.
  try { ({ hallazgos, resumenes = [] } = await api(`/api/lilit?projectId=${encodeURIComponent(pisoActual)}`)); } catch { return; }

  // Cuando Jefe Maestro responde, LILIT lo cuenta en sencillo sin esperar a
  // que se lo pidan.
  if (resumenes.length) {
    VOZ.anuncia('Lilit', lilitTextoResumenes(resumenes), { completo: true, sinNombre: true });
    await lilitMarcarOidos(resumenes);
    const t = document.querySelector('.tab[data-tab="lilit"]');
    if (t) t.classList.add('avisa');
  }

  const nuevos = hallazgos.filter((h) => !lilitDichos.has(h.clave));
  // Lo que ya no aparece deja de estar "dicho": si vuelve a pasar, vuelve a avisar.
  const vivas = new Set(hallazgos.map((h) => h.clave));
  for (const c of [...lilitDichos]) if (!vivas.has(c)) lilitDichos.delete(c);
  if (!nuevos.length) return;
  for (const h of nuevos) lilitDichos.add(h.clave);

  const urgentes = nuevos.filter((h) => h.nivel === 'urgente');
  const hablar = urgentes.length ? urgentes : nuevos.filter((h) => h.nivel !== 'bajo');
  if (!hablar.length) return;

  let texto = hablar.map((h) => h.texto).join(' ');
  // Con varias cosas a la vez, una lista de frases sueltas suena torpe: se
  // intenta que el modelo externo lo diga de corrido. Si no puede, se usa
  // lo que ya tenemos.
  if (hablar.length > 1) {
    try {
      const r = await api('/api/lilit/redactar', { method: 'POST', body: JSON.stringify({ hallazgos: hablar }) });
      if (r.texto) texto = r.texto;
    } catch { /* el diccionario ya sirve */ }
  }
  VOZ.anuncia('Lilit', texto, { completo: true, sinNombre: true });
  const t = document.querySelector('.tab[data-tab="lilit"]');
  if (t && urgentes.length) t.classList.add('avisa');
}

/**
 * Parte a peticion, del proyecto abierto y solo con lo nuevo desde la
 * ultima vez que se dio: tareas que terminaron, empezaron, fallaron o te
 * esperan, respuestas de Jefe Maestro y avisos nuevos. Lo que no cambio no
 * se repite; de los otros proyectos solo se dice cuantas novedades tienen.
 */
function lilitTextoParte(parte, avisos) {
  const nombre = parte.proyecto || 'este proyecto';
  const partes = [];
  partes.push(...parte.novedades);
  const deJefe = lilitTextoResumenes(parte.resumenes || [], parte.resumenesPendientes || 0);
  if (deJefe) partes.push(deJefe);
  if (avisos) partes.push(avisos);
  // Quien trabaja solo se dice si cambio desde la ultima vez.
  if (parte.actividadCambio) partes.push(parte.actividad.texto);
  const otros = (parte.otros || []).filter((o) => o.nuevo);
  if (otros.length) {
    const ds = otros.slice(0, 3).map((o) => `${o.nombre} ${o.n === 1 ? 'tiene una' : `tiene ${o.n}`}`);
    partes.push(`En otros proyectos: ${ds.length === 1 ? ds[0] : `${ds.slice(0, -1).join(', ')} y ${ds[ds.length - 1]}`}.`);
  }
  // Lo de hoy (terminadas y gasto), solo si cambio desde el ultimo parte.
  const hoy = parte.hoy;
  if (hoy && hoy.cambio && (hoy.terminadas || hoy.gastoUsd >= 0.01)) {
    const t = hoy.terminadas ? (hoy.terminadas === 1 ? 'una tarea terminada' : `${hoy.terminadas} tareas terminadas`) : '';
    const g = hoy.gastoUsd >= 0.01 ? `${hoy.gastoUsd.toFixed(2).replace('.', ',')} dólares gastados` : '';
    partes.push(`Hoy: ${[t, g].filter(Boolean).join(' y ')}.`);
  }
  if (!partes.length) {
    const f = parte.vistoEn ? new Date(parte.vistoEn) : null;
    const hora = f && !isNaN(f) ? f.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
    return `Señor. Sin novedades en ${nombre}${hora ? ` desde las ${hora}` : ''}.`;
  }
  return `Señor. En ${nombre}: ${partes.join(' ')}`;
}

if ($('#lilit-estado')) {
  $('#lilit-estado').onclick = async () => {
    const b = $('#lilit-estado');
    b.disabled = true;
    try {
      if (!pisoActual) throw new Error('No hay ningún proyecto abierto.');
      const parte = await api(`/api/lilit/parte?projectId=${encodeURIComponent(pisoActual)}`);
      // Al pedirlo a mano se cuentan tambien los de nivel bajo, pero solo los
      // que no se han dicho ya.
      const nuevos = parte.hallazgosNuevos;
      let avisos = nuevos.map((h) => h.texto).join(' ');
      if (nuevos.length > 1) {
        try {
          const r = await api('/api/lilit/redactar', { method: 'POST', body: JSON.stringify({ hallazgos: nuevos }) });
          if (r.texto) avisos = r.texto;
        } catch { /* el diccionario ya sirve */ }
      }
      VOZ.anunciaSiempre('Lilit', lilitTextoParte(parte, avisos), { completo: true, sinNombre: true });
      await lilitMarcarParte(parte);
      // La pestana sigue resaltando lo que se acaba de contar un rato, aunque
      // ya conste como visto.
      lilitRecienContado = { projectId: parte.projectId, parte, hasta: Date.now() + 5 * 60 * 1000 };
      setView('panel');
      document.querySelector('.tab[data-tab="lilit"]').click();
    } catch (e) {
      alert(`No se pudo consultar a LILIT: ${e.message}`);
    }
    b.disabled = false;
  };
}

if ($('#lilit-on')) {
  const caja = $('#lilit-caja');
  if (!VOZ.soportado) { caja.hidden = true; } else {
    $('#lilit-on').checked = LILIT_ACTIVA;
    $('#lilit-on').onchange = (e) => {
      LILIT_ACTIVA = e.target.checked;
      localStorage.setItem('v4-lilit', LILIT_ACTIVA ? '1' : '0');
      if (LILIT_ACTIVA) {
        VOZ.activa = true;
        $('#voz-on').checked = true;
        VOZ.prueba('Lilit');
        lilitDichos.clear();          // al encenderla, cuenta lo que haya ahora
        if (!lilitReloj) lilitReloj = setInterval(lilitMirar, 60000);
        lilitMirar();
      }
    };
    if (LILIT_ACTIVA) { lilitReloj = setInterval(lilitMirar, 60000); lilitMirar(); }
  }
}

// ------------------------------------------------------- notificaciones

/**
 * Suscripcion a los avisos del telefono.
 *
 * El permiso solo se pide al marcar la casilla: pedirlo nada mas abrir es la
 * forma mas rapida de que lo denieguen para siempre, y una vez denegado no se
 * puede volver a preguntar desde la pagina.
 */
const PUSH_SOPORTADO = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function estadoPush(texto, clase) {
  const el = $('#push-estado');
  if (!el) return;
  el.textContent = texto || '';
  el.className = `push-estado${clase ? ` ${clase}` : ''}`;
}

const aBytes = (b64) => {
  const s = (b64 + '='.repeat((4 - b64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
};

async function suscripcionActual() {
  if (!PUSH_SOPORTADO) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function activarPush() {
  const permiso = await Notification.requestPermission();
  if (permiso !== 'granted') {
    $('#push-on').checked = false;
    estadoPush(permiso === 'denied'
      ? 'Permiso denegado: hay que darlo desde los ajustes del navegador.'
      : 'Permiso no concedido.', 'mal');
    return;
  }
  const { clave } = await api('/api/push/clave');
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,                 // obligatorio en Chrome
    applicationServerKey: aBytes(clave)
  });
  const j = sub.toJSON();
  await api('/api/push/suscribir', { method: 'POST', body: JSON.stringify({ endpoint: j.endpoint, keys: j.keys }) });
  localStorage.setItem('v4-push', '1');
  estadoPush('');
}

async function desactivarPush() {
  const sub = await suscripcionActual();
  if (sub) {
    await api('/api/push/baja', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  localStorage.setItem('v4-push', '0');
  estadoPush('');
  if ('clearAppBadge' in navigator) navigator.clearAppBadge().catch(() => {});
}

/**
 * Por HTTP el navegador no registra el service worker, asi que no hay PWA ni
 * notificaciones. Se dice en pantalla en vez de dejar que el usuario lo
 * descubra peleandose con el menu de Chrome.
 */
const CLAVE_AVISO_HTTP = `v4-aviso-http-${location.host}`;

function avisarOrigenInseguro() {
  const aviso = $('#aviso-inseguro');
  if (!aviso || window.isSecureContext) return;
  // Se puede descartar para siempre en este equipo. El dato sigue siendo
  // cierto, pero quien entra por IP a proposito no necesita que se lo
  // repitan en cada carga.
  if (localStorage.getItem(CLAVE_AVISO_HTTP) === '1') return;
  const cerrar = $('#cerrar-inseguro');
  if (cerrar) {
    cerrar.onclick = () => {
      localStorage.setItem(CLAVE_AVISO_HTTP, '1');
      aviso.hidden = true;
    };
  }
  const enlace = $('#ir-seguro');
  if (enlace) {
    if (ACCESO_SEGURO) {
      // El servidor sabe por que direccion se llega a el con certificado.
      // Cambiar http por https sobre una IP no funcionaria: el certificado
      // se emite para el nombre, no para la IP.
      enlace.href = ACCESO_SEGURO;
      enlace.textContent = `Abrir ${new URL(ACCESO_SEGURO).host}`;
      enlace.hidden = false;
    } else {
      enlace.hidden = true;
    }
  }
  aviso.hidden = false;
}

async function prepararPush() {
  const caja = $('#push-caja');
  if (!caja) return;
  if (!PUSH_SOPORTADO) {
    caja.hidden = true;
    avisarOrigenInseguro();
    return;
  }
  const sub = await suscripcionActual().catch(() => null);
  $('#push-on').checked = !!sub && Notification.permission === 'granted';
  if (!$('#push-on').checked && Notification.permission === 'denied') estadoPush('Notificaciones bloqueadas en los ajustes.', 'mal');

  $('#push-on').onchange = async (e) => {
    estadoPush('…');
    try {
      if (e.target.checked) await activarPush();
      else await desactivarPush();
    } catch (err) {
      e.target.checked = false;
      estadoPush(`No se pudo activar: ${err.message}`, 'mal');
    }
  };
}

// Al tocar una notificacion, el service worker pide abrir ese especialista.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.tipo === 'abrir-agente' && e.data.agente) selectAgent(e.data.agente);
  });
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* sin PWA, la app sigue igual */ });
  });
}

// --------------------------------------------------- texto de los mensajes

/**
 * Da formato al texto del especialista: bloques de codigo con boton de copiar,
 * enlaces pulsables y rutas que se copian al hacer clic.
 *
 * Se escapa SIEMPRE antes de transformar: el texto viene de un modelo y no se
 * puede confiar en el. Las sustituciones se hacen sobre el texto ya escapado,
 * donde ya no quedan < ni > capaces de abrir una etiqueta.
 */
function formatearCuerpo(texto) {
  const partes = String(texto == null ? '' : texto).split(/```/);
  return partes.map((parte, i) => {
    if (i % 2 === 1) {
      // El lenguaje va pegado a la apertura (```bash), asi que solo existe si
      // el bloque NO empieza por salto de linea. Si empieza por salto, la
      // primera linea ya es codigo aunque parezca el nombre de un lenguaje.
      const lineas = parte.split('\n');
      const idioma = (!parte.startsWith('\n') && /^[a-z0-9_+-]{1,15}$/i.test((lineas[0] || '').trim()))
        ? lineas.shift().trim()
        : (lineas.shift(), '');
      // Se quitan las lineas en blanco de ARRIBA y de abajo. Antes solo se
      // quitaban las de abajo, y un bloque que empezaba con varios saltos
      // dejaba un hueco enorme con el codigo pegado al fondo de la caja.
      // Solo lineas vacias: la sangria de la primera linea real se respeta.
      const codigo = lineas.join('\n')
        .replace(/^(?:[ \t]*\n)+/, '')
        .replace(/(?:\n[ \t]*)+$/, '');
      // ```mermaid cerrado: se ve dibujado (diagramas.js). Sin cerrar, el
      // mensaje llego cortado y se queda como codigo.
      if (window.Diagramas && window.Diagramas.esDiagrama(idioma) && i < partes.length - 1) return window.Diagramas.html(codigo);
      // OJO: sin saltos ni sangria ENTRE etiquetas. El texto se pinta con
      // white-space:pre-wrap, asi que un salto de linea en la plantilla se
      // ve como un hueco real dentro de la caja. Escribir el HTML "bonito"
      // aqui dejaba el bloque medio vacio con el codigo pegado al fondo.
      return `<div class="bloque">`
        + `<div class="bloque-cab">${escapeHtml(idioma || 'texto')}<span class="bloque-botones">`
        + `<button type="button" class="ejecutar-cli" title="Ejecutar en el CLI de la app (se abre solo)">▶ Ejecutar</button>`
        + `<button type="button" class="pegar-cli" title="Dejarlo escrito en el CLI sin ejecutar, para revisarlo o cambiarlo">⌨ Pegar</button>`
        + `<button type="button" class="ventana-cli" title="Abrir en una ventana de consola de Windows (para lo que pide contraseña)">↗ Ventana</button>`
        + `<button type="button" class="copiar">Copiar codigo</button></span></div>`
        + `<pre><code>${escapeHtml(codigo)}</code></pre></div>`;
    }
    // Las tablas se extraen ANTES de tocar los saltos de linea: una tabla
    // ES su estructura de lineas, y el compactado de abajo la destruiria.
    return conTablas(parte, (suelto) => {
      // Fuera de los bloques de codigo, dos o mas saltos seguidos se quedan en
      // uno: el modelo separa parrafos con lineas en blanco y eso, en una
      // conversacion compacta, deja huecos que parecen mensajes distintos.
      const compacto = suelto.replace(/[ \t]*\n[ \t]*(?:\n[ \t]*)+/g, '\n');
      return enriquecer(escapeHtml(compacto));
    });
  }).join('');
}

/**
 * Convierte las tablas de markdown en tablas de verdad.
 *
 * Llegaban como texto crudo —"| Paquete | Precio |" y su fila de guiones—,
 * que es justo donde peor se lee un dato: columnas desalineadas en cuanto
 * un valor es mas largo que otro.
 *
 * Una tabla son dos lineas como minimo: la cabecera y una fila de guiones
 * (|---|---|). Esa segunda linea es la unica señal fiable de que lo de
 * arriba era una cabecera y no un parrafo que empieza por barra.
 *
 * @param texto  el trozo sin bloques de codigo
 * @param resto  como formatear lo que NO es tabla
 */
function conTablas(texto, resto) {
  const lineas = String(texto).split('\n');
  const esFila = (l) => /^\s*\|.*\|\s*$/.test(l);
  const esGuiones = (l) => /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(l);

  const fuera = [];
  let sueltas = [];
  const volcar = () => {
    if (sueltas.length) { fuera.push(resto(sueltas.join('\n'))); sueltas = []; }
  };

  for (let i = 0; i < lineas.length; i++) {
    if (esFila(lineas[i]) && esGuiones(lineas[i + 1] || '')) {
      volcar();
      const cabecera = celdas(lineas[i]);
      // La fila de guiones dice como se alinea cada columna.
      const alineos = celdas(lineas[i + 1]).map((c) => (
        /^:-+:$/.test(c.trim()) ? 'center' : /-+:$/.test(c.trim()) ? 'right' : 'left'));
      i += 2;
      const filas = [];
      while (i < lineas.length && esFila(lineas[i])) { filas.push(celdas(lineas[i])); i += 1; }
      i -= 1;
      fuera.push(pintarTabla(cabecera, filas, alineos));
    } else {
      sueltas.push(lineas[i]);
    }
  }
  volcar();
  return fuera.join('');
}

/** Parte una fila por las barras, respetando las barras escapadas (\|). */
function celdas(linea) {
  return String(linea).trim()
    .replace(/^\|/, '').replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, '|').trim());
}

function pintarTabla(cabecera, filas, alineos) {
  const al = (i) => alineos[i] || 'left';
  // Una celda puede traer `codigo`, rutas o menciones: pasa por lo mismo
  // que el resto del texto.
  const celda = (c) => enriquecer(escapeHtml(c));
  const th = cabecera.map((c, i) => `<th style="text-align:${al(i)}">${celda(c)}</th>`).join('');
  const tr = filas.map((f) => {
    // Una fila corta no debe descuadrar la tabla: se rellena.
    const completa = cabecera.map((_, i) => f[i] === undefined ? '' : f[i]);
    return `<tr>${completa.map((c, i) => {
      // Las cifras se alinean a la derecha aunque la tabla no lo pida: una
      // columna de numeros desalineada no se puede comparar de un vistazo.
      const nIza = al(i) === 'left' && /^[-+]?[\d.,%$€ ]+$/.test(c) && /\d/.test(c);
      return `<td style="text-align:${nIza ? 'right' : al(i)}">${celda(c)}</td>`;
    }).join('')}</tr>`;
  }).join('');
  // Los botones van fuera de .tabla-caja (que tiene scroll horizontal) para
  // no desplazarse con la tabla. Los atiende tablas.js por delegacion.
  return `<div class="tabla-bloque"><div class="tabla-acciones">`
    + `<button type="button" class="tabla-foto" title="Copiar la tabla como imagen (para pegar en Excel, Word, WhatsApp…)" aria-label="Copiar la tabla como imagen">📷</button>`
    + `<button type="button" class="tabla-excel" title="Copiar para Excel: cada dato en su celda" aria-label="Copiar la tabla para Excel">⧉ Excel</button>`
    + `</div><div class="tabla-caja"><table class="tabla">`
    + `<thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div></div>`;
}

/** Sobre texto YA escapado: enlaces, codigo en linea y rutas copiables. */
function enriquecer(seguro) {
  const nombres = [...agents].sort((a, b) => b.name.length - a.name.length);
  for (const a of nombres) {
    const esc = escapeHtml(a.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    seguro = seguro.replace(new RegExp(`@${esc}\\b`, 'gi'),
      (hit) => `<span class="mencion">${hit}</span>`);
  }
  // El codigo en linea se aparta ANTES de nada y vuelve al final.
  //
  // Si se convirtiera aqui mismo en etiquetas, la negrita ya no podria
  // cruzarlo: "** `costo` del paquete**" es negrita que CONTIENE codigo, y
  // una regla de negrita que evite < y > -como debe, para no partir el
  // HTML- se quedaria a medias y dejaria los asteriscos a la vista.
  const apartados = [];
  seguro = seguro.replace(/`([^`\n]{1,200})`/g, (_, c) => {
    apartados.push(`<code class="copiable" title="pulsa para copiar">${c}</code>`);
    return `\u0000${apartados.length - 1}\u0000`;
  });

  return seguro
    // Titulos de markdown. Van en un elemento EN LINEA a proposito: el texto
    // se pinta con white-space:pre-wrap, asi que el salto de la propia linea
    // ya separa. Con un elemento de bloque saldria el hueco por duplicado.
    .replace(/^(#{1,4})\s+([^\n]+)/gm, (_, almohadillas, t) =>
      `<span class="tit-md n${almohadillas.length}">${t}</span>`)
    // Negrita. Se excluyen < y > para no cruzar las etiquetas generadas.
    .replace(/\*\*([^*<>\n]{1,200})\*\*/g, '<strong>$1</strong>')
    // enlaces
    .replace(/\bhttps?:\/\/[^\s<>"')]+/g, (u) =>
      `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`)
    // rutas absolutas del servidor
    .replace(/(^|[\s(])(\/(?:opt|srv|etc|var|usr|home|tmp)\/[^\s<>"'`),;]{2,})/g,
      (_, pre, ruta) => `${pre}<span class="ruta copiable" title="pulsa para copiar">${ruta}</span>`)
    // y vuelve el codigo que apartamos al principio
    .replace(/\u0000(\d+)\u0000/g, (_, n) => apartados[Number(n)] ?? '');
}

/** Copia respetando los navegadores sin portapapeles moderno (HTTP plano). */
async function copiarTexto(texto, elemento) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(texto);
      ok = true;
    }
  } catch { /* se intenta el modo antiguo */ }

  if (!ok) {
    // Sin HTTPS no hay API de portapapeles: hace falta el metodo de siempre.
    const ta = document.createElement('textarea');
    ta.value = texto;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }

  if (elemento) {
    const previo = elemento.textContent;
    elemento.textContent = ok ? '¡copiado!' : 'no se pudo copiar';
    elemento.classList.toggle('copiado', ok);
    setTimeout(() => { elemento.textContent = previo; elemento.classList.remove('copiado'); }, 1400);
  }
  return ok;
}

// Un solo manejador para todo lo copiable, presente y futuro.
document.addEventListener('click', (e) => {
  const boton = e.target.closest('.copiar');
  if (boton) {
    const pre = boton.closest('.bloque').querySelector('code');
    return copiarTexto(pre.textContent, boton);
  }
  // ▶ / ⌨ / ↗ de los bloques de codigo: los atiende cli.js (window.cliEjecutar).
  const botonCli = e.target.closest('.ejecutar-cli, .pegar-cli, .ventana-cli');
  if (botonCli) {
    const codigo = botonCli.closest('.bloque').querySelector('code').textContent;
    if (botonCli.classList.contains('ventana-cli')) return window.cliVentana && window.cliVentana(codigo);
    if (!window.cliEjecutar) return alert('El CLI no está disponible en esta página.');
    return window.cliEjecutar(codigo, { ejecutar: botonCli.classList.contains('ejecutar-cli') });
  }
  const botonMsg = e.target.closest('.copiar-msg');
  if (botonMsg) {
    // Se copia el texto tal cual lo escribio el especialista, sin el formato.
    const msg = botonMsg.closest('.msg');
    const cuerpo = msg.querySelector('.cuerpo-msg') || msg;
    const copia = cuerpo.cloneNode(true);
    copia.querySelectorAll('.who, .tabla-acciones, .bloque-botones').forEach((x) => x.remove());
    return copiarTexto(copia.innerText.trim(), botonMsg);
  }

  const trozo = e.target.closest('.copiable');
  if (trozo) {
    copiarTexto(trozo.textContent);
    trozo.classList.add('copiado');
    setTimeout(() => trozo.classList.remove('copiado'), 900);
  }
});

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// =================================================== responder desde LILIT
//
// Lo que espera de ti (una prueba de Jefe Maestro, un permiso o una pregunta
// de un especialista) se contesta desde la propia checklist, sin abrir nada.

function lilitResponder(i) {
  let opciones;
  let destino;
  if (i.aviso) {
    destino = `data-aviso="${escapeHtml(i.aviso.id)}"`;
    opciones = i.aviso.opciones.length ? i.aviso.opciones : ['Probé y funciona', 'Falló'];
  } else if (i.agente) {
    destino = `data-agente-resp="${escapeHtml(i.agente)}"`;
    opciones = i.estado === 'aprobacion' ? ['Aprobar', 'Rechazar'] : [];
  } else return '';
  const contexto = i.aviso ? i.aviso.cuerpo : i.pregunta;
  return `<div class="lilit-responder" ${destino}>
    ${contexto ? `<details><summary>Ver lo que pide</summary><p>${escapeHtml(contexto)}</p></details>` : ''}
    ${opciones.length ? `<div class="lilit-resp-ops">${opciones.map((o) =>
      `<button type="button" class="lilit-resp-op" data-op="${escapeHtml(o)}">${escapeHtml(o)}</button>`).join('')}</div>` : ''}
    <div class="lilit-resp-fila">
      <input type="text" class="lilit-resp-nota" maxlength="2000" enterkeyhint="send"
        placeholder="${opciones.length ? 'Nota (opcional)…' : 'Tu respuesta…'}">
      <button type="button" class="lilit-resp-enviar">Enviar</button>
    </div>
  </div>`;
}

function lilitEnlazarRespuestas(root) {
  root.querySelectorAll('.lilit-responder').forEach((box) => {
    const nota = box.querySelector('.lilit-resp-nota');
    const bloquear = (si) => box.querySelectorAll('button,input').forEach((x) => { x.disabled = si; });
    const enviar = async (op) => {
      const extra = nota.value.trim();
      if (!op && !extra) { nota.focus(); return; }
      bloquear(true);
      try {
        if (box.dataset.aviso) {
          // Respuesta al aviso de Jefe Maestro: la opcion elegida y la nota.
          const response = op ? (extra ? `${op}. ${extra}` : op) : extra;
          await api('/api/workflow/notice?projectId=' + encodeURIComponent(pisoActual || ''), {
            method: 'POST', body: JSON.stringify({ id: box.dataset.aviso, response })
          });
        } else {
          // Al especialista le llega como un mensaje tuyo normal.
          const base = op === 'Aprobar' ? 'Aprobado, adelante.' : op === 'Rechazar' ? 'No lo apruebo: no lo hagas.' : '';
          const text = [base, extra].filter(Boolean).join(' ');
          await api(`/api/agents/${encodeURIComponent(box.dataset.agenteResp)}/messages`, {
            method: 'POST', body: JSON.stringify({ text })
          });
        }
        box.innerHTML = '<p class="muted">✓ Respuesta enviada.</p>';
        setTimeout(() => renderPanel(), 900);
      } catch (e) {
        alert(e.message);
        bloquear(false);
      }
    };
    box.querySelectorAll('.lilit-resp-op').forEach((b) => { b.onclick = () => enviar(b.dataset.op); });
    box.querySelector('.lilit-resp-enviar').onclick = () => enviar(null);
    nota.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); enviar(null); } };
  });
}

/** Si este telefono recibe avisos, y si tiene silenciado el proyecto abierto. */
async function lilitEstadoAvisos() {
  try {
    if (!PUSH_SOPORTADO || !pisoActual) return null;
    // Sin esperar a serviceWorker.ready: si no hay service worker no llega nunca
    // y la pestana se quedaria en blanco.
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
    if (!sub) return null;
    const r = await api('/api/push/silenciados?endpoint=' + encodeURIComponent(sub.endpoint));
    if (!r.suscrito) return null;
    return { endpoint: sub.endpoint, silenciado: r.silenciados.includes(pisoActual) };
  } catch { return null; }
}

// ===================================================== respuestas rapidas
//
// Encima del cuadro de escribir: 2 o 3 respuestas pensadas para la pregunta
// del ultimo mensaje del agente (las redacta Groq en el servidor). Si el
// agente no pregunta nada, no aparece nada. Tocar una la escribe en el
// cuadro; no se envia sola. Sustituye a los encargos fijos (2026-12-11): los
// guardados siguen en la base de datos, solo dejaron de mostrarse.

let respDe = null;
let respEnVuelo = false;

async function pintarRespuestas() {
  const box = $('#atajos');
  if (!box) return;
  const a = agents.find((x) => x.id === selected);
  if (!a || activeConversation !== 'user' || a.status === 'working') {
    box.hidden = true;
    box.innerHTML = '';
    respDe = null;
    return;
  }
  if (respEnVuelo) return;
  respEnVuelo = true;
  try {
    const d = await api(`/api/agents/${encodeURIComponent(a.id)}/respuestas`);
    if (selected !== a.id) return;
    const opciones = d.opciones || [];
    const clave = `${a.id}|${d.mensajeId}|${d.pendiente ? 1 : 0}|${opciones.join('|')}`;
    if (clave === respDe) return;
    respDe = clave;
    if (!opciones.length) {
      box.hidden = !d.pendiente;
      box.innerHTML = d.pendiente ? '<span class="atajo-pensando">Preparando respuestas…</span>' : '';
      return;
    }
    box.hidden = false;
    box.innerHTML = opciones.map((o, k) =>
      `<span class="atajo"><button type="button" class="atajo-usar" data-k="${k}" title="Escribir esta respuesta en el cuadro">${escapeHtml(o)}</button></span>`).join('');
    box.querySelectorAll('.atajo-usar').forEach((b) => {
      b.onclick = () => {
        const t = $('#send-text');
        t.value = opciones[Number(b.dataset.k)];
        t.dispatchEvent(new Event('input'));
        t.focus();
      };
    });
  } catch { /* se reintenta en el siguiente ciclo */ }
  finally { respEnVuelo = false; }
}

// ================================================================= dictado
//
// Con el reconocimiento de voz del navegador. Donde no existe (Firefox, por
// ejemplo) el boton no aparece. Ojo: en Chrome el audio lo transcribe Google.

(function dictado() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const b = $('#btn-dictar');
  if (!SR || !b) return;
  b.hidden = false;
  let rec = null, parado = false;
  const MOTIVOS = {
    'not-allowed': 'El navegador no deja usar el micrófono en esta página. Permítelo en el icono de la barra de direcciones.',
    'service-not-allowed': 'Esta ventana no permite dictar. Abre MADRE en Chrome o Edge.',
    'audio-capture': 'No se pudo usar el micrófono. Comprueba que está conectado y que no lo usa otro programa.',
    network: 'No se pudo conectar con el servicio que transcribe la voz. Revisa internet o abre MADRE en Chrome o Edge.',
    'no-speech': 'No se oyó nada. Comprueba que el micrófono elegido en Windows es el correcto y que no está silenciado.'
  };
  /** El navegador da el mismo error para cosas distintas: primero se mira lo que se puede comprobar. */
  async function explicar(error) {
    if (!window.isSecureContext) return 'El micrófono solo funciona entrando por https o desde el propio equipo (127.0.0.1).';
    try {
      const aparatos = await navigator.mediaDevices.enumerateDevices();
      if (!aparatos.some((d) => d.kind === 'audioinput')) return 'Este equipo no tiene ningún micrófono conectado. Conecta uno y vuelve a pulsar 🎤.';
    } catch { /* sin lista de aparatos: vale el motivo del navegador */ }
    return MOTIVOS[error] || `No se pudo dictar${error ? ` (${error})` : ': el navegador no transcribió nada'}.`;
  }
  b.onclick = () => {
    if (rec) { parado = true; rec.stop(); return; }
    let error = '', oido = false;
    parado = false;
    const t = $('#send-text');
    const base = t.value ? t.value.replace(/\s*$/, ' ') : '';
    let final = '';
    rec = new SR();
    rec.lang = /^es/i.test(navigator.language || '') ? navigator.language : 'es-ES';
    rec.interimResults = true;
    rec.continuous = true;
    rec.onresult = (e) => {
      oido = true;
      let interino = '';
      for (let k = e.resultIndex; k < e.results.length; k++) {
        if (e.results[k].isFinal) final += e.results[k][0].transcript;
        else interino += e.results[k][0].transcript;
      }
      t.value = base + final + interino;
    };
    rec.onerror = (e) => { error = e.error; };
    rec.onend = () => {
      rec = null;
      b.classList.remove('grabando');
      b.setAttribute('aria-pressed', 'false');
      t.dispatchEvent(new Event('input'));
      t.focus();
      if (!oido && !parado && error !== 'aborted') explicar(error).then((m) => alert(m));
    };
    rec.start();
    b.classList.add('grabando');
    b.setAttribute('aria-pressed', 'true');
  };
})();

// ================================================================ buscador

(function buscador() {
  const dlg = $('#buscar-dialog');
  const abrir = $('#buscar-open');
  if (!dlg || !abrir) return;
  const q = $('#buscar-q');
  const res = $('#buscar-res');
  let espera = null;
  let turno = 0;
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fecha = (iso) => {
    const f = new Date(iso);
    return isNaN(f) ? '' : `${fechaCorta(iso)} ${f.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  };

  async function buscar() {
    const texto = q.value.trim();
    const yo = ++turno;
    if (texto.length < 2) { res.innerHTML = '<p class="muted">Escribe al menos dos letras.</p>'; return; }
    res.innerHTML = '<p class="muted">Buscando…</p>';
    let d;
    try {
      d = await api(`/api/buscar?projectId=${encodeURIComponent(pisoActual)}&q=${encodeURIComponent(texto)}`);
    } catch (e) { if (yo === turno) res.innerHTML = `<p class="muted">${escapeHtml(e.message)}</p>`; return; }
    if (yo !== turno) return;
    const re = new RegExp(escRe(escapeHtml(texto)), 'gi');
    const marcar = (s) => escapeHtml(s).replace(re, (m) => `<mark>${m}</mark>`);
    const tareas = d.tareas.map((t) => `
      <button type="button" class="buscar-item" data-tarea="${escapeHtml(t.id)}">
        <span class="tit">📋 ${escapeHtml(t.titulo)} <span class="muted">· ${escapeHtml(t.estado)} · ${escapeHtml(fecha(t.en))}</span></span>
        <small>${marcar(t.extracto)}</small></button>`).join('');
    const mensajes = d.mensajes.map((m) => `
      <button type="button" class="buscar-item" data-agente="${escapeHtml(m.agentId)}">
        <span class="tit">💬 ${escapeHtml(m.agente)} <span class="muted">· ${m.rol === 'user' ? 'tú' : 'respuesta'} · ${escapeHtml(fecha(m.en))}</span></span>
        <small>${marcar(m.extracto)}</small></button>`).join('');
    res.innerHTML = (!tareas && !mensajes) ? '<p class="muted">Nada con ese texto en este proyecto.</p>'
      : (tareas ? `<h4>Tareas</h4>${tareas}` : '') + (mensajes ? `<h4>Conversaciones</h4>${mensajes}` : '');
    res.querySelectorAll('.buscar-item').forEach((b) => {
      b.onclick = async () => {
        dlg.close();
        if (b.dataset.tarea && typeof openWorkNotification === 'function') {
          openWorkNotification({ proyecto: pisoActual, tarea: b.dataset.tarea });
        } else if (b.dataset.agente) {
          await selectAgent(b.dataset.agente);
          if (esMovil()) setView('chat');
        }
      };
    });
  }

  abrir.onclick = () => {
    if (!pisoActual) { alert('Abre un proyecto primero.'); return; }
    dlg.showModal();
    q.select();
    if (q.value.trim().length >= 2) buscar();
  };
  q.oninput = () => { clearTimeout(espera); espera = setTimeout(buscar, 300); };
  q.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(espera); buscar(); } };
})();

// ===================================================== panel del proyecto
//
// Sobre el chat de Jefe Maestro, en lugar del mapa de tareas: cinco
// indicadores del proyecto y atajos (skills, acciones, operaciones). Los
// atajos no envian nada: escriben el encargo en el cuadro para que lo
// completes y lo mandes tu. Se puede plegar a una sola linea.

let panelDatos = null;
let panelPedido = 0;
let panelEnVuelo = false;

// «Full»: el chat de Jefe Maestro a pantalla completa, sin columna de
// especialistas ni panel derecho. No se recuerda al recargar: sin el chat de
// Jefe Maestro abierto no habria boton para salir. Esc tambien sale.
let chatFull = false;
function ponerChatFull(v) {
  chatFull = !!v;
  document.body.classList.toggle('chat-full', chatFull);
  if (chatFull) document.body.classList.remove('panel-ancho');
  document.querySelectorAll('.pp-full').forEach((b) => {
    b.classList.toggle('activo', chatFull);
    b.setAttribute('aria-pressed', String(chatFull));
    b.textContent = chatFull ? '⤡ Salir' : '⛶ Full';
    b.title = chatFull ? 'Volver a la vista normal (Esc)' : 'Pantalla completa: solo el chat con Jefe Maestro, sin columnas';
  });
  setTimeout(() => { if (typeof MATRIZ !== 'undefined') MATRIZ.remedir(); }, 50);
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !chatFull || e.defaultPrevented) return;
  if (document.querySelector('dialog[open]')) return;                  // un dialogo abierto se cierra primero
  const men = document.getElementById('menciones');
  if (men && !men.hidden) return;                                       // la lista de @ tambien
  ponerChatFull(false);
});
// En el telefono empieza plegado: abierto se come medio chat.
let panelPlegado = localStorage.getItem('panelPlegado') !== null
  ? localStorage.getItem('panelPlegado') === '1'
  : window.matchMedia('(max-width:900px)').matches;

const PANEL_ACCIONES = [
  { t: 'Revisar fallos', texto: 'Revisa las tareas que fallaron en este proyecto, dime por qué fallaron y propón cómo arreglarlas.' },
  { t: 'Qué falta', texto: '¿Qué tareas siguen abiertas y qué falta para cerrar cada una?' },
  { t: 'Resumen de hoy', texto: 'Hazme un resumen sencillo de lo que se hizo hoy en este proyecto y de lo que queda pendiente.' },
  { t: 'Revisar el servidor', texto: 'Revisa el estado del servidor del proyecto (servicios, disco, errores recientes) y dime si hay algo raro.' }
];
const PANEL_OPERACIONES = {
  status: 'Ver estado', preflight: 'Comprobar antes de publicar', install: 'Instalar', publish: 'Publicar', start: 'Arrancar'
};

function panelEscribir(texto, { final = true } = {}) {
  const t = $('#send-text');
  if (!t) return;
  t.value = texto;
  t.dispatchEvent(new Event('input'));
  t.focus();
  if (final) t.setSelectionRange(t.value.length, t.value.length);
}

function panelBarras(dias) {
  const max = Math.max(...dias.map((d) => d.usd), 0.01);
  const w = 10;           // se estira al hueco de la tarjeta (preserveAspectRatio none)
  const h = 40;
  return `<svg class="pp-barras" viewBox="0 0 ${dias.length * (w + 3) - 3} ${h}" preserveAspectRatio="none" aria-hidden="true">${dias.map((d, k) => {
    const alto = Math.max(2.5, (d.usd / max) * (h - 1));
    return `<rect x="${k * (w + 3)}" y="${h - alto}" width="${w}" height="${alto}" rx="1" class="${k === dias.length - 1 ? 'hoy' : ''}"><title>${escapeHtml(d.dia)}: $${d.usd.toFixed(2)}</title></rect>`;
  }).join('')}</svg>`;
}

function panelHtml(d) {
  const dinero = (n) => `$${Number(n || 0).toFixed(2)}`;
  const esp = d.teEsperan;
  const ta = d.tareas;
  const cu = d.cuota;
  const resumen = [
    esp.total ? `<b class="aviso">${esp.total}</b> te ${esp.total === 1 ? 'espera' : 'esperan'}` : '',
    `<b>${ta.abiertas}</b> abiertas`,
    `<b>${dinero(d.gasto.hoy)}</b> hoy`,
    cu && cu.usadoPct !== null ? `cuota <b>${cu.usadoPct}%</b>` : ''
  ].filter(Boolean).join(' · ');
  const cab = `
    <div class="pp-cab">
      <button type="button" class="pp-plegar" aria-expanded="${!panelPlegado}" title="${panelPlegado ? 'Abrir' : 'Plegar'} el panel">
        <span class="pp-flecha" aria-hidden="true">${panelPlegado ? '▸' : '▾'}</span> ${escapeHtml(d.proyecto)}</button>
      <span class="pp-resumen">${panelPlegado ? resumen : ''}</span>
      <button type="button" class="pp-mapa" title="Mapa de tareas en Trabajo y avisos">Ver mapa</button>
      <button type="button" class="pp-full${chatFull ? ' activo' : ''}" aria-pressed="${chatFull}" title="${chatFull ? 'Volver a la vista normal (Esc)' : 'Pantalla completa: solo el chat con Jefe Maestro, sin columnas'}">${chatFull ? '⤡ Salir' : '⛶ Full'}</button>
    </div>`;
  if (panelPlegado) return cab;

  const tarjeta = (clase, accion, titulo, valor, sub, extra = '') => `
    <button type="button" class="pp-ind ${clase}" ${accion ? `data-ir="${accion}"` : 'tabindex="-1"'}>
      <span class="pp-tit">${titulo}</span>
      <span class="pp-val">${valor}${extra}</span>
      <span class="pp-sub">${sub}</span>
    </button>`;
  const cuotaVal = !cu ? '—' : cu.usadoPct === null ? 'OK' : `${cu.usadoPct}%`;
  const cuotaSub = !cu ? 'sin datos de la cuenta'
    : cu.usadoPct === null ? escapeHtml(cu.estado || 'sin porcentaje')
    : `ventana ${escapeHtml(cu.ventana || '')}${cu.faltanSeg !== null ? ` · vuelve en ${formatoReloj(cu.faltanSeg)}` : ''}`;
  const cuotaClase = cu && cu.usadoPct !== null ? (cu.usadoPct >= 90 ? 'mal' : cu.usadoPct >= 70 ? 'aviso' : '') : '';
  const indicadores = `<div class="pp-indicadores">
    ${tarjeta(esp.total ? 'aviso' : 'bien', 'lilit', 'Te esperan', esp.total,
      esp.total ? [esp.pruebas && `${esp.pruebas} ${esp.pruebas === 1 ? 'prueba' : 'pruebas'}`, esp.preguntas && `${esp.preguntas} ${esp.preguntas === 1 ? 'pregunta' : 'preguntas'}`].filter(Boolean).join(' · ') : 'nada pendiente')}
    ${tarjeta(ta.falladasHoy ? 'mal' : '', 'mapa', 'Tareas abiertas', ta.abiertas,
      `▶ ${ta.enMarcha} en marcha · ☑ ${ta.hechasHoy} hoy${ta.falladasHoy ? ` · ✕ ${ta.falladasHoy} fallaron` : ''}`)}
    ${tarjeta(d.gasto.tope && d.gasto.semana >= d.gasto.tope ? 'aviso' : '', 'gasto', 'Gasto hoy', dinero(d.gasto.hoy),
      `7 días ${dinero(d.gasto.semana)}${d.gasto.tope ? ` · tope ${dinero(d.gasto.tope)}` : ''}`, panelBarras(d.gasto.dias))}
    ${tarjeta(d.exito.pct !== null && d.exito.pct < 70 ? 'aviso' : '', '', 'Éxito (7 días)', d.exito.pct === null ? '—' : `${d.exito.pct}%`,
      d.exito.cerradas ? `${d.exito.cerradas} cerradas${d.exito.mediaMin !== null ? ` · ${d.exito.mediaMin < 120 ? `${d.exito.mediaMin} min` : `${Math.round(d.exito.mediaMin / 60)} h`} de media` : ''}` : 'aún sin tareas cerradas')}
    ${''/* Tarjeta «Cuota» retirada (2026-12-11): la da mejor el widget flotante de uso */}
  </div>`;

  const grupo = (titulo, botones) => botones ? `<div class="pp-grupo"><span class="pp-gtit">${titulo}</span><div class="pp-botones">${botones}</div></div>` : '';
  // La fila de skills se retiro de la pantalla a peticion del usuario
  // (2026-12-11). /api/panel las sigue devolviendo (d.skills) por si vuelve.
  const acciones = PANEL_ACCIONES.map((a, k) => `<button type="button" class="pp-accion" data-accion="${k}" title="${escapeHtml(a.texto)}">${escapeHtml(a.t)}</button>`).join('')
    + '<button type="button" class="pp-accion pp-equipo" title="Preguntar lo mismo a todo el equipo (antes el botón Equipo de la barra lateral)">📣 A todo el equipo</button>';
  const ops = d.operaciones.filter((o) => PANEL_OPERACIONES[o]).map((o) =>
    `<button type="button" class="pp-op" data-op="${escapeHtml(o)}">${escapeHtml(PANEL_OPERACIONES[o])}</button>`).join('');
  const atajos = `<div class="pp-acciones">
    ${''/* «Pedir a Jefe Maestro» retirado a peticion del usuario (2026-12-11) */}
    ${grupo('Operaciones', ops)}
    <div class="pp-grupo pp-historial" hidden></div>
  </div>`;
  return cab + `<div class="pp-cuerpo">${indicadores}${atajos}</div>`;
}

function panelEnlazar(box, d) {
  box.querySelector('.pp-plegar').onclick = () => {
    panelPlegado = !panelPlegado;
    localStorage.setItem('panelPlegado', panelPlegado ? '1' : '0');
    box.innerHTML = panelHtml(d);
    panelEnlazar(box, d);
    pintarHistorial(box, d.projectId);
  };
  const abrirMapa = () => { const b = $('#work-open'); if (b) b.click(); };
  box.querySelector('.pp-mapa').onclick = abrirMapa;
  box.querySelector('.pp-full').onclick = () => ponerChatFull(!chatFull);
  box.querySelectorAll('.pp-ind[data-ir]').forEach((b) => {
    b.onclick = () => {
      const ir = b.dataset.ir;
      if (ir === 'mapa') return abrirMapa();
      if (ir === 'cuota') { const p = $('#btn-proveedor'); if (p) p.click(); return; }
      const tab = document.querySelector(`.tab[data-tab="${ir === 'gasto' ? 'gasto' : 'lilit'}"]`);
      if (tab) tab.click();
      if (esMovil()) setView('panel');
    };
  });
  box.querySelectorAll('.pp-accion').forEach((b) => {
    b.onclick = () => (b.classList.contains('pp-equipo') ? $('#ask-team').click() : panelEscribir(PANEL_ACCIONES[Number(b.dataset.accion)].texto));
  });
  box.querySelectorAll('.pp-op').forEach((b) => {
    b.onclick = () => panelEscribir(`Ejecuta la operación «${b.dataset.op}» del proyecto (project_exec) con el especialista que la tiene concedida y dime el resultado.`);
  });
}

/**
 * Historial git del proyecto (fase 0 de docs/PLAN_PRODUCTIVIDAD.md): una
 * linea con su estado o el boton «Activar historial». Solo se activa al
 * pulsar; un proyecto que ya era repositorio no se toca.
 */
async function pintarHistorial(box, projectId) {
  const caja = box.querySelector('.pp-historial');
  if (!caja) return;
  let h;
  try { h = await api(`/api/historial?projectId=${encodeURIComponent(projectId)}`); } catch { return; }
  if (!caja.isConnected || projectId !== pisoActual) return;
  const linea = (html) => { caja.innerHTML = `<span class="pp-gtit">Historial</span><div class="pp-hist">${html}</div>`; caja.hidden = false; };
  if (h.sinCarpeta) return;
  if (h.repo) {
    const ult = h.ultimo ? ` · último: «${escapeHtml(h.ultimo.mensaje)}» (${escapeHtml(h.ultimo.hash)})` : ' · sin commits todavía';
    const cambios = h.cambios ? ` · <b>${h.cambios}</b> ${h.cambios === 1 ? 'cambio' : 'cambios'} sin guardar en git` : '';
    const revisar = h.sinRevisar
      ? ` <button type="button" class="pp-op pp-hist-revisar" title="Abrir «Versiones» para revisar qué cambió cada especialista">🔍 ${h.sinRevisar} ${h.sinRevisar === 1 ? 'turno sin revisar' : 'turnos sin revisar'}</button>` : '';
    linea(`<span class="pp-hist-ok">● Activo</span> rama <b>${escapeHtml(h.rama)}</b>${cambios}${ult}${revisar}`);
    const b = caja.querySelector('.pp-hist-revisar');
    if (b) b.onclick = () => { const tab = document.querySelector('.tab[data-tab="versiones"]'); if (tab) tab.click(); };
    return;
  }
  if (h.dentroDe) {
    linea(`<span class="muted">Esta carpeta está dentro de otro repositorio (${escapeHtml(h.dentroDe)}); no se crea uno anidado.</span>`);
    return;
  }
  if (h.error) { linea(`<span class="muted">No se pudo leer: ${escapeHtml(h.error)}</span>`); return; }
  linea(`<span class="muted">Sin historial: no se puede volver atrás si un especialista rompe algo.</span>
    <button type="button" class="pp-op pp-hist-activar" title="git init en ${escapeHtml(h.ruta || '')}, .gitignore y primer commit">Activar historial</button>`);
  const btn = caja.querySelector('.pp-hist-activar');
  btn.onclick = async () => {
    btn.disabled = true; btn.textContent = 'Activando…';
    const activar = (forzar) => api('/api/historial/activar', { method: 'POST', body: JSON.stringify({ projectId, forzar }) });
    try {
      let r = await activar(false);
      if (!r.creado && r.grande && confirm(`La carpeta del proyecto es grande (${bytesHumanos(r.bytes)} sin contar node_modules, dist, build ni adjuntos).\n\nEl primer commit puede tardar y ocupar disco. ¿Activar igualmente?`)) r = await activar(true);
      if (!r.creado && !r.grande) alert(`No se activó: ${r.motivo}`);
    } catch (e) { alert(`No se pudo activar el historial: ${e.message}`); }
    pintarHistorial(box, projectId);
  };
}

// ------------------------------------------------------------ versiones
//
// Pestaña «Versiones» (fase 1 de docs/PLAN_PRODUCTIVIDAD.md): un punto por
// cada turno que cambio archivos del proyecto, con «Volver a antes de este
// turno» y «Volver a como quedó». Antes de volver se guarda el estado
// actual, asi que toda vuelta atras se puede deshacer.

let versionesPedido = 0;
let versionesProyecto = null;
const VS_ESTADO = { A: ['nuevo', 'A'], M: ['cambiado', 'M'], D: ['borrado', 'B'], T: ['cambiado', 'M'] };

function fechaCorta(iso) {
  const d = new Date(iso);
  const hoy = new Date();
  const hora = d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === hoy.toDateString() ? `hoy ${hora}` : `${d.toLocaleDateString('es', { day: 'numeric', month: 'short' })} ${hora}`;
}

function filaPunto(p, ocupado, todos = []) {
  const archivos = p.archivos.map((a) => {
    const [txt, letra] = VS_ESTADO[a.estado] || VS_ESTADO.M;
    return `<li><span class="vs-letra vs-${letra}" title="${txt}">${letra}</span> ${escapeHtml(a.ruta)}</li>`;
  });
  const lista = archivos.length <= 5
    ? `<ul class="vs-archivos">${archivos.join('')}</ul>`
    : `<ul class="vs-archivos">${archivos.slice(0, 4).join('')}</ul>
       <details class="vs-mas"><summary>y ${p.n - 4} más</summary><ul class="vs-archivos">${archivos.slice(4).join('')}${p.n > p.archivos.length ? `<li class="muted">… (${p.n - p.archivos.length} sin listar)</li>` : ''}</ul></details>`;
  const dis = ocupado ? ' disabled' : '';
  if (p.tipo === 'restauracion') {
    const det = p.detalle || {};
    const deshace = (todos.find((x) => x.id === det.destino) || {}).tipo === 'restauracion' && det.cual !== 'despues';
    const titulo = det.cual === 'descarte'
      ? `✕ <b>Descartado</b> el turno del punto #${det.destino} (solo sus archivos)`
      : deshace ? `↶ <b>Deshecha la vuelta atrás</b> #${det.destino}`
        : `↶ <b>Vuelta atrás</b> al punto #${det.destino} (${det.cual === 'despues' ? 'como quedó' : 'antes del turno'})`;
    return `<div class="vs-punto vs-vuelta">
      <div class="vs-cab"><span>${titulo}</span><span class="muted">#${p.id} · ${fechaCorta(p.created_at)}</span></div>
      <div class="vs-n">${p.n} ${p.n === 1 ? 'archivo' : 'archivos'}</div>${lista}
      <div class="vs-botones"><button type="button" data-vs-volver="${p.id}" data-vs-cual="antes"${dis} title="Dejar los archivos como estaban justo antes de esta vuelta atrás">Deshacer esta vuelta atrás</button></div>
    </div>`;
  }
  const simult = p.detalle && p.detalle.simultaneos && p.detalle.simultaneos.length
    ? `<div class="vs-aviso">⚠ A la vez trabajaba${p.detalle.simultaneos.length > 1 ? 'n' : ''}: ${p.detalle.simultaneos.map(escapeHtml).join(', ')}. Sus cambios pueden estar mezclados con estos.</div>` : '';
  return `<div class="vs-punto">
    <div class="vs-cab"><span class="caritas">${caraDe(p.agent_id, p.agent_name || '?')} <b>${escapeHtml(p.agent_name || 'Especialista')}</b></span>
      <span class="muted">#${p.id} · ${fechaCorta(p.created_at)}</span></div>
    <div class="vs-n">${p.n} ${p.n === 1 ? 'archivo cambiado' : 'archivos cambiados'}
      <span class="vs-rev vs-rev-${p.revision || 'pendiente'}">${{ aprobado: '✓ revisado', descartado: '✕ descartado' }[p.revision] || 'sin revisar'}</span>${chipRevisor(p.revisor)}</div>${lista}${simult}
    <div class="vs-botones">
      <button type="button" class="vs-revisar" data-vs-revisar="${p.id}" title="Ver qué cambió, comentar líneas, aprobar o descartar este turno">🔍 Revisar cambios (${p.n})</button>
      <button type="button" data-vs-volver="${p.id}" data-vs-cual="antes"${dis} title="Dejar TODO el proyecto como estaba antes de este turno (también deshace lo posterior)">↶ Volver a antes de este turno</button>
      <button type="button" data-vs-volver="${p.id}" data-vs-cual="despues"${dis} title="Dejar TODO el proyecto como quedó al terminar este turno">Volver a como quedó</button>
    </div>
  </div>`;
}

// Especialista revisor (fase 4): estado de su revision en cada turno.
function chipRevisor(r) {
  if (!r) return '';
  if (r.pendientes) return ` <span class="vs-rev vs-rev-hallazgos${r.altas ? ' vs-rev-grave' : ''}" title="Hallazgos del revisor sin decidir">⚠ ${r.pendientes} ${r.pendientes === 1 ? 'hallazgo' : 'hallazgos'}</span>`;
  const TXT = { en_cola: '🔍 revisando…', hecha: '🔍 revisor: sin pendientes', mal_formada: '🔍 respuesta sin formato', error: '🔍 revisión fallida', sin_cupo: '🔍 sin cupo', omitida: '🔍 sin revisar (autor)' };
  return TXT[r.estado] ? ` <span class="vs-rev vs-rev-r-${r.estado}">${TXT[r.estado]}</span>` : '';
}

// Arriba de «Versiones»: quien revisa y si lo hace solo tras cada turno.
let revisorEspecialistas = { proyecto: null, lista: [] };
function barraRevisor(cfg) {
  if (!cfg) return '';
  const lista = revisorEspecialistas.proyecto === pisoActual ? revisorEspecialistas.lista : (cfg.revisor ? [cfg.revisor] : []);
  const opciones = ['<option value="">— nadie —</option>']
    .concat(lista.map((a) => `<option value="${escapeHtml(a.id)}"${a.id === cfg.revisorId ? ' selected' : ''}>${escapeHtml(a.name)}${a.modelo ? ` · ${escapeHtml(a.modelo)}` : a.proveedor ? ` · ${escapeHtml(a.proveedor)}` : ''}</option>`));
  return `<div class="vs-revisor">
    <label>🔍 Revisor <select data-vs-revisor title="Quién revisa los turnos de los demás (solo lectura)">${opciones.join('')}</select></label>
    <label><select data-vs-revisor-modo title="«a mano»: botón «Pedir revisión»; «automático»: tras cada turno con cambios">
      <option value="mano"${cfg.modo !== 'auto' ? ' selected' : ''}>a mano</option>
      <option value="auto"${cfg.modo === 'auto' ? ' selected' : ''}>automático</option></select></label>
    <span class="muted vs-revisor-ayuda">Mejor uno con otro modelo que el autor (créalo con «+ Nuevo especialista»).</span>
  </div>`;
}

function enlazarBarraRevisor(box) {
  const sel = box.querySelector('[data-vs-revisor]');
  const modo = box.querySelector('[data-vs-revisor-modo]');
  if (!sel || !modo) return;
  const projectId = pisoActual;
  // La lista completa de especialistas se pide aparte (una vez por proyecto).
  if (revisorEspecialistas.proyecto !== projectId) {
    api(`/api/revisor?projectId=${encodeURIComponent(projectId)}`).then((d) => {
      revisorEspecialistas = { proyecto: projectId, lista: d.especialistas || [] };
      if (pisoActual === projectId && sel.isConnected) sel.outerHTML = barraRevisor(d).match(/<select data-vs-revisor [^>]*>[\s\S]*?<\/select>/)[0];
      const nuevo = box.querySelector('[data-vs-revisor]');
      if (nuevo) nuevo.onchange = guardar;
    }).catch(() => { /* se queda con lo que hay */ });
  }
  async function guardar() {
    const s = box.querySelector('[data-vs-revisor]');
    try {
      await api('/api/revisor', { method: 'POST', body: JSON.stringify({ projectId, revisorId: s.value || null, modo: modo.value }) });
    } catch (e) { alert(`No se pudo guardar el revisor: ${e.message}`); }
    pintarVersiones(true);
  }
  sel.onchange = guardar;
  modo.onchange = guardar;
}

async function pintarVersiones(forzar = false) {
  const box = $('#tab-versiones');
  if (!box) return;
  if (!pisoActual) { box.innerHTML = '<p class="muted">Elige un proyecto.</p>'; return; }
  if (!forzar && versionesProyecto === pisoActual && Date.now() - versionesPedido < 8000) return;
  versionesPedido = Date.now();
  versionesProyecto = pisoActual;
  let d;
  try { d = await api(`/api/puntos?projectId=${encodeURIComponent(pisoActual)}`); } catch (e) { box.innerHTML = `<p class="muted">No se pudo leer: ${escapeHtml(e.message)}</p>`; return; }
  if (!d.historial) {
    box.innerHTML = `<p class="muted">Este proyecto no tiene historial. Actívalo en el panel del proyecto (chat de Jefe Maestro, fila «Historial»).
      Desde entonces, antes y después de cada turno de un especialista se guarda un punto al que puedes volver.</p>`;
    return;
  }
  const aviso = (d.ocupado ? `<div class="vs-aviso">${escapeHtml(d.ocupado)} está trabajando: para volver atrás, espera a que termine.</div>` : '')
    + (d.sinRevisar ? `<div class="vs-sin-revisar">🔍 <b>${d.sinRevisar}</b> ${d.sinRevisar === 1 ? 'turno sin revisar' : 'turnos sin revisar'}
      <button type="button" class="vs-aprobar-todos" title="Marcar como revisados todos los turnos pendientes. No cambia archivos ni hace commit.">✓ Aprobar todos (${d.sinRevisar})</button></div>` : '');
  box.innerHTML = barraRevisor(d.revisor) + aviso + (d.puntos.length
    ? d.puntos.map((p) => filaPunto(p, !!d.ocupado, d.puntos)).join('')
    : '<p class="muted">Historial activo. Todavía ningún turno ha cambiado archivos del proyecto: cuando pase, aparecerá aquí.</p>')
    + '<p class="muted vs-pie">Se guardan los puntos de los últimos 14 días o los 200 más recientes. Lo que ignora git (.env, node_modules…) nunca se toca.</p>';
  enlazarBarraRevisor(box);
  box.querySelectorAll('[data-vs-volver]').forEach((b) => { b.onclick = () => volverAPunto(Number(b.dataset.vsVolver), b.dataset.vsCual); });
  box.querySelectorAll('[data-vs-revisar]').forEach((b) => { b.onclick = () => revisarTurno(Number(b.dataset.vsRevisar)); });
  const todos = box.querySelector('.vs-aprobar-todos');
  if (todos) todos.onclick = () => aprobarTodos(d.sinRevisar);
}

/** «✓ Aprobar todos»: un solo paso para dar por revisados los turnos pendientes. */
async function aprobarTodos(n) {
  const projectId = pisoActual;
  if (!confirm(`¿Dar por revisados los ${n} turnos pendientes de este proyecto?\n\nSolo se marcan como revisados: no se cambia ningún archivo ni se hace commit.`)) return;
  try {
    await api('/api/puntos/revisar-todos', { method: 'POST', body: JSON.stringify({ projectId }) });
  } catch (e) { return alert(`No se pudieron aprobar: ${e.message}`); }
  if (projectId !== pisoActual) return;
  cachePuntosChat.t = 0;
  pintarVersiones(true);
  actualizarBotonesRevision(true);
  pintarPanelProyecto(true);
}

/** Abre la revision de un turno (public/revision.js) y refresca lo que depende de ella al cerrar o decidir. */
async function revisarTurno(puntoId) {
  if (typeof window.abrirRevision !== 'function') return alert('La revisión no está cargada: recarga la página.');
  const projectId = pisoActual;
  try {
    await window.abrirRevision(projectId, puntoId, { alCambiar: () => { cachePuntosChat.t = 0; pintarVersiones(true); actualizarBotonesRevision(true); } });
  } catch (e) { alert(`No se pudo abrir la revisión: ${e.message}`); }
}

// Debajo de cada respuesta cuyo turno cambio archivos: «Revisar cambios (N)».
let cachePuntosChat = { t: 0, proyecto: null, puntos: [] };
async function actualizarBotonesRevision(forzar) {
  const filas = [...document.querySelectorAll('#messages .msg.assistant[data-turn]')];
  if (!filas.length || !pisoActual) return;
  if (forzar || cachePuntosChat.proyecto !== pisoActual || Date.now() - cachePuntosChat.t > 8000) {
    try {
      const d = await api(`/api/puntos?projectId=${encodeURIComponent(pisoActual)}`);
      cachePuntosChat = { t: Date.now(), proyecto: pisoActual, puntos: d.historial ? d.puntos : [] };
    } catch { return; }
  }
  const porTurno = new Map(cachePuntosChat.puntos.filter((x) => x.tipo === 'turno' && x.turn_id).map((x) => [x.turn_id, x]));
  for (const fila of filas) {
    const punto = porTurno.get(Number(fila.dataset.turn));
    let b = fila.querySelector('.msg-revisar');
    if (!punto) { if (b) b.remove(); continue; }
    if (!b) {
      b = document.createElement('button');
      b.type = 'button';
      b.className = 'msg-revisar';
      fila.appendChild(b);
    }
    const marca = { aprobado: ' · ✓ revisado', descartado: ' · ✕ descartado' }[punto.revision] || '';
    b.textContent = `🔍 Revisar cambios (${punto.n} ${punto.n === 1 ? 'archivo' : 'archivos'})${marca}${punto.revisor && punto.revisor.pendientes ? ` · ⚠ ${punto.revisor.pendientes} del revisor` : punto.revisor && punto.revisor.estado === 'en_cola' ? ' · revisando…' : ''}`;
    b.onclick = () => revisarTurno(punto.id);
  }
}

async function volverAPunto(id, cual) {
  const projectId = pisoActual;
  const cuerpo = (extra = {}) => JSON.stringify({ projectId, id, cual, ...extra });
  let v;
  try { v = await api('/api/puntos/vista', { method: 'POST', body: cuerpo() }); } catch (e) { return alert(`No se pudo preparar: ${e.message}`); }
  if (v.ocupado) return alert(`${v.ocupado} está trabajando en este proyecto: espera a que termine o detenlo antes de volver atrás.`);
  if (!v.n) return alert('Los archivos ya están exactamente así: no hay nada que cambiar.');
  const QUE = { A: 'se recupera', M: 'cambia', T: 'cambia', D: 'se borra' };
  const lineas = v.archivos.slice(0, 15).map((a) => `  ${QUE[a.estado] || 'cambia'}: ${a.ruta}`).join('\n');
  const destino = cual === 'despues' ? `como quedó el punto #${id}` : `antes del punto #${id}`;
  if (!confirm(`Volver a ${destino}.\n\nCambiarán ${v.n} ${v.n === 1 ? 'archivo' : 'archivos'}:\n${lineas}${v.n > 15 ? `\n  … y ${v.n - 15} más` : ''}\n\nAntes se guarda el estado actual: podrás deshacerlo desde esta misma lista. Lo que ignora git (.env, node_modules…) no se toca.`)) return;
  try {
    const r = await api('/api/puntos/volver', { method: 'POST', body: cuerpo() });
    alert(`Hecho: ${r.escritos} ${r.escritos === 1 ? 'archivo reescrito' : 'archivos reescritos'}, ${r.borrados} ${r.borrados === 1 ? 'borrado' : 'borrados'}. Si no era esto, pulsa «Deshacer esta vuelta atrás».`);
  } catch (e) { alert(`No se pudo volver atrás: ${e.message}`); }
  pintarVersiones(true);
}

async function pintarPanelProyecto(forzar = false) {
  const box = $('#panel-proyecto');
  if (!box) return;
  const jefe = agents.find((a) => a.id === selected && a.es_arquitecto);
  box.hidden = !jefe || !pisoActual;
  // Sin el chat de Jefe Maestro no hay boton para salir: se sale solo.
  if (box.hidden && chatFull) ponerChatFull(false);
  if (box.hidden || panelEnVuelo) return;
  // Se refresca cada 20 s como mucho, o al abrir el chat de Jefe Maestro.
  const mismo = panelDatos && panelDatos.projectId === pisoActual;
  if (!forzar && mismo && Date.now() - panelPedido < 20000) return;
  panelEnVuelo = true;
  panelPedido = Date.now();
  try {
    const d = await api(`/api/panel?projectId=${encodeURIComponent(pisoActual)}`);
    if (d.projectId !== pisoActual) return;
    panelDatos = d;
    box.innerHTML = panelHtml(d);
    panelEnlazar(box, d);
    pintarHistorial(box, d.projectId);
  } catch { /* se reintenta en el siguiente ciclo */ }
  finally { panelEnVuelo = false; }
}

// ------------------------------------------------------------ avance
//
// Pestaña «Avance»: descargas, compilaciones, copias, instalaciones y
// pruebas en marcha. Para decidir de un vistazo si esperar o intervenir.
// El % es REAL solo cuando el servidor ve un archivo recorriendose; por
// tiempo es una estimacion y se dice.

const AVANCE_TIPO = {
  descarga: ['⬇️', 'Descarga'], compilacion: ['🛠️', 'Compilación'], copia: ['📄', 'Copia'],
  instalacion: ['📦', 'Instalación'], pruebas: ['🧪', 'Pruebas'], otro: ['⚙️', 'Comando']
};
const AVANCE_ESTADO = {
  avanzando: ['🟢', 'Avanzando: puedes esperar'],
  lento: ['🟡', 'Más lento de lo normal, pero sigue activo'],
  atascado: ['🔴', 'Parece atascado: revísalo']
};
const AVANCE_MIN_MS = 2000;    // lo mas corto no se pinta: solo parpadearia
let avanceUltimo = null;

function durHumana(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

function bytesHumanos(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024; let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toLocaleString('es', { maximumFractionDigits: v < 10 ? 1 : 0 })} ${u[i]}`;
}

function tarjetaAvance(c) {
  const [ico, tipo] = AVANCE_TIPO[c.tipo] || AVANCE_TIPO.otro;
  const [punto, estado] = AVANCE_ESTADO[c.estado] || AVANCE_ESTADO.avanzando;
  const pct = c.pct == null ? null : Math.max(0, Math.min(100, c.pct));
  const barra = pct == null
    ? '<div class="av-barra indet"><i></i></div>'
    : `<div class="av-barra ${c.pctTipo === 'estimado' ? 'estimada' : ''}"><i style="width:${pct}%"></i></div>`;
  const pctTxt = pct == null ? 'sin %'
    : c.pctTipo === 'real' ? `${pct} %` : `≈ ${pct} % estimado`;

  const tiempos = [`lleva ${durHumana(c.lleva)}`];
  if (c.habitual) tiempos.push(`suele tardar ~${durHumana(c.habitual)}`);
  else if (c.pctTipo !== 'real') tiempos.push('primera vez: aún no sé cuánto tarda');
  if (c.faltan != null && c.estado !== 'atascado') tiempos.push(c.faltan > 0 ? `faltan ~${durHumana(c.faltan)}` : 'ya debería terminar');

  const medida = [];
  if (c.medido) {
    if (c.cpu != null) medida.push(`CPU ${c.cpu} %`);
    if (c.io != null) medida.push(`disco/red ${bytesHumanos(c.io)}/s`);
    if (c.archivo) {
      medida.push(c.archivo.modo === 'lee'
        ? `${escapeHtml(c.archivo.nombre)}: ${bytesHumanos(c.archivo.pos)} de ${bytesHumanos(c.archivo.tam)}`
        : `${escapeHtml(c.archivo.nombre)}: ${bytesHumanos(c.archivo.tam)}${c.velocidad ? ` (+${bytesHumanos(c.velocidad)}/s)` : ''}`);
    }
    if (c.memoria) medida.push(`RAM ${bytesHumanos(c.memoria)}`);
    if (c.sinActividad >= 30000) medida.push(`<b>sin actividad hace ${durHumana(c.sinActividad)}</b>`);
  }

  return `<div class="av-tarjeta ${c.estado}">
    <div class="av-cab"><span class="av-tipo">${ico} ${tipo}</span>
      <span class="av-quien">${caraDe(c.agentId, c.agente)} ${escapeHtml(c.agente)}</span></div>
    <div class="av-orden" title="${escapeHtml(c.orden)}">$ ${escapeHtml(c.orden)}</div>
    ${barra}
    <div class="av-pct"><b>${pctTxt}</b> · ${tiempos.join(' · ')}</div>
    ${medida.length ? `<div class="av-medida">${medida.join(' · ')}</div>` : ''}
    <div class="av-pie"><span class="av-estado">${punto} ${estado}</span>
      <span class="av-acciones"><button type="button" data-av-ver="${escapeHtml(c.agentId)}">Ver chat</button>
      <button type="button" class="peligro" data-av-parar="${escapeHtml(c.agentId)}" data-av-nombre="${escapeHtml(c.agente)}">Detener</button></span></div>
  </div>`;
}

function pintarAvance(d) {
  const host = $('#tab-avance');
  if (!host) return;
  const vivos = d.comandos.filter((c) => c.lleva >= AVANCE_MIN_MS);
  const nota = d.medicion === 'tiempo'
    ? '<p class="muted av-nota">Este servidor no deja medir los procesos: el avance es solo por tiempo.</p>' : '';
  const cuerpo = vivos.length ? vivos.map(tarjetaAvance).join('')
    : `<p class="muted">Nada en marcha ahora. Cuando un especialista lance una descarga, compilación, copia, instalación o pruebas, aquí verás cuánto lleva, cuánto suele tardar y si sigue vivo.</p>`;
  const recientes = d.recientes.length ? `<h4 class="av-sub">Terminados hace poco</h4>${d.recientes.map((r) => {
    const [ico] = AVANCE_TIPO[r.tipo] || AVANCE_TIPO.otro;
    const cmp = r.habitual ? ` <span class="muted">(suele ~${durHumana(r.habitual)})</span>` : '';
    const marca = r.cortado ? '⏹' : r.ok ? '✓' : '✗';
    return `<div class="av-reciente ${r.ok ? '' : 'mal'}" title="${escapeHtml(r.orden)}">${marca} ${ico} <b>${durHumana(r.ms)}</b>${cmp} · ${escapeHtml(r.agente)} · <code>${escapeHtml(r.orden.slice(0, 80))}</code></div>`;
  }).join('')}` : '';
  host.innerHTML = nota + cuerpo + recientes;
}

function contarAvance(d) {
  const el = $('#avance-cuenta');
  const tab = document.querySelector('.tab[data-tab="avance"]');
  if (!el || !tab) return;
  const vivos = d ? d.comandos.filter((c) => c.lleva >= AVANCE_MIN_MS) : [];
  el.hidden = !vivos.length;
  el.textContent = vivos.length ? ` ${vivos.length}` : '';
  const peor = vivos.some((c) => c.estado === 'atascado') ? 'atascado' : vivos.some((c) => c.estado === 'lento') ? 'lento' : '';
  tab.classList.toggle('av-atascado', peor === 'atascado');
  tab.classList.toggle('av-lento', peor === 'lento');
}

async function refrescarAvance(visible) {
  if (!pisoActual) return;
  try {
    avanceUltimo = await api(`/api/avance?projectId=${encodeURIComponent(pisoActual)}`);
  } catch { return; }
  contarAvance(avanceUltimo);
  if (visible) pintarAvance(avanceUltimo);
}

// Un solo manejador para los botones: la pestaña se repinta entera cada pocos segundos.
(function accionesAvance() {
  const host = $('#tab-avance');
  if (!host) return;
  host.addEventListener('click', async (e) => {
    const ver = e.target.closest('[data-av-ver]');
    if (ver) { selectAgent(ver.dataset.avVer); return; }
    const parar = e.target.closest('[data-av-parar]');
    if (!parar) return;
    if (!confirm(`¿Detener el turno de ${parar.dataset.avNombre}? Se corta lo que está haciendo ahora.`)) return;
    parar.disabled = true;
    try { await api(`/api/agents/${encodeURIComponent(parar.dataset.avParar)}/stop`, { method: 'POST' }); } catch { /* se ve en el siguiente refresco */ }
    renderPanel();
  });
})();

// ------------------------------------------------- botones flotantes movibles
//
// «Sistema», «Orquestador» y «Trabajo y avisos» se pueden arrastrar a
// cualquier sitio de la ventana. La posicion se guarda en proporcion a la
// ventana (asi sigue en su sitio si DisplayFusion la cambia de tamaño) y por
// servidor. Clic derecho: vuelve a su sitio de siempre.

(function botonesMovibles() {
  const caja = document.querySelector('.work-actions');
  if (!caja) return;
  const CLAVE = 'v4-pos-botones';
  const UMBRAL = 5;
  let pos = {};
  try { pos = JSON.parse(localStorage.getItem(CLAVE) || '{}') || {}; } catch { pos = {}; }
  const guardar = () => { try { localStorage.setItem(CLAVE, JSON.stringify(pos)); } catch { /* sin almacenamiento */ } };
  const botones = [...caja.querySelectorAll('.work-open')].filter((b) => b.id);

  const colocar = (b) => {
    const p = pos[b.id];
    if (!p) { b.classList.remove('movido'); b.style.left = ''; b.style.top = ''; return; }
    b.classList.add('movido');
    const libreX = Math.max(0, window.innerWidth - b.offsetWidth);
    const libreY = Math.max(0, window.innerHeight - b.offsetHeight);
    b.style.left = `${Math.round(Math.min(1, Math.max(0, p.fx)) * libreX)}px`;
    b.style.top = `${Math.round(Math.min(1, Math.max(0, p.fy)) * libreY)}px`;
  };

  let arrastre = null;
  let anularClic = false;

  for (const b of botones) {
    b.title = `${b.title ? `${b.title} · ` : ''}Arrástralo para moverlo · clic derecho: devolverlo a su sitio`;
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const r = b.getBoundingClientRect();
      arrastre = { b, x0: e.clientX, y0: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, movido: false, id: e.pointerId };
      // Captura desde el principio: si no, un movimiento rapido llega al
      // elemento que haya debajo del puntero y el boton no se entera.
      try { b.setPointerCapture(e.pointerId); } catch { /* puntero ya suelto */ }
    });
    b.addEventListener('pointermove', (e) => {
      if (!arrastre || arrastre.b !== b || arrastre.id !== e.pointerId) return;
      if (!arrastre.movido && Math.hypot(e.clientX - arrastre.x0, e.clientY - arrastre.y0) < UMBRAL) return;
      if (!arrastre.movido) { arrastre.movido = true; b.classList.add('movido', 'arrastrando'); }
      const x = Math.min(Math.max(0, e.clientX - arrastre.dx), window.innerWidth - b.offsetWidth);
      const y = Math.min(Math.max(0, e.clientY - arrastre.dy), window.innerHeight - b.offsetHeight);
      b.style.left = `${x}px`;
      b.style.top = `${y}px`;
    });
    const soltar = (e) => {
      if (!arrastre || arrastre.b !== b) return;
      if (b.hasPointerCapture(e.pointerId)) b.releasePointerCapture(e.pointerId);
      if (arrastre.movido) {
        b.classList.remove('arrastrando');
        const r = b.getBoundingClientRect();
        pos[b.id] = {
          fx: r.left / Math.max(1, window.innerWidth - r.width),
          fy: r.top / Math.max(1, window.innerHeight - r.height)
        };
        guardar();
        anularClic = true;          // soltar no debe abrir el panel
        // Si el navegador no manda ese clic, el siguiente de verdad no se pierde.
        setTimeout(() => { anularClic = false; }, 400);
      }
      arrastre = null;
    };
    b.addEventListener('pointerup', soltar);
    b.addEventListener('pointercancel', soltar);
    b.addEventListener('contextmenu', (e) => {
      if (!pos[b.id]) return;
      e.preventDefault();
      delete pos[b.id];
      guardar();
      colocar(b);
    });
  }

  // En captura sobre la caja: llega antes que el onclick del propio boton.
  caja.addEventListener('click', (e) => {
    if (!anularClic) return;
    anularClic = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  const recolocar = () => botones.forEach(colocar);
  window.addEventListener('resize', recolocar);
  recolocar();
  // El texto del boton cambia (p. ej. «Necesita tu prueba (2)») y con el su
  // ancho: se vuelve a encajar para que no se salga de la ventana.
  new MutationObserver(recolocar).observe(caja, { subtree: true, characterData: true, childList: true });
})();

// ------------------------------------------------- widget flotante de uso
//
// Un boton flotante (movible como los demas) con la ventana de uso de la
// cuenta asignada al proyecto: barra, % usado, lo que queda y cuando se
// reinicia. Clic: tarjeta con todas las ventanas. El % solo sale cuando la
// cuenta lo informa (Codex siempre; Claude a veces solo estado y reinicio).

let usoDatos = null;
let usoRecibido = 0;

function usoColor(pct) {
  if (pct == null) return 'var(--muted)';
  return pct >= 85 ? 'var(--mal)' : pct >= 60 ? '#ffb020' : 'var(--accent2)';
}

function usoFecha(seg) {
  if (!seg) return '';
  return new Date(seg * 1000).toLocaleString('es', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function usoFaltan(l) {
  if (l.faltan_seg == null) return null;
  return Math.max(0, l.faltan_seg - Math.floor((Date.now() - usoRecibido) / 1000));
}

function usoPrincipal(d) {
  if (!d || !d.limites.length) return null;
  return d.limites.find((l) => l.tipo === 'five_hour') || d.limites[0];
}

function pintarUsoWidget() {
  const b = $('#uso-open');
  if (!b) return;
  const txt = b.querySelector('.uso-txt');
  const l = usoPrincipal(usoDatos);
  if (!l) {
    txt.textContent = usoDatos ? 'uso: sin datos' : 'uso…';
    b.classList.remove('agotado', 'critico');
    return;
  }
  const pct = l.usado_pct;
  const cuando = usoFecha(l.reinicia_en);
  // Con dos proveedores en el proyecto, se dice de cual es el dato.
  const pre = usoDatos.proveedores && usoDatos.proveedores.length > 1 ? `${({ codex: 'Codex', deepseek: 'DeepSeek' })[usoDatos.proveedor] || 'Claude'} · ` : '';
  // Compacto: solo lo que queda y cuando se reinicia (el detalle, en la tarjeta).
  txt.textContent = pct == null
    ? `${pre}${l.estado === 'rejected' ? 'agotado' : 'sin %'}${cuando ? ` · ${cuando}` : ''}`
    : `${pre}${Math.max(0, 100 - pct)}%${cuando ? ` · ${cuando}` : ''}`;
  const agotado = l.estado === 'rejected' || (pct != null && pct >= 100);
  b.classList.toggle('agotado', agotado);
  // Pasado el 90 % usado: rojo palpitante.
  b.classList.toggle('critico', agotado || (pct != null && pct > 90));
}

function pintarUsoCard() {
  const c = $('#uso-card');
  if (!c || c.hidden) return;
  const d = usoDatos;
  const grupos = d ? (d.proveedores || [{ proveedor: d.proveedor, cuenta: d.cuenta, limites: d.limites, especialistas: [] }]) : [];
  // Un bloque por proveedor en uso (un proyecto puede tener especialistas de los dos).
  const bloque = (g) => {
    const nombre = ({ codex: 'ChatGPT (Codex)', deepseek: 'DeepSeek' })[g.proveedor] || 'Claude';
    const cuenta = g.cuenta ? `${escapeHtml(g.cuenta.etiqueta)}${g.cuenta.email ? ` · ${escapeHtml(g.cuenta.email)}` : ''}${g.cuenta.plan ? ` · ${escapeHtml(g.cuenta.plan)}` : ''}` : 'sesión propia del proyecto';
    const quien = g.especialistas && g.especialistas.length ? `<div class="uso-nota">la usan: ${escapeHtml(g.especialistas.join(', '))}</div>` : '';
    const filas = g.limites.length ? g.limites.map((l) => {
      const pct = l.usado_pct;
      const f = usoFaltan(l);
      return `<div class="uso-fila">
        <div class="uso-cab"><b>${escapeHtml(l.etiqueta)}</b><span>${pct == null ? (l.estado === 'rejected' ? 'agotado' : 'sin % (Claude solo lo da cerca del límite)') : `${pct}% · queda ${Math.max(0, 100 - pct)}%`}</span></div>
        <div class="uso-barra grande"><i style="width:${pct == null ? 0 : Math.min(100, pct)}%;background:${usoColor(pct)}"></i></div>
        <div class="uso-nota">${l.reinicia_en ? `reinicia ${escapeHtml(usoFecha(l.reinicia_en))}${f != null ? ` (en ${formatoReloj(f)})` : ''}` : 'sin hora de reinicio'}${l.sobreuso ? ' · usando sobreconsumo' : ''}</div>
      </div>`;
    }).join('') : `<p class="muted">${g.cuenta && g.cuenta.plan === 'API key' ? 'Cuenta de pago: sin ventanas de uso. El gasto de hoy y sus límites están en Orquestador → Cuentas.' : 'Sin datos aún: llegan cuando un especialista trabaja con esta cuenta.'}</p>`;
    return `<div class="uso-grupo"><div class="uso-prov"><b>${nombre}</b> · ${cuenta}</div>${quien}${filas}</div>`;
  };
  c.innerHTML = `<div class="uso-tit"><span>Uso de las cuentas del proyecto</span><button type="button" class="uso-cerrar" aria-label="Cerrar">✕</button></div>`
    + (grupos.length ? grupos.map(bloque).join('') : '<p class="muted">cargando…</p>');
  c.querySelector('.uso-cerrar').onclick = () => { c.hidden = true; };
}

function colocarUsoCard() {
  const c = $('#uso-card');
  const b = $('#uso-open');
  if (!c || !b || c.hidden) return;
  const r = b.getBoundingClientRect();
  const w = c.offsetWidth;
  const h = c.offsetHeight;
  const x = Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8);
  const y = r.top - h - 8 >= 8 ? r.top - h - 8 : Math.min(r.bottom + 8, window.innerHeight - h - 8);
  c.style.left = `${x}px`;
  c.style.top = `${y}px`;
}

async function refrescarUso() {
  if (!pisoActual) return;
  try {
    usoDatos = await api(`/api/uso?projectId=${encodeURIComponent(pisoActual)}${selected ? `&agentId=${encodeURIComponent(selected)}` : ''}`);
    usoRecibido = Date.now();
  } catch { return; }
  pintarUsoWidget();
  pintarUsoCard();
  colocarUsoCard();
}

(function widgetUso() {
  const b = $('#uso-open');
  const c = $('#uso-card');
  if (!b || !c) return;
  b.addEventListener('click', () => {
    c.hidden = !c.hidden;
    pintarUsoCard();
    colocarUsoCard();
  });
  window.addEventListener('resize', colocarUsoCard);
  setInterval(refrescarUso, 30000);
  setInterval(() => { if (!c.hidden) pintarUsoCard(); }, 1000);
  setTimeout(refrescarUso, 1500);
})();

boot();

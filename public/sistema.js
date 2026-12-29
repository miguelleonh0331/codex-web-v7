'use strict';
/*
 * Chat de sistema: un agente autonomo con root, sin proyecto ni especialistas.
 * Todo el texto que viene del servidor se pinta con textContent: la salida de
 * un comando puede contener cualquier cosa.
 */
const $ = (s) => document.querySelector(s);
const TOKEN = localStorage.getItem('v4token') || new URL(location.href).searchParams.get('token') || '';

async function api(ruta, { method = 'GET', body } = {}, reintento = false) {
  const res = await fetch(ruta, {
    method,
    headers: { 'content-type': 'application/json', 'x-v4-token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const datos = await res.json().catch(() => ({}));
  // El modo Sistema es del administrador: sin sesion (o caducada) se pide la clave y se repite una vez.
  if (res.status === 403 && datos.codigo === 'admin' && !reintento && window.ADMIN && await ADMIN.pedir('El modo Sistema es solo del administrador', 'sistema')) {
    return api(ruta, { method, body }, true);
  }
  if (!res.ok) throw Object.assign(new Error(datos.error || `HTTP ${res.status}`), { codigo: datos.codigo });
  return datos;
}

function el(tag, attrs = {}, ...hijos) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const h of hijos) if (h !== null && h !== undefined) e.append(h);
  return e;
}

const estado = {
  opciones: null,
  chats: [],
  archivados: false,
  chatId: new URL(location.href).searchParams.get('chat') || localStorage.getItem('sistema.chat') || null,
  chat: null,
  mensajes: [],
  acciones: [],
  activo: null,
  ultimoMensaje: 0,
  ultimaAccion: 0,
  tab: 'flujo',
  reloj: null
};

const hora = (iso) => (iso ? new Date(iso).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
const duracion = (desde) => {
  const s = Math.max(0, Math.floor((Date.now() - new Date(desde).getTime()) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const prov = (nombre) => (estado.opciones ? estado.opciones.proveedores.find((p) => p.nombre === nombre) : null);

function aviso(texto) {
  estado.mensajes.push({ id: -Date.now(), rol: 'sistema', texto, created_at: new Date().toISOString() });
  pintarFlujo();
}

// --------------------------------------------------------------- chats

async function cargarChats() {
  const { chats } = await api('/api/sistema/chats' + (estado.archivados ? '?archivados=1' : ''));
  estado.chats = chats;
  pintarLista();
}

function pintarLista() {
  const lista = $('#lista');
  lista.replaceChildren();
  if (!estado.chats.length) {
    lista.append(el('div', { class: 'vacio', text: estado.archivados ? 'No hay chats archivados.' : 'Sin chats todavía.' }));
    return;
  }
  for (const c of estado.chats) {
    const p = prov(c.proveedor);
    const ocupado = c.ultimo_estado === 'en_curso';
    lista.append(el('div', { class: 'chat-fila' }, el('button', {
      class: 'chat-item' + (c.id === estado.chatId ? ' activo' : ''),
      onclick: () => abrirChat(c.id)
    },
    el('span', { class: 't' }, el('span', { class: 'punto ' + (c.ultimo_estado || '') }), c.titulo),
    el('span', { class: 'm', text: `${p ? p.etiqueta : c.proveedor}${c.modelo ? ' · ' + c.modelo : ''} · ${new Date(c.updated_at).toLocaleString('es')}` })),
    el('button', {
      class: 'chat-borrar', type: 'button', 'aria-label': `Borrar el chat «${c.titulo}»`,
      title: ocupado ? 'El agente está trabajando: detenlo antes de borrar' : 'Borrar este chat',
      ...(ocupado ? { disabled: '' } : {}), onclick: () => borrarChat(c)
    })));
  }
}

async function borrarChat(c) {
  if (!confirm(`¿Borrar «${c.titulo}» para siempre?\n\nSe borran la conversación y los archivos que adjuntaste. Lo que el agente hizo en el equipo no cambia.\n\nSi solo quieres quitarlo de la lista, usa «Archivar».`)) return;
  try { await api(`/api/sistema/chats/${c.id}`, { method: 'DELETE' }); }
  catch (e) { if (!/no encontrado/.test(e.message)) { alert('No se pudo borrar: ' + e.message); return; } }
  localStorage.removeItem('sistema.vista.url.' + c.id);
  if (c.id === estado.chatId) {
    // Lo escrito para este chat se va con él: no debe acabar en otro.
    $('#texto').value = ''; limpiarAdjuntos();
    estado.chatId = null; estado.chat = null;
    localStorage.removeItem('sistema.chat');
    estado.mensajes = []; estado.acciones = []; estado.ultimoMensaje = 0; estado.ultimaAccion = 0;
    if (window.VISTA) VISTA.alCambiarChat(null);
    await refrescar();
  }
  await cargarChats();
}

// Sin chat abierto, los selectores no se quedan vacios: editan un borrador
// (proveedor, modelo, esfuerzo, cuenta) que se aplica al crear el chat, con
// «+ Nuevo chat» o al enviar el primer mensaje. Se recuerda en este navegador.
function borradorPorDefecto() {
  const p = estado.opciones.proveedores.find((x) => x.instalado && x.cuentas.length) ||
    estado.opciones.proveedores.find((x) => x.instalado) || estado.opciones.proveedores[0];
  return { proveedor: p.nombre, modelo: p.modeloPorDefecto || null, esfuerzo: null, cuenta_id: (cuentaPorDefecto(p) || {}).id || null, auto_cuenta: 1, archived: 0 };
}
function borrador() {
  if (!estado.borrador) {
    let b = null;
    try { b = JSON.parse(localStorage.getItem('sistema.borrador') || 'null'); } catch { b = null; }
    // Un borrador guardado con un proveedor que ya no existe se descarta.
    estado.borrador = b && prov(b.proveedor) ? { ...b, archived: 0 } : borradorPorDefecto();
  }
  return estado.borrador;
}
function cambiarBorrador(campos) {
  const b = borrador();
  if ('proveedor' in campos) b.proveedor = campos.proveedor;
  if ('modelo' in campos) b.modelo = campos.modelo;
  if ('esfuerzo' in campos) b.esfuerzo = campos.esfuerzo;
  if ('cuentaId' in campos) b.cuenta_id = campos.cuentaId || null;
  if ('autoCuenta' in campos) b.auto_cuenta = campos.autoCuenta ? 1 : 0;
  try { localStorage.setItem('sistema.borrador', JSON.stringify(b)); } catch { /* sin almacenamiento */ }
  pintarSelectores();
}

// Sin chat abierto, el primer mensaje o el primer adjunto crea uno. Si llegan
// varios a la vez (pegar dos imágenes), comparten el mismo chat nuevo.
let creandoChat = null;
async function asegurarChat() {
  if (estado.chat) return;
  creandoChat = creandoChat || nuevoChat({ enfocar: false }).finally(() => { creandoChat = null; });
  await creandoChat;
}

async function nuevoChat({ enfocar = true } = {}) {
  const b = borrador();
  const chat = await api('/api/sistema/chats', {
    method: 'POST',
    body: { titulo: 'Chat de sistema ' + new Date().toLocaleString('es'), proveedor: b.proveedor, modelo: b.modelo || null, esfuerzo: b.esfuerzo || null, cuentaId: b.cuenta_id || undefined, autoCuenta: !!b.auto_cuenta }
  });
  estado.archivados = false;
  $('#ver-archivados').textContent = 'Archivados';
  await cargarChats();
  await abrirChat(chat.id);
  if (enfocar) $('#texto').focus();
  return chat;
}

async function abrirChat(id) {
  estado.chatId = id;
  localStorage.setItem('sistema.chat', id);
  if (window.VISTA) VISTA.alCambiarChat(id); // cada chat recuerda la web de su vista
  estado.mensajes = []; estado.acciones = []; estado.ultimoMensaje = 0; estado.ultimaAccion = 0;
  cerrarHojas();
  pintarLista();
  await refrescar(true);
}

// Una cuenta de pago no se elige sola, salvo donde solo hay de esas (DeepSeek, quotum).
function cuentaPorDefecto(p) {
  if (!p) return null;
  const puede = p.cuentas.filter((c) => (!c.clave || ['deepseek', 'quotum'].includes(p.nombre)) && !c.fuera);
  return puede.find((c) => !c.caducada) || puede[0] || null;
}

async function cambiar(campos) {
  if (!estado.chat) { cambiarBorrador(campos); return; }
  try {
    estado.chat = await api('/api/sistema/chats/' + estado.chat.id, { method: 'PATCH', body: campos });
    pintarSelectores();
    cargarChats();
    refrescar();
  } catch (e) { aviso('No se pudo cambiar: ' + e.message); pintarSelectores(); }
}

// ------------------------------------------------------------ selectores

function opcion(valor, texto, actual) {
  return el('option', { value: valor, selected: valor === (actual ?? '') }, texto);
}

function pintarSelectores() {
  if (!estado.opciones) return;
  const hay = !!estado.chat;
  const c = estado.chat || borrador();
  for (const id of ['#proveedor', '#modelo', '#esfuerzo', '#cuenta', '#auto-cuenta', '#enviar', '#texto']) $(id).disabled = false;
  for (const id of ['#renombrar', '#archivar']) $(id).disabled = !hay;
  const p = prov(c.proveedor);
  $('#proveedor').replaceChildren(...estado.opciones.proveedores.map((x) =>
    opcion(x.nombre, x.etiqueta + (x.instalado ? '' : ' (no instalado)'), c.proveedor)));
  const modelos = p ? [...p.modelos] : [];
  if (c.modelo && !modelos.includes(c.modelo)) modelos.push(c.modelo);
  $('#modelo').replaceChildren(opcion('', `(por defecto${p && p.modeloPorDefecto ? ': ' + p.modeloPorDefecto : ''})`, c.modelo),
    ...modelos.map((m) => opcion(m, m, c.modelo)), el('option', { value: '__otro' }, 'otro…'));
  $('#esfuerzo').replaceChildren(opcion('', '(por defecto)', c.esfuerzo), ...(p ? p.esfuerzos : []).map((x) => opcion(x, x, c.esfuerzo)));
  const cuentas = p ? p.cuentas : [];
  const opts = cuentas.map((x) => opcion(x.id, `${x.etiqueta}${x.clave ? ' · API key (de pago)' : ''}${x.email ? ' · ' + x.email : ''}${x.agotada_hasta ? ' (sin cuota)' : ''}${x.fuera ? ` (en uso en ${x.fuera})` : x.caducada ? ' (la copia de aquí caducó)' : ''}`, c.cuenta_id));
  if (c.cuenta_id && !cuentas.some((x) => x.id === c.cuenta_id)) opts.unshift(opcion(c.cuenta_id, `${c.cuenta_id} (sin sesión)`, c.cuenta_id));
  $('#cuenta').replaceChildren(...opts);
  $('#auto-cuenta').checked = !!c.auto_cuenta;
  $('#archivar').textContent = c.archived ? 'Restaurar' : 'Archivar';
  const trabajando = !!estado.activo;
  $('#enviar').disabled = trabajando || !!c.archived;
  $('#texto').disabled = !!c.archived;
  // Compactar: solo con conversacion del proveedor actual y nada en marcha.
  const sesion = hay && c['sesion_' + c.proveedor];
  $('#compactar').disabled = !hay || trabajando || !!c.archived || !sesion;
  $('#compactar').title = !hay ? 'Compactar: abre o crea un chat primero'
    : !sesion ? 'Compactar: este chat todavía no tiene conversación con este proveedor'
      : trabajando ? 'Compactar: espera a que el agente termine'
        : 'Compactar: el agente resume la conversación para liberar contexto, conserva lo importante y sigue en el mismo hilo';
}

// ------------------------------------------------------------ compactar

// Lo que queda debajo de la capa no se puede tocar (inert quita tambien el
// teclado). Lo escrito sin enviar se conserva.
const BAJO_LA_CAPA = ['#flujo', '#registro', '#adjuntos-pend', '.compositor'];
let relojCompactando = null;

/** Mientras el chat abierto compacta, queda tapado por la capa animada. */
function pintarCompactando() {
  const capa = $('#compactando');
  if (!capa) return;
  const t = estado.activo;
  const compactando = !!(estado.chat && t && t.tipo === 'compactar');
  if (!compactando) {
    if (!capa.hidden) {
      capa.hidden = true;
      for (const s of BAJO_LA_CAPA) { const e = $(s); if (e) e.inert = false; }
    }
    if (relojCompactando) { clearInterval(relojCompactando); relojCompactando = null; }
    return;
  }
  // Desde arriba de la conversacion hasta el fondo: barra de ajustes, cuenta y
  // pestanas quedan fuera; la barra de estado (Detener) va por encima.
  const main = capa.parentElement;
  const flujo = estado.tab === 'registro' ? $('#registro') : $('#flujo');
  const barra = $('#estado');
  if (main && flujo) {
    const m = main.getBoundingClientRect();
    capa.style.top = `${Math.max(0, Math.round(flujo.getBoundingClientRect().top - m.top))}px`;
    // La barra de estado va encima de la capa: la animacion se centra en lo
    // que queda visible por arriba de ella, no detras.
    if (barra) capa.style.paddingBottom = `${Math.max(0, Math.round(m.bottom - barra.getBoundingClientRect().top)) + 16}px`;
  }
  $('#compactando-quien').textContent = `«${estado.chat.titulo}»`;
  capa.dataset.desde = t.inicio || '';
  capa.dataset.proveedor = (prov(t.proveedor) || {}).etiqueta || t.proveedor || '';
  capa.hidden = false;
  for (const s of BAJO_LA_CAPA) { const e = $(s); if (e) e.inert = true; }
  ticCompactando();
  if (!relojCompactando) relojCompactando = setInterval(ticCompactando, 1000);
}

function ticCompactando() {
  const capa = $('#compactando');
  if (!capa || capa.hidden) return;
  const partes = [];
  if (capa.dataset.desde) partes.push(`lleva ${duracion(capa.dataset.desde)}`);
  if (capa.dataset.proveedor) partes.push(capa.dataset.proveedor);
  $('#compactando-dato').textContent = partes.join(' · ');
}

async function compactar() {
  if (!estado.chat) return;
  $('#compactar').disabled = true;
  try {
    await api(`/api/sistema/chats/${estado.chat.id}/compactar`, { method: 'POST' });
  } catch (e) { aviso('No se pudo compactar: ' + e.message); }
  await refrescar();
  cargarChats();
}

function pintarCuenta(cuenta, limites) {
  const bar = $('#cuenta-bar');
  bar.replaceChildren();
  if (!estado.chat) return;
  if (!cuenta) {
    bar.append(el('span', { text: 'Sin cuenta con sesión iniciada para este proveedor. Conéctala en Cuentas (Orquestador) o en el proyecto.' }));
    return;
  }
  bar.append(el('span', {}, 'Cuenta ', el('strong', { text: cuenta.etiqueta })));
  if (cuenta.email) bar.append(el('span', { text: cuenta.email }));
  if (cuenta.clave) {
    const usd = (n) => (Number(n) || 0).toFixed(2).replace('.', ',') + ' $';
    bar.append(el('span', { text: `API key, de pago · hoy ${usd(cuenta.gasto_hoy)} de ${usd(cuenta.tope_diario)} · máximo por turno ${usd(cuenta.tope_turno)}` }));
  } else if (cuenta.plan) bar.append(el('span', { text: 'plan ' + cuenta.plan }));
  if (cuenta.fuera) bar.append(el('span', { style: 'color:var(--err)', text: 'en uso ahora en ' + cuenta.fuera }));
  else if (cuenta.caducada) bar.append(el('span', { style: 'color:var(--err)', text: 'la copia de aquí caducó: tráela con «Equipo» o reconéctala en Orquestador → Cuentas' }));
  if (cuenta.agotada_hasta) bar.append(el('span', { style: 'color:var(--err)', text: 'sin cuota hasta ' + new Date(cuenta.agotada_hasta).toLocaleString('es') }));
  for (const l of limites || []) {
    if (typeof l.utilizacion !== 'number') continue;
    const pct = Math.round(l.utilizacion <= 1 ? l.utilizacion * 100 : l.utilizacion);
    const nivel = pct >= 95 ? ' critico' : pct >= 70 ? ' alto' : '';
    const barra = el('span', { class: 'barra' + nivel }, el('span', { style: `width:${Math.min(100, pct)}%` }));
    const vuelve = l.reinicia_en ? ' · vuelve ' + new Date(l.reinicia_en * (l.reinicia_en < 1e12 ? 1000 : 1)).toLocaleString('es') : '';
    bar.append(el('span', { class: 'limite', title: (l.estado || '') + vuelve }, l.tipo + ' ', barra, ` ${pct}%`));
  }
}

// ---------------------------------------------------------------- flujo

function bloqueAccion(a) {
  if (a.tipo === 'texto') {
    return el('div', { class: 'accion texto' }, el('div', { class: 'pensando', text: a.entrada }));
  }
  const corriendo = !a.fin;
  const cod = corriendo ? el('span', { class: 'cod corre', text: 'en curso' })
    : el('span', { class: 'cod' + (a.es_error ? ' mal' : ''), text: a.codigo !== null && a.codigo !== undefined ? `salida ${a.codigo}` : (a.es_error ? 'error' : 'ok') });
  const titulo = a.tipo === 'comando'
    ? el('span', { class: 'cmd', text: a.entrada })
    : el('span', { text: `[${a.herramienta || a.tipo}] ${String(a.entrada || '').slice(0, 300)}` });
  const det = el('details', { class: 'accion' }, el('summary', {}, titulo, cod));
  if (a.tipo !== 'comando' && a.entrada && String(a.entrada).length > 300) det.append(el('pre', { text: a.entrada }));
  det.append(el('pre', { text: a.salida || (corriendo ? '…' : '(sin salida)') }));
  if (a.es_error) det.open = true;
  return det;
}

// El terminal (CLI) es un WebSocket: el navegador no deja poner cabeceras, asi
// que el token viaja en la cookie v4token, solo para esa ruta. Lo llama cli.js.
window.prepararTerminal = () => {
  if (!TOKEN) return;
  document.cookie = `v4token=${encodeURIComponent(TOKEN)}; path=/api/terminal; SameSite=Strict${location.protocol === 'https:' ? '; Secure' : ''}`;
};

/** Copia al portapapeles; en http (no seguro) navigator.clipboard no existe. */
function copiarTexto(texto, boton) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(texto); ok = true; }
    else {
      const t = el('textarea', { style: 'position:fixed;opacity:0' });
      t.value = texto; document.body.append(t); t.select();
      ok = document.execCommand('copy'); t.remove();
    }
  } catch { ok = false; }
  if (boton) {
    const previo = boton.textContent;
    boton.textContent = ok ? '¡copiado!' : 'no se pudo copiar';
    setTimeout(() => { boton.textContent = previo; }, 1400);
  }
}

/** ▶ ejecutar, ⌨ pegar y ↗ ventana: los atiende cli.js. */
function enCli(modo, texto) {
  if (modo === 'ventana') return window.cliVentana ? window.cliVentana(texto) : aviso('El CLI no está disponible en esta página.');
  if (!window.cliEjecutar) return aviso('El CLI no está disponible en esta página.');
  return window.cliEjecutar(texto, { ejecutar: modo === 'ejecutar' });
}

function bloqueCodigo(t) {
  const boton = (clase, texto, ayuda, onclick) => el('button', { type: 'button', class: clase, title: ayuda, text: texto, onclick });
  return el('div', { class: 'bloque' },
    el('div', { class: 'bloque-cab' },
      el('span', { text: t.idioma || 'texto' }),
      el('span', { class: 'bloque-botones' },
        boton('ejecutar-cli', '▶ Ejecutar', 'Ejecutar en el CLI de la app (se abre solo)', () => enCli('ejecutar', t.texto)),
        boton('pegar-cli', '⌨ Pegar', 'Dejarlo escrito en el CLI sin ejecutar, para revisarlo o cambiarlo', () => enCli('pegar', t.texto)),
        boton('ventana-cli', '↗ Ventana', 'Abrir en una ventana de consola de Windows (para lo que pide contraseña)', () => enCli('ventana', t.texto)),
        boton('copiar', 'Copiar', 'Copiar el código', (e) => copiarTexto(t.texto, e.currentTarget)))),
    el('pre', {}, el('code', { text: t.texto })));
}

/** El texto del agente con sus ```bloques``` como cajas con botones. */
function contenidoMensaje(m) {
  if (m.rol === 'sistema' && /^Hay que volver a iniciar sesión en la cuenta/.test(m.texto)) {
    const ir = el('button', { type: 'button', text: '↻ Reconectar cuenta' });
    ir.style.marginTop = '8px';
    ir.onclick = () => window.open('/orquestador.html?reconectar=1', '_blank', 'noopener');
    return el('div', { class: 'texto' }, el('div', { text: m.texto }), ir);
  }
  if (m.rol !== 'agente' || !window.Bloques) return el('div', { class: 'texto', text: m.texto });
  const caja = el('div', { class: 'texto' });
  for (const t of window.Bloques.partir(m.texto)) {
    if (t.tipo === 'codigo') {
      if (window.Diagramas && window.Diagramas.esDiagrama(t.idioma)) caja.insertAdjacentHTML('beforeend', window.Diagramas.html(t.texto));
      else caja.append(bloqueCodigo(t));
      continue;
    }
    for (const s of window.Bloques.enLinea(t.texto)) {
      if (s.tipo === 'negrita') caja.append(el('strong', { text: s.texto }));
      else if (s.tipo === 'codigo') caja.append(el('code', { class: 'en-linea', text: s.texto }));
      else caja.append(document.createTextNode(s.texto));
    }
  }
  return caja;
}

function pintarFlujo() {
  const flujo = $('#flujo');
  // Se pinta de cero en cada vuelta de refrescar(): sin esta firma los botones
  // de los bloques cambiaban de sitio justo al pulsarlos y se perdia el clic.
  const firma = JSON.stringify([estado.chatId, !!estado.chat,
    estado.mensajes.map((m) => [m.id, m.rol, String(m.texto || '').length]),
    estado.acciones.map((a) => [a.id, a.fin, a.codigo, String(a.salida || '').length, String(a.entrada || '').length])]);
  if (firma === estado.firmaFlujo) return;
  estado.firmaFlujo = firma;
  const abajo = flujo.scrollHeight - flujo.scrollTop - flujo.clientHeight < 80;
  const abiertos = new Set([...flujo.querySelectorAll('details[open]')].map((d) => d.dataset.id));
  flujo.replaceChildren();
  if (!estado.chat) { flujo.append(el('div', { class: 'vacio', text: 'Escoge arriba proveedor, modelo y cuenta, y escribe abajo: el chat se crea al enviar (o con «+ Nuevo chat»).' })); return; }
  const items = [
    ...estado.mensajes.map((m) => ({ t: m.created_at, orden: 1, m })),
    ...estado.acciones.map((a) => ({ t: a.inicio, orden: 0, a }))
  ].sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : x.orden - y.orden));
  if (!items.length) {
    flujo.append(el('div', { class: 'vacio', text: 'Dile al agente qué hacer en el servidor. Trabajará solo, con root, y verás aquí cada comando que ejecute.' }));
  }
  for (const it of items) {
    if (it.m) {
      const quien = it.m.rol === 'usuario' ? 'Tú' : it.m.rol === 'agente' ? 'Agente' : 'Sistema';
      flujo.append(el('div', { class: 'msg ' + it.m.rol },
        el('div', { class: 'quien', text: `${quien} · ${hora(it.m.created_at)}` }),
        contenidoMensaje(it.m),
        it.m.rol === 'usuario' ? miniaturas(it.m.texto) : null));
    } else {
      const b = bloqueAccion(it.a);
      if (b.tagName === 'DETAILS') { b.dataset.id = String(it.a.id); if (abiertos.has(String(it.a.id))) b.open = true; }
      flujo.append(b);
    }
  }
  if (abajo) flujo.scrollTop = flujo.scrollHeight;
}

function pintarEstado() {
  const barra = $('#estado');
  barra.replaceChildren();
  const t = estado.activo;
  if (t) {
    const compacta = t.tipo === 'compactar';
    barra.append(el('span', { class: compacta ? 'compactando-txt' : 'trabajando', text: `${compacta ? 'COMPACTANDO' : 'TRABAJANDO'} ${duracion(t.inicio)}` }),
      el('span', { text: `${t.cuenta_etiqueta || ''} · ${t.modelo || 'modelo por defecto'}${t.esfuerzo ? ' · ' + t.esfuerzo : ''}${t.intento > 1 ? ' · intento ' + t.intento : ''}` }),
      el('span', { class: 'sep' }),
      el('button', { onclick: detener, text: 'Detener' }));
  } else if (estado.chat) {
    barra.append(el('span', { text: 'DISPONIBLE' }), el('span', { class: 'sep' }),
      el('span', { text: `lanzador: ${estado.opciones.lanzador}` }));
  }
}

// Lo escrito y sin enviar, por chat, guardado en el servidor (borradores.js).
let borradorChat = null;
function borradorTexto() {
  return borradorChat || (borradorChat = BORRADOR({
    campo: $('#texto'),
    url: () => (estado.chatId ? `/api/sistema/chats/${encodeURIComponent(estado.chatId)}/borrador` : null),
    cabeceras: () => ({ 'x-v4-token': TOKEN })
  }));
}

async function refrescar(completo = false) {
  borradorTexto().abrir();   // si cambio el chat: guarda el del anterior y trae el suyo
  if (!estado.chatId) { estado.chat = null; estado.activo = null; pintarSelectores(); pintarFlujo(); pintarEstado(); pintarCompactando(); return; }
  try {
    const d = await api(`/api/sistema/chats/${estado.chatId}?desdeMensaje=${estado.ultimoMensaje}&desdeAccion=${estado.ultimaAccion}`);
    estado.chat = d.chat;
    const eraActivo = !!estado.activo;
    estado.activo = d.activo;
    estado.mensajes = estado.mensajes.filter((m) => m.id > 0);
    for (const m of d.mensajes) { estado.mensajes.push(m); estado.ultimoMensaje = Math.max(estado.ultimoMensaje, m.id); }
    // Las acciones en curso se vuelven a pedir hasta que terminan.
    for (const a of d.acciones) {
      const i = estado.acciones.findIndex((x) => x.id === a.id);
      if (i >= 0) estado.acciones[i] = a; else estado.acciones.push(a);
    }
    const abierta = estado.acciones.filter((a) => !a.fin).map((a) => a.id);
    estado.ultimaAccion = abierta.length ? Math.min(...abierta) - 1 : Math.max(estado.ultimaAccion, ...estado.acciones.map((a) => a.id), 0);
    pintarSelectores();
    pintarCuenta(d.cuenta, d.limites);
    pintarFlujo();
    pintarEstado();
    pintarCompactando();
    if (eraActivo && !estado.activo) cargarChats();
    if (completo && estado.tab === 'registro') pintarRegistro();
  } catch (e) {
    if (/no encontrado/.test(e.message)) { estado.chatId = null; localStorage.removeItem('sistema.chat'); return refrescar(); }
    $('#estado').replaceChildren(el('span', { style: 'color:var(--err)', text: 'Sin conexión: ' + e.message }));
  }
  programar();
}

function programar() {
  clearTimeout(estado.reloj);
  estado.reloj = setTimeout(() => refrescar(), estado.activo ? 1000 : 5000);
}

async function enviar() {
  const texto = $('#texto').value.trim();
  if (adjuntos.some((a) => a.subiendo)) return aviso('Espera a que terminen de subir los archivos.');
  const listos = adjuntos.filter((a) => a.nombre);
  if (!texto && !listos.length) return;
  $('#enviar').disabled = true;
  try {
    // Sin chat abierto, el primer mensaje crea uno con lo escogido arriba.
    await asegurarChat();
    await api(`/api/sistema/chats/${estado.chat.id}/mensaje`, { method: 'POST', body: { texto, adjuntos: listos.map((a) => a.nombre) } });
    $('#texto').value = '';
    borradorTexto().enviado();
    limpiarAdjuntos();
  } catch (e) { aviso('No se pudo enviar: ' + e.message); }
  await refrescar();
  cargarChats();
}

// -------------------------------------------------------------- adjuntos
// Se suben al chat en cuanto se eligen o se pegan; al enviar solo viajan sus
// nombres. Sin chat abierto, adjuntar crea uno (como el primer mensaje).
let adjuntos = [];   // {local, nombre, subiendo, esImagen, vista}
const EXT_IMG = /\.(png|jpe?g|gif|webp|bmp)$/i;

function pintarAdjuntos() {
  const caja = $('#adjuntos-pend');
  caja.hidden = !adjuntos.length;
  caja.replaceChildren(...adjuntos.map((a) => el('span', { class: 'adj' + (a.subiendo ? ' subiendo' : '') },
    a.vista ? el('img', { src: a.vista, alt: '' }) : el('span', { class: 'ico', text: '📄' }),
    el('span', { class: 'n', text: a.local + (a.subiendo ? ' · subiendo…' : '') }),
    el('button', { type: 'button', title: 'Quitar', text: '×', onclick: () => { adjuntos = adjuntos.filter((x) => x !== a); if (a.vista) URL.revokeObjectURL(a.vista); pintarAdjuntos(); } }))));
}
function limpiarAdjuntos() {
  for (const a of adjuntos) if (a.vista) URL.revokeObjectURL(a.vista);
  adjuntos = []; pintarAdjuntos();
}

async function subir(archivo) {
  const local = archivo.name || `captura-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`;
  const a = { local, subiendo: true, esImagen: /^image\//.test(archivo.type) || EXT_IMG.test(local) };
  if (a.esImagen) a.vista = URL.createObjectURL(archivo);
  adjuntos.push(a); pintarAdjuntos();
  try {
    await asegurarChat();
    const res = await fetch(`/api/sistema/chats/${estado.chat.id}/adjuntos`, {
      method: 'POST', body: archivo,
      headers: { 'x-v4-token': TOKEN, 'x-v4-filename': encodeURIComponent(local), 'content-type': 'application/octet-stream' }
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    a.nombre = d.nombre; a.subiendo = false;
  } catch (e) {
    adjuntos = adjuntos.filter((x) => x !== a);
    aviso(`No se pudo adjuntar ${local}: ${e.message}`);
  }
  pintarAdjuntos();
}

// Miniaturas de las imagenes que llevaba un mensaje («📎 a · b» al final).
function miniaturas(texto) {
  const linea = String(texto || '').split('\n').pop();
  if (!linea.startsWith('📎 ') || !estado.chat) return null;
  const imgs = linea.slice(3).split(' · ').filter((n) => EXT_IMG.test(n));
  if (!imgs.length) return null;
  const q = TOKEN ? '?token=' + encodeURIComponent(TOKEN) : '';
  return el('div', { class: 'miniaturas' }, ...imgs.map((n) => {
    const url = `/api/sistema/chats/${estado.chat.id}/adjuntos/${encodeURIComponent(n)}${q}`;
    return el('a', { href: url, target: '_blank', rel: 'noopener', title: n }, el('img', { src: url, alt: n, loading: 'lazy' }));
  }));
}

async function detener() {
  if (!estado.chat || !confirm('¿Detener el turno en curso? Lo que ya haya hecho el agente no se deshace.')) return;
  try { await api(`/api/sistema/chats/${estado.chat.id}/detener`, { method: 'POST' }); }
  catch (e) { aviso('No se pudo detener: ' + e.message); }
  refrescar();
}

// -------------------------------------------------------------- registro

async function pintarRegistro() {
  const caja = $('#registro');
  caja.replaceChildren(el('div', { class: 'vacio', text: 'Cargando…' }));
  try {
    const partes = [];
    if (estado.chat) {
      const { turnos } = await api(`/api/sistema/chats/${estado.chat.id}/turnos`);
      const tabla = el('table', {}, el('tr', {}, ...['#', 'Inicio', 'Estado', 'Cuenta', 'Modelo', 'Esfuerzo', 'Tokens ent/sal', 'USD', 'Salida cruda'].map((h) => el('th', { text: h }))));
      for (const t of turnos) {
        const enlace = el('a', { href: `/api/sistema/turnos/${t.id}/salida${TOKEN ? '?token=' + encodeURIComponent(TOKEN) : ''}`, target: '_blank', rel: 'noopener', text: 'ver' });
        tabla.append(el('tr', {}, el('td', { text: t.id }), el('td', { class: 'nw', text: new Date(t.inicio).toLocaleString('es') }),
          el('td', { text: t.estado + (t.error ? ': ' + t.error.slice(0, 160) : '') }), el('td', { text: t.cuenta_etiqueta || '' }),
          el('td', { class: 'nw', text: t.modelo || '(defecto)' }), el('td', { class: 'nw', text: t.esfuerzo || '(defecto)' }),
          el('td', { text: t.tokens_entrada !== null ? `${t.tokens_entrada} / ${t.tokens_salida}` : '' }),
          el('td', { text: typeof t.coste_usd === 'number' ? t.coste_usd.toFixed(4) : '' }), el('td', {}, enlace)));
      }
      partes.push(el('h3', { text: 'Turnos de este chat' }), turnos.length ? tabla : el('div', { class: 'vacio', text: 'Sin turnos.' }));
    }
    const { entradas } = await api('/api/sistema/registro?limite=400');
    const tabla = el('table', {}, el('tr', {}, ...['Hora', 'Evento', 'Chat', 'Detalle'].map((h) => el('th', { text: h }))));
    for (const e of entradas.slice().reverse()) {
      const { ts, tipo, chat_id, ...resto } = e;
      tabla.append(el('tr', {}, el('td', { class: 'nw', text: hora(ts) }), el('td', { class: 'nw', text: tipo || '' }),
        el('td', { class: 'nw', text: chat_id ? chat_id.slice(4, 12) : '' }), el('td', { text: JSON.stringify(resto).slice(0, 600) })));
    }
    partes.push(el('h3', { text: 'Registro de hoy (todos los chats, lo más reciente primero)' }), entradas.length ? tabla : el('div', { class: 'vacio', text: 'Sin entradas hoy.' }));
    caja.replaceChildren(...partes);
  } catch (e) { caja.replaceChildren(el('div', { class: 'vacio', text: 'No se pudo cargar el registro: ' + e.message })); }
}

// ---------------------------------------------------------------- eventos

$('#nuevo').onclick = () => nuevoChat().catch((e) => aviso('No se pudo crear el chat: ' + e.message));
$('#ver-archivados').onclick = async () => {
  estado.archivados = !estado.archivados;
  $('#ver-archivados').textContent = estado.archivados ? 'Activos' : 'Archivados';
  await cargarChats();
};
// ------------------------------------------------- movil: barra inferior
// Chats y Ajustes son hojas que suben desde abajo; Conversacion y Registro
// pulsan las pestanas de siempre. Con el teclado abierto la barra se esconde.
function cerrarHojas() {
  $('#aside').classList.remove('ver');
  document.querySelector('.toolbar').classList.remove('ver');
  $('#velo').hidden = true;
  marcarBarra();
}
function abrirHoja(el) {
  const abierta = el.classList.contains('ver');
  cerrarHojas();
  if (!abierta) { el.classList.add('ver'); $('#velo').hidden = false; }
  marcarBarra();
}
function marcarBarra() {
  const hoja = $('#aside').classList.contains('ver') ? 'chats'
    : document.querySelector('.toolbar').classList.contains('ver') ? 'ajustes' : null;
  for (const b of document.querySelectorAll('.barra-movil button')) {
    b.classList.toggle('activo', hoja ? b.dataset.ir === hoja : b.dataset.ir === estado.tab);
  }
}
$('#ver-chats').onclick = () => abrirHoja($('#aside'));
$('#velo').onclick = cerrarHojas;
for (const b of document.querySelectorAll('.barra-movil button')) {
  b.onclick = () => {
    if (b.dataset.ir === 'chats') return abrirHoja($('#aside'));
    if (b.dataset.ir === 'ajustes') return abrirHoja(document.querySelector('.toolbar'));
    cerrarHojas();
    document.querySelector(`.tab[data-tab="${b.dataset.ir}"]`).click();
    marcarBarra();
  };
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') cerrarHojas(); });
// La barra se esconde solo con el teclado abierto de verdad (el area visible
// encoge): un foco puesto por codigo no siempre lo abre.
let altoMax = 0;
function revisarEscribiendo() {
  const vv = window.visualViewport;
  if (vv) altoMax = Math.max(altoMax, vv.height);
  const teclado = !vv || vv.height < altoMax * 0.8;
  const campo = document.activeElement && document.activeElement.matches('textarea');
  document.body.classList.toggle('escribiendo', !!(matchMedia('(max-width: 900px)').matches && campo && teclado));
}
document.addEventListener('focusin', () => setTimeout(revisarEscribiendo, 250));
document.addEventListener('focusout', () => setTimeout(revisarEscribiendo, 60));
if (window.visualViewport) window.visualViewport.addEventListener('resize', revisarEscribiendo);
window.addEventListener('orientationchange', () => { altoMax = 0; });
document.body.classList.toggle('mano-izquierda', localStorage.getItem('v4-mano') === 'izquierda');
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
$('#proveedor').onchange = (e) => {
  const p = prov(e.target.value);
  cambiar({ proveedor: e.target.value, modelo: p && p.modeloPorDefecto ? p.modeloPorDefecto : null, esfuerzo: null, cuentaId: (cuentaPorDefecto(p) || {}).id });
};
$('#modelo').onchange = (e) => {
  let v = e.target.value;
  if (v === '__otro') {
    v = (prompt('Nombre exacto del modelo:') || '').trim();
    if (!v) { pintarSelectores(); return; }
  }
  // Se conserva el esfuerzo: los esfuerzos son del proveedor, no del modelo.
  cambiar({ modelo: v || null });
};
$('#esfuerzo').onchange = (e) => cambiar({ esfuerzo: e.target.value || null });
$('#cuenta').onchange = (e) => cambiar({ cuentaId: e.target.value });
$('#auto-cuenta').onchange = (e) => cambiar({ autoCuenta: e.target.checked });
$('#renombrar').onclick = () => {
  const t = prompt('Nombre del chat:', estado.chat ? estado.chat.titulo : '');
  if (t && t.trim()) cambiar({ titulo: t.trim() });
};
$('#archivar').onclick = () => cambiar({ archived: !estado.chat.archived });
$('#compactar').onclick = compactar;
$('#enviar').onclick = enviar;
// Navegador del agente: un Chrome con perfil propio en el escritorio de este
// equipo. El botón lo abre o lo trae al frente (para iniciar sesión, mirar o usarlo).
$('#navegador').onclick = async () => {
  const b = $('#navegador');
  b.disabled = true;
  try { await api('/api/sistema/navegador/abrir', { method: 'POST' }); }
  catch (e) { aviso('No se pudo abrir el navegador: ' + e.message); }
  finally { b.disabled = false; }
};
// Google y otras webs no dejan iniciar sesión en un navegador controlado: este
// botón abre el mismo perfil como un Chrome normal. Al cerrarlo, las sesiones
// quedan guardadas y el agente vuelve a tener control.
$('#nav-sesion').onclick = async () => {
  const b = $('#nav-sesion');
  b.disabled = true;
  try {
    const r = await api('/api/sistema/navegador/sesion', { method: 'POST', body: {} });
    aviso(r.yaAbierto
      ? 'La ventana para iniciar sesión ya está abierta. Cuando termines, ciérrala para que el agente pueda usar el navegador.'
      : 'Abrí el navegador en modo «iniciar sesión», sin control del agente. Entra en tus cuentas (Gmail, universidad, tus webs) y después cierra esa ventana: las sesiones quedan guardadas y el agente vuelve a tener control.');
  } catch (e) { aviso('No se pudo abrir el navegador para iniciar sesión: ' + e.message); }
  finally { b.disabled = false; }
};
$('#adjuntar').onclick = () => $('#archivo').click();
$('#archivo').onchange = (e) => { for (const f of e.target.files) subir(f); e.target.value = ''; };
// Pegar una captura (Ctrl+V) la adjunta; el texto se pega como siempre.
$('#texto').addEventListener('paste', (e) => {
  const archivos = [...(e.clipboardData?.files || [])];
  if (!archivos.length) return;
  e.preventDefault();
  for (const f of archivos) subir(f);
});
// Arrastrar archivos sobre el cuadro de escribir también los adjunta.
$('#texto').addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
$('#texto').addEventListener('drop', (e) => {
  const archivos = [...(e.dataTransfer?.files || [])];
  if (!archivos.length) return;
  e.preventDefault();
  for (const f of archivos) subir(f);
});
// Enter envía; Mayús+Enter salta de línea (como el chat principal). Ctrl+Enter también envía.
// Mientras se compone un carácter con el teclado (acentos, IME), Enter no envía.
$('#texto').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  enviar();
});
for (const b of document.querySelectorAll('.tab')) {
  b.onclick = () => {
    estado.tab = b.dataset.tab;
    for (const x of document.querySelectorAll('.tab')) x.classList.toggle('activo', x === b);
    $('#flujo').hidden = estado.tab !== 'flujo';
    $('#registro').hidden = estado.tab !== 'registro';
    if (estado.tab === 'registro') pintarRegistro();
  };
}
setInterval(() => { if (estado.activo) pintarEstado(); }, 1000);

// Candado de la barra: cierra la sesion de Sistema y vuelve a pedir la clave.
const candado = document.getElementById('sis-bloquear');
if (candado) candado.onclick = async () => { await ADMIN.salir('sistema'); location.reload(); };

(async function arrancar() {
  // El modo Sistema pide la clave cada vez que se abre la pagina: se descarta la
  // sesion anterior (la de Cuentas es otra y no cuenta). Dentro, la sesion dura mientras se use.
  if (window.ADMIN) await ADMIN.salir('sistema');
  try {
    estado.opciones = await api('/api/sistema/opciones');
    $('#host').textContent = '· ' + estado.opciones.host;
    $('#navegador').hidden = $('#nav-sesion').hidden = !estado.opciones.navegador;
    await cargarChats();
    if (estado.chatId && !estado.chats.some((c) => c.id === estado.chatId)) estado.chatId = estado.chats[0] ? estado.chats[0].id : null;
    if (!estado.chatId && estado.chats[0]) estado.chatId = estado.chats[0].id;
    if (window.VISTA) VISTA.alCambiarChat(estado.chatId);
    await refrescar(true);
  } catch (e) {
    if (e.codigo === 'admin') {
      // Cancelaste el cuadro de la clave: el modo Sistema queda cerrado hasta que la pongas.
      $('#flujo').replaceChildren(el('div', { class: 'vacio' }, el('div', { text: '🔒 El modo Sistema es solo del administrador.' }),
        el('button', { type: 'button', text: 'Introducir la clave', onclick: () => location.reload() })));
      return;
    }
    $('#flujo').replaceChildren(el('div', { class: 'vacio', text: 'No se pudo conectar con codex-web: ' + e.message }));
  }
})();

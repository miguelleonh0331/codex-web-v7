'use strict';
/**
 * Panel del orquestador: pestaña Equipo (vista gráfica compacta, estilo
 * oficina con avatares 3D) + pestaña Costo (tiempo/tokens/USD por trabajo).
 * Una sola fuente de datos: GET /api/orquestador?projectId=... . Nunca
 * decide sala/estado por su cuenta: eso lo hace board-datos.js (compartido
 * con la vista anterior y con sus tests).
 */
const $ = (sel) => document.querySelector(sel);
let TOKEN = localStorage.getItem('v4token') || new URL(location.href).searchParams.get('token') || '';

async function peticion(path, opts = {}, reintento = false) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', 'x-v4-token': TOKEN, ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  // La sesion de administrador caduca: se pide la clave y se repite la peticion una vez.
  if (res.status === 403 && body.codigo === 'admin' && !reintento && window.ADMIN && await ADMIN.pedir('Administrar cuentas')) return peticion(path, opts, true);
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

const ESTADO_EXPR = { idle: 'normal', queued: 'normal', running: 'piensa', review: 'escucha', meeting: 'escucha', waiting: 'curioso', human: 'alerta', quota: 'alerta', error: 'error' };
const ESTADOS_GIRANDO = new Set(['running', 'review', 'meeting']);
const ESTADO_TXT = { idle: 'En base', queued: 'Convocado', running: 'Ejecutando', review: 'Jefe Maestro coordina', meeting: 'Reunión', waiting: 'Esperando dependencia', human: 'Necesita tu respuesta', quota: 'Cuota agotada', error: 'Intento fallido' };
const ROOM_TITULOS = { work: 'EJECUCIÓN Y COLA', sync: 'CORREO PENDIENTE', archive: 'DEPENDENCIAS', blocked: 'BLOQUEOS Y PRUEBAS' };

let proyectoId = new URL(location.href).searchParams.get('projectId') || localStorage.getItem('orq-proyecto') || null;
let seleccionado = null;
let tareaSeleccionada = null;
let ultimoTablero = null;
let ultimosDatos = null, recibido = 0, cargando = false;
let nodosBot = new Map();
let nodo3dPorId = new Map();
let salasDom = new Map();
let projectsCache = [];
const historialLog = [];

function entero(n) { return Number(n || 0).toLocaleString('es-PE'); }
function usd(n) { return '$' + Number(n || 0).toLocaleString('es-PE', { minimumFractionDigits: 4, maximumFractionDigits: 4 }); }
function duracion(ms) { const s = Math.max(0, Math.floor(ms / 1000)); return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }
function fecha(s) { return s ? new Date(s).toLocaleString('es-PE') : '—'; }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// ------------------------------------------------------- cuenta / ventana de uso
//
// Reusa /api/providers?projectId=... (ya existe, ya probado) para mostrar
// cuenta conectada y, cuando el CLI informó una ventana real (rate_limit_info
// de Claude o de Codex), su % usado y cuenta regresiva real. "Créditos de
// workspace agotados" es un caso distinto -saldo, no ventana- y NUNCA trae
// una hora de reinicio real: aquí se detecta por el texto del bloqueo y se
// avisa sin inventar un temporizador que no existe.

const PATRON_CREDITOS = /out of credits|insufficient_quota|sin cr[eé]ditos|cr[eé]ditos agotados|refill/i;

function formatoCuentaAtras(seg) {
  if (seg == null) return null;
  const h = Math.floor(seg / 3600), m = Math.floor((seg % 3600) / 60);
  return h > 0 ? `${h}h ${m}min` : `${m}min`;
}

function pintarLimite(l) {
  const item = document.createElement('div'); item.className = 'limite-item';
  const barra = document.createElement('div'); barra.className = 'limite-barra';
  const pct = l.usado_pct;
  if (pct != null) {
    barra.classList.toggle('alto', pct >= 70 && pct < 90);
    barra.classList.toggle('critico', pct >= 90);
    const relleno = document.createElement('span'); relleno.style.width = Math.min(100, pct) + '%';
    barra.append(relleno);
  }
  const txt = document.createElement('span');
  const restante = formatoCuentaAtras(l.faltan_seg);
  const fecha = l.reinicia_en ? new Date(l.reinicia_en * 1000).toLocaleString('es-PE', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : null;
  txt.textContent = `${l.etiqueta}: ${pct != null ? pct + '%' : '?'}` + (restante ? ` · queda ${restante}` : '') + (fecha ? ` · ${fecha}` : '');
  item.append(barra, txt);
  return item;
}

async function cargarProveedor() {
  const host = $('#cuenta-bar');
  if (!proyectoId) { host.replaceChildren(); return; }
  try {
    const { proveedores: lista } = await peticion('/api/providers?projectId=' + encodeURIComponent(proyectoId));
    const filas = [];
    for (const p of lista) {
      const conectado = p.conectado || (p.credenciales && p.credenciales.utilizable);
      if (!conectado) continue;
      const pill = document.createElement('span'); pill.className = 'cuenta-pill';
      const nombreProveedor = p.etiqueta || (p.proveedor === 'claude' ? 'Claude' : p.proveedor);
      pill.innerHTML = `${escapeHtml(nombreProveedor)}: <strong>${escapeHtml(p.cuenta || p.nombre || '—')}</strong>` + (p.plan ? ` (${escapeHtml(p.plan)})` : '');
      filas.push(pill);
      for (const l of (p.limites || [])) filas.push(pintarLimite(l));
    }
    // Alerta de créditos agotados: se detecta por el texto real del bloqueo
    // de algún especialista EN ESTE MOMENTO, o -si ya se cancelo la tarea
    // que fallo, cosa que no la deja en estado "bloqueado"- por el
    // checkpoint de cualquier tarea reciente (ultimas 3h) que lo mencione.
    // Nunca por un temporizador inventado.
    const TRES_HORAS_MS = 3 * 60 * 60 * 1000;
    const bloqueoCreditos = (ultimoTablero?.agentes || []).find((a) => a.bloqueo && PATRON_CREDITOS.test(a.bloqueo));
    const tareaCreditos = !bloqueoCreditos && (ultimosDatos?.tasks || []).find((t) =>
      t.checkpoint && PATRON_CREDITOS.test(t.checkpoint) && t.updated_at && (Date.now() - new Date(t.updated_at).getTime()) < TRES_HORAS_MS
    );
    if (bloqueoCreditos || tareaCreditos) {
      const codex = lista.find((p) => p.proveedor === 'codex');
      const alerta = document.createElement('span'); alerta.className = 'alerta-creditos';
      const cuando = tareaCreditos ? ` (último intento ${new Date(tareaCreditos.updated_at).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' })})` : '';
      alerta.textContent = `⚠ Créditos agotados${codex && codex.cuenta ? ' en ' + codex.cuenta : ''} — recarga manual, sin reinicio automático${cuando}`;
      filas.push(alerta);
    }
    host.replaceChildren(...filas);
  } catch (e) { host.replaceChildren(); }
}

// ------------------------------------------------------- baúl de cuentas
//
// Pool de sesiones de proveedor, independiente de los proyectos: se crean
// aquí (OAuth con código en el navegador, igual que ya usan los proyectos)
// y luego se asignan/reasignan a cualquier proyecto del mismo proveedor
// cuando la cuenta activa se queda sin ventana. Una cuenta "libre" no
// pertenece a ningún proyecto; "asignada" sí; "conectando" espera a que el
// usuario autorice en su navegador.

let loginEnCurso = null;

function etiquetaProveedorCuenta(p) { return p === 'codex' ? 'ChatGPT (codex)' : p === 'deepseek' ? 'DeepSeek' : p === 'quotum' ? 'quotum (prueba)' : 'Claude'; }

async function cargarCuentas() {
  const host = $('#lista-cuentas');
  try {
    const { cuentas, quotum } = await peticion('/api/cuentas');
    const op = $('#nueva-cuenta-proveedor option[value="quotum:clave"]');
    op.hidden = op.disabled = !quotum;   // a prueba: solo donde esté encendido
    pintarCuentas(cuentas);
  } catch (e) {
    host.textContent = 'Error cargando cuentas: ' + e.message;
  }
  pintarEquipo();
}

// ---------------------------------------------------------------- Equipo
// Instalaciones que comparten el baúl (docs/SYNC_BAUL.md). Cada una muestra su
// enlace; se pega en la otra, y cuando las dos se han añadido, forman equipo.

const ESTADO_EQUIPO = {
  activo: 'en el equipo',
  esperando: 'esperando a que te añada (pega allí tu enlace)',
  solicitud: 'quiere formar equipo contigo'
};

function haceRato(iso) {
  if (!iso) return '';
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return min < 1 ? 'ahora' : min < 60 ? `hace ${min} min` : new Date(iso).toLocaleString('es-PE', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
}

async function pintarEquipo() {
  const lista = $('#equipo-lista');
  if (!lista) return;
  let d;
  try { d = await peticion('/api/equipo'); } catch { return; }
  const base = $('#equipo-base');
  // Si abres el baúl por su dirección de Tailscale, esa es la que funciona: se propone primero.
  const desdeTailscale = /\.ts\.net$/.test(location.hostname) ? location.origin : '';
  if (document.activeElement !== base) base.value = d.yo.base || desdeTailscale || d.sugerencia || '';
  $('#equipo-mio').value = d.yo.enlace || '';
  $('#equipo-copiar').disabled = !d.yo.enlace;
  lista.replaceChildren();
  for (const m of d.miembros) {
    const fila = document.createElement('div'); fila.className = 'equipo-miembro';
    const nombre = document.createElement('span'); nombre.className = 'nombre'; nombre.textContent = m.nombre;
    const dir = document.createElement('span'); dir.className = 'base'; dir.textContent = m.base;
    const est = document.createElement('span');
    est.className = 'estado ' + (m.error ? 'mal' : m.estado === 'activo' ? 'ok' : '');
    est.textContent = m.error ? `✕ ${m.error}`
      : m.estado === 'activo' ? `✓ ${ESTADO_EQUIPO.activo}${m.ultimo_ok ? ' · sincronizado ' + haceRato(m.ultimo_ok) : ''}`
      : ESTADO_EQUIPO[m.estado] || m.estado;
    fila.append(nombre, dir, est);
    if (m.estado === 'solicitud') {
      const aceptar = document.createElement('button'); aceptar.type = 'button'; aceptar.textContent = 'Aceptar';
      aceptar.title = 'Añadirla a tu equipo: compartiréis el baúl';
      aceptar.onclick = () => equipoAccion(() => peticion('/api/equipo/miembros', { method: 'POST', body: JSON.stringify({ enlace: `${m.base}/#equipo:${m.id}:${m.publica || ''}` }) }), 'Aceptada.');
      fila.append(aceptar);
    }
    const quitar = document.createElement('button'); quitar.type = 'button';
    quitar.textContent = m.estado === 'solicitud' ? 'Ignorar' : 'Quitar';
    quitar.onclick = () => {
      if (m.estado !== 'solicitud' && !confirm(`¿Quitar «${m.nombre}» del equipo? Las cuentas no se borran: solo dejan de sincronizarse con ella.`)) return;
      equipoAccion(() => peticion(`/api/equipo/miembros/${m.id}`, { method: 'DELETE' }), 'Quitada del equipo.');
    };
    fila.append(quitar);
    lista.append(fila);
  }
  if (d.miembros.some((m) => m.estado === 'activo')) {
    const ahora = document.createElement('button'); ahora.type = 'button'; ahora.textContent = '⟳ Sincronizar ahora';
    ahora.onclick = () => equipoAccion(() => peticion('/api/equipo/ahora', { method: 'POST' }), 'Sincronizado.');
    lista.append(ahora);
  }
  if ((d.conflictos || []).length) {
    const aviso = document.createElement('p'); aviso.className = 'baul-nota'; aviso.textContent = '⚠ ' + d.conflictos.join(' ');
    lista.append(aviso);
  }
}

async function equipoAccion(fn, ok) {
  const salida = $('#equipo-resultado');
  salida.textContent = '…';
  try {
    await fn();
    salida.textContent = ok;
  } catch (e) { salida.textContent = '✕ ' + e.message; }
  await pintarEquipo();
  cargarCuentasSinEquipo();
}

// Recargar la lista de cuentas sin volver a pintar el equipo (evita el bucle).
async function cargarCuentasSinEquipo() {
  try { const { cuentas } = await peticion('/api/cuentas'); pintarCuentas(cuentas); } catch { /* da igual */ }
}

(function formularioEquipo() {
  if (!$('#baul-equipo')) return;
  $('#equipo-base-guardar').onclick = () => equipoAccion(
    () => peticion('/api/equipo/yo', { method: 'POST', body: JSON.stringify({ base: $('#equipo-base').value.trim() }) }),
    'Dirección guardada: ya puedes copiar tu enlace.');
  $('#equipo-copiar').onclick = async () => {
    const t = $('#equipo-mio').value;
    try { await navigator.clipboard.writeText(t); $('#equipo-resultado').textContent = 'Enlace copiado: pégalo en el baúl de la otra instalación.'; }
    catch { $('#equipo-mio').select(); $('#equipo-resultado').textContent = 'Selecciónalo y cópialo con Ctrl+C.'; }
  };
  $('#equipo-anadir').onclick = () => {
    const enlace = $('#equipo-nuevo').value.trim();
    if (!enlace) return;
    equipoAccion(async () => { await peticion('/api/equipo/miembros', { method: 'POST', body: JSON.stringify({ enlace }) }); $('#equipo-nuevo').value = ''; },
      'Añadida. Si todavía no te ha añadido, pega tu enlace en su baúl.');
  };
  $('#baul-equipo').addEventListener('toggle', () => { if ($('#baul-equipo').open) pintarEquipo(); });
})();


function pintarCuentas(cuentas) {
  const host = $('#lista-cuentas');
  host.replaceChildren();
  if (!cuentas.length) {
    host.innerHTML = '<p class="cuenta-vacio">Todavía no hay cuentas en el baúl. Crea la primera arriba.</p>';
    return;
  }
  for (const prov of ['codex', 'claude', 'deepseek', 'quotum']) {
    const grupo = cuentas.filter((c) => c.proveedor === prov);
    if (!grupo.length) continue;
    const titulo = document.createElement('div');
    titulo.className = 'cuenta-grupo';
    titulo.textContent = etiquetaProveedorCuenta(prov) + ` (${grupo.length})`;
    host.append(titulo);
    for (const c of grupo) host.append(filaCuenta(c));
  }
}

function filaCuenta(c) {
  const fila = document.createElement('div'); fila.className = 'cuenta-fila';
  const etq = document.createElement('span'); etq.className = 'etiqueta'; etq.textContent = c.etiqueta;
  const badge = document.createElement('span'); badge.className = 'estado-badge ' + c.estado; badge.textContent = c.estado;
  const email = document.createElement('span'); email.className = 'email';
  email.textContent = c.cuenta_email
    ? c.cuenta_email + (c.plan ? ' · ' + c.plan : '')
    : (c.estado === 'conectando' ? 'conectando…' : 'sin datos de cuenta');
  const dePago = c.tipo === 'clave';
  if (dePago) email.textContent = `gastado hoy ${dolares(c.gasto_hoy)} de ${dolares(c.tope_diario)} · máximo por turno ${dolares(c.tope_turno)}`;
  const limites = document.createElement('span'); limites.className = 'limites-mini';
  for (const l of (c.limites || [])) limites.append(pintarLimite(l));
  const acciones = document.createElement('span'); acciones.className = 'acciones';

  if (c.estado === 'asignada') {
    const proy = projectsCache.find((p) => p.id === c.project_id);
    const span = document.createElement('span'); span.className = 'email';
    span.textContent = 'en: ' + (proy ? proy.name : c.project_id || '—');
    acciones.append(span);
    const liberar = document.createElement('button'); liberar.type = 'button'; liberar.textContent = 'Liberar';
    liberar.onclick = () => liberarCuenta(c);
    acciones.append(liberar);
  } else if (c.estado === 'libre' && c.remota) {
    // Baúl sincronizado: la usa la otra instalación. Aquí no se toca hasta que la libere.
    badge.className = 'estado-badge asignada';
    badge.textContent = 'en uso fuera';
    const span = document.createElement('span'); span.className = 'email';
    span.textContent = 'en uso en: ' + c.remota;
    span.title = 'La tiene esa instalación del equipo: podrás usarla aquí cuando la libere o termine su turno.';
    acciones.append(span);
  } else if (c.estado === 'libre' && c.reserva) {
    badge.className = 'estado-badge asignada';
    badge.textContent = 'en uso en Sistema';
  } else if (c.estado === 'libre') {
    if (c.proveedor === 'quotum') {
      const span = document.createElement('span'); span.className = 'email'; span.textContent = 'se elige en Sistema';
      acciones.append(span);
    } else if (proyectoId) {
      const asignar = document.createElement('button'); asignar.type = 'button'; asignar.textContent = 'Asignar a este proyecto';
      asignar.onclick = () => reasignarCuenta(c);
      acciones.append(asignar);
    }
    const borrar = document.createElement('button'); borrar.type = 'button'; borrar.textContent = 'Eliminar';
    borrar.onclick = () => borrarCuenta(c);
    acciones.append(borrar);
  } else {
    const continuar = document.createElement('button'); continuar.type = 'button'; continuar.textContent = 'Continuar conexión';
    continuar.onclick = () => iniciarLogin(c);
    acciones.append(continuar);
    const borrar = document.createElement('button'); borrar.type = 'button'; borrar.textContent = 'Cancelar';
    borrar.onclick = () => borrarCuenta(c);
    acciones.append(borrar);
  }

  if (dePago) {
    const cambiar = document.createElement('button'); cambiar.type = 'button'; cambiar.textContent = 'Cambiar clave o límites';
    cambiar.onclick = () => { cambiarClave(c); $('#login-en-curso').scrollIntoView({ block: 'nearest' }); };
    acciones.prepend(cambiar);
  }
  if (c.reconectable) {
    const rec = document.createElement('button'); rec.type = 'button'; rec.textContent = '↻ Reconectar';
    rec.title = 'Volver a iniciar sesión en esta cuenta, sin quitarla de su proyecto';
    rec.onclick = () => { iniciarLogin(c); $('#login-en-curso').scrollIntoView({ block: 'nearest' }); };
    acciones.prepend(rec);
  }
  fila.append(etq, badge);
  if (dePago) {
    const pago = document.createElement('span'); pago.className = 'estado-badge pago'; pago.textContent = 'API key · de pago';
    fila.append(pago);
  }
  fila.append(email);
  if (c.sesion) {
    const { estado, texto, at } = c.sesion;
    const s = document.createElement('span'); s.className = 'estado-badge ' + estado;
    s.textContent = { funciona: '✓ funciona', caducada: '⚠ ' + texto, sin_comprobar: 'sin comprobar' }[estado];
    s.title = estado === 'caducada' ? 'Es la sesión guardada en esta instalación. Si la cuenta funciona en otra, únelas en «⇄ Equipo» y llegará sola; si no, pulsa «↻ Reconectar».'
      : estado === 'sin_comprobar' ? texto : at ? 'Comprobado: ' + new Date(at).toLocaleString('es') : '';
    fila.append(s);
    if (estado === 'caducada') {
      fila.style.boxShadow = 'inset 3px 0 0 #ff8f8f';
      fila.style.paddingLeft = '10px';
    }
  }
  fila.append(limites, acciones);
  return fila;
}

$('#cuentas-probar').onclick = async () => {
  const b = $('#cuentas-probar'); const sal = $('#cuentas-probar-resultado');
  b.disabled = true; sal.textContent = 'Probando cada cuenta…';
  try {
    const r = await peticion('/api/cuentas/probar', { method: 'POST', body: '{}' });
    const partes = [`Funcionan: ${r.funciona}`, `copias de aquí caducadas: ${r.caducada}`, `sin comprobar: ${r.sin_comprobar}`, ...(r.fuera ? [`en uso en otra instalación: ${r.fuera}`] : [])];
    sal.textContent = (r.alDiaCon.length ? `Sesiones al día con: ${r.alDiaCon.join(', ')}. `
      : r.sinContacto.length ? '' : 'Esta instalación no está unida a ninguna otra: solo se han mirado las copias de aquí. Para traer la sesión más reciente de tus servidores, únela en «⇄ Equipo». ')
      + (r.sinContacto.length ? `No respondió: ${r.sinContacto.join(', ')}. ` : '')
      + partes.join(' · ')
      + (r.sinRespuesta.length ? `. No respondió el proveedor para: ${r.sinRespuesta.join(', ')}` : '')
      + (r.sin_comprobar ? '. Las que quedan sin comprobar se sabrán al usarlas: probarlas aquí obligaría a renovarlas.' : '');
    await cargarCuentas();
  } catch (e) { sal.textContent = 'No se pudo probar: ' + e.message; }
  b.disabled = false;
};

// ------------------------------------------------ cuentas por API key
// La clave solo viaja del campo oculto al servidor; nunca vuelve a la pagina.

const dolares = (n) => (Number(n) || 0).toFixed(2).replace('.', ',') + ' $';

function camposClave(proveedor, { topeTurno = 1, topeDiario = 5, nueva = true } = {}) {
  const caja = document.createDocumentFragment();
  const campo = (texto, attrs) => {
    const l = document.createElement('label'); l.append(texto);
    const i = Object.assign(document.createElement('input'), attrs); l.append(i);
    caja.append(l); return i;
  };
  const clave = Object.assign(document.createElement('input'), { type: 'password', autocomplete: 'off', spellcheck: false,
    placeholder: nueva ? 'Pega aquí tu API key' : 'Clave nueva (vacío: se queda la que hay)' });
  clave.setAttribute('aria-label', 'API key');
  caja.append(clave);
  const num = { type: 'number', min: '0.05', max: '1000', step: '0.05' };
  const turno = campo('Máximo por turno, $', { ...num, value: topeTurno });
  const dia = campo('Máximo por día, $', { ...num, value: topeDiario });
  const nota = document.createElement('p');
  nota.textContent = 'La clave se guarda solo en esta instalación, no se vuelve a mostrar y no sale al llevar el baúl a otro servidor. '
    + 'El gasto es una estimación y un turno puede pasarse en lo que cueste su última respuesta: pon también un límite en la web del proveedor.'
    + (proveedor === 'deepseek' ? ' Lo que escribas y los archivos que lea el agente se envían a DeepSeek.' : '')
    + (proveedor === 'quotum' ? ' Está a prueba y solo sale en Sistema: el agente trabaja en la carpeta «pruebas-quotum», sin ejecutar comandos. Lo que escribas y los archivos que lea se envían a quotum.org: no le des claves ni datos de clientes. Mientras te queden tokens gratis no cobra; el gasto que verás es lo que costaría.' : '');
  caja.append(nota);
  return { caja, leer: () => ({ clave: clave.value.trim(), topeTurno: turno.value, topeDiario: dia.value }), vaciar: () => { clave.value = ''; } };
}

function cambiarClave(c) {
  detenerLoginEnCurso();
  const caja = document.createElement('div'); caja.className = 'login-caja';
  const campos = document.createElement('div'); campos.className = 'campos-clave';
  const f = camposClave(c.proveedor, { topeTurno: c.tope_turno, topeDiario: c.tope_diario, nueva: false });
  campos.append(f.caja);
  const error = document.createElement('div');
  const boton = (texto, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = texto; b.onclick = fn; return b; };
  caja.append(`Cuenta «${c.etiqueta}»`, campos, boton('Guardar', async () => {
    try {
      const v = f.leer();
      await peticion(`/api/cuentas/${encodeURIComponent(c.id)}/clave`, { method: 'POST', body: JSON.stringify(v) });
      f.vaciar();
      detenerLoginEnCurso();
      registrar(`Cuenta "${c.etiqueta}": ${v.clave ? 'clave y límites guardados' : 'límites guardados'}.`);
      await cargarCuentas();
      if (proyectoId) await cargarProveedor();
    } catch (e) { error.textContent = 'No se guardó: ' + e.message; }
  }), ' ', boton('Cancelar', detenerLoginEnCurso), error);
  $('#login-en-curso').replaceChildren(caja);
}

async function reasignarCuenta(c) {
  if (!proyectoId) return;
  if (c.tipo === 'clave' && !confirm(`«${c.etiqueta}» es de pago: lo que hagan con ${etiquetaProveedorCuenta(c.proveedor)} los especialistas de este proyecto se cobrará a tu API key, hasta ${dolares(c.tope_diario)} al día.${c.proveedor === 'claude' ? ' La suscripción de Claude que use el proyecto queda libre en el baúl.' : ''} ¿Asignarla?`)) return;
  try {
    await peticion(`/api/projects/${encodeURIComponent(proyectoId)}/reasignar-cuenta`, {
      method: 'POST', body: JSON.stringify({ cuentaId: c.id })
    });
    registrar(`Cuenta "${c.etiqueta}" reasignada a este proyecto.`);
    await cargarCuentas();
    await cargarProveedor();
  } catch (e) { alert('No se pudo reasignar: ' + e.message); }
}

async function liberarCuenta(c) {
  if (!c.project_id) return;
  try {
    await peticion(`/api/projects/${encodeURIComponent(c.project_id)}/liberar-cuenta`, {
      method: 'POST', body: JSON.stringify({ cuentaId: c.id })
    });
    registrar(`Cuenta "${c.etiqueta}" liberada al baúl.`);
    await cargarCuentas();
    await cargarProveedor();
  } catch (e) { alert('No se pudo liberar: ' + e.message); }
}

async function borrarCuenta(c) {
  if (!confirm(`¿Eliminar la cuenta "${c.etiqueta}" del baúl?`)) return;
  try {
    await peticion(`/api/cuentas/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
    if (loginEnCurso && loginEnCurso.cuentaId === c.id) detenerLoginEnCurso();
    await cargarCuentas();
  } catch (e) { alert('No se pudo eliminar: ' + e.message); }
}

function detenerLoginEnCurso() {
  if (loginEnCurso && loginEnCurso.timer) clearInterval(loginEnCurso.timer);
  loginEnCurso = null;
  $('#login-en-curso').replaceChildren();
}

async function iniciarLogin(c) {
  detenerLoginEnCurso();
  const host = $('#login-en-curso');
  const caja = document.createElement('div'); caja.className = 'login-caja';
  caja.textContent = 'Iniciando conexión…';
  host.replaceChildren(caja);
  try {
    if (c.proveedor === 'codex') {
      const out = await peticion(`/api/cuentas/${encodeURIComponent(c.id)}/login/codex`, { method: 'POST', body: '{}' });
      if (out.error) { caja.textContent = 'Error: ' + out.error; return; }
      caja.innerHTML = `Abre <a href="${escapeHtml(out.url)}" target="_blank" rel="noopener">${escapeHtml(out.url)}</a> `
        + `y escribe el código <code>${escapeHtml(out.codigo)}</code>. Esperando que lo autorices (se revisa solo)…`;
      loginEnCurso = { cuentaId: c.id, proveedor: 'codex' };
      loginEnCurso.timer = setInterval(async () => {
        try {
          const chk = await peticion(`/api/cuentas/${encodeURIComponent(c.id)}/login/codex/check`);
          if (chk.listo) { detenerLoginEnCurso(); registrar(`Cuenta "${c.etiqueta}" conectada.`); await cargarCuentas(); if (proyectoId) await cargarProveedor(); }
          else if (chk.error) { detenerLoginEnCurso(); caja.textContent = 'Error: ' + chk.error; host.replaceChildren(caja); }
        } catch { /* red momentánea: reintenta en el próximo tick */ }
      }, 3000);
    } else {
      const out = await peticion(`/api/cuentas/${encodeURIComponent(c.id)}/login/claude`, { method: 'POST', body: '{}' });
      caja.innerHTML = `Abre <a href="${escapeHtml(out.url)}" target="_blank" rel="noopener">${escapeHtml(out.url)}</a>, `
        + `autoriza y pega aquí el código que te dé:`;
      const input = document.createElement('input'); input.type = 'text'; input.placeholder = 'Código de Claude';
      const enviar = document.createElement('button'); enviar.type = 'button'; enviar.textContent = 'Enviar código'; enviar.style.marginTop = '6px';
      enviar.onclick = async () => {
        enviar.disabled = true;
        try {
          const r = await peticion(`/api/cuentas/${encodeURIComponent(c.id)}/login/claude/code`, {
            method: 'POST', body: JSON.stringify({ codigo: input.value })
          });
          if (r.ok) { detenerLoginEnCurso(); registrar(`Cuenta "${c.etiqueta}" conectada.`); await cargarCuentas(); if (proyectoId) await cargarProveedor(); }
          else { caja.append(document.createElement('br'), document.createTextNode('Error: ' + r.error)); enviar.disabled = false; }
        } catch (e) { caja.append(document.createElement('br'), document.createTextNode('Error: ' + e.message)); enviar.disabled = false; }
      };
      caja.append(document.createElement('br'), input, document.createElement('br'), enviar);
      loginEnCurso = { cuentaId: c.id, proveedor: 'claude' };
    }
  } catch (e) { caja.textContent = 'Error: ' + e.message; }
}

$('#cuentas-toggle').onclick = async () => {
  // Las cuentas son del administrador: con clave puesta, se pide antes de abrir el panel.
  if (window.ADMIN && !(await ADMIN.asegurar('Administrar cuentas'))) return;
  $('#panel-cuentas').hidden = false;
  cargarCuentas();
  if (window.ADMIN) ADMIN.estado().then((e) => { $('#cuentas-bloquear').hidden = !e.configurada; });
};
// Se llega desde el aviso de sesion caducada de un chat: directo a las cuentas.
if (new URL(location.href).searchParams.has('reconectar')) $('#cuentas-toggle').click();
$('#cuentas-bloquear').onclick = async () => { await ADMIN.salir(); detenerLoginEnCurso(); $('#panel-cuentas').hidden = true; };
$('#cuentas-cerrar').onclick = () => { detenerLoginEnCurso(); $('#panel-cuentas').hidden = true; };
let campoNuevo = null;
function pintarTipoCuenta() {
  const [proveedor, tipo] = $('#nueva-cuenta-proveedor').value.split(':');
  campoNuevo = tipo ? camposClave(proveedor) : null;
  $('#nueva-cuenta-clave').hidden = !tipo;
  $('#nueva-cuenta-clave').replaceChildren(...(campoNuevo ? [campoNuevo.caja] : []));
  $('#nueva-cuenta-crear').textContent = tipo ? '+ Guardar cuenta' : '+ Crear sesión';
}
$('#nueva-cuenta-proveedor').onchange = pintarTipoCuenta;
pintarTipoCuenta();   // el navegador puede recordar la opción al recargar

$('#nueva-cuenta-crear').onclick = async () => {
  const [proveedor, tipo] = $('#nueva-cuenta-proveedor').value.split(':');
  const etiqueta = $('#nueva-cuenta-etiqueta').value.trim();
  if (!etiqueta) { alert('Ponle una etiqueta a la cuenta.'); return; }
  if (tipo) {
    try {
      await peticion('/api/cuentas', { method: 'POST', body: JSON.stringify({ proveedor, tipo, etiqueta, ...campoNuevo.leer() }) });
      campoNuevo.vaciar();
      $('#nueva-cuenta-etiqueta').value = '';
      registrar(`Cuenta de pago "${etiqueta}" guardada.`);
      await cargarCuentas();
    } catch (e) { alert('No se pudo guardar la cuenta: ' + e.message); }
    return;
  }
  try {
    const c = await peticion('/api/cuentas', { method: 'POST', body: JSON.stringify({ proveedor, etiqueta }) });
    $('#nueva-cuenta-etiqueta').value = '';
    await cargarCuentas();
    await iniciarLogin(c);
  } catch (e) { alert('No se pudo crear la cuenta: ' + e.message); }
};

function registrar(texto) {
  historialLog.push({ hora: new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' }), texto });
  if (historialLog.length > 40) historialLog.shift();
  $('#log').replaceChildren(...historialLog.slice(-6).reverse().map((e) => {
    const div = document.createElement('div'); div.className = 'event';
    const small = document.createElement('small'); small.textContent = e.hora;
    div.append(small, document.createTextNode(e.texto)); return div;
  }));
}

// --------------------------------------------------------------- arranque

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

$('#actualizar').onclick = refrescar;

// ------------------------------------------------------------- pestañas

function mostrarPestana(costo) {
  $('#vista-equipo').hidden = costo;
  $('#vista-costo').hidden = !costo;
  $('#tab-btn-equipo').classList.toggle('activo', !costo);
  $('#tab-btn-equipo').setAttribute('aria-pressed', String(!costo));
  $('#tab-btn-costo').classList.toggle('activo', costo);
  $('#tab-btn-costo').setAttribute('aria-pressed', String(costo));
}
$('#tab-btn-equipo').onclick = () => mostrarPestana(false);
$('#tab-btn-costo').onclick = () => mostrarPestana(true);

// ---------------------------------------------------------- selector proyecto

async function cargarProyectos() {
  try {
    const { projects } = await peticion('/api/projects');
    projectsCache = projects;
    const sel = $('#selector-proyecto');
    sel.replaceChildren(...projects.map((p) => Object.assign(document.createElement('option'), { value: p.id, textContent: p.name })));
    if (!proyectoId || !projects.some((p) => p.id === proyectoId)) proyectoId = projects[0]?.id || null;
    if (proyectoId) sel.value = proyectoId;
    sel.onchange = () => {
      proyectoId = sel.value; localStorage.setItem('orq-proyecto', proyectoId);
      seleccionado = null; tareaSeleccionada = null;
      $('#detalle').hidden = true;
      nodosBot.clear(); nodo3dPorId.clear(); salasDom.clear();
      $('#room-host').replaceChildren(); $('#bots-base').replaceChildren();
      refrescar();
    };
  } catch (e) { registrar('No se pudo listar proyectos: ' + e.message); }
}

// -------------------------------------------------------------- sondeo

async function refrescar() {
  if (!proyectoId) return;
  if (cargando || document.hidden) return;
  cargando = true;
  try {
    const datos = await peticion('/api/orquestador?projectId=' + encodeURIComponent(proyectoId));
    ultimosDatos = datos; recibido = Date.now();
    $('#proyecto-nombre').textContent = datos.project.name;
    document.title = 'Orquestador · ' + datos.project.name;
    const tablero = BoardDatos.construirTablero(datos);
    tablero._rawTasks = datos.tasks; tablero._rawNotices = datos.notices;
    ultimoTablero = tablero;
    pintarTareas(tablero);
    pintarCierre(tablero);
    pintarMantenimiento(datos);
    pintarSalas(tablero);
    cargarProveedor();
    if (seleccionado) renderInspector();
    $('#footer-estado').textContent = 'proyecto activo · ' + new Date().toLocaleTimeString('es');
    pintarCostoEstado('Actualizado ' + fecha(datos.metricas.generadoEn));
    pintarResumen(datos); pintarModelos(datos); pintarTrabajos(datos); pintarAvisos(datos);
    $('#cola-costo').textContent = `· ${datos.queue.running} en ejecución · ${datos.queue.pending} en cola · ${datos.queue.waiting} esperando cuota`;
  } catch (e) {
    registrar('Error leyendo el estado: ' + e.message);
    pintarCostoEstado('Sin conexión: ' + e.message);
  } finally { cargando = false; }
}

// ---------------------------------------------------------- tareas / cierre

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

// --------------------------------------------------------- mantenimiento
//
// Cierra tareas atascadas (error/attention/blocked) o marca avisos como
// resueltos, directamente desde el panel. Nunca reintenta ni marca algo
// como completado: solo cancela (workflow.cancel, cascada a subtareas,
// conserva historial) o resuelve el aviso (workflow.resolveNotice). Mismas
// operaciones que ya usa Jefe Maestro, disparadas aquí por una persona.

async function accionMantenimiento(boton, ruta, cuerpo, etiquetaOk) {
  boton.disabled = true; const original = boton.textContent; boton.textContent = '…';
  try {
    await peticion(ruta, { method: 'POST', body: JSON.stringify(cuerpo) });
    registrar(etiquetaOk);
    await refrescar();
  } catch (e) {
    registrar('Error en mantenimiento: ' + e.message);
    boton.disabled = false; boton.textContent = original;
  }
}

function filaMantenimiento(texto, onClick, textoBoton) {
  const fila = document.createElement('div'); fila.className = 'mant-item';
  const span = document.createElement('span'); span.textContent = texto;
  const boton = document.createElement('button'); boton.type = 'button'; boton.textContent = textoBoton;
  boton.onclick = () => { if (confirm('¿Seguro? Esto no se puede deshacer.')) onClick(boton); };
  fila.append(span, boton);
  return fila;
}

function pintarMantenimiento(datos) {
  const host = $('#mantenimiento-lista');
  // Tambien las que se quedan «en revision» o «interrumpidas» sin que nadie
  // las toque: Jefe Maestro no las valido y no dejaron aviso, asi que solo
  // inflaban «Tareas abiertas» (caso madre, 2026-12-15). Se ofrecen pasados
  // 30 minutos sin cambios, para no cerrar algo que aun se esta revisando.
  const quieta = (t) => Date.now() - new Date(t.updated_at).getTime() > 30 * 60 * 1000;
  const tareas = (datos.tasks || []).filter((t) => ['error', 'attention', 'blocked'].includes(t.status)
    || (['review', 'interrupted'].includes(t.status) && quieta(t)));
  const avisos = datos.notices || [];
  const filas = [];
  for (const t of tareas) {
    const owner = (ultimoTablero?.agentes.find((a) => a.id === t.owner_id) || {}).name || t.owner_id;
    const etiqueta = t.status === 'review' ? 'en revisión sin cerrar' : (BoardDatos.TASK_LABELS[t.status] || t.status);
    const desde = ['review', 'interrupted'].includes(t.status) && t.updated_at
      ? ` · sin cambios desde ${new Date(t.updated_at).toLocaleString('es', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}` : '';
    filas.push(filaMantenimiento(
      `[tarea] ${t.title} · ${owner} · ${etiqueta}${desde}`,
      (boton) => accionMantenimiento(boton, '/api/orquestador/tarea/cerrar', { projectId: proyectoId, taskId: t.id }, 'Tarea cerrada: ' + t.title),
      'Cerrar'
    ));
  }
  for (const n of avisos) {
    filas.push(filaMantenimiento(
      `[aviso] ${n.title}`,
      (boton) => accionMantenimiento(boton, '/api/orquestador/aviso/resolver', { projectId: proyectoId, noticeId: n.id, response: 'Cerrado manualmente desde el panel.' }, 'Aviso resuelto: ' + n.title),
      'Resolver'
    ));
  }
  host.replaceChildren(...(filas.length ? filas : [Object.assign(document.createElement('p'), { className: 'mant-vacio', textContent: 'Nada que cerrar: sin tareas atascadas ni avisos pendientes.' })]));
}

// ----------------------------------------------------------- avatares 3D

function nodoBot(agente) {
  let n = nodosBot.get(agente.id);
  if (!n) {
    n = document.createElement('button'); n.type = 'button'; n.className = 'bot'; n.dataset.id = agente.id;
    n.innerHTML = '<span class="avatar"></span><strong></strong><small></small><span class="ctx" hidden><span></span></span>';
    n.onclick = () => { seleccionado = agente.id; pintarSeleccion(); renderInspector(); };
    nodosBot.set(agente.id, n);
    if (typeof Node3D !== 'undefined') nodo3dPorId.set(agente.id, Node3D.crear(n.querySelector('.avatar'), { tam: 40, cerebro: !!agente.esArquitecto }));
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
  const nodo = nodo3dPorId.get(agente.id);
  if (nodo && typeof Node3D !== 'undefined') Node3D.actualizar(nodo, { estado: estadoExpr, color: agente.avatarColor, esOro: !!agente.esArquitecto });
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

/**
 * Celda del bot: el boton del avatar y, debajo, que hace ahora en palabras.
 * Van separados porque la linea tambien se pulsa (despliega lo ultimo del
 * turno) y un boton dentro de otro boton no es HTML valido.
 */
const celdasBot = new Map();
function celdaBot(agente) {
  let c = celdasBot.get(agente.id);
  if (!c) {
    c = document.createElement('div'); c.className = 'bot-celda';
    c.append(nodoBot(agente));
    if (typeof ActividadUI !== 'undefined') c.append(ActividadUI.crear());
    celdasBot.set(agente.id, c);
  }
  const linea = c.querySelector('.ahora');
  if (linea) ActividadUI.pintar(linea, agente.ahora);
  return c;
}

function pintarGrupo(contenedor, agentes) {
  contenedor.replaceChildren(...agentes.map((a) => { const n = nodoBot(a); pintarBot(n, a); return celdaBot(a); }));
  pintarEnlaces(contenedor, agentes.filter((a) => ESTADOS_GIRANDO.has(a.estado)));
}

function svgEnlaces(contenedor) {
  let svg = contenedor.querySelector('svg.enlaces');
  if (!svg) { svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('class', 'enlaces'); contenedor.prepend(svg); }
  return svg;
}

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
  const pares = jefe ? activos.filter((a) => a !== jefe).map((a) => [jefe, a]) : activos.slice(1).map((a, i) => [activos[i], a]);
  svg.replaceChildren();
  for (const [a, b] of pares) {
    const pa = centro(a), pb = centro(b);
    const ns = 'http://www.w3.org/2000/svg';
    const linea = document.createElementNS(ns, 'line');
    linea.setAttribute('x1', pa.x); linea.setAttribute('y1', pa.y); linea.setAttribute('x2', pb.x); linea.setAttribute('y2', pb.y);
    linea.setAttribute('stroke', pb.color);
    svg.append(linea);
    const particula = document.createElementNS(ns, 'circle');
    particula.setAttribute('class', 'particula'); particula.setAttribute('r', '2.4'); particula.setAttribute('fill', pb.color); particula.setAttribute('style', `color:${pb.color}`);
    const anim = document.createElementNS(ns, 'animateMotion');
    anim.setAttribute('dur', (1.1 + Math.random() * 0.6).toFixed(2) + 's'); anim.setAttribute('repeatCount', 'indefinite');
    anim.setAttribute('path', `M${pa.x},${pa.y} L${pb.x},${pb.y}`);
    particula.append(anim); svg.append(particula);
  }
}

function pintarSalas(tablero) {
  const base = $('#bots-base');
  pintarGrupo(base, tablero.agentes.filter((a) => a.room === 'base'));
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

function renderInspector() {
  const tablero = ultimoTablero;
  const agente = tablero && tablero.agentes.find((a) => a.id === seleccionado);
  if (!agente) { $('#agent-name').textContent = 'Ninguno'; $('#detail').textContent = 'Pulsa un bot para inspeccionarlo.'; $('#campos').replaceChildren(); return; }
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
  campos.push(campo('HACIENDO AHORA', agente.ahora && agente.ahora.frase ? agente.ahora.frase : null));
  campos.push(campo('DEPENDENCIAS / BLOQUEO', agente.bloqueo));
  campos.push(campo('REUNIÓN EN CURSO', agente.detalle));
  campos.push(campo('CONTEXTO', agente.contexto ? `${agente.contexto.usado ?? '?'} / ${agente.contexto.ventana ?? '?'} (${agente.contexto.pct ?? '?'}%)` : null));
  campos.push(campo('EVIDENCIA / RESULTADO', agente.tareaFoco ? (agente.tareaFoco.evidence || agente.tareaFoco.result) : null));
  campos.push(campo('ÚLTIMA ACTUALIZACIÓN DE LA TAREA', agente.tareaFoco ? agente.tareaFoco.actualizada : null));
  campos.push(campo('RESERVAS DE ARCHIVO', agente.reservas.length ? agente.reservas.map((r) => r.path).join('\n') : null));
  $('#campos').replaceChildren(...campos.flat());
}

// ------------------------------------------------------------ pestaña Costo
// (misma lógica que ya corría en este servidor, solo reubicada bajo tab)

function pintarCostoEstado(txt) { $('#estado-costo').textContent = txt; }

function tarjeta(titulo, valor, nota) { const d = document.createElement('div'); d.className = 'metrica'; const s = document.createElement('span'); s.textContent = titulo; const st = document.createElement('strong'); st.textContent = valor; const sm = document.createElement('small'); sm.textContent = nota; d.append(s, st, sm); return d; }

function pintarResumen(datos) {
  const m = datos.metricas, total = m.total, delta = Math.max(0, Date.now() - recibido);
  $('#resumen').replaceChildren(
    tarjeta('Tiempo activo del proyecto', duracion(total.ejecucionMs + (total.enCurso ? delta : 0)), 'Sin duplicar ejecuciones paralelas'),
    tarjeta('Horas acumuladas de agentes', duracion(total.agentesMs + total.enCurso * delta), `${total.enCurso} ejecución(es) en curso`),
    tarjeta('Tokens registrados', entero(total.entrada + total.salida + total.cache), `${total.sinTokens} registro(s) con consumo pendiente/no informado`),
    tarjeta('USD equivalente', (total.sinCoste ? '≥ ' : '') + usd(total.totalUsd), `${usd(total.informadoUsd)} informados + ${usd(total.estimadoUsd)} estimados${total.sinCoste ? ' · total parcial' : ''}`)
  );
}

function pintarModelos(datos) {
  const body = $('#modelos'); body.replaceChildren();
  for (const m of datos.metricas.total.modelos) {
    const tr = document.createElement('tr');
    for (const v of [m.proveedor === 'codex' ? 'ChatGPT / Codex' : m.proveedor, m.modelo, entero(m.entrada), entero(m.cache), entero(m.salida), usd(m.informadoUsd), usd(m.estimadoUsd), m.sinCoste || m.sinTokens ? `Parcial · ${m.sinCoste} sin coste · ${m.sinTokens} sin tokens` : 'Registrado']) {
      const td = document.createElement('td'); td.textContent = v; tr.append(td);
    }
    body.append(tr);
  }
  if (!body.children.length) { const tr = document.createElement('tr'); const td = document.createElement('td'); td.textContent = 'Todavía no hay consumo registrado.'; td.colSpan = 8; tr.append(td); body.append(tr); }
  $('#nota-coste').textContent = datos.metricas.nota + (datos.metricas.historicoParcial ? ' Hay historial anterior al registro detallado de intentos.' : '');
  $('#tarifas').href = datos.metricas.tarifas.fuente;
  $('#tarifas').textContent = 'tarifas consultadas el ' + datos.metricas.tarifas.fecha;
}

function pintarTrabajos(datos) {
  const body = $('#trabajos'); body.replaceChildren();
  const porId = new Map(datos.metricas.trabajos.map((t) => [t.id, t]));
  const orden = [], vistos = new Set();
  function agregar(t) { if (vistos.has(t.id)) return; vistos.add(t.id); orden.push(t); for (const hijo of porId.values()) if (hijo.parent_id === t.id) agregar(hijo); }
  for (const t of porId.values()) if (!t.parent_id || !porId.has(t.parent_id)) agregar(t);
  for (const t of porId.values()) agregar(t);
  for (const t of orden) {
    const tr = document.createElement('tr'); if (t.parent_id) tr.className = 'subtarea'; tr.id = 'trabajo-' + t.id;
    if (tareaSeleccionada === t.id) tr.classList.add('selected');
    const td = document.createElement('td'); const b = document.createElement('button'); b.type = 'button'; b.textContent = (t.parent_id ? '↳ ' : '') + t.title; b.onclick = () => seleccionarTrabajo(t.id); td.append(b); tr.append(td);
    for (const v of [BoardDatos.TASK_LABELS[t.status] || t.status, fecha(t.inicio), fecha(t.fin)]) { const c = document.createElement('td'); c.textContent = v; tr.append(c); }
    const reloj = document.createElement('td'), horas = document.createElement('td'); reloj.dataset.reloj = ''; horas.dataset.horas = ''; tr.append(reloj, horas);
    const tok = document.createElement('td'); tok.textContent = entero(t.entrada + t.cache + t.salida) + (t.sinTokens ? ' · parcial' : ''); tr.append(tok);
    const costo = document.createElement('td'); costo.textContent = (t.sinCoste ? '≥ ' : '') + usd(t.totalUsd); tr.append(costo);
    body.append(tr);
  }
  if (!orden.length) { const tr = document.createElement('tr'); const td = document.createElement('td'); td.textContent = 'Todavía no hay trabajos registrados.'; td.colSpan = 8; tr.append(td); body.append(tr); }
}

function pintarAvisos(datos) {
  $('#avisos').replaceChildren(...(datos.notices.length ? datos.notices.map((n) => { const a = document.createElement('article'); a.className = 'aviso'; const s = document.createElement('strong'); s.textContent = n.title; const p = document.createElement('p'); p.textContent = n.body; a.append(s, p); return a; }) : [Object.assign(document.createElement('p'), { textContent: 'Sin avisos pendientes.' })]));
}

async function seleccionarTrabajo(id) {
  tareaSeleccionada = id;
  const tarea = (ultimosDatos?.tasks || []).find((t) => t.id === id); if (!tarea) return;
  $('#detalle').hidden = false; $('#detalle-titulo').textContent = tarea.title;
  $('#detalle-criterios').textContent = 'Criterios: ' + (tarea.acceptance || 'No informados');
  $('#detalle-evidencia').textContent = [tarea.checkpoint, tarea.result, tarea.evidence].filter(Boolean).join('\n\n') || 'Sin evidencia registrada.';
  try {
    const d = await peticion('/api/workflow/output?projectId=' + encodeURIComponent(proyectoId) + '&taskId=' + encodeURIComponent(id));
    if (tareaSeleccionada === id) $('#detalle-salida').textContent = d.output.map((o) => `[${o.created_at}] ${o.text}`).join('\n') || 'Sin salida registrada.';
  } catch (e) { if (tareaSeleccionada === id) $('#detalle-salida').textContent = e.message; }
}

function pintarRelojesLive() {
  if (!ultimosDatos) return;
  const m = ultimosDatos.metricas, total = m.total, delta = Math.max(0, Date.now() - recibido);
  const strongs = $('#resumen')?.children;
  if (strongs && strongs.length === 4) {
    strongs[0].querySelector('strong').textContent = duracion(total.ejecucionMs + (total.enCurso ? delta : 0));
    strongs[1].querySelector('strong').textContent = duracion(total.agentesMs + total.enCurso * delta);
  }
  for (const t of m.trabajos) {
    const r = document.getElementById('trabajo-' + t.id); if (!r) continue;
    const reloj = r.querySelector('[data-reloj]'), horas = r.querySelector('[data-horas]');
    if (reloj) reloj.textContent = t.inicio ? duracion(t.transcurridoMs + (!t.fin ? delta : 0)) : 'Sin iniciar';
    if (horas) horas.textContent = duracion(t.agentesMs + t.enCurso * delta);
  }
}

// ------------------------------------------------ movil: barra inferior
// En el telefono las pestanas y botones de arriba bajan a una barra al
// alcance del pulgar, y el inspector sube como hoja al tocar un bot.
const esMovilOrq = () => matchMedia('(max-width: 900px)').matches;
function marcarBarraOrq() {
  const costo = !$('#vista-costo').hidden;
  for (const b of document.querySelectorAll('.barra-movil button[data-ir]')) {
    b.classList.toggle('activo', b.dataset.ir === (costo ? 'costo' : 'equipo'));
  }
}
function cerrarInspectorMovil() {
  document.querySelector('.inspector').classList.remove('ver');
  $('#velo').hidden = true;
}
for (const b of document.querySelectorAll('.barra-movil button')) {
  b.onclick = () => {
    cerrarInspectorMovil();
    if (b.dataset.ir === 'equipo') $('#tab-btn-equipo').click();
    else if (b.dataset.ir === 'costo') $('#tab-btn-costo').click();
    else if (b.dataset.ir === 'cuentas') $('#cuentas-toggle').click();
    else if (b.dataset.ir === 'actualizar') $('#actualizar').click();
    marcarBarraOrq();
  };
}
$('#velo').onclick = cerrarInspectorMovil;
$('#inspector-cerrar').onclick = cerrarInspectorMovil;
document.addEventListener('click', (e) => {
  if (!esMovilOrq() || !e.target.closest('.bot')) return;
  // El inspector se pinta en el mismo clic: se abre justo despues.
  setTimeout(() => { document.querySelector('.inspector').classList.add('ver'); $('#velo').hidden = false; }, 0);
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') cerrarInspectorMovil(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// --------------------------------------------------------------- arranque

document.addEventListener('visibilitychange', () => { if (!document.hidden) refrescar(); });

(async function iniciar() {
  await cargarProyectos();
  await refrescar();
  setInterval(refrescar, 5000);
  setInterval(() => { if (!document.hidden) pintarRelojesLive(); }, 1000);
})();

// ------------------------------------------- llevar el baul a otro servidor
//
// Exportar descarga un archivo cifrado con tu contrasena; importar lo revisa
// primero (que cuentas son nuevas y cuales ya estan) y solo aplica al
// confirmar. La contrasena no se guarda: se borra de los campos al terminar.

(function baulMover() {
  const res = $('#baul-resultado');
  if (!res) return;
  const clave = $('#baul-clave');
  const clave2 = $('#baul-clave2');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const limpiar = () => { clave.value = ''; clave2.value = ''; };
  const mostrar = (html) => { res.innerHTML = html; };
  let sobre = null;

  $('#baul-exportar').onclick = async () => {
    if (clave.value.length < 10) return mostrar('<p class="error">La contraseña debe tener al menos 10 caracteres.</p>');
    if (clave.value !== clave2.value) return mostrar('<p class="error">Las dos contraseñas no coinciden.</p>');
    mostrar('<p>Cifrando…</p>');
    try {
      const r = await peticion('/api/cuentas/baul/exportar', { method: 'POST', body: JSON.stringify({ clave: clave.value }) });
      const blob = new Blob([JSON.stringify(r.sobre, null, 1)], { type: 'application/json' });
      const a = document.createElement('a');
      const nombre = String(r.sobre.instalacion || 'codex-web').replace(/[^\w.-]+/g, '_');
      a.href = URL.createObjectURL(blob);
      a.download = `baul-${nombre}-${r.sobre.creado.slice(0, 10)}.json`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      mostrar(`<p>✓ Exportadas <b>${r.exportadas}</b> cuentas en <b>${esc(a.download)}</b>.</p>`
        + (r.sinCredencial.length ? `<p class="saltar">Sin sesión iniciada, no van: ${r.sinCredencial.map(esc).join(', ')}.</p>` : ''));
    } catch (e) { mostrar(`<p class="error">${esc(e.message)}</p>`); }
    finally { limpiar(); }
  };

  $('#baul-elegir').onclick = () => {
    if (clave.value.length < 10) return mostrar('<p class="error">Escribe primero la contraseña con la que se exportó el archivo.</p>');
    $('#baul-archivo').click();
  };

  const ACCION = { nueva: 'Se crea', reemplazar: 'Se le pone la sesión del archivo', saltar: 'No se toca', invalida: 'No se puede importar' };
  async function revisar(aplicar) {
    try {
      const r = await peticion('/api/cuentas/baul/importar', { method: 'POST',
        body: JSON.stringify({ sobre, clave: clave.value, modo: $('#baul-modo').value, aplicar }) });
      if (aplicar) {
        sobre = null;
        limpiar();
        mostrar(`<p>✓ Importado: <b>${r.creadas}</b> nuevas, <b>${r.reemplazadas}</b> actualizadas, ${r.saltadas} sin tocar.</p>`);
        await cargarCuentas();
        return;
      }
      const cambian = r.cuentas.filter((c) => c.accion === 'nueva' || c.accion === 'reemplazar').length;
      mostrar(`<p>Archivo de <b>${esc(r.origen || '¿?')}</b>, exportado ${esc((r.exportado_en || '').slice(0, 16).replace('T', ' '))}:</p>
        <table><tr><th>Cuenta</th><th>Proveedor</th><th>Correo</th><th>Qué pasará</th></tr>
        ${r.cuentas.map((c) => `<tr><td>${esc(c.etiqueta)}</td><td>${esc(etiquetaProveedorCuenta(c.proveedor))}</td>
          <td>${esc(c.cuenta_email || '—')}</td><td class="${esc(c.accion)}">${esc(ACCION[c.accion] || c.accion)}${c.motivo ? ` (${esc(c.motivo)})` : ''}</td></tr>`).join('')}
        </table>
        ${cambian ? `<button type="button" id="baul-aplicar">Importar ${cambian} ${cambian === 1 ? 'cuenta' : 'cuentas'}</button>`
          : '<p>No hay nada que importar con este modo.</p>'}
        <button type="button" id="baul-cancelar">Cancelar</button>`);
      const ap = $('#baul-aplicar');
      if (ap) ap.onclick = () => { ap.disabled = true; revisar(true); };
      $('#baul-cancelar').onclick = () => { sobre = null; limpiar(); mostrar(''); };
    } catch (e) { mostrar(`<p class="error">${esc(e.message)}</p>`); }
  }

  $('#baul-archivo').onchange = async () => {
    const f = $('#baul-archivo').files[0];
    $('#baul-archivo').value = '';
    if (!f) return;
    try { sobre = JSON.parse(await f.text()); } catch { return mostrar('<p class="error">El archivo no es un JSON válido.</p>'); }
    mostrar('<p>Descifrando y revisando…</p>');
    revisar(false);
  };
  // Cambiar el modo con un archivo cargado vuelve a revisar.
  $('#baul-modo').onchange = () => { if (sobre) revisar(false); };
})();

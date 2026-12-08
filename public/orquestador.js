(() => {
'use strict';
const $ = s => document.querySelector(s);
const proyectoId = new URL(location.href).searchParams.get('projectId');
const salas = { base: 'En espera', work: 'Ejecución y cola', sync: 'Correo pendiente', archive: 'Dependencias', blocked: 'Bloqueos y pruebas' };
const estados = { idle: 'En espera', running: 'Ejecutando', queued: 'En cola', review: 'Coordinando', meeting: 'Correo pendiente', waiting: 'Esperando dependencia', quota: 'Esperando cuota', human: 'Prueba pendiente', error: 'Error' };
const nodos = new Map();
let datos = null, recibido = 0, cargando = false, tareaSeleccionada = null;
function el(tag, texto, clase) { const e = document.createElement(tag); if (texto !== undefined) e.textContent = texto; if (clase) e.className = clase; return e; }
function entero(n) { return Number(n || 0).toLocaleString('es-PE'); }
function usd(n) { return '$' + Number(n || 0).toLocaleString('es-PE', { minimumFractionDigits: 4, maximumFractionDigits: 4 }); }
function duracion(ms) { const s = Math.max(0, Math.floor(ms / 1000)); return `${String(Math.floor(s / 3600)).padStart(2,'0')}:${String(Math.floor(s / 60) % 60).padStart(2,'0')}:${String(s % 60).padStart(2,'0')}`; }
function fecha(s) { return s ? new Date(s).toLocaleString('es-PE') : '—'; }
async function api(ruta) {
  const token = localStorage.getItem('v4token') || '';
  const res = await fetch(ruta, { headers: { 'x-v4-token': token }, cache: 'no-store' });
  const d = await res.json();
  if (!res.ok) throw new Error(res.status === 401 ? 'Vuelve al equipo e inicia sesión para abrir este panel.' : d.error || `HTTP ${res.status}`);
  return d;
}
function tarjeta(titulo, valor, nota) { const d = el('div', undefined, 'metrica'); d.append(el('span', titulo), el('strong', valor), el('small', nota)); return d; }
function pintarRelojes() {
  if (!datos) return;
  const m = datos.metricas, total = m.total, delta = Math.max(0, Date.now() - recibido);
  $('#resumen').replaceChildren(
    tarjeta('Tiempo activo del proyecto', duracion(total.ejecucionMs + (total.enCurso ? delta : 0)), 'Sin duplicar ejecuciones paralelas'),
    tarjeta('Horas acumuladas de agentes', duracion(total.agentesMs + total.enCurso * delta), `${total.enCurso} ejecución(es) en curso`),
    tarjeta('Tokens registrados', entero(total.entrada + total.salida + total.cache), `${total.sinTokens} registro(s) con consumo pendiente/no informado`),
    tarjeta('USD equivalente', (total.sinCoste ? '≥ ' : '') + usd(total.totalUsd), `${usd(total.informadoUsd)} informados + ${usd(total.estimadoUsd)} estimados${total.sinCoste ? ' · total parcial' : ''}`)
  );
  for (const t of m.trabajos) {
    const r = document.getElementById('trabajo-' + t.id);
    if (!r) continue;
    r.querySelector('[data-reloj]').textContent = t.inicio ? duracion(t.transcurridoMs + (!t.fin ? delta : 0)) : 'Sin iniciar';
    r.querySelector('[data-horas]').textContent = duracion(t.agentesMs + t.enCurso * delta);
  }
}
function pintarModelos() {
  const body = $('#modelos'); body.replaceChildren();
  for (const m of datos.metricas.total.modelos) {
    const tr = el('tr');
    for (const v of [m.proveedor === 'codex' ? 'ChatGPT / Codex' : m.proveedor, m.modelo, entero(m.entrada), entero(m.cache), entero(m.salida), usd(m.informadoUsd), usd(m.estimadoUsd), m.sinCoste || m.sinTokens ? `Parcial · ${m.sinCoste} sin coste · ${m.sinTokens} sin tokens` : 'Registrado']) tr.append(el('td', v));
    body.append(tr);
  }
  if (!body.children.length) { const td = el('td', 'Todavía no hay consumo registrado.'); td.colSpan = 8; const tr = el('tr'); tr.append(td); body.append(tr); }
  $('#nota-coste').textContent = datos.metricas.nota + (datos.metricas.historicoParcial ? ' Hay historial anterior al registro detallado de intentos.' : '');
  $('#tarifas').href = datos.metricas.tarifas.fuente;
  $('#tarifas').textContent = 'tarifas consultadas el ' + datos.metricas.tarifas.fecha;
}
function pintarEquipo() {
  const tablero = BoardDatos.construirTablero(datos);
  const ids = new Set(tablero.agentes.map(a => a.id));
  for (const [id, n] of nodos) if (!ids.has(id)) { Node3D.destruir(n.handle); nodos.delete(id); }
  const host = $('#salas'); host.replaceChildren();
  for (const [key, titulo] of Object.entries(salas)) {
    const agentes = tablero.agentes.filter(a => a.room === key);
    if (!agentes.length) continue;
    const sala = el('div', undefined, 'sala'), grupo = el('div', undefined, 'agentes'); sala.append(el('h3', `${titulo} · ${agentes.length}`), grupo);
    for (const a of agentes) {
      let n = nodos.get(a.id);
      if (!n) {
        const card = el('article', undefined, 'agente'), avatar = el('div', undefined, 'avatar'), name = el('strong'), estado = el('small');
        card.append(avatar, name, estado);
        n = { card, name, estado, handle: Node3D.crear(avatar, { tam: 68, esOro: a.esArquitecto, cerebro: a.esArquitecto }) };
        nodos.set(a.id,n);
      }
      n.name.textContent = a.name; n.estado.textContent = estados[a.estado] || a.estado; n.card.dataset.estado = a.estado;
      n.card.title = [a.area, a.model, a.bloqueo, ...a.tareas.map(t => t.title)].filter(Boolean).join('\n');
      Node3D.actualizar(n.handle, { estado: a.estado === 'running' ? 'piensa' : ['human','quota','error'].includes(a.estado) ? 'alerta' : 'normal', color: a.avatarColor, esOro: a.esArquitecto });
      grupo.append(n.card);
    }
    host.append(sala);
  }
  if (!tablero.agentes.length) host.append(el('p', 'Este proyecto todavía no tiene especialistas.'));
}
function pintarTrabajos() {
  const body = $('#trabajos'); body.replaceChildren();
  const porId = new Map(datos.metricas.trabajos.map(t => [t.id,t]));
  // Padres junto a sus subtareas; un ciclo de datos no bloquea la vista.
  const orden = [], vistos = new Set();
  function agregar(t) { if (vistos.has(t.id)) return; vistos.add(t.id); orden.push(t); for (const hijo of porId.values()) if (hijo.parent_id === t.id) agregar(hijo); }
  for (const t of porId.values()) if (!t.parent_id || !porId.has(t.parent_id)) agregar(t);
  for (const t of porId.values()) agregar(t);
  for (const t of orden) {
    const tr = el('tr', undefined, t.parent_id ? 'subtarea' : ''); tr.id = 'trabajo-' + t.id;
    if (tareaSeleccionada === t.id) tr.classList.add('selected');
    const td = el('td'), b = el('button', (t.parent_id ? '↳ ' : '') + t.title); b.type = 'button'; b.onclick = () => seleccionar(t.id); td.append(b); tr.append(td);
    tr.append(el('td', BoardDatos.TASK_LABELS[t.status] || t.status), el('td', fecha(t.inicio)), el('td', fecha(t.fin)));
    const reloj = el('td'), horas = el('td'); reloj.dataset.reloj = ''; horas.dataset.horas = ''; tr.append(reloj,horas);
    tr.append(el('td', entero(t.entrada+t.cache+t.salida) + (t.sinTokens ? ' · parcial' : '')), el('td', (t.sinCoste ? '≥ ' : '') + usd(t.totalUsd)));
    body.append(tr);
  }
  if (!orden.length) { const tr = el('tr'), td = el('td','Todavía no hay trabajos registrados.'); td.colSpan=8; tr.append(td); body.append(tr); }
}
async function seleccionar(id) {
  tareaSeleccionada = id;
  const tarea = datos.tasks.find(t => t.id === id); if (!tarea) return;
  $('#detalle').hidden = false; $('#detalle-titulo').textContent = tarea.title;
  $('#detalle-criterios').textContent = 'Criterios: ' + (tarea.acceptance || 'No informados');
  $('#detalle-evidencia').textContent = [tarea.checkpoint,tarea.result,tarea.evidence].filter(Boolean).join('\n\n') || 'Sin evidencia registrada.';
  try {
    const d = await api('/api/workflow/output?projectId=' + encodeURIComponent(proyectoId) + '&taskId=' + encodeURIComponent(id));
    if (tareaSeleccionada === id) $('#detalle-salida').textContent = d.output.map(o => `[${o.created_at}] ${o.text}`).join('\n') || 'Sin salida registrada.';
  } catch (e) { if (tareaSeleccionada === id) $('#detalle-salida').textContent = e.message; }
}
async function refrescar() {
  if (!proyectoId) { $('#error').hidden = false; $('#error').textContent = 'Abre Orquestador desde un proyecto del equipo.'; return; }
  if (cargando || document.hidden) return;
  cargando = true;
  try {
    datos = await api('/api/orquestador?projectId=' + encodeURIComponent(proyectoId)); recibido = Date.now();
    $('#proyecto').textContent = datos.project.name; document.title = 'Orquestador · ' + datos.project.name;
    $('#estado').textContent = 'Actualizado ' + fecha(datos.metricas.generadoEn); $('#error').hidden = true;
    $('#cola').textContent = `· ${datos.queue.running} en ejecución · ${datos.queue.pending} en cola · ${datos.queue.waiting} esperando cuota`;
    pintarEquipo(); pintarModelos(); pintarTrabajos(); pintarRelojes();
    const avisos = datos.notices.map(n => { const a=el('article',undefined,'aviso'); a.append(el('strong',n.title),el('p',n.body)); return a; });
    $('#avisos').replaceChildren(...(avisos.length ? avisos : [el('p','Sin avisos pendientes.')]));
    if (tareaSeleccionada) seleccionar(tareaSeleccionada);
  } catch (e) { $('#error').hidden=false; $('#error').textContent=e.message; $('#estado').textContent='Sin conexión: los contadores muestran la última foto recibida.'; datos=null; }
  finally { cargando=false; }
}
$('#reducir-movimiento').checked = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
$('#refrescar').onclick = refrescar;
document.addEventListener('visibilitychange', () => { if (!document.hidden) refrescar(); });
refrescar(); setInterval(refrescar,5000); setInterval(() => { if (!document.hidden) pintarRelojes(); },1000);

})();

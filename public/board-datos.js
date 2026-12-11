'use strict';
/**
 * Derivador puro del tablero del orquestador.
 *
 * Nada de esto toca la red ni el DOM: recibe los datos reales ya traidos
 * (tareas, avisos, correo entre agentes, reservas de archivo, espera de
 * cuota) y devuelve que sala y que estado le corresponde a cada bot. Por
 * eso es la misma funcion la que pinta en el navegador y la que prueban los
 * tests con node:test, sin mockear nada: node y el navegador cargan este
 * mismo fichero.
 *
 * Principio de diseño que evita el "retroceso" y el "reconectar y perder
 * todo": NUNCA se guarda un historial de animacion que decida el siguiente
 * estado. Cada llamada recalcula todo desde la foto actual de la base de
 * datos. Un evento tardio o duplicado no puede hacer retroceder nada porque
 * no hay nada que avanzar: solo hay "esto es lo que hay ahora mismo".
 *
 * No se inventa ningun estado que el sistema real no distinga. Senalado en
 * cada regla de que dato exacto sale.
 */

// Mismas etiquetas que ya usa el mapa de Jefe Maestro (public/workflow.js),
// para no decir dos cosas distintas del mismo estado de tarea en dos sitios.
const TASK_LABELS = {
  pending: 'Esperando dependencias', queued: 'En cola de ejecución', blocked: 'Bloqueada por dependencia',
  running: 'Ejecutando', review: 'Jefe Maestro está coordinando', validating: 'Validando entrega',
  attention: 'Necesita tu prueba', done: 'Completada', error: 'Intento fallido', interrupted: 'Recuperando tras reinicio',
  cancelled: 'Cancelada', plan: 'Plan esperando tu aprobación'
};

const ABIERTAS = new Set(['pending', 'queued', 'blocked', 'running', 'validating', 'attention', 'review', 'error', 'interrupted']);

/** Indice de tareas por responsable, descartando ya cerradas (done/cancelled). */
function porResponsable(tasks) {
  const mapa = new Map();
  for (const t of tasks) {
    if (!ABIERTAS.has(t.status)) continue;
    if (!mapa.has(t.owner_id)) mapa.set(t.owner_id, []);
    mapa.get(t.owner_id).push(t);
  }
  return mapa;
}

function porId(tasks) { return new Map(tasks.map(t => [t.id, t])); }

/** El aviso sin resolver de una tarea, si lo tiene. */
function avisoDe(task, notices) {
  return notices.find(n => n.task_id === task.id) || null;
}

/** Texto de dependencias reales de una tarea bloqueada: quien debe entregar. */
function textoDependencias(task, tasksPorId, agentsPorId) {
  return task.dependencies.map(id => {
    const dep = tasksPorId.get(id);
    if (!dep) return id;
    const owner = agentsPorId.get(dep.owner_id);
    return `${dep.title} (${owner ? owner.name : dep.owner_id}): ${TASK_LABELS[dep.status] || dep.status}`;
  }).join('; ');
}

/**
 * Mensajes entre agentes todavia en curso. 'queued' en mailbox quiere decir
 * literalmente que el destinatario no lo ha recogido: no es una ventana de
 * tiempo inventada, es el estado real que guarda el buzon.
 */
function correoActivoDe(agentId, mailbox) {
  return mailbox.filter(m => (m.from_agent === agentId || m.to_agent === agentId) && m.status === 'queued');
}

function reservasDe(agentId, claims) { return claims.filter(c => c.agent_id === agentId); }

/**
 * Deriva sala y estado de UN agente a partir de datos reales. No hay ningun
 * campo de este resultado que no venga de un dato comprobable; donde no hay
 * dato, el campo sale null y el llamante debe pintar "No disponible".
 */
function construirAgente(agent, ctx) {
  const { tasksPorId, notices, mailbox, claims, esperando, agentsPorId, umbralCompactar } = ctx;
  const tareas = ctx.tareasPorResponsable.get(agent.id) || [];
  const correo = correoActivoDe(agent.id, mailbox);
  const reservas = reservasDe(agent.id, claims);
  const espera = esperando.find(e => e.agente === agent.id) || null;

  let room = 'base', estado = 'idle', bloqueo = null, pregunta = null, detalle = null, foco = null;

  const conAtencion = tareas.find(t => t.status === 'attention');
  const conError = tareas.find(t => t.status === 'error');
  const conBloqueo = tareas.find(t => t.status === 'blocked');
  const conTrabajo = tareas.find(t => t.status === 'running' || t.status === 'validating');
  const conRevision = tareas.find(t => t.status === 'review');
  const conCola = tareas.find(t => t.status === 'pending' || t.status === 'queued');

  if (espera) {
    // Real: turnosEnEspera() del backend, nunca un umbral inventado aqui.
    room = 'blocked'; estado = 'quota'; foco = espera;
    bloqueo = `Cuota agotada · reintento ${Number(espera.reintentos || 0) + 1} · próximo intento: ${espera.proximo || 'sin fecha informada'}`;
  } else if (conAtencion) {
    room = 'blocked'; estado = 'human'; foco = conAtencion;
    pregunta = avisoDe(conAtencion, notices);
  } else if (conError) {
    room = 'blocked'; estado = 'error'; foco = conError;
    const n = avisoDe(conError, notices);
    bloqueo = (n && n.body) || conError.checkpoint || 'Intento fallido, sin detalle registrado.';
  } else if (correo.length) {
    room = 'sync'; estado = 'meeting'; foco = tareas[0] || null;
    detalle = correo.map(m => `${m.from_name || m.from_agent} → ${m.to_name || m.to_agent}: ${String(m.body || '').slice(0, 140)}`).join('\n');
  } else if (conBloqueo) {
    room = 'archive'; estado = 'waiting'; foco = conBloqueo;
    bloqueo = textoDependencias(conBloqueo, tasksPorId, agentsPorId) || 'Esperando una dependencia.';
  } else if (conTrabajo) {
    room = 'work'; estado = 'running'; foco = conTrabajo;
  } else if (conRevision) {
    room = 'work'; estado = 'review'; foco = conRevision;
  } else if (conCola) {
    room = 'work'; estado = 'queued'; foco = conCola;
  } else if (agent.status === 'working') {
    room = 'work'; estado = 'running';
  } else {
    room = 'base'; estado = 'idle';
  }

  // El contexto alto es una bandera aparte, no una sala propia: el propio
  // orquestador ya lo compacta solo como un turno mas (contexto.compactar_auto
  // en el registro de eventos), y aqui no hay forma de distinguir ESE turno
  // concreto de un turno normal sin inventarselo.
  const ctxAlto = !!(agent.contexto && agent.contexto.pct != null && umbralCompactar > 0 && agent.contexto.pct >= umbralCompactar);

  return {
    id: agent.id, name: agent.name, esArquitecto: !!agent.es_arquitecto,
    area: agent.area || null, proveedor: agent.proveedor || null, model: agent.model || null,
    effort: agent.effort || null, avatarSeed: agent.avatar_seed || agent.id, avatarColor: agent.avatar_color || null,
    contexto: agent.contexto || null, contextoAlto: ctxAlto,
    // Que hace ahora, en palabras (lo da el servidor; null si no trabaja).
    ahora: agent.ahora || null,
    room, estado, seated: room === 'base',
    tareas: tareas.map(t => ({ id: t.id, title: t.title, status: t.status, label: TASK_LABELS[t.status] || t.status, nivel: t.nivel || null })),
    tareaFoco: foco ? {
      id: foco.id, title: foco.title, status: foco.status, acceptance: foco.acceptance,
      checkpoint: foco.checkpoint || null, evidence: foco.evidence || null, result: foco.result || null,
      actualizada: foco.updated_at || null
    } : null,
    bloqueo, pregunta, detalle,
    reservas: reservas.map(r => ({ path: r.path, note: r.note || null, desde: r.created_at })),
    correo
  };
}

/** Que salas hacen falta: el conjunto de salas reales en uso ahora mismo. */
function derivarSalas(agentesDerivados) {
  const salas = new Set();
  for (const a of agentesDerivados) if (a.room !== 'base') salas.add(a.room);
  return salas;
}

/**
 * Si el encargo esta cerrado de verdad, y si no, que lo impide. Nunca basta
 * con "todos en base": hace falta ademas que no queden avisos sin resolver
 * y que las tareas raiz esten en done (no solo "nadie trabajando ya").
 */
function derivarCierre(tasks, notices, agentesDerivados) {
  const raiz = tasks.filter(t => !t.parent_id);
  const motivos = [];
  if (!raiz.length) motivos.push('Aún no hay ningún encargo creado.');
  else {
    const sinTerminar = raiz.filter(t => t.status !== 'done');
    if (sinTerminar.length) motivos.push(...sinTerminar.map(t => `"${t.title}" sigue ${(TASK_LABELS[t.status] || t.status).toLowerCase()}`));
  }
  if (notices.length) motivos.push(`${notices.length} aviso(s) sin resolver`);
  const fuera = agentesDerivados.filter(a => a.room !== 'base');
  if (fuera.length) motivos.push(`${fuera.length} especialista(s) fuera de base: ${fuera.map(a => a.name).join(', ')}`);
  return { terminado: motivos.length === 0 && raiz.length > 0, motivos };
}

/**
 * Punto de entrada unico. `agents` ya debe venir filtrado al proyecto activo
 * (lo da /api/state con projectId); mailbox/claims/esperando son globales en
 * la API y aqui se acotan a los agentes de ese proyecto, para no mezclar
 * trabajo de otro piso.
 */
function construirTablero({ agents, tasks, notices, mailbox, claims, esperando, umbralCompactar }) {
  const idsProyecto = new Set(agents.map(a => a.id));
  const agentsPorId = new Map(agents.map(a => [a.id, a]));
  const mailboxDelProyecto = (mailbox || []).filter(m => idsProyecto.has(m.from_agent) || idsProyecto.has(m.to_agent));
  const claimsDelProyecto = (claims || []).filter(c => idsProyecto.has(c.agent_id));
  const esperandoDelProyecto = (esperando || []).filter(e => idsProyecto.has(e.agente));

  const ctx = {
    tasksPorId: porId(tasks), tareaPorResponsable: null,
    tareasPorResponsable: porResponsable(tasks),
    notices, mailbox: mailboxDelProyecto, claims: claimsDelProyecto, esperando: esperandoDelProyecto,
    agentsPorId, umbralCompactar: Number(umbralCompactar) || 0
  };

  const agentesDerivados = agents.map(a => construirAgente(a, ctx));
  return {
    agentes: agentesDerivados,
    salas: derivarSalas(agentesDerivados),
    cierre: derivarCierre(tasks, notices, agentesDerivados),
    reservas: claimsDelProyecto.map(c => ({ ...c })),
    mailbox: mailboxDelProyecto
  };
}

const api = { TASK_LABELS, construirTablero, construirAgente, derivarSalas, derivarCierre };
if (typeof module === 'object' && module.exports) module.exports = api;
else if (typeof window !== 'undefined') window.BoardDatos = api;

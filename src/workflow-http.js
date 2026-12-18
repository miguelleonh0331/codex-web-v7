'use strict';
const { spawn } = require('node:child_process');
const live = require('./cli-vivo');
const projectExec = require('./project-exec');

// Paradas de especialistas hechas por Jefe Maestro, por proyecto: tope por hora,
// para que un bucle suyo no deje a todo el equipo detenido una y otra vez.
const PARADAS_POR_HORA = 10;
const paradasRecientes = new Map();   // projectId -> [ms]

function paradaPermitida(projectId, ahora = Date.now()) {
  const lista = (paradasRecientes.get(projectId) || []).filter((t) => ahora - t < 3600000);
  if (lista.length >= PARADAS_POR_HORA) { paradasRecientes.set(projectId, lista); return false; }
  lista.push(ahora);
  paradasRecientes.set(projectId, lista);
  return true;
}

/** Herramientas de Jefe Maestro para programar y parar. Devuelve el resultado (texto o datos). */
function herramientasJefe(operacion, { actor, turn, body, store, orq }) {
  if (!actor.es_arquitecto) throw new Error('Esta herramienta es solo de Jefe Maestro.');
  const prog = store.programadas;
  if (operacion === 'programar_una_vez' || operacion === 'programar_lista' || operacion === 'programar_cancelar') {
    if (!prog) throw new Error('Las tareas programadas no están disponibles.');
    // Los turnos que lanza una programada no encadenan otras: es la regla de todo el sistema de programadas.
    if (operacion === 'programar_una_vez' && turn.origin === 'programada') {
      throw new Error('Este turno lo lanzó una tarea programada: no puede programar otras (así no hay cadenas). Dile al usuario lo que haría falta.');
    }
  }
  if (operacion === 'programar_una_vez') {
    const dueno = store.resolveAgent(actor.project_id, body.owner);
    if (!dueno || dueno.archived) throw new Error('Responsable no disponible en este proyecto.');
    const p = prog.crear(actor.project_id, { agentId: dueno.id, prompt: body.instrucciones, cuando: 'una_vez', enMinutos: body.enMinutos }, { creadaPor: actor.id });
    return { ok: true, id: p.id, especialista: dueno.name, saleEn: p.ejecutar_en, aviso: 'Se ejecutará una sola vez a esa hora; el resultado le llega al usuario como aviso. Cancélala con programar_cancelar si ya no hace falta.' };
  }
  if (operacion === 'programar_lista') {
    return prog.lista(actor.project_id).filter((p) => p.cuando === 'una_vez' && p.activa)
      .map((p) => ({ id: p.id, especialista: p.agent_name, saleEn: p.ejecutar_en, encargo: p.prompt.slice(0, 200) }));
  }
  if (operacion === 'programar_cancelar') {
    const p = prog.get(body.id);
    if (!p || p.project_id !== actor.project_id) throw new Error('Esa tarea programada no es de este proyecto.');
    if (p.cuando !== 'una_vez') throw new Error('Solo se pueden cancelar las de una sola vez; las demás las gestiona el usuario desde el panel.');
    prog.borrar(p.id);
    return { ok: true, cancelada: p.id };
  }
  if (operacion === 'parar_especialista') {
    const motivo = String(body.motivo || '').trim();
    if (motivo.length < 5) throw new Error('Indica el motivo (lo verá el especialista y el usuario).');
    const objetivo = store.resolveAgent(actor.project_id, body.especialista);
    if (!objetivo || objetivo.archived) throw new Error('Especialista no disponible en este proyecto.');
    if (objetivo.id === actor.id) throw new Error('No puedes pararte a ti mismo.');
    if (objetivo.es_arquitecto) throw new Error('No se puede parar a Jefe Maestro.');
    if (!paradaPermitida(actor.project_id)) throw new Error(`Ya has parado ${PARADAS_POR_HORA} veces en la última hora: avisa al usuario en vez de seguir parando.`);
    const r = orq.detener(objetivo.id);
    store.addMessage(objetivo.id, 'system', `⛔ Jefe Maestro detuvo tu trabajo: ${motivo}`, { parado_por: actor.id });
    store.event('agente.parado_por_jefe', objetivo.id, { por: actor.id, motivo: motivo.slice(0, 500), ...r });
    orq.notificar('parado', objetivo, { por: actor.name, motivo });
    return { ok: true, especialista: objetivo.name, turnoEnCursoParado: r.en_curso, tareasEnColaDescartadas: r.en_cola,
      aviso: 'La tarea que llevaba queda cancelada y el usuario ha recibido un aviso. Decide con él cómo seguir antes de reintentarla.' };
  }
  throw new Error('Operación desconocida.');
}

async function internal({ req, res, url, store, readBody, json, orq }) {
  if (url.pathname !== '/api/internal/workflow') return false;
  try {
    const body = await readBody(req);
    const actor = store.getAgent(body.agentId);
    const turn = store.getTurn(Number(body.turnId));
    if (!actor || !turn || turn.agent_id !== actor.id || turn.status !== 'running') throw new Error('Identidad o turno no activo.');
    // Modo plan: solo se puede mirar la lista de tareas. Lo demas tiene efectos
    // (delegar, cerrar, ejecutar como root) y espera a que el usuario apruebe.
    if (turn.modo === 'plan' && body.operation !== 'task_list') throw new Error('Modo plan: este turno es de solo lectura. Escribe el plan; se ejecutará cuando el usuario lo apruebe.');
    if (turn.modo === 'revision') throw new Error('Revisión: este turno es de solo lectura. Responde solo con el JSON de hallazgos.');
    const wf = store.workflow;
    let out;
    if (body.operation === 'task_list') out = wf.list(actor.project_id);
    else if (['programar_una_vez', 'programar_lista', 'programar_cancelar', 'parar_especialista'].includes(body.operation)) {
      out = herramientasJefe(body.operation, { actor, turn, body, store, orq });
    } else if (body.operation === 'task_create') {
      out = wf.create(actor, { ...body, parentId: body.parentId || turn.task_id });
    } else if (body.operation === 'task_update') {
      out = wf.update(actor, body.taskId || turn.task_id, body, turn.id);
    } else if (body.operation === 'server_exec' || body.operation === 'project_exec') {
      let execution;
      if (body.operation === 'project_exec') {
        execution = projectExec.autorizar(actor, turn, wf, body.action);
      } else {
        if (!actor.es_arquitecto) throw new Error('La ejecucion administrativa pertenece a Jefe Maestro.');
        const command = String(body.command || '').trim();
        if (!command || command.length > 64000) throw new Error('Comando vacio o demasiado largo.');
        execution = { args: ['-n', '/usr/local/sbin/codex-v7-chief-shell', command], timeoutMs: 120000, label: command };
      }
      wf.output(actor.id, turn.id, 'command', '$ ' + execution.label);
      live.apuntar(actor.id, turn.id, 'herramienta', execution.label, execution.label, { orden: execution.label });
      out = await new Promise(resolve => {
        const child = spawn('sudo', execution.args, { stdio: ['ignore','pipe','pipe'], detached: true });
        wf.commands.set(turn.id, child);
        let text = '';
        const kill = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} };
        const timer = setTimeout(() => { kill(); setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 4000).unref(); }, execution.timeoutMs);
        for (const [stream, kind] of [[child.stdout,'output'],[child.stderr,'error']]) {
          stream.on('data', chunk => {
            const value = String(chunk);
            text = (text + value).slice(-48000);
            wf.output(actor.id, turn.id, kind, value);
            live.apuntar(actor.id, turn.id, kind === 'error' ? 'error' : 'resultado', value, value);
          });
        }
        child.once('error', e => { clearTimeout(timer); wf.commands.delete(turn.id); resolve({ ok: false, error: e.message }); });
        child.once('close', code => { clearTimeout(timer); wf.commands.delete(turn.id); resolve({ ok: code === 0, exitCode: code, output: text }); });
      });
    } else throw new Error('Operación desconocida.');
    json(res, 200, { result: out });
  } catch (e) { json(res, 400, { error: e.message }); }
  return true;
}

async function user({ req, res, url, store, readBody, json }) {
  const p = url.pathname;
  if (!p.startsWith('/api/workflow/')) return false;
  try {
    const projectId = url.searchParams.get('projectId');
    const project = store.getProject(projectId);
    if (!project) throw new Error('Proyecto no disponible.');
    const wf = store.workflow;
    if (p === '/api/workflow/state' && req.method === 'GET') {
      // `ahora`: por especialista que trabaja, que hace en este momento en
      // palabras (campo opcional; el mapa lo pone en el nodo de su tarea).
      const ahora = {};
      for (const a of store.listAgents(projectId)) {
        if (a.status !== 'working') continue;
        const v = live.ahora(a.id);
        if (v && v.frase) ahora[a.id] = { frase: v.frase, t: v.t };
      }
      json(res, 200, { tasks: wf.list(projectId), notices: wf.notices(projectId), chief: store.getArquitecto(projectId)?.id, ahora });
    } else if (p === '/api/workflow/notice' && req.method === 'POST') {
      const body = await readBody(req);
      wf.resolveNotice(projectId, body.id, body.response);
      json(res, 200, { ok: true });
    } else if (p === '/api/workflow/plan' && req.method === 'POST') {
      // «Aprobar y ejecutar», «Pedir cambios» o «Cancelar» sobre un plan.
      const body = await readBody(req);
      json(res, 200, { ok: true, task: wf.decidirPlan(projectId, body.taskId, body.accion, body.comentario) });
    } else if (p === '/api/workflow/output' && req.method === 'GET') {
      const task = wf.get(url.searchParams.get('taskId'), projectId);
      if (!task) throw new Error('Tarea no disponible.');
      json(res, 200, { task, gasto: wf.gasto(task), output: wf.readOutput(task, Math.max(0, Number(url.searchParams.get('after')) || 0)) });
    } else json(res, 404, { error: 'Ruta desconocida.' });
  } catch (e) { json(res, 400, { error: e.message }); }
  return true;
}

module.exports = { internal, user, herramientasJefe, paradaPermitida, PARADAS_POR_HORA };

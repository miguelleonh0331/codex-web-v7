'use strict';
const { spawn } = require('node:child_process');
const live = require('./cli-vivo');
const projectExec = require('./project-exec');

async function internal({ req, res, url, store, readBody, json }) {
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
    else if (body.operation === 'task_create') {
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

module.exports = { internal, user };

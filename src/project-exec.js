'use strict';
const fs = require('node:fs');

const OPERACIONES = ['preflight', 'install', 'publish', 'start', 'status'];

// Los permisos los configura el administrador fuera del alcance de la API de agentes.
function plan(actor, turn, workflow, operation, grants) {
  if (!OPERACIONES.includes(operation)) throw new Error('Operación de proyecto no admitida.');
  const grant = grants.find(g => g.projectId === actor.project_id && g.agentId === actor.id);
  if (!grant || !grant.operations.includes(operation)) throw new Error('Especialista sin delegación operativa para este proyecto.');
  let task = turn.task_id && workflow.get(turn.task_id, actor.project_id);
  if (!task || task.owner_id !== actor.id || task.turn_id !== turn.id || ['done','cancelled'].includes(task.status)) {
    throw new Error('La operación requiere un intento activo de la tarea asignada al especialista.');
  }
  const vistos = new Set();
  while (task && !vistos.has(task.id)) {
    if (task.id === grant.taskId) return {
      args: ['-n', '/usr/local/sbin/codex-v7-project-exec', actor.project_id, actor.id, operation],
      timeoutMs: 600000, label: `project_exec ${operation}`
    };
    vistos.add(task.id);
    task = task.parent_id ? workflow.get(task.parent_id, actor.project_id) : null;
  }
  throw new Error('Tarea fuera del encargo operativo autorizado.');
}
function autorizar(actor, turn, workflow, operation) {
  let grants = [];
  try { grants = JSON.parse(fs.readFileSync(process.env.V4_PROJECT_EXECUTORS || '/etc/codex-web-v7-project-executors.json', 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  return plan(actor, turn, workflow, operation, grants);
}
module.exports = { OPERACIONES, plan, autorizar };

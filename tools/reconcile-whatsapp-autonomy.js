'use strict';
// Reparación administrativa puntual; el historial y los modelos no se modifican.
if (process.argv[2] !== '--apply') throw new Error('Requiere --apply y copia consistente previa.');
const { Store } = require('../src/db');
const s = new Store(process.env.V4_MAINTENANCE_DB || '/var/lib/codex-web-v7/v4.db');
const db = s.db;
const project = 'proj-066f5148-e6d5-488d-a5b2-b6d553404d18';
const chief = 'agent-36e185f1-c884-4517-aded-4ace1c59abed';
const deploy = 'agent-c0ee6b4e-8ff9-4513-aa35-9c5cb8a43758';
const verify = 'agent-0b049322-034f-4c85-961c-7cb763831f6a';
const installation = 'task-75845e50-18f9-4d51-8633-f042a640bc3c';
const main = 'task-e569d736-4e76-430f-aa43-a88ac733e820';
const tag = '[DELEGACION OPERATIVA 2026-12-08]';
const reference = '/opt/zynerwaba-whatsapp/AUTONOMIA_OPERATIVA.md';
const note = `${tag} El usuario autorizó la reparación de delegación y retomar la instalación de Zynerwaba. El administrador habilitó project_exec para Despliegue Nativo dentro de su encargo y verificó UID 0 y preflight sin colisiones. Consultar ${reference}. El jefe dirige sin programar ni realizar cambios operativos. Conservar aislamiento y pruebas; las tareas técnicas de este encargo se resuelven entre especialistas. Attention corresponde a intervenciones humanas necesarias, por ejemplo medios de Meta. No enviar mensajes reales de WhatsApp.`;
try {
  if (s.runningCount()) throw new Error('Esperar a que terminen las ejecuciones antes de reconciliar.');
  for (const id of [chief, deploy, verify]) if (s.getAgent(id)?.project_id !== project) throw new Error('Identidad de proyecto discrepante.');
  if (s.workflow.get(installation, project)?.owner_id !== deploy || s.workflow.get(main, project)?.owner_id !== chief) throw new Error('Encargo discrepante.');
  if (s.getAgent(chief).instructions.includes(tag)) { console.log('Reconciliación ya aplicada.'); }
  else {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of [chief, deploy, verify]) {
        const a = s.getAgent(id);
        const role = id === deploy
          ? 'Tu vía operativa es project_exec con action preflight, install, publish, start o status. No server_exec ni shell root libre. Usar solo la tarea de instalación asignada y sus subtareas propias; conservar preflight e inventariar fallos parciales antes de reintentar.'
          : id === chief ? 'Coordina al especialista que ya dispone del ejecutor delegado y valida sus evidencias. No implementes cambios operativos.'
          : 'Verifica de forma independiente el resultado público y entrega defectos técnicos al jefe. El ejecutor de Despliegue resuelve la dependencia anterior de operador.';
        s.updateAgent(id, { instructions: a.instructions + '\n\n' + note + '\n' + role, session_id: null });
        db.prepare('UPDATE conversation_sessions SET session_id=NULL WHERE agent_id=?').run(id);
        db.prepare('UPDATE agents SET ctx_usado=NULL,ctx_ventana=NULL WHERE id=?').run(id);
      }
      const contract = s.getContract(deploy);
      s.setContract(deploy, { projectId: project, rutasEscritura: contract.rutas_escritura,
        alcance: contract.alcance + '\n' + note + '\nproject_exec concede operaciones fijas del release revisado, no una terminal root.',
        fichero: contract.fichero, actualizadoPor: 'usuario' });
      const stamp = new Date().toISOString();
      db.prepare(`UPDATE work_notices SET resolved_at=?,response=? WHERE project_id=? AND kind='attention'
        AND task_id IN (?,?) AND resolved_at IS NULL`).run(stamp, 'Resuelto por habilitación del ejecutor delegado; no es una prueba humana. ' + note, project, main, installation);
      for (const id of [main, installation]) {
        const task = s.workflow.get(id, project);
        if (['done','cancelled'].includes(task.status)) continue;
        const pending = db.prepare("SELECT id FROM turns WHERE task_id=? AND status='pending' ORDER BY id LIMIT 1").get(id);
        db.prepare('UPDATE work_tasks SET instructions=?,checkpoint=?,status=?,turn_id=?,updated_at=? WHERE id=? AND project_id=?')
          .run(note + '\n' + task.instructions, 'Delegación reparada. Ejecutar el encargo con el preflight vigente y registrar evidencia. La falta de un operador privilegiado está resuelta por project_exec.', pending ? 'queued' : 'pending', pending?.id || null, stamp, id, project);
        db.prepare("UPDATE work_notices SET resolved_at=?,response=? WHERE project_id=? AND task_id=? AND kind='error' AND resolved_at IS NULL")
          .run(stamp, 'Trabajo reanudado tras reparar la delegación; todavía no se declara completado.', project, id);
      }
      s.addMessage(chief, 'system', note);
      s.event('autonomia.reconciliada', chief, { project_id: project, installation, executor: deploy, history_preserved: true });
      db.exec('COMMIT');
      console.log('Delegación y tareas de WhatsApp reconciliadas; historial conservado.');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
} finally { db.close(); }

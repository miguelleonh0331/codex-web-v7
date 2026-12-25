'use strict';
const crypto = require('node:crypto');
const { explicarSesion } = require('./cuentas');
const stamp = () => new Date().toISOString();
const pair = (a, b) => [a, b].sort().join(':');
const terminal = new Set(['done', 'cancelled']);
// Avisos que piden una decisión o prueba del usuario: se atienden de una en una por proyecto.
const APROBACIONES = ['attention', 'plan'];
// Cuanta capacidad merece una tarea. Jefe Maestro elige el nivel; cada
// proveedor lo traduce a su modelo y su esfuerzo. Se guarda el nivel y no el
// nombre del modelo a proposito: un piso puede cambiar de proveedor y las
// tareas abiertas siguen teniendo sentido.
const NIVELES = ['rapido', 'normal', 'profundo'];

// Lo que se le pide al turno de plan. No es la proteccion (eso lo hacen la
// jaula de solo lectura, el modo del proveedor y el servidor): es para que
// no gaste el turno intentando escribir.
const INSTRUCCIONES_PLAN = '\n\nMODO PLAN: en este turno NO puedes cambiar nada. El sistema te impide escribir '
  + 'archivos y bloquea task_create, task_update, server_exec, send_message y cualquier otra acción con efectos. '
  + 'Lee lo que necesites del proyecto y responde SOLO con el plan, en este formato:\n'
  + '1. Objetivo (una frase).\n2. Pasos numerados.\n3. Archivos que crearás, cambiarás o borrarás.\n'
  + '4. Riesgos y cómo los evitas.\n5. Cómo comprobarás que funciona.\n'
  + 'El usuario lo leerá y pulsará «Aprobar y ejecutar», «Pedir cambios» o «Cancelar». No ejecutes nada.';

/** Prompt de un turno de plan: la tarea, y si es una revision, el plan anterior y lo que pidio cambiar el usuario. */
function promptPlan(base, task) {
  const revision = task && task.plan_estado === 'cambios'
    ? `\n\nTu plan anterior:\n${task.plan || '(sin texto)'}\n\nEl usuario pide estos cambios:\n${task.plan_comentario || ''}\nHaz un plan nuevo que los recoja.`
    : '';
  return base + revision + INSTRUCCIONES_PLAN;
}

// Persistent coordination. Provider sessions belong to a conversation, not an agent.
class Workflow {
  constructor(store) {
    this.store = store;
    this.commands = new Map();
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work_tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
        owner_id TEXT NOT NULL, created_by TEXT NOT NULL, title TEXT NOT NULL,
        instructions TEXT NOT NULL, acceptance TEXT NOT NULL, dependencies TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', result TEXT, evidence TEXT, checkpoint TEXT,
        turn_id INTEGER, attempt INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_work_tasks_project ON work_tasks(project_id, updated_at);
      CREATE TABLE IF NOT EXISTS work_notices (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT,
        kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        resolved_at TEXT, response TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_sessions (
        agent_id TEXT NOT NULL, conversation_id TEXT NOT NULL, session_id TEXT,
        PRIMARY KEY(agent_id, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS work_chief_legacy (
        agent_id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL, saved_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS work_output (
        id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id INTEGER NOT NULL,
        agent_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_work_output_turn ON work_output(turn_id, id);
    `);
    for (const table of ['turns', 'messages']) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map(x => x.name);
      if (!cols.includes('conversation_id')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN conversation_id TEXT`);
    }
    if (!this.db.prepare('PRAGMA table_info(turns)').all().some(x => x.name === 'task_id')) {
      this.db.exec('ALTER TABLE turns ADD COLUMN task_id TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(work_tasks)').all().some(x => x.name === 'nivel')) {
      this.db.exec('ALTER TABLE work_tasks ADD COLUMN nivel TEXT');
    }
    // Respuestas cerradas de un aviso: se pintan como botones en vez de
    // obligar al usuario a teclear lo que el especialista ya sabe nombrar.
    if (!this.db.prepare('PRAGMA table_info(work_notices)').all().some(x => x.name === 'opciones')) {
      this.db.exec('ALTER TABLE work_notices ADD COLUMN opciones TEXT');
    }
    // Aprobaciones de una en una: cuándo se avisó (push) de cada aviso. Las
    // pruebas («attention») y los planes solo avisan cuando son LA primera
    // pendiente del proyecto; las demás esperan su turno (ver empujarCabeza).
    if (!this.db.prepare('PRAGMA table_info(work_notices)').all().some(x => x.name === 'pushed_at')) {
      this.db.exec('ALTER TABLE work_notices ADD COLUMN pushed_at TEXT');
      // Lo que ya existía se avisó en su día: no se vuelve a avisar al actualizar.
      this.db.exec('UPDATE work_notices SET pushed_at=created_at');
    }
    // Modo plan (fase 2 de docs/PLAN_PRODUCTIVIDAD.md). plan_estado:
    // null (sin plan todavia) | 'cambios' (rehacer con comentario) |
    // 'aprobado' | 'cancelado'. turns.modo = 'plan' marca el turno de solo
    // lectura: la jaula, el proveedor y el servidor lo leen de ahi.
    const colsTarea = this.db.prepare('PRAGMA table_info(work_tasks)').all().map(x => x.name);
    for (const [c, tipo] of [['plan_primero', 'INTEGER NOT NULL DEFAULT 0'], ['plan', 'TEXT'], ['plan_estado', 'TEXT'], ['plan_comentario', 'TEXT']]) {
      if (!colsTarea.includes(c)) this.db.exec(`ALTER TABLE work_tasks ADD COLUMN ${c} ${tipo}`);
    }
    if (!this.db.prepare('PRAGMA table_info(turns)').all().some(x => x.name === 'modo')) {
      this.db.exec('ALTER TABLE turns ADD COLUMN modo TEXT');
    }
    // Classify existing history without deleting anything. Ambiguous peer history stays in legacy.
    this.db.exec(`UPDATE turns SET conversation_id = CASE WHEN mailbox_id IS NOT NULL
      THEN (SELECT CASE WHEN from_agent < to_agent THEN from_agent || ':' || to_agent
        ELSE to_agent || ':' || from_agent END FROM mailbox WHERE id = mailbox_id)
      WHEN origin = 'peer' THEN 'legacy' ELSE 'user' END WHERE conversation_id IS NULL`);
    for (const m of this.db.prepare('SELECT * FROM messages WHERE conversation_id IS NULL').all()) {
      let meta = {}; try { meta = JSON.parse(m.meta || '{}'); } catch {}
      const turn = meta.turn_id ? store.getTurn(meta.turn_id) : null;
      const mail = meta.mailbox_id ? this.db.prepare('SELECT * FROM mailbox WHERE id=?').get(meta.mailbox_id) : null;
      const channel = turn?.conversation_id || (mail ? pair(mail.from_agent, mail.to_agent) : m.role === 'peer' ? 'legacy' : 'user');
      this.db.prepare('UPDATE messages SET conversation_id=? WHERE id=?').run(channel, m.id);
    }
  }

  channel(agentId, meta, role) {
    if (meta?.conversation_id) return meta.conversation_id;
    if (meta?.turn_id) return this.store.getTurn(meta.turn_id)?.conversation_id || 'user';
    if (meta?.mailbox_id) {
      const m = this.db.prepare('SELECT * FROM mailbox WHERE id=?').get(meta.mailbox_id);
      if (m) return pair(m.from_agent, m.to_agent);
    }
    return role === 'peer' ? 'legacy' : 'user';
  }

  session(agentId, channel) {
    return this.db.prepare('SELECT session_id FROM conversation_sessions WHERE agent_id=? AND conversation_id=?')
      .get(agentId, channel || 'user')?.session_id || null;
  }

  saveSession(agentId, channel, sessionId) {
    this.db.prepare('INSERT OR REPLACE INTO conversation_sessions VALUES (?,?,?)').run(agentId, channel || 'user', sessionId || null);
  }

  /**
   * El especialista suelta su hilo al cerrar una subtarea.
   *
   * Un turno cuesta sobre todo por el contexto que arrastra, no por lo dificil
   * que sea (correlacion 0,71 medida en este servidor). Si el hilo sobrevive
   * de una tarea a la siguiente, cada trabajo nuevo empieza releyendo
   * conversaciones que ya no le sirven: paga tokens por ruido y encima decide
   * peor, porque el contexto viejo despista.
   *
   * Lo que debe sobrevivir entre trabajos no es la transcripcion sino lo
   * aprendido, y para eso ya estan el vault y las notas.
   *
   * Jefe Maestro es la excepcion: necesita continuidad entre las subtareas de
   * un mismo encargo, asi que su hilo no se toca nunca aqui.
   */
  liberarSesion(task) {
    const owner = this.store.getAgent(task.owner_id);
    if (!owner || owner.es_arquitecto) return;
    // Si le queda trabajo vivo, cortar el hilo seria quitarle el contexto a un
    // turno que ya esta en marcha o esperando cuota.
    const vivo = this.db.prepare(
      "SELECT id FROM turns WHERE agent_id=? AND status IN ('pending','running','esperando_cuota') LIMIT 1").get(owner.id);
    if (vivo) return;
    // El canal lo dice el turno que ejecuto la tarea, no una regla aparte:
    // es el unico que sabe con certeza en que hilo se trabajo. Recalcularlo
    // por nuestra cuenta acierta mientras tick() sea quien reparte, y suelta
    // el hilo equivocado -o ninguno- en cuanto una tarea llegue por otra via.
    const channel = this.store.getTurn(task.turn_id)?.conversation_id;
    if (!channel || !this.session(owner.id, channel)) return;
    this.saveSession(owner.id, channel, null);
    this.store.updateAgent(owner.id, { session_id: null });
    // La medida de contexto pertenecia al hilo que acabamos de soltar. Si se
    // queda, el compactador automatico ve un 80% que ya no existe y gasta un
    // turno en compactar una conversacion vacia.
    this.store.guardarContexto(owner.id, { usado: null, ventana: null, modelo: null });
    this.store.event('session.liberada', owner.id, { task_id: task.id, canal: channel });
  }

  /** Lo que lleva gastado una tarea, sumando todos sus intentos. */
  gasto(task) {
    const r = this.db.prepare(`SELECT COUNT(*) turnos, COALESCE(SUM(cost_usd),0) coste,
        COALESCE(SUM(tok_entrada),0) entrada, COALESCE(SUM(tok_salida),0) salida,
        COALESCE(SUM(tok_cache),0) cache
      FROM turns WHERE task_id=? AND ended_at IS NOT NULL`).get(task.id);
    // La lectura de cache tambien es contexto procesado: dejarla fuera da la
    // impresion de que un turno largo consumio cuatro tokens.
    return { ...r, tokens: r.entrada + r.salida + r.cache };
  }

  conversation(agent, channel = 'user', { after = 0, before = 0, limit = 120 } = {}) {
    if (!this.channels(agent).some(c => c.id === channel)) throw new Error('Conversación fuera de este proyecto.');
    const shared = channel !== 'user' && channel !== 'legacy';
    const args = shared ? [channel] : [agent.id, channel];
    let filter = '';
    if (after) { filter += ' AND id > ?'; args.push(after); }
    if (before) { filter += ' AND id < ?'; args.push(before); }
    const rows = this.db.prepare(`SELECT * FROM messages WHERE ${shared ? 'conversation_id=?' : 'agent_id=? AND conversation_id=?'} ${filter} ORDER BY id DESC LIMIT ?`)
      .all(...args, Math.min(500, limit)).reverse();
    return rows.map(x => ({ ...x, meta: JSON.parse(x.meta || 'null') }));
  }

  channels(agent) {
    const peers = this.store.listAgents(agent.project_id, true).filter(a => a.id !== agent.id);
    return [{ id: 'user', name: 'Tú ↔ ' + agent.name }, ...peers.map(a => ({ id: pair(a.id, agent.id), name: agent.name + ' ↔ ' + a.name })),
      { id: 'legacy', name: 'Historial interno anterior' }];
  }

  get(id, projectId) {
    const t = this.db.prepare('SELECT * FROM work_tasks WHERE id=? AND project_id=?').get(id, projectId);
    return t ? { ...t, dependencies: JSON.parse(t.dependencies) } : null;
  }

  list(projectId) {
    return this.db.prepare('SELECT * FROM work_tasks WHERE project_id=? ORDER BY created_at DESC LIMIT 300').all(projectId)
      .map(t => ({ ...t, dependencies: JSON.parse(t.dependencies) }));
  }

  create(actor, input) {
    if (!actor.es_arquitecto) throw new Error('Solo Jefe Maestro puede asignar tareas.');
    const owner = this.store.resolveAgent(actor.project_id, input.owner || actor.id);
    if (!owner || owner.archived) throw new Error('Responsable no disponible en este proyecto.');
    const title = String(input.title || '').trim();
    const acceptance = String(input.acceptance || '').trim();
    if (!title || !acceptance) throw new Error('Indica titulo y criterios de aceptación.');
    const parent = input.parentId ? this.get(input.parentId, actor.project_id) : null;
    if (input.parentId && (!parent || terminal.has(parent.status))) throw new Error('Trabajo padre no disponible.');
    const deps = [...new Set(input.dependencies || [])];
    for (const id of deps) {
      const dep = this.get(id, actor.project_id);
      if (!dep || (parent && id === parent.id)) throw new Error('Dependencia inválida o circular.');
      if (parent && dep.parent_id !== parent.id) throw new Error('Las dependencias deben pertenecer al mismo trabajo.');
    }
    // Un nivel que no conocemos se ignora en vez de romper la delegacion: el
    // trabajo sale con los valores del especialista, que es lo de siempre.
    const nivel = NIVELES.includes(input.nivel) ? input.nivel : null;
    const id = 'task-' + crypto.randomUUID();
    this.db.prepare(`INSERT INTO work_tasks
      (id,project_id,parent_id,owner_id,created_by,title,instructions,acceptance,dependencies,nivel,plan_primero,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`).run(id, actor.project_id, parent?.id || null, owner.id, actor.id,
        title.slice(0, 180), String(input.instructions || title), acceptance, JSON.stringify(deps), nivel,
        input.planPrimero === true ? 1 : 0, stamp(), stamp());
    if (owner.id !== actor.id) this.store.addMessage(actor.id, 'assistant',
      `Tarea asignada a ${owner.name}: ${title}\n${input.instructions || title}\nAceptación: ${acceptance}`,
      { conversation_id: pair(actor.id, owner.id), task_id: id });
    return this.get(id, actor.project_id);
  }

  attach(task, turnId) {
    this.db.prepare('UPDATE turns SET task_id=? WHERE id=?').run(task.id, turnId);
    this.db.prepare("UPDATE work_tasks SET status='queued',turn_id=?,attempt=attempt+1,updated_at=? WHERE id=?")
      .run(turnId, stamp(), task.id);
  }

  schedule(task, prompt, origin, channel = 'user', modo = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const turn = this.store.enqueueTurn({ agentId: task.owner_id, prompt, origin, conversationId: channel, taskId: task.id, modo });
      this.attach(task, turn);
      this.db.exec('COMMIT');
      return turn;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  notice(task, kind, title, body, opciones = []) {
    const old = this.db.prepare('SELECT * FROM work_notices WHERE task_id=? AND kind=? AND resolved_at IS NULL').get(task.id, kind);
    if (old) return old;
    const n = { id: 'notice-' + crypto.randomUUID(), project_id: task.project_id, task_id: task.id, kind, title, body, opciones, created_at: stamp() };
    this.db.prepare('INSERT INTO work_notices (id,project_id,task_id,kind,title,body,opciones,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(n.id, n.project_id, n.task_id, kind, title, body, opciones.length ? JSON.stringify(opciones) : null, n.created_at);
    if (APROBACIONES.includes(kind)) this.empujarCabeza(task.project_id);
    else {
      this.db.prepare('UPDATE work_notices SET pushed_at=? WHERE id=?').run(n.created_at, n.id);
      Promise.resolve().then(() => this.onNotice?.(n)).catch(e => this.store.event('notice.error', null, { error: e.message }));
    }
    return n;
  }

  /**
   * Las aprobaciones (pruebas y planes) se piden de UNA en UNA por proyecto:
   * la más antigua sin responder es «la cabeza»; las demás esperan. Con varias
   * a la vez el usuario contestaba una y la respuesta chocaba con las otras
   * (cada una decidida sin conocer el resultado de la anterior).
   */
  cabeza(projectId) {
    return this.db.prepare(`SELECT * FROM work_notices WHERE project_id=? AND resolved_at IS NULL AND kind IN ('attention','plan')
                            ORDER BY created_at ASC, rowid ASC LIMIT 1`).get(projectId) || null;
  }

  /** Avisa (push) de la cabeza si todavía no se avisó. Se llama al crear y al resolver, y en cada tick por si algo falló. */
  empujarCabeza(projectId) {
    const n = this.cabeza(projectId);
    if (!n || n.pushed_at) return null;
    this.db.prepare('UPDATE work_notices SET pushed_at=? WHERE id=?').run(stamp(), n.id);
    Promise.resolve().then(() => this.onNotice?.(n)).catch(e => this.store.event('notice.error', null, { error: e.message }));
    return n;
  }

  notices(projectId) {
    const cabeza = this.cabeza(projectId);
    // Los «completado al 100 %» que quedaron de antes no se borran: solo dejan de mostrarse.
    return this.db.prepare("SELECT * FROM work_notices WHERE project_id=? AND resolved_at IS NULL AND kind!='completed' ORDER BY created_at DESC")
      .all(projectId)
      .map(n => {
        // Un JSON corrupto no puede tumbar la bandeja entera: sin opciones,
        // el aviso cae al cuadro de texto de siempre.
        let opciones = [];
        try { opciones = JSON.parse(n.opciones || '[]'); } catch { opciones = []; }
        // en_espera: otra aprobación va antes; esta no se puede contestar todavía.
        return { ...n, opciones: Array.isArray(opciones) ? opciones : [], en_espera: APROBACIONES.includes(n.kind) && (!cabeza || cabeza.id !== n.id) };
      });
  }

  wakeChief(task, text) {
    const chief = this.store.getArquitecto(task.project_id);
    if (!chief) return;
    const taskId = task.parent_id || task.id;
    this.store.enqueueTurn({ agentId: chief.id, origin: 'workflow', taskId, conversationId: 'user',
      prompt: `[COORDINACIÓN AUTOMÁTICA: ${taskId}]\n${text}\nRevisa task_list y continúa sin pedir permisos. Responde al usuario solo con avances útiles. No declares 100 % hasta validar todas las subtareas. Las tareas en estado «plan» esperan la aprobación del usuario: no las ejecutes ni hagas su trabajo por otra vía.` });
  }

  update(actor, id, input, turnId) {
    const task = this.get(id, actor.project_id);
    if (!task || (task.owner_id !== actor.id && !actor.es_arquitecto)) throw new Error('Tarea fuera de tu alcance.');
    if (terminal.has(task.status)) throw new Error('La tarea ya está cerrada.');
    const current = this.store.getTurn(turnId);
    if (!current || current.agent_id !== actor.id || current.status !== 'running') throw new Error('Turno no activo.');
    const action = input.action;
    if (action === 'checkpoint') {
      this.db.prepare('UPDATE work_tasks SET checkpoint=?,updated_at=? WHERE id=?').run(String(input.result || ''), stamp(), id);
    } else if (action === 'complete') {
      if (current.task_id !== task.id || task.turn_id !== current.id) throw new Error('Solo el intento activo de la tarea puede cerrarla.');
      const children = this.db.prepare('SELECT id,status FROM work_tasks WHERE parent_id=? AND project_id=?').all(id, actor.project_id);
      if (children.some(t => t.status !== 'done')) throw new Error('Hay subtareas pendientes o fallidas.');
      if (task.dependencies.some(d => this.get(d, actor.project_id)?.status !== 'done')) throw new Error('Dependencias pendientes.');
      if (this.notices(actor.project_id).some(n => n.kind === 'attention' && (n.task_id === id || children.some(t => t.id === n.task_id)))) throw new Error('Hay pruebas del usuario pendientes.');
      if (!String(input.evidence || '').trim() || !String(input.result || '').trim()) throw new Error('Resultado y evidencia de validación obligatorios.');
      this.db.prepare("UPDATE work_tasks SET status='validating',result=?,evidence=?,updated_at=? WHERE id=?")
        .run(String(input.result), String(input.evidence), stamp(), id);
    } else if (action === 'attention') {
      const text = String(input.result || '').trim();
      if (!text) throw new Error('Describe la prueba, el motivo y el resultado esperado.');
      // Respuestas cerradas: si el especialista sabe nombrar las salidas
      // posibles, el usuario pulsa en vez de teclear. Se acotan aqui porque
      // van a una fila de botones: cuatro caben, diez no, y un texto largo
      // deja de leerse como boton.
      const opciones = (Array.isArray(input.opciones) ? input.opciones : [])
        .map(o => String(o || '').trim().slice(0, 60)).filter(Boolean).slice(0, 4);
      this.db.prepare("UPDATE work_tasks SET status='attention',checkpoint=?,updated_at=? WHERE id=?").run(text, stamp(), id);
      this.notice(task, 'attention', 'Jefe Maestro necesita una prueba tuya', text, opciones);
    } else if (action === 'retry') {
      if (!actor.es_arquitecto || !['error','interrupted','review'].includes(task.status)) throw new Error('Solo Jefe Maestro puede reanudar una tarea detenida.');
      this.db.prepare("UPDATE work_tasks SET status='pending',turn_id=NULL,updated_at=? WHERE id=?").run(stamp(), id);
      this.db.prepare("UPDATE work_notices SET resolved_at=? WHERE task_id=? AND kind='error' AND resolved_at IS NULL").run(stamp(), id);
    } else throw new Error('Acción desconocida.');
    return this.get(id, actor.project_id);
  }

  resolveNotice(projectId, id, response, { fuerza = false } = {}) {
    const n = this.db.prepare('SELECT * FROM work_notices WHERE id=? AND project_id=? AND resolved_at IS NULL').get(id, projectId);
    if (!n) throw new Error('Aviso no disponible.');
    if (n.kind === 'attention' && !String(response || '').trim()) throw new Error('Indica el resultado de tu prueba.');
    // Un plan contestado desde LILIT o desde el panel de mantenimiento: la
    // respuesta se traduce a la decision. Cerrarlo «a mano» es cancelarlo:
    // nunca deja la tarea parada en 'plan' ni ejecuta nada sin un «Aprobar».
    if (n.kind === 'plan') {
      const r = String(response || '').trim();
      const resto = r.replace(/^(Aprobar y ejecutar|Aprobar|Cancelar)[.:]?\s*/i, '');
      if (/^aprobar/i.test(r)) return this.decidirPlan(projectId, n.task_id, 'aprobar', resto, { fuerza });
      if (/^(cancelar|cerrado manualmente)/i.test(r) || !r) return this.decidirPlan(projectId, n.task_id, 'cancelar', resto, { fuerza });
      return this.decidirPlan(projectId, n.task_id, 'cambios', r, { fuerza });
    }
    // Solo se contesta la primera: las demás esperan su turno.
    if (!fuerza && APROBACIONES.includes(n.kind) && this.cabeza(projectId)?.id !== n.id) throw new Error('Hay otra aprobación antes que esta: contesta primero la que está arriba.');
    this.db.prepare('UPDATE work_notices SET resolved_at=?,response=? WHERE id=?').run(stamp(), String(response || ''), id);
    if (n.kind === 'attention') {
      const task = this.get(n.task_id, projectId);
      this.db.prepare("UPDATE work_tasks SET status='pending',checkpoint=?,turn_id=NULL,updated_at=? WHERE id=?")
        .run('Resultado aportado por el usuario: ' + response, stamp(), task.id);
      if (!this.store.getAgent(task.owner_id)?.es_arquitecto) this.wakeChief(task, `El usuario respondió a la prueba de ${task.title}: ${response}. La tarea puede continuar.`);
    }
    this.empujarCabeza(projectId);
  }

  /**
   * La decision del usuario sobre un plan: 'aprobar' | 'cambios' | 'cancelar'.
   * Aprobar y pedir cambios devuelven la tarea a 'pending' y tick() lanza el
   * turno siguiente (de ejecucion con el plan adjunto, o de plan otra vez).
   */
  decidirPlan(projectId, taskId, accion, comentario, { fuerza = false } = {}) {
    const task = this.get(taskId, projectId);
    if (!task) throw new Error('Tarea no disponible.');
    if (task.status !== 'plan') throw new Error('Este plan ya no espera una decisión.');
    const aviso = this.db.prepare("SELECT id FROM work_notices WHERE task_id=? AND kind='plan' AND resolved_at IS NULL").get(task.id);
    if (!fuerza && aviso && this.cabeza(projectId)?.id !== aviso.id) throw new Error('Hay otra aprobación antes que este plan: contesta primero la que está arriba.');
    const nota = String(comentario || '').trim();
    const cerrarAviso = () => this.db.prepare("UPDATE work_notices SET resolved_at=?,response=? WHERE task_id=? AND kind='plan' AND resolved_at IS NULL")
      .run(stamp(), accion + (nota ? ': ' + nota : ''), task.id);
    if (accion === 'aprobar') {
      this.db.prepare("UPDATE work_tasks SET status='pending',plan_estado='aprobado',turn_id=NULL,updated_at=? WHERE id=?").run(stamp(), task.id);
      cerrarAviso();
    } else if (accion === 'cambios') {
      if (!nota) throw new Error('Escribe qué quieres cambiar del plan.');
      this.db.prepare("UPDATE work_tasks SET status='pending',plan_estado='cambios',plan_comentario=?,turn_id=NULL,updated_at=? WHERE id=?")
        .run(nota.slice(0, 8000), stamp(), task.id);
      cerrarAviso();
    } else if (accion === 'cancelar') {
      this.db.prepare("UPDATE work_tasks SET plan_estado='cancelado',updated_at=? WHERE id=?").run(stamp(), task.id);
      cerrarAviso();
      this.cancel(task);
      // Si lo habia repartido Jefe Maestro, tiene que saber que no se hara.
      if (task.parent_id) this.wakeChief(task, `El usuario canceló el plan de «${task.title}»${nota ? ` (${nota})` : ''}. No lo ejecutes; decide cómo seguir sin esa parte o pregúntale.`);
    } else throw new Error('Decisión desconocida.');
    this.store.event('plan.' + accion, task.owner_id, { task_id: task.id });
    this.empujarCabeza(projectId);
    return this.get(task.id, projectId);
  }

  tick() {
    // Red de seguridad de las aprobaciones de una en una: si una se cerró por otro camino, avisa de la siguiente.
    for (const { project_id: pid } of this.db.prepare("SELECT DISTINCT project_id FROM work_notices WHERE resolved_at IS NULL AND kind IN ('attention','plan') AND pushed_at IS NULL").all()) this.empujarCabeza(pid);
    const tasks = this.db.prepare("SELECT * FROM work_tasks WHERE status IN ('pending','blocked') ORDER BY created_at").all();
    for (const raw of tasks) {
      const task = this.get(raw.id, raw.project_id);
      const dependencies = task.dependencies.map(id => this.get(id, task.project_id));
      if (dependencies.some(d => !d || ['error','interrupted','blocked','cancelled'].includes(d.status))) {
        this.db.prepare("UPDATE work_tasks SET status='blocked',updated_at=? WHERE id=? AND status!='blocked'").run(stamp(), task.id);
        continue;
      }
      if (dependencies.some(d => d.status !== 'done')) continue;
      const owner = this.store.getAgent(task.owner_id);
      const project = this.store.getProject(task.project_id);
      if (!owner || owner.archived || !project || project.archived) continue;
      const deps = task.dependencies.map(id => this.get(id, task.project_id));
      const base = `[TAREA ${task.id}] ${task.title}\n${task.instructions}\nCriterios de aceptación: ${task.acceptance}\n`
        + (task.checkpoint ? `Checkpoint: ${task.checkpoint}\n` : '')
        + deps.map(d => `Resultado de ${d.title}: ${d.result}\nValidación: ${d.evidence}`).join('\n');
      const channel = owner.id === task.created_by ? 'user' : pair(owner.id, task.created_by);
      // Con «plan primero», hasta que el usuario apruebe solo salen turnos de plan.
      if (task.plan_primero && task.plan_estado !== 'aprobado') {
        this.schedule(task, promptPlan(base, task), 'task', channel, 'plan');
        continue;
      }
      const prompt = base
        + (task.plan_primero && task.plan ? `\nPLAN APROBADO POR EL USUARIO (síguelo; si algo obliga a desviarte, dilo en tu resultado):\n${task.plan}\n` : '')
        + '\nUsa task_update complete con resultado y evidencia cuando hayas validado. Si falta una prueba humana usa attention; si delegas, crea subtareas con task_create y termina tu turno sin declarar completado.';
      this.schedule(task, prompt, 'task', channel);
    }
  }

  finish(turn, status, result, error) {
    if (!turn.task_id) return;
    const agent = this.store.getAgent(turn.agent_id);
    const task = this.get(turn.task_id, agent.project_id);
    if (!task || terminal.has(task.status)) return;
    if (status === 'cancelado') { this.cancel(task); return; }
    if (task.owner_id === agent.id && task.turn_id !== turn.id) return;
    // Turno de plan terminado: el plan espera al usuario. No se despierta a
    // nadie ni se ejecuta nada hasta que pulse «Aprobar y ejecutar».
    if (turn.modo === 'plan' && status === 'done') {
      const plan = String(result || '').trim() || '(el especialista no devolvió texto)';
      this.db.prepare("UPDATE work_tasks SET status='plan',plan=?,plan_comentario=NULL,updated_at=? WHERE id=?").run(plan, stamp(), task.id);
      this.db.prepare("UPDATE work_notices SET resolved_at=? WHERE task_id=? AND kind='plan' AND resolved_at IS NULL").run(stamp(), task.id);
      // Opciones para LILIT: con la nota escrita y «Enviar» se piden cambios.
      this.notice(task, 'plan', `Plan de ${agent.name} listo para aprobar`, `${task.title}\n\n${plan}`, ['Aprobar y ejecutar', 'Cancelar']);
      return;
    }
    if (status === 'done') {
      if (task.status === 'validating' && task.turn_id === turn.id) {
        const open = this.db.prepare("SELECT id FROM work_tasks WHERE parent_id=? AND status!='done' LIMIT 1").get(task.id);
        if (open) {
          this.db.prepare("UPDATE work_tasks SET status='review',updated_at=? WHERE id=?").run(stamp(), task.id);
          return;
        }
        this.db.prepare("UPDATE work_tasks SET status='done',updated_at=? WHERE id=?").run(stamp(), task.id);
        this.db.prepare("UPDATE work_notices SET resolved_at=? WHERE task_id=? AND kind='error' AND resolved_at IS NULL").run(stamp(), task.id);
        this.db.prepare("UPDATE turns SET status='cancelado',error='Trabajo ya validado',ended_at=? WHERE task_id=? AND status='pending'").run(stamp(), task.id);
        this.liberarSesion(task);
        // Lo que termina bien no avisa (pedido del usuario, 2026-12-12): la tarea
        // queda en «done» en el mapa y solo molesta lo que necesita intervención.
        if (task.parent_id) this.wakeChief(task, `Subtarea completada: ${task.title}\n${task.result}\nValidación: ${task.evidence}`);
        else this.store.event?.('work.completed', null, { task: task.id, project: task.project_id });
      } else if (task.status !== 'attention') {
        this.db.prepare("UPDATE work_tasks SET status='review',checkpoint=?,updated_at=? WHERE id=?").run(String(result || ''), stamp(), task.id);
        const children = this.db.prepare("SELECT id FROM work_tasks WHERE parent_id=? AND status NOT IN ('done','cancelled') LIMIT 1").get(task.id);
        const checks = this.db.prepare("SELECT COUNT(*) n FROM turns WHERE task_id=? AND origin='workflow'").get(task.id).n;
        if (!agent.es_arquitecto || (!children && checks < 2)) this.wakeChief(task, `El turno terminó sin cerrar ${task.title}. Consulta task_list, valida y usa task_update complete con evidencia o attention si necesitas una prueba física. Resultado: ${result || ''}`);
        else if (!children) this.notice(task, 'error', 'Trabajo pendiente de validación de Jefe Maestro', task.title + ': el proceso terminó sin registrar una validación. No se ha marcado como completado.');
      }
    } else {
      this.db.prepare("UPDATE work_tasks SET status='error',checkpoint=?,updated_at=? WHERE id=?").run(String(error || status), stamp(), task.id);
      // Un turno de plan que falla no despierta a Jefe Maestro con un turno
      // normal: podria hacer el trabajo sin aprobacion. Solo se avisa al usuario.
      if (turn.modo === 'plan') {
        this.notice(task, 'error', 'No se pudo preparar el plan', `${String(error || status)}\nNo se ha cambiado nada. Vuelve a enviar la tarea (con o sin «Planear primero»).`);
        return;
      }
      // Con la sesion de Jefe Maestro caducada, despertarlo solo repite el mismo error.
      if (agent.es_arquitecto && explicarSesion(error)) {
        this.notice(task, 'error', 'Jefe Maestro no puede trabajar: hay que reconectar su cuenta', explicarSesion(error));
        return;
      }
      if (turn.origin !== 'workflow') this.wakeChief(task, `Intento fallido de ${task.title}: ${error || status}. Revisa el estado antes de reintentar, sin duplicar efectos.`);
      this.notice(task, 'error', 'Trabajo bloqueado: Jefe Maestro lo está revisando', String(error || status));
    }
  }

  recover() {
    for (const task of this.db.prepare("SELECT * FROM work_tasks WHERE status IN ('running','validating')").all()) {
      this.db.prepare("UPDATE work_tasks SET status='interrupted',updated_at=? WHERE id=?").run(stamp(), task.id);
      this.wakeChief(task, `Reinicio durante ${task.title}. Checkpoint: ${task.checkpoint || 'sin checkpoint'}. Reconcilia archivos y efectos antes de reanudar con task_update retry.`);
    }
  }

  cancel(task) {
    const ids = [task.id];
    for (let i = 0; i < ids.length; i++) {
      for (const child of this.db.prepare('SELECT id FROM work_tasks WHERE parent_id=?').all(ids[i])) ids.push(child.id);
    }
    for (const id of ids) {
      this.db.prepare("UPDATE work_tasks SET status='cancelled',updated_at=? WHERE id=? AND status!='done'").run(stamp(), id);
      this.db.prepare("UPDATE turns SET status='cancelado',ended_at=?,error='Trabajo detenido por el usuario' WHERE task_id=? AND status='pending'").run(stamp(), id);
      this.db.prepare('UPDATE work_notices SET resolved_at=? WHERE task_id=? AND resolved_at IS NULL').run(stamp(), id);
    }
    this.onCancel?.(ids);
    this.empujarCabeza(task.project_id);   // si era la aprobación en cabeza, pasa a ser la siguiente
  }

  stopCommand(turnId) {
    const child = this.commands.get(turnId);
    if (child) require('node:child_process').execFile('sudo', ['-n','/usr/local/sbin/codex-v7-chief-shell',`kill -TERM -- -${Number(child.pid)}`], () => {});
  }

  output(agentId, turnId, kind, text) {
    if (!text) return;
    this.db.prepare('INSERT INTO work_output(turn_id,agent_id,kind,text,created_at) VALUES (?,?,?,?,?)')
      .run(turnId, agentId, kind, String(text).slice(0, 16000), stamp());
    // Retain a bounded tail for every attempt; task metadata and evidence remain durable.
    this.db.prepare('DELETE FROM work_output WHERE turn_id=? AND id NOT IN (SELECT id FROM work_output WHERE turn_id=? ORDER BY id DESC LIMIT 400)')
      .run(turnId, turnId);
  }

  readOutput(task, after = 0) {
    return this.db.prepare(`SELECT o.*,t.task_id FROM work_output o JOIN turns t ON t.id=o.turn_id
      WHERE t.task_id=? AND o.id>? ORDER BY o.id LIMIT 200`).all(task.id, after);
  }
}

module.exports = { Workflow, pair, promptPlan, INSTRUCCIONES_PLAN };

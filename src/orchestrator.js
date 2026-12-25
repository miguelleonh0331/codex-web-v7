'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { runTurn } = require('./runner');
const { uid } = require('./db');
const { cuandoVuelve } = require('./cuota');
const cliVivo = require('./cli-vivo');
const avance = require('./avance');
const proveedores = require('./proveedores');
const guardia = require('./guardia');
const gitProyecto = require('./git');
const sesion = require('./session');
const { explicarSesion } = require('./cuentas');
const claves = require('./claves');
const consumo = require('./consumo');
const salud = require('./salud-cuentas');

/** Resume la llamada a una herramienta en una linea legible. */
function resumirHerramienta(nombre, entrada) {
  const e = entrada || {};
  const corto = (v, n = 160) => String(v).replace(/\s+/g, ' ').slice(0, n);
  switch (nombre) {
    case 'Bash': return corto(e.command || '');
    case 'Read': return corto(e.file_path || e.path || '');
    case 'Write': case 'Edit': case 'NotebookEdit': return corto(e.file_path || '');
    case 'Grep': return `"${corto(e.pattern || '', 60)}"${e.path ? ` en ${corto(e.path, 60)}` : ''}`;
    case 'Glob': return corto(e.pattern || '');
    case 'WebFetch': case 'WebSearch': return corto(e.url || e.query || '');
    case 'mcp__v4__send_message': return `a ${corto(e.to || '?', 40)}: ${corto(e.text || '', 90)}`;
    case 'mcp__v4__ask_team': return `a todo el equipo: ${corto(e.text || '', 110)}`;
    case 'mcp__v4__claim_files': case 'mcp__v4__release_files': return corto((e.paths || []).join(', '));
    case 'mcp__v4__create_specialist': return corto(e.name || '');
    default: {
      const primera = Object.values(e).find((v) => typeof v === 'string');
      return primera ? corto(primera) : '';
    }
  }
}

/** Nombre amable para la tira de actividad. */
function etiquetaHerramienta(nombre) {
  const mapa = {
    Bash: 'ejecuta', Read: 'lee', Write: 'escribe', Edit: 'edita', Grep: 'busca',
    Glob: 'lista', WebFetch: 'consulta la web', WebSearch: 'busca en la web',
    TodoWrite: 'planifica', Task: 'delega',
    mcp__v4__send_message: 'escribe a', mcp__v4__ask_team: 'pregunta al equipo',
    mcp__v4__claim_files: 'reserva', mcp__v4__release_files: 'libera',
    mcp__v4__list_agents: 'mira el equipo', mcp__v4__read_inbox: 'lee su buzon',
    mcp__v4__list_claims: 'mira las reservas', mcp__v4__create_specialist: 'crea especialista'
  };
  return mapa[nombre] || nombre;
}

/**
 * Motor de turnos: decide quien ejecuta, entrega el correo entre agentes
 * y mantiene la conversacion de cada especialista.
 */
/**
 * Distingue "no hay cuota" de cualquier otro fallo.
 *
 * Solo estos se reintentan: un error de codigo o una ruta mal escrita
 * fallarian igual dentro de media hora, y reintentarlos seria un bucle.
 * Los mensajes llegan del CLI en ingles.
 */
function esLimiteDeCuota(error) {
  const t = String(error || '');
  return /hit your \d+-hour limit/i.test(t) ||
         /usage limit reached/i.test(t) ||
         /rate.?limit/i.test(t) ||
         /\bquota\b/i.test(t) ||
         /resets? \d{1,2}(:\d{2})?\s*(am|pm)/i.test(t);
}

class Orchestrator {
  constructor(cfg, store) {
    this.cfg = cfg;
    this.store = store;
    this.timer = null;
    this.active = new Map();   // turnId -> agentId
    // Proyectos con una vuelta atras en curso: no arranca ningun turno suyo
    // hasta que termine (fase 1 de docs/PLAN_PRODUCTIVIDAD.md).
    this.restaurando = new Set();
    // Modo plan: el plan que Claude entrega con ExitPlanMode, por turno.
    this.planes = new Map();
    this.reintentados = new Set();   // turnos que ya se reintentaron tras recuperar la sesion
    this.procesos = new Map();       // turnId -> proceso en marcha, para poder pararlo
    // agentId -> valor de ctx_visto cuando se compacto por umbral. Impide
    // compactar en bucle: /compact no deja medida nueva, asi que ctx_usado
    // sigue alto hasta que el agente hace un turno de verdad.
    this.compactados = new Map();
    // agentId -> ultimo contexto visto EN VIVO. Evita escribir en la base en
    // cada respuesta del modelo: en un turno real medido hubo 879.
    this.ctxVivo = new Map();
    // A quien ya se le aviso de contexto alto. Sin esto, un turno largo
    // mandaria un aviso por respuesta y acabarias silenciandolos todos.
    this.avisadosCtx = new Set();
    this.cancelados = new Set();     // turnos parados a mano: su error no es un fallo
    this.stopping = false;
    this.store.workflow.onCancel = ids => {
      for (const [turnId] of this.active) {
        if (!ids.includes(this.store.getTurn(turnId)?.task_id)) continue;
        this.cancelados.add(turnId);
        this.store.workflow.stopCommand(turnId);
        const proc = this.procesos.get(turnId);
        try { proc?.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { proc?.kill('SIGKILL'); } catch {} }, 4000).unref();
      }
    };
  }

  start(intervalMs = 1000) {
    claves.cerrarHuerfanos(this.store);
    const recovered = this.store.recoverStaleTurns();
    this.store.workflow.recover();
    if (recovered) console.log(`[orq] ${recovered} turno(s) interrumpido(s) por un reinicio previo, marcados como error`);
    this.timer = setInterval(() => this.tick().catch((e) => console.error('[orq]', e)), intervalMs);
    this.tick().catch(() => {});
  }

  stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
  }

  get busy() { return this.active.size; }

  /** Nombres de los otros especialistas del mismo proyecto con un turno en marcha. */
  otrosDelProyecto(agent) {
    const out = [];
    for (const aid of new Set(this.active.values())) {
      if (aid === agent.id) continue;
      const a = this.store.getAgent(aid);
      if (a && a.project_id === agent.project_id) out.push(a.name);
    }
    return out;
  }

  /** ¿Hay algun turno en marcha en este proyecto? */
  proyectoOcupado(projectId) {
    for (const aid of new Set(this.active.values())) {
      const a = this.store.getAgent(aid);
      if (a && a.project_id === projectId) return a.name;
    }
    return null;
  }

  async tick() {
    if (this.stopping) return;
    this.store.workflow.tick();
    this.deliverMail();
    this.dispatch();
  }

  /** Convierte el correo encolado en turnos del destinatario. */
  deliverMail() {
    const pend = this.store.db
      .prepare("SELECT * FROM mailbox WHERE status = 'queued' ORDER BY id ASC LIMIT 20")
      .all();

    for (const mail of pend) {
      const from = this.store.getAgent(mail.from_agent);
      const to = this.store.getAgent(mail.to_agent);
      if (!to || to.archived) {
        this.store.db
          .prepare("UPDATE mailbox SET status='blocked', reason=? WHERE id = ?")
          .run(to ? 'el destinatario esta archivado' : 'destinatario inexistente', mail.id);
        continue;
      }

      const remitente = from ? `${from.name}${from.area ? ` (${from.area})` : ''}` : 'el usuario';

      // Si el mismo cuerpo fue a varios destinatarios en la misma cadena, es una difusion.
      const difusion = this.store.db
        .prepare('SELECT COUNT(*) AS c FROM mailbox WHERE chain_id = ? AND body = ?')
        .get(mail.chain_id, mail.body).c > 1;

      // ¿YA le escribio EL DESTINATARIO a alguien en esta misma cadena, antes
      // de este mensaje? Si es asi, lo que le llega ahora es muy probable
      // que sea la RESPUESTA a su propia pregunta, no una consulta nueva.
      //
      // Hace falta distinguirlo aparte: visto en un turno real, sin esto el
      // propio prompt le decia "atiende esta consulta... si no es de tu
      // competencia, dilo" a un especialista que estaba recibiendo la
      // respuesta a lo que EL MISMO habia preguntado. Trato la respuesta
      // como si fuera una pregunta ajena, contesto "esto no es para mi", y
      // el otro cayo en el mismo espejo al recibir ESA confusion. Cuatro
      // turnos de ida y vuelta sin que ninguno de los dos cerrara el hilo
      // ni le reportara nada a quien lo encargo.
      const esProbableRespuesta = !difusion && !!this.store.db
        .prepare('SELECT 1 FROM mailbox WHERE chain_id = ? AND from_agent = ? AND id < ? LIMIT 1')
        .get(mail.chain_id, to.id, mail.id);

      const prompt = difusion
        ? [
          `[PREGUNTA A TODO EL EQUIPO - de ${remitente}]`,
          '',
          mail.body,
          '',
          'Responde solo desde tu area y se breve. Si no te afecta, dilo en una linea.',
          `Envia tu respuesta a "${from ? from.name : 'el usuario'}" con mcp__v4__send_message.`,
          'No reenvies esta pregunta: ya la han recibido todos. Al terminar, detente.'
        ].join('\n')
        : esProbableRespuesta
        ? [
          `[RESPUESTA recibida de ${remitente}, dentro de una conversacion que TU empezaste]`,
          '',
          mail.body,
          '',
          'Esto NO es una consulta nueva: es muy probable que sea la respuesta a algo que',
          'preguntaste tu mismo antes en esta misma cadena. No evalues "es esto de mi area":',
          'ya era tu area, por eso preguntaste. Dos caminos, y ninguno otro:',
          '  a) Si responde lo que necesitabas: tu tarea original esta cumplida. Si alguien',
          '     te encargo esto (el usuario u otro especialista), reportaselo con el resultado',
          '     EXACTO, sin parafrasear. Si no, ya has terminado: no sigas la conversacion.',
          '  b) Si hace falta una aclaracion real para completar lo que te pidieron: pidela,',
          '     una sola vez, con una pregunta CONCRETA (no repitas que "esto no es una',
          '     consulta"). Si ya aclaraste una vez y sigues sin lo que necesitas, repórtalo',
          '     como bloqueo en vez de seguir intercambiando mensajes.',
          'Al terminar, detente.'
        ].join('\n')
        : [
          `[MENSAJE INTERNO del equipo - de ${remitente}]`,
          '',
          mail.body,
          '',
          `Atiende esta consulta dentro de tu area. Cuando tengas la respuesta, enviasela a "${from ? from.name : 'el usuario'}" con mcp__v4__send_message.`,
          'Si no es de tu competencia, dilo y no reenvies a nadie mas. Al terminar, detente.'
        ].join('\n');

      this.store.addMessage(to.id, 'peer', mail.body, { from: from ? from.name : null, mailbox_id: mail.id });
      this.store.enqueueTurn({
        agentId: to.id,
        prompt,
        origin: 'peer',
        mailboxId: mail.id,
        chainId: mail.chain_id,
        hop: mail.hop + 1
      });
      this.store.markMailDelivered(mail.id);
    }
  }

  /** Lanza turnos pendientes respetando el limite de concurrencia. */
  dispatch() {
    const libres = this.cfg.maxConcurrentTurns - this.active.size;
    if (libres <= 0) return;

    // Tope de gasto: se comprueba antes de lanzar, no en medio. Un turno ya
    // empezado termina; lo que se frena es empezar otro.
    const tope = Number(this.cfg.topeGastoDiario) || 0;
    if (tope > 0) {
      const hoy = this.store.gastoDelDia(this.cfg.zonaHoraria);
      if (hoy.total >= tope) {
        if (!this.avisoTope || Date.now() - this.avisoTope > 600000) {
          this.avisoTope = Date.now();
          this.store.event('gasto.tope', null, { gastado: hoy.total, tope, turnos: hoy.turnos });
        }
        return;
      }
    }

    const proyectos = this.store.listProjects();
    const colas = proyectos.map(proyecto => {
      const limite = Number(proyecto.max_turnos) > 0 ? Number(proyecto.max_turnos)
        : (Number(this.cfg.maxConcurrentTurnsPerProject) || 10);
      const running = this.store.runningCountForProject(proyecto.id);
      const gasto = Number(proyecto.tope_gasto) > 0
        ? this.store.gastoDelDia(this.cfg.zonaHoraria, undefined, proyecto.id).total : 0;
      const habilitado = !(Number(proyecto.tope_gasto) > 0 && gasto >= Number(proyecto.tope_gasto));
      return { proyecto, limite, running, candidatos: habilitado && running < limite
        ? this.store.nextPendingForProject(proyecto.id, limite - running) : [] };
    });
    // Prioriza el proyecto con menos ejecuciones. En empates rota para que
    // una cola antigua o grande no monopolice los huecos globales disponibles.
    let lanzados = 0;
    while (lanzados < libres) {
      const elegibles = colas.filter(c => c.running < c.limite && c.candidatos.length);
      if (!elegibles.length) break;
      const min = Math.min(...elegibles.map(c => c.running));
      const empatados = elegibles.filter(c => c.running === min);
      const ultimo = proyectos.findIndex(p => p.id === this.ultimoProyecto);
      const cola = empatados.find(c => proyectos.indexOf(c.proyecto) > ultimo) || empatados[0];
      const turn = cola.candidatos.shift();
      if ([...this.active.values()].includes(turn.agent_id)) continue;
      if (this.restaurando.has(cola.proyecto.id)) continue;
      const agent = this.store.getAgent(turn.agent_id);
      if (!agent || agent.archived) continue;
      // Cuenta por API key con todo el limite del dia apartado por turnos en
      // marcha: se queda en la cola hasta que terminen y se sepa lo que sobra.
      const dePago = claves.deProyecto(this.store, cola.proyecto.id, agent.proveedor || cola.proyecto.proveedor || 'claude');
      if (dePago && claves.debeEsperar(this.store, this.cfg, dePago)) continue;
      if (!this.compactarSiHaceFalta(turn, agent)) this.execute(turn, agent);
      cola.running += 1;
      lanzados += 1;
      this.ultimoProyecto = cola.proyecto.id;
    }
  }

  /**
   * Compacta la conversacion de un agente antes de gastarle un turno caro.
   *
   * Por que importa: el coste de un turno sigue al contexto que arrastra
   * (correlacion medida 0,71 sobre los turnos reales de este servidor), no a
   * la dificultad de la tarea. Un turno tardio puede releer 11 millones de
   * tokens para hacer nueve pasos.
   *
   * Devuelve true si lanzo una compactacion, y entonces el turno original
   * espera al siguiente reparto.
   */
  compactarSiHaceFalta(turn, agent) {
    const umbral = Number(this.cfg.compactarAlPorcentaje);
    if (!(umbral > 0)) return false;                 // 0 = desactivado
    if (turn.origin === 'compactar') return false;   // no compactar la compactacion
    if (!agent.session_id) return false;             // sin hilo no hay nada que compactar
    if (!agent.ctx_ventana || !agent.ctx_usado) return false;  // sin medida, no adivinamos

    // Un turno que vuelve de esperar cuota merece mas margen: va a releer todo
    // el contexto otra vez, y ya lleva media hora parado, asi que compactar
    // antes no le cuesta tiempo a nadie. Uno de tus turnos acumulo 13,45 $ con
    // seis reintentos de este tipo.
    const reintentado = (turn.reintentos || 0) > 0;
    const umbralEfectivo = reintentado ? Math.max(40, umbral - 20) : umbral;

    const pct = (agent.ctx_usado / agent.ctx_ventana) * 100;
    if (pct < umbralEfectivo) return false;

    // Trampa importante: /compact no consume contexto, asi que no deja medida
    // nueva y ctx_usado sigue alto despues de compactar. Sin esta guarda,
    // compactariamos en bucle a cada reparto y el agente no trabajaria nunca.
    // Esperamos a que llegue una medida NUEVA (ctx_visto cambia) para volver a
    // considerarlo.
    if (this.compactados.get(agent.id) === agent.ctx_visto) return false;

    // Y si ya hay una compactacion esperando para este agente, no apilar otra.
    const yaHay = this.store.db.prepare(
      `SELECT 1 FROM turns WHERE agent_id = ? AND origin = 'compactar'
        AND status IN ('pending','running','esperando_cuota') LIMIT 1`).get(agent.id);
    if (yaHay) return false;

    const id = this.store.enqueueTurn({
      agentId: agent.id, prompt: '/compact', origin: 'compactar',
      chainId: uid('chain'), hop: 0
    });
    const tc = this.store.getTurn(id);
    if (!tc) return false;

    this.compactados.set(agent.id, agent.ctx_visto);
    this.store.event('contexto.compactar_auto', agent.id, {
      pct: Math.round(pct), umbral: umbralEfectivo, reintentado,
      usado: agent.ctx_usado, ventana: agent.ctx_ventana, turno_aplazado: turn.id
    });
    this.store.addMessage(agent.id, 'system',
      `Contexto al ${Math.round(pct)}% de su ventana: se compacta antes de seguir. `
      + 'El trabajo pendiente sigue en cola y sale en cuanto termine.',
      { turn_id: tc.id });
    console.log(`[orq] ${agent.name} al ${Math.round(pct)}% de contexto: compacto antes del turno ${turn.id}`);

    this.execute(tc, agent);
    return true;
  }

  /**
   * Sigue el contexto mientras el turno corre.
   *
   * El evento no trae el tamaño de la ventana (eso solo llega al final), pero
   * si trae el modelo y cuanto se leyo. La ventana la sabemos de antes: por
   * eso esto empieza a funcionar en el segundo turno de cada especialista, no
   * en el primero. Preferible a inventarse un tamaño por nombre de modelo y
   * enseñar un porcentaje falso.
   */
  contextoEnVivo(agent, turn, mensaje) {
    const u = mensaje.usage || {};
    const usado = (u.input_tokens || 0)
      + (u.cache_read_input_tokens || 0)
      + (u.cache_creation_input_tokens || 0);
    if (usado <= 0) return;

    const ventana = agent.ctx_ventana || 0;
    if (!ventana) return;   // todavia no sabemos su ventana: no adivinamos

    // Escribir en cada respuesta serian cientos de escrituras por turno (879
    // en un turno real medido). Solo se guarda cuando el porcentaje cambia de
    // verdad, que es lo unico que se ve.
    const pct = (usado / ventana) * 100;
    const previo = this.ctxVivo.get(agent.id);
    // Solo cuando el porcentaje se mueve un punto entero, que es lo unico que
    // se ve en pantalla. Ojo: aqui habia un "&& usado <= previo.usado" que
    // anulaba el filtro, porque el contexto siempre crece y esa parte nunca
    // se cumplia: escribia en las 300 respuestas de un turno.
    if (previo && Math.abs(pct - previo.pct) < 1) return;
    this.ctxVivo.set(agent.id, { pct, usado });

    this.store.guardarContexto(agent.id, {
      usado, ventana, modelo: mensaje.model || agent.ctx_modelo || null,
      turnId: turn ? turn.id : null
    });

    this.avisarContexto(agent, pct, turn);
  }

  /**
   * Avisa al movil al cruzar el umbral, una sola vez por subida.
   *
   * Sin el control de cruce, un turno largo mandaria un aviso por cada
   * respuesta pasado el umbral: treinta avisos seguidos se silencian y
   * entonces no sirve ninguno.
   */
  avisarContexto(agent, pct, turn) {
    const umbral = Number(this.cfg.avisoContextoPorcentaje);
    if (!(umbral > 0) || pct < umbral) {
      // Al bajar (tras compactar) se rearma para el proximo aviso.
      if (pct < umbral - 5) this.avisadosCtx.delete(agent.id);
      return;
    }
    if (this.avisadosCtx.has(agent.id)) return;
    this.avisadosCtx.add(agent.id);

    const redondo = Math.round(pct);
    this.store.event('contexto.aviso', agent.id, { pct: redondo, umbral });
    this.notificar('contexto.alto', agent, { pct: redondo, turno: turn ? turn.id : null });
  }

  /** Cada evento del CLI segun llega: limites, herramientas y contexto. */
  alVuelo(agent, turn, ev) {
    if (ev.type === 'assistant') {
      for (const b of ev.message?.content || []) {
        if (b.type === 'tool_use') this.store.workflow.output(agent.id, turn.id, 'command', `${b.name}\n${JSON.stringify(b.input || {})}`);
        if (b.type === 'tool_use' && b.name === 'ExitPlanMode' && (turn.modo === 'plan' || turn.modo === 'revision') && b.input && b.input.plan) this.planes.set(turn.id, String(b.input.plan));
      }
    } else if (ev.type === 'user') {
      for (const b of ev.message?.content || []) {
        if (b.type === 'tool_result') this.store.workflow.output(agent.id, turn.id, b.is_error ? 'error' : 'output', cliVivo.salida(b.content));
      }
    } else if (ev.type === 'item.started' || ev.type === 'item.completed') {
      const item = ev.item || {};
      if (item.command) this.store.workflow.output(agent.id, turn.id, 'command', item.command);
      if (item.aggregated_output) this.store.workflow.output(agent.id, turn.id, item.exit_code ? 'error' : 'output', item.aggregated_output);
    } else if (ev.type === 'stderr') this.store.workflow.output(agent.id, turn.id, 'error', ev.text);
    // Lo primero y aparte de todo lo demas: la consola en vivo tiene que ver
    // el evento aunque luego este se descarte por ser un aviso de limite.
    try { cliVivo.anotar(agent.id, turn.id, ev); } catch { /* nunca tumba el turno */ }
    try { avance.anotar(agent.id, ev); } catch { /* idem */ }

    // Cada proveedor avisa de los limites de uso a su manera.
    const limite = proveedores.paraAgente(agent, this.cfg).limiteDe(ev);
    if (limite) return this.store.guardarLimite(limite, agent.project_id, proveedores.paraAgente(agent, this.cfg).nombre);

    // Contexto EN VIVO, sin esperar a que termine el turno.
    //
    // Antes solo se medía en el evento final, asi que un turno largo podia ir
    // del 50% al 95% y uno se enteraba cuando ya habia pasado. Cada respuesta
    // del modelo trae su propio uso, y el tamaño de la ventana ya lo sabemos
    // de turnos anteriores: con eso se puede ir siguiendo mientras trabaja.
    if (ev.type === 'assistant' && ev.message && ev.message.usage) {
      this.contextoEnVivo(agent, turn, ev.message);
    }

    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      for (const bloque of ev.message.content) {
        if (bloque.type === 'tool_use') {
          this.store.registrarActividad(agent.id, turn.id, {
            tipo: 'herramienta',
            herramienta: etiquetaHerramienta(bloque.name),
            resumen: resumirHerramienta(bloque.name, bloque.input),
            detalle: JSON.stringify(bloque.input || {})
          });
        }
      }
    }

    if (ev.type === 'result') {
      const mu = ev.modelUsage || {};
      const tokens = (v) => (v.inputTokens || 0) + (v.cacheReadInputTokens || 0) + (v.cacheCreationInputTokens || 0);

      // El modelo principal es el que mas trabajo hizo, no el primero de la
      // lista: un turno usa tambien modelos auxiliares (haiku para tareas
      // menores) y con opusplan conviven dos.
      const principal = Object.entries(mu).sort((a, b) => tokens(b[1]) - tokens(a[1]))[0];
      if (!principal || !principal[1].contextWindow) return;

      // El contexto es el tamano de la ULTIMA llamada, no la suma del turno:
      // cada llamada vuelve a leer la cache, asi que sumarlas contaba el mismo
      // contexto una vez por herramienta usada y daba cifras imposibles.
      const u = ev.usage || {};
      const it = Array.isArray(u.iterations) ? u.iterations : [];
      const ultima = it.length ? it[it.length - 1] : null;
      const usado = ultima
        ? (ultima.input_tokens || 0) + (ultima.cache_read_input_tokens || 0) + (ultima.cache_creation_input_tokens || 0)
        : (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);

      // Un turno que no consume contexto (como /compact) no mide nada: guardar
      // un cero borraria la ultima medida buena y mostraria 0% falso.
      if (usado > 0) {
        this.store.guardarContexto(agent.id, {
          usado, ventana: principal[1].contextWindow, modelo: principal[0], turnId: turn.id
        });
      }
    }

    // Codex: formato de evento completamente distinto, sin "result" ni
    // "modelUsage". El dato llega en turn.completed, y NUNCA trae el
    // tamaño de la ventana -ni aqui ni en ningun otro evento de los
    // suyos-, asi que no se adivina: se guarda el uso real (eso si es un
    // dato de verdad) con ventana en null. La pantalla sabe mostrar
    // tokens sueltos cuando no hay ventana, en vez de no enseñar nada.
    if (ev.type === 'turn.completed' && ev.usage) {
      const u = ev.usage;
      const usado = (u.input_tokens || 0) + (u.cached_input_tokens || 0);
      if (usado > 0) {
        this.store.guardarContexto(agent.id, {
          usado, ventana: null, modelo: agent.model || null, turnId: turn.id
        });
      }
    }
  }

  /**
   * Para lo que el especialista este haciendo y vacia su cola.
   * Devuelve que se paro, para poder decirselo al usuario con precision.
   */
  /**
   * Aviso al exterior de que algo termino. Se envuelve a proposito: un fallo
   * de red al notificar no puede tumbar el turno, que ya esta hecho y
   * guardado.
   */
  notificar(tipo, agent, extra) {
    if (typeof this.alAvisar !== 'function') return;
    Promise.resolve()
      .then(() => this.alAvisar(tipo, agent, extra))
      .catch((e) => { try { this.store.event('push.error', agent.id, { error: e.message }); } catch {} });
  }

  detener(agentId) {
    let parado = 0;
    for (const [turnId, agente] of this.active) {
      if (agente !== agentId) continue;
      this.cancelados.add(turnId);
      this.store.workflow.stopCommand(turnId);
      const proc = this.procesos.get(turnId);
      if (proc) {
        try { proc.kill('SIGTERM'); } catch { /* ya murio */ }
        // Si no se va por las buenas, se fuerza.
        setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ya murio */ } }, 4000).unref();
      }
      parado += 1;
    }

    const enCola = this.store.db
      .prepare("SELECT id FROM turns WHERE agent_id = ? AND status = 'pending'").all(agentId);
    for (const t of enCola) {
      this.store.finishTurn(t.id, { status: 'cancelado', error: 'descartado al detener al especialista' });
    }
    if (!parado && !enCola.length) this.store.updateAgent(agentId, { status: 'idle' });

    this.store.event('agente.detenido', agentId, { en_curso: parado, en_cola: enCola.length });
    return { en_curso: parado, en_cola: enCola.length };
  }

  /**
   * El nivel que Jefe Maestro le puso a la tarea decide el modelo y el
   * esfuerzo de este turno.
   *
   * Solo se aplica al ABRIR hilo, y esa condicion es lo importante: los
   * caches de prompt van atados al modelo, asi que cambiar de modelo a mitad
   * de conversacion tira la cache entera y el turno siguiente vuelve a leer
   * todo el contexto a precio completo. Un hilo vivo se queda con el modelo
   * con el que nacio; el nivel manda en el que viene detras.
   *
   * Encaja con liberarSesion(): al cerrar cada subtarea el hilo se suelta,
   * asi que la tarea siguiente siempre encuentra el hueco limpio para elegir.
   *
   * El proveedor se resuelve aqui dentro, con el piso incluido, y no con
   * paraAgente(): ese solo mira el campo del agente, que todavia puede estar
   * vacio segun en que punto del arranque se llame. Costo un encargo real
   * aprenderlo: un especialista sin proveedor propio caia al de la
   * instalacion, recibia el modelo de otro motor y el turno moria con 400
   * model_not_found. Resolviendolo entero aqui, da igual cuando se llame.
   */
  aplicarNivel(agent, turn) {
    if (!turn.task_id || agent.session_id) return;
    const tarea = this.store.workflow.get(turn.task_id, agent.project_id);
    if (!tarea || !tarea.nivel) return;
    // Mismo orden de herencia que usa execute(): el del agente gana sobre el
    // del piso, y el del piso sobre el de la instalacion.
    const proveedor = proveedores.obtener(agent.proveedor
      || this.store.getProject(agent.project_id)?.proveedor
      || this.cfg?.proveedor);
    // Un proveedor sin mapa de niveles deja la tarea con los valores del
    // especialista en vez de adivinar un modelo suyo.
    const elegido = proveedor.niveles?.[tarea.nivel];
    if (!elegido) return;
    // Cinturon y tirantes: jamas se escribe un modelo que este motor no
    // admita. Aunque el proveedor se resolviera mal, el turno sale con los
    // valores del especialista en vez de morir con model_not_found.
    if (elegido.model && !proveedor.modelos.includes(elegido.model)) return;
    if (elegido.model) agent.model = elegido.model;
    if (elegido.effort) agent.effort = elegido.effort;
    this.store.event('turno.nivel', agent.id, {
      turn_id: turn.id, task_id: tarea.id, nivel: tarea.nivel,
      modelo: agent.model, esfuerzo: agent.effort
    });
  }

  async execute(turn, agent) {
    this.active.set(turn.id, turn.agent_id);
    agent.session_id = this.store.workflow.session(agent.id, turn.conversation_id);
    this.store.updateAgent(agent.id, { status: 'working' });
    this.store.event('turn.started', agent.id, { turn_id: turn.id, origin: turn.origin });
    // La consola en vivo se vacia: solo se mira lo que esta pasando ahora.
    cliVivo.empezar(agent.id, turn.id);
    try { avance.empezarTurno(agent.id, turn.id, agent.project_id); } catch { /* solo informativo */ }

    // Lo que el prompt necesita para saber de que piso es, que puede
    // escribir y a quien pedirle lo que no tiene. Se lee AQUI, al arrancar
    // el turno, no se guarda en el objeto agent de forma permanente: si el
    // arquitecto amplio el contrato hace un minuto, este turno ya lo ve.
    agent.project = this.store.getProject(agent.project_id) || null;
    // La cuenta es del PISO: si el especialista no tiene su propio
    // proveedor fijado (el campo de la fila, no el del proyecto), hereda
    // el del proyecto. Sin esto, "Viexperu usa Codex" quedaba guardado en
    // la base y en la pantalla, pero el motor seguia eligiendo Claude: el
    // campo era decorativo. Un especialista concreto SI puede tener el
    // suyo propio y seguir ganando sobre el del piso.
    if (agent.project && !agent.proveedor) agent.proveedor = agent.project.proveedor;
    // Despues de heredar el proveedor del piso, nunca antes: el nivel se
    // traduce con el mapa del proveedor que va a ejecutar de verdad.
    this.aplicarNivel(agent, turn);
    const motorTurno = proveedores.paraAgente(agent, this.cfg);
    const modeloTurno = motorTurno.modeloPara ? motorTurno.modeloPara(agent.model) : motorTurno.nombre === 'codex'
      ? agent.model || this.cfg.modelCodex || null
      : agent.model || this.cfg.model || motorTurno.modeloPorDefecto || null;
    this.store.markTurnRunning(turn.id, { proveedor: motorTurno.nombre, modelo: modeloTurno });
    agent.projectPaths = agent.project ? this.store.listProjectPaths(agent.project.id) : [];
    agent.esArquitecto = !!agent.es_arquitecto;
    // El contrato guarda rutas absolutas directamente (no ids): asi puede
    // acotar a una SUBCARPETA de una ruta registrada. Se lee SIEMPRE, arquitecto
    // incluido: el suyo es fijo (solo /contracts) pero la jaula lee de aqui
    // para los dos por igual, un unico mecanismo en vez de dos.
    agent.contract = this.store.getContract(agent.id);
    if (agent.project) agent.arquitecto = this.store.getArquitecto(agent.project.id);

    const log = path.join(this.cfg.logsDir, `${agent.id}.log`);

    // Punto de restauracion (fase 1 de docs/PLAN_PRODUCTIVIDAD.md): foto de
    // los archivos del proyecto antes del turno, si tiene historial git. Un
    // fallo aqui nunca impide el turno: solo se pierde ese punto.
    const raizProyecto = agent.project && agent.project.ruta_principal;
    let puntoAntes = null;
    const simultaneos = new Set();
    // Los turnos de solo lectura (plan, revision) no cambian nada: si algo
    // cambiara mientras, seria de otro especialista y no se les atribuye.
    if (raizProyecto && turn.modo !== 'plan' && turn.modo !== 'revision') {
      try {
        if (await gitProyecto.esRepo(raizProyecto)) {
          puntoAntes = await gitProyecto.foto(raizProyecto, `antes del turno ${turn.id} (${agent.name})`);
          this.otrosDelProyecto(agent).forEach((n) => simultaneos.add(n));
        }
      } catch (e) {
        this.store.event('puntos.error', agent.id, { turn_id: turn.id, fase: 'antes', error: e.message });
      }
    }

    // Foto de las rutas protegidas antes de empezar. Si el especialista toca
    // algo ahi, se sabra al terminar y se podra deshacer.
    let foto = null;
    let dirFoto = null;
    try {
      if ((this.cfg.rutasProtegidas || []).length) {
        dirFoto = path.join(this.cfg.dataDir, 'guardia', String(turn.id));
        foto = guardia.fotografiar(this.cfg, dirFoto);
      }
    } catch (e) {
      this.store.event('guardia.error', agent.id, { turn_id: turn.id, error: e.message });
    }

    let out;
    let pago = null;
    const consumido = motorTurno.nombre === 'codex' ? null : consumo.previo(this.store, agent.session_id);
    try {
      const cuentaClave = claves.deProyecto(this.store, agent.project_id, motorTurno.nombre);
      if (cuentaClave) {
        pago = claves.abrir(this.store, this.cfg, cuentaClave, { origen: `turno:${turn.id}`, sesion: agent.session_id });
        // Sin enumerar: el agente se copia y se escribe en registros.
        Object.defineProperty(agent, 'pago', { value: pago, enumerable: false });
      } else if (motorTurno.nombre === 'deepseek') {
        throw new Error('Este proyecto no tiene una cuenta de DeepSeek. Créala en Orquestador → Cuentas y pulsa «Asignar a este proyecto».');
      }
      out = await runTurn(
        this.cfg, agent, turn, log,
        (ev) => this.alVuelo(agent, turn, ev),
        (proc) => this.procesos.set(turn.id, proc)
      );
    } catch (err) {
      out = { ok: false, error: err.message };
    }
    const coste = pago ? claves.cerrar(this.store, pago, out) : null;
    // El CLI informa del total de la conversacion: aqui solo cuenta este turno.
    if (motorTurno.nombre !== 'codex') {
      try { consumo.ajustar(this.store, out, consumido); } catch (e) { this.store.event('consumo.error', agent.id, { turn_id: turn.id, error: e.message }); }
    }
    if (pago) {
      out.cost = coste;
      if (!out.ok) out.error = claves.explicar(out.error, pago) || out.error;
    }

    this.active.delete(turn.id);
    this.procesos.delete(turn.id);
    if (!(out && out.ok)) this.planes.delete(turn.id);
    try { avance.terminarTodos(agent.id, !!(out && out.ok)); } catch { /* idem */ }
    // Cortado, caducado o sin evento final: el «que hace ahora» se apaga igual.
    try { cliVivo.terminar(agent.id); } catch { /* telemetria: nunca tumba el turno */ }

    // Y la comprobacion. Se hace pase lo que pase con el turno: un turno que
    // fallo o que se corto a medias es justo cuando mas probable es que haya
    // dejado algo a medio escribir.
    if (foto) {
      try {
        const cambios = guardia.comparar(foto, guardia.fotografiar(this.cfg, null));
        if (cambios.length) {
          fs.writeFileSync(path.join(dirFoto, 'manifiesto.json'), JSON.stringify(foto));
          const id = this.store.registrarIncidente({
            turnId: turn.id, agentId: agent.id, cambios, foto: dirFoto
          });
          this.store.event('guardia.cambio', agent.id, { turn_id: turn.id, incidente: id, n: cambios.length });
          this.notificar('guardia', agent, { cambios, incidente: id });
          if (this.store.programadas && turn.origin !== 'programada') {
            try { this.store.programadas.alEvento('guardia', agent.project_id, `La Guardia detectó ${cambios.length} ${cambios.length === 1 ? 'cambio' : 'cambios'} en archivos protegidos tras el turno #${turn.id} de ${agent.name}:\n${cambios.slice(0, 10).map((c) => `- ${c.cambio}: ${c.ruta}`).join('\n')}`); } catch (e) { this.store.event('programada.error', agent.id, { error: e.message }); }
          }
        } else {
          // Sin cambios no hay nada que deshacer: la copia solo ocuparia disco.
          fs.rmSync(dirFoto, { recursive: true, force: true });
        }
      } catch (e) {
        this.store.event('guardia.error', agent.id, { turn_id: turn.id, error: e.message });
      }
    }

    // Y su pareja: foto despues del turno. Solo queda registrado si cambio
    // algo. Se hace pase lo que pase (un turno cortado a medias es cuando
    // mas falta hace poder volver atras).
    if (puntoAntes) {
      try {
        const despues = await gitProyecto.foto(raizProyecto, `despues del turno ${turn.id} (${agent.name})`);
        if (despues.tree !== puntoAntes.tree) {
          const archivos = await gitProyecto.cambiosEntre(raizProyecto, puntoAntes.commit, despues.commit);
          this.otrosDelProyecto(agent).forEach((n) => simultaneos.add(n));
          const id = this.store.registrarPunto({
            projectId: agent.project.id, turnId: turn.id, agentId: agent.id, tipo: 'turno',
            antes: puntoAntes.commit, despues: despues.commit, archivos,
            detalle: simultaneos.size ? { simultaneos: [...simultaneos] } : null
          });
          await gitProyecto.fijarPunto(raizProyecto, id, puntoAntes.commit, despues.commit);
          this.store.event('punto.creado', agent.id, { turn_id: turn.id, punto: id, n: archivos.length });
          // Revision automatica (fase 4), sin esperar: el turno termina igual.
          if (this.store.revisor) {
            this.store.revisor.alCrearPunto(id, turn)
              .catch((e) => this.store.event('revisor.error', agent.id, { punto: id, error: e.message }));
          }
        }
      } catch (e) {
        this.store.event('puntos.error', agent.id, { turn_id: turn.id, fase: 'despues', error: e.message });
      }
    }

    // Si lo paro el usuario, no es un error del especialista: se cuenta como tal.
    if (this.cancelados.has(turn.id)) {
      this.cancelados.delete(turn.id);
      this.store.addMessage(agent.id, 'system', 'Turno detenido por el usuario.', { turn_id: turn.id });
      this.store.finishTurn(turn.id, { status: 'cancelado', error: 'detenido por el usuario' });
      this.store.event('turn.cancelado', agent.id, { turn_id: turn.id });
      this.store.updateAgent(agent.id, { status: 'idle' });
      return;
    }

    // Una sesion caducada no es culpa del turno: se recupera y se reintenta una vez.
    //
    // Solo para Claude: el fichero de credenciales y el "origen de
    // respaldo" (sessionSource) son un formato suyo, .credentials.json.
    // Codex guarda su sesion en auth.json, con su propio formato, y no
    // tiene equivalente a esto. Mezclar los dos aqui fue justo lo que
    // paso: un turno de Codex fallo con "Not logged in" (su mensaje real),
    // este bloque lo confundio con una sesion de Claude caducada, y el
    // error que llego a pantalla hablaba de Claude y de una ruta que no
    // era la del proyecto. Visto en el servicio real, no en una prueba.
    //
    // Y el cfg tiene que ser el del PROYECTO del agente, no this.cfg -el
    // de la instalacion entera-: cada piso tiene su propia carpeta de
    // sesion desde que existen las cuentas por proyecto.
    const esClaudeDeVerdad = (agent.proveedor || this.cfg.proveedor || 'claude') === 'claude';
    const cfgDelTurno = agent.project
      ? { ...this.cfg, sessionDir: agent.project.session_dir, sessionDirCodex: agent.project.session_dir }
      : this.cfg;
    if (esClaudeDeVerdad && !pago && !out.ok && /oauth|authenticate|session expired|not logged in/i.test(out.error || '') && !this.reintentados.has(turn.id)) {
      this.reintentados.add(turn.id);
      const r = sesion.recuperar(cfgDelTurno);
      this.store.event('session.recuperada', agent.id, { turn_id: turn.id, ok: r.ok, motivo: r.motivo || null, expira: r.expira || null });
      if (r.ok) {
        console.warn(`[orq] sesion caducada: recuperada del origen (vence ${r.expira}); reintentando turno ${turn.id}`);
        this.store.cerrarIntento(turn.id, 'retry', { uso: out.uso, modelUsage: out.modelUsage, cost_usd: out.cost ?? null });
        this.store.db.prepare("UPDATE turns SET status='pending', started_at=NULL WHERE id = ?").run(turn.id);
        this.store.updateAgent(agent.id, { status: 'idle' });
        return;
      }
      console.error(`[orq] sesion caducada y no se pudo recuperar: ${r.motivo}`);
      out = { ok: false, error: `Sesion de Claude caducada y no se pudo recuperar: ${r.motivo}. Actualiza ${sesion.archivoSesion(cfgDelTurno)}` };
    }

    // Un hilo de conversacion que ya no existe (se movio el directorio de sesion, se
    // limpio el historial) no debe costarle al usuario el mensaje: se empieza hilo
    // nuevo y se reintenta el mismo turno una vez.
    if (!out.ok && agent.session_id && !this.reintentados.has(turn.id) &&
        /no conversation found|session id|--resume|resume/i.test(out.error || '')) {
      this.reintentados.add(turn.id);
      this.store.updateAgent(agent.id, { session_id: null });
      this.store.workflow.saveSession(agent.id, turn.conversation_id, null);
      this.store.event('session.reset', agent.id, { turn_id: turn.id, motivo: out.error, reintentado: true });
      console.warn(`[orq] hilo inexistente para ${agent.name}: se empieza uno nuevo y se reintenta el turno ${turn.id}`);
      this.store.cerrarIntento(turn.id, 'retry', { uso: out.uso, modelUsage: out.modelUsage, cost_usd: out.cost ?? null });
        this.store.db.prepare("UPDATE turns SET status='pending', started_at=NULL WHERE id = ?").run(turn.id);
      this.store.updateAgent(agent.id, { status: 'idle' });
      return;
    }

    if (out.ok && turn.origin === 'compactar') {
      if (out.sessionId) this.store.updateAgent(agent.id, { session_id: out.sessionId });
      const despues = this.store.getAgent(agent.id);
      const antes = agent.ctx_usado || 0;
      const ahora = despues.ctx_usado || 0;
      const miles = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
      const texto = antes && ahora && ahora < antes
        ? `Contexto compactado: ${miles(antes)} → ${miles(ahora)} tokens. El especialista conserva el resumen de lo hablado.`
        : antes
          ? `Contexto compactado (venia de ${miles(antes)} tokens). El tamano nuevo se medira en su proxima respuesta.`
          : 'Contexto compactado. El especialista conserva el resumen de lo hablado.';
      this.store.addMessage(agent.id, 'system', texto, { turn_id: turn.id, compactado: true });
      this.store.finishTurn(turn.id, {
        status: 'done', result: texto, cost: out.cost, numTurns: out.numTurns, sessionId: out.sessionId,
        uso: out.uso, proveedor: proveedores.paraAgente(agent, this.cfg).nombre,
        modelo: modeloTurno, modelUsage: out.modelUsage
      });
      this.store.event('contexto.compactado', agent.id, { antes, despues: ahora });
      this.store.updateAgent(agent.id, { status: 'idle' });
      return;
    }

    if (out.ok) {
      if (out.sessionId) this.store.updateAgent(agent.id, { session_id: out.sessionId });
      const usada = this.store.listarCuentas().find((c) => c.estado === 'asignada' && c.project_id === agent.project_id && c.proveedor === motorTurno.nombre);
      if (usada) salud.apuntar(this.store, usada.id, 'funciona');
      // Turno de plan: si Claude entrego el plan con su herramienta de plan
      // (ExitPlanMode), ese es el plan; si no, el texto final.
      const textoTurno = turn.modo === 'plan' || turn.modo === 'revision' ? (this.planes.get(turn.id) || out.text) : out.text;
      this.planes.delete(turn.id);
      this.store.addMessage(agent.id, 'assistant', textoTurno || '(sin texto)', {
        turn_id: turn.id, cost: out.cost, num_turns: out.numTurns,
        ...(turn.modo === 'plan' ? { plan_task: turn.task_id } : {})
      });
      this.store.finishTurn(turn.id, {
        status: 'done', result: textoTurno, cost: out.cost, numTurns: out.numTurns,
        sessionId: out.sessionId,
        // Se apunta con que motor y modelo se hizo: sin eso, el informe no
        // podria comparar lo que cuesta cada proveedor.
        uso: out.uso,
        proveedor: proveedores.paraAgente(agent, this.cfg).nombre,
        modelo: modeloTurno, modelUsage: out.modelUsage
      });
      this.store.event('turn.done', agent.id, { turn_id: turn.id, cost: out.cost });
      // Si venia esperando cuota, el aviso lo dice: puede haber retomado de
      // madrugada y conviene saber que ya no esta parado.
      this.notificar('turn.done', agent, {
        texto: out.text,
        retomado: (turn.reintentos || 0) > 0
      });
    } else if (esLimiteDeCuota(out.error)) {
      // No es un fallo del trabajo: es que no hay cuota ahora mismo. El turno
      // se aparca con su texto intacto y vuelve a salir solo. Perderlo
      // obligaria a reescribir la orden cuando vuelva la cuota.
      const esperaMs = Number(this.cfg.reintentoCuotaMs) > 0 ? Number(this.cfg.reintentoCuotaMs) : 1800000;
      const topeMs = Number(this.cfg.topeEsperaCuotaMs) > 0 ? Number(this.cfg.topeEsperaCuotaMs) : 86400000;
      const desde = turn.espera_desde ? new Date(turn.espera_desde).getTime() : Date.now();

      if (Date.now() - desde >= topeMs) {
        // Un dia entero esperando: algo mas pasa. Se rinde y avisa, en vez de
        // reintentar indefinidamente.
        const horas = Math.round(topeMs / 3600000);
        this.store.addMessage(agent.id, 'system',
          `Se abandona tras ${horas} h esperando cuota: ${out.error}`, { turn_id: turn.id });
        this.store.finishTurn(turn.id, { status: 'error', error: out.error, uso: out.uso, cost: out.cost, modelUsage: out.modelUsage, proveedor: motorTurno.nombre, modelo: modeloTurno });
        this.store.event('turn.error', agent.id, { turn_id: turn.id, error: out.error });
        this.notificar('turn.error', agent, { error: `Sin cuota tras ${horas} h. Trabajo abandonado.` });
      } else {
        // El aviso del CLI suele decir a que hora vuelve la cuota. Si se
        // puede leer, se espera hasta esa hora y no media hora a ciegas:
        // con "resets 4:30am" recibido a las 4:24 la diferencia eran 24
        // minutos de equipo parado con la cuota ya devuelta.
        const leido = cuandoVuelve(out.error, { zona: this.cfg.zonaHoraria, ahora: Date.now() });
        // Aunque el aviso prometa siete horas, no se duerme de un tiron mas
        // de dos: si la lectura fuera erronea el trabajo quedaria muerto
        // toda la tarde. Al despertar se vuelve a aparcar leyendo el aviso
        // nuevo, asi que esperar de mas sigue sin costar reintentos.
        const topeSuenoMs = 2 * 3600000;
        const cuando = leido !== null
          ? Math.min(Math.max(leido, Date.now() + 60000), Date.now() + topeSuenoMs)
          : Date.now() + esperaMs;
        const proximo = new Date(cuando).toISOString();
        this.store.esperarCuota(turn.id, proximo, out.error, { uso: out.uso, modelUsage: out.modelUsage, cost_usd: out.cost ?? null });
        this.store.event('turn.espera_cuota', agent.id, {
          turn_id: turn.id, proximo, leido: leido !== null,
          reintentos: (turn.reintentos || 0) + 1
        });
        this.store.updateAgent(agent.id, { status: 'idle' });
        return;   // sin mensaje de error: el trabajo no se ha perdido
      }
    } else {
      // Una sesion que ya no se puede reanudar no debe dejar al agente inservible.
      if (/resume|session/i.test(out.error || '') && agent.session_id) {
        this.store.updateAgent(agent.id, { session_id: null });
        this.store.event('session.reset', agent.id, { motivo: out.error });
      }
      const suya = this.store.listarCuentas().find((c) => agent.project && c.project_id === agent.project.id && c.proveedor === motorTurno.nombre);
      const explicado = explicarSesion(out.error, suya && suya.etiqueta);
      if (explicado && suya) salud.apuntar(this.store, suya.id, 'caducada');
      this.store.addMessage(agent.id, 'system', explicado || `Error en el turno: ${out.error}`, { turn_id: turn.id });
      this.store.finishTurn(turn.id, { status: out.timeout ? 'timeout' : 'error', error: out.error, uso: out.uso, cost: out.cost, modelUsage: out.modelUsage, proveedor: motorTurno.nombre, modelo: modeloTurno });
      this.store.event('turn.error', agent.id, { turn_id: turn.id, error: out.error });
      this.notificar('turn.error', agent, { error: explicado || out.error });
    }

    this.store.updateAgent(agent.id, { status: 'idle' });
  }
}

module.exports = { Orchestrator, esLimiteDeCuota };

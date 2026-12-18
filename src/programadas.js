'use strict';
/**
 * Tareas programadas y disparadores (fase 5 de docs/PLAN_PRODUCTIVIDAD.md).
 *
 * Una programada es un encargo fijo para un especialista: «cada día a las
 * 03:00», «cada N horas», «lunes y jueves a las 08:30» o «cuando pase X»
 * (un turno falla, la Guardia detecta un cambio, el revisor encuentra algo
 * grave). Un reloj mira cada minuto qué toca, en la hora de Lima.
 *
 * Cada ejecución lleva una clave (el día, el hueco de horas o el instante del
 * evento) única por programada en la base de datos: si el servidor se
 * reinicia dentro del mismo minuto, la segunda vez el INSERT choca y no se
 * lanza de nuevo. El turno va a la cola normal del especialista: si está
 * ocupado, espera su vez. Antes de lanzar se mira el cupo (topes de gasto y
 * ventana de uso); sin cupo se salta y se anota por qué.
 *
 * Los disparadores tienen un tope de ejecuciones por hora, y los turnos de
 * una programada nunca disparan otros: así no hay cadenas.
 *
 * «Una sola vez» («revisa el servicio dentro de 10 minutos»): se crea desde
 * el panel o, solo Jefe Maestro, con la herramienta programar_una_vez. Se
 * lanza en el primer minuto en que ya toca y queda inactiva; si el servidor
 * estaba parado y pasó más de una hora de su hora, no se lanza (se anota).
 */
const uso = require('./uso');

const CUANDO = ['diaria', 'cada', 'semanal', 'evento', 'una_vez'];
const UNA_VEZ_MAX_MIN = 10080;   // hasta 7 días
const UNA_VEZ_PENDIENTES = 10;   // por proyecto
const EVENTOS = {
  turno_falla: 'cuando un turno falla',
  guardia: 'cuando la Guardia detecta un cambio',
  revisor_grave: 'cuando el revisor encuentra algo grave'
};
const DIAS = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const VENTANA_MIN = 60;          // hasta 1 h tarde todavía cuenta (servidor parado un rato)
const TOPE_HORA_DEF = 3;

/** Hora local de `ms` en `zona`: { fecha:'2026-12-11', min: minutos del día, seg, dia: 1=lunes..7=domingo }. */
function horaLocal(ms, zona) {
  const partes = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', weekday: 'short', hourCycle: 'h23'
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const dia = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[partes.weekday];
  return { fecha: `${partes.year}-${partes.month}-${partes.day}`, min: Number(partes.hour) * 60 + Number(partes.minute), seg: Number(partes.second), dia };
}

function minutosDe(hora) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hora || '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** «cada día a las 03:00», «cada 6 h», «lunes y jueves a las 08:30», «cuando un turno falla». */
function describir(p) {
  if (p.cuando === 'una_vez') return 'una sola vez';
  if (p.cuando === 'diaria') return `cada día a las ${p.hora}`;
  if (p.cuando === 'cada') return `cada ${p.cada_horas} ${p.cada_horas === 1 ? 'hora' : 'horas'}`;
  if (p.cuando === 'semanal') {
    const ds = String(p.dias || '').split(',').map(Number).filter(Boolean).map((d) => DIAS[d]);
    const lista = ds.length > 1 ? `${ds.slice(0, -1).join(', ')} y ${ds[ds.length - 1]}` : ds[0] || '—';
    return `${lista} a las ${p.hora}`;
  }
  return `${EVENTOS[p.evento] || p.evento} (máx. ${p.tope_hora}/h)`;
}

class Programadas {
  /**
   * @param {object} opciones.ahora  reloj (ms); en pruebas, uno falso
   * @param {function} opciones.avisar  notificación push: ({titulo, cuerpo, agente, etiqueta, urgente})
   */
  constructor(store, cfg, opciones = {}) {
    this.store = store;
    this.db = store.db;
    this.cfg = cfg || {};
    this.ahora = opciones.ahora || (() => Date.now());
    this.avisar = opciones.avisar || null;
    this.zona = this.cfg.zonaHoraria || 'America/Lima';
    this.reloj = null;
    store.programadas = this;
  }

  iso(ms = this.ahora()) { return new Date(ms).toISOString(); }

  /** El reloj: una vuelta al poco de arrancar y luego cada minuto. */
  arrancar(cadaMs = 60000) {
    this.parar();
    const vuelta = () => { try { this.tick(); } catch (e) { this.store.event('programada.error', null, { error: e.message }); } };
    this.primera = setTimeout(vuelta, 5000);
    this.reloj = setInterval(vuelta, cadaMs);
    if (this.primera.unref) this.primera.unref();
    if (this.reloj.unref) this.reloj.unref();
  }

  parar() {
    if (this.reloj) clearInterval(this.reloj);
    if (this.primera) clearTimeout(this.primera);
    this.reloj = null; this.primera = null;
  }

  // ------------------------------------------------------------ alta y lista

  crear(projectId, datos, { creadaPor = 'usuario' } = {}) {
    const p = this.store.getProject(projectId);
    if (!p) throw new Error('proyecto no encontrado');
    const agente = this.store.getAgent(datos.agentId);
    if (!agente || agente.project_id !== projectId || agente.archived) throw new Error('elige un especialista de este proyecto');
    const prompt = String(datos.prompt || '').trim();
    if (!prompt) throw new Error('escribe qué tiene que hacer');
    if (prompt.length > 8000) throw new Error('el encargo es demasiado largo (máx. 8000 caracteres)');
    const cuando = String(datos.cuando || '');
    if (!CUANDO.includes(cuando)) throw new Error('elige cuándo: cada día, cada N horas, días de la semana o un evento');
    let hora = null; let cada = null; let dias = null; let evento = null; let tope = null; let ejecutarEn = null;
    if (cuando === 'una_vez') {
      const min = Number(datos.enMinutos);
      if (!Number.isInteger(min) || min < 1 || min > UNA_VEZ_MAX_MIN) throw new Error(`dentro de cuántos minutos: un entero entre 1 y ${UNA_VEZ_MAX_MIN} (7 días)`);
      const pend = this.db.prepare("SELECT COUNT(*) n FROM programadas WHERE project_id=? AND cuando='una_vez' AND activa=1").get(projectId).n;
      if (pend >= UNA_VEZ_PENDIENTES) throw new Error(`ya hay ${pend} tareas de una sola vez pendientes en este proyecto (máximo ${UNA_VEZ_PENDIENTES}): cancela alguna`);
      ejecutarEn = this.iso(this.ahora() + min * 60000);
    }
    if (cuando === 'diaria' || cuando === 'semanal') {
      if (minutosDe(datos.hora) === null) throw new Error('la hora debe ser HH:MM (por ejemplo 03:00)');
      const [h, m] = String(datos.hora).trim().split(':');
      hora = `${h.padStart(2, '0')}:${m}`;
    }
    if (cuando === 'semanal') {
      const ds = [...new Set((Array.isArray(datos.dias) ? datos.dias : String(datos.dias || '').split(','))
        .map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort();
      if (!ds.length) throw new Error('marca al menos un día de la semana');
      dias = ds.join(',');
    }
    if (cuando === 'cada') {
      cada = Number(datos.cadaHoras);
      if (!Number.isInteger(cada) || cada < 1 || cada > 168) throw new Error('cada cuántas horas: un entero entre 1 y 168');
    }
    if (cuando === 'evento') {
      evento = String(datos.evento || '');
      if (!EVENTOS[evento]) throw new Error('elige el evento que la dispara');
      tope = datos.topeHora === undefined || datos.topeHora === '' ? TOPE_HORA_DEF : Number(datos.topeHora);
      if (!Number.isInteger(tope) || tope < 1 || tope > 20) throw new Error('el tope por hora debe ser un entero entre 1 y 20');
    }
    const info = this.db.prepare(`INSERT INTO programadas (project_id,agent_id,prompt,cuando,hora,cada_horas,dias,evento,tope_hora,activa,created_at,base_at,ejecutar_en,creada_por)
                                  VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?)`)
      .run(projectId, agente.id, prompt, cuando, hora, cada, dias, evento, tope, this.iso(), this.iso(), ejecutarEn, String(creadaPor));
    const id = Number(info.lastInsertRowid);
    this.store.event('programada.creada', agente.id, { programada: id, cuando, ejecutar_en: ejecutarEn, creada_por: String(creadaPor) });
    return this.get(id);
  }

  get(id) {
    const p = this.db.prepare(`SELECT p.*, a.name AS agent_name FROM programadas p LEFT JOIN agents a ON a.id=p.agent_id WHERE p.id=?`).get(Number(id));
    if (p) p.descripcion = describir(p);
    return p || null;
  }

  lista(projectId) {
    const ps = this.db.prepare(`SELECT p.*, a.name AS agent_name FROM programadas p LEFT JOIN agents a ON a.id=p.agent_id
                                 WHERE p.project_id=? ORDER BY p.id`).all(projectId);
    const ult = this.db.prepare('SELECT * FROM programadas_ejecuciones WHERE programada_id=? ORDER BY id DESC LIMIT 5');
    return ps.map((p) => ({ ...p, descripcion: describir(p), proxima: this.proxima(p), ejecuciones: ult.all(p.id) }));
  }

  /** Próxima vez que toca, en ISO (null para eventos o pausadas). */
  proxima(p, ms = this.ahora()) {
    if (!p.activa || p.cuando === 'evento') return null;
    if (p.cuando === 'una_vez') return p.ejecutar_en || null;
    if (p.cuando === 'cada') return this.iso(Math.max(ms, new Date(p.base_at || p.created_at).getTime() + p.cada_horas * 3600000));
    const h = minutosDe(p.hora);
    const l = horaLocal(ms, this.zona);
    const dias = p.cuando === 'semanal' ? String(p.dias).split(',').map(Number) : [1, 2, 3, 4, 5, 6, 7];
    const hoyInicio = ms - (l.min * 60 + l.seg) * 1000 - (ms % 1000);
    const hecha = this.db.prepare('SELECT 1 FROM programadas_ejecuciones WHERE programada_id=? AND clave=?');
    for (let k = 0; k < 8; k += 1) {
      const dia = ((l.dia - 1 + k) % 7) + 1;
      const cuando = hoyInicio + k * 86400000 + h * 60000;
      if (!dias.includes(dia)) continue;
      if (k === 0 && (l.min >= h + VENTANA_MIN || hecha.get(p.id, `d${l.fecha}`))) continue;
      return this.iso(Math.max(cuando, ms));
    }
    return null;
  }

  pausar(id, activa) {
    const p = this.get(id);
    if (!p) throw new Error('esa programada no existe');
    if (activa && p.cuando === 'una_vez' && (!p.ejecutar_en || new Date(p.ejecutar_en).getTime() <= this.ahora())) {
      throw new Error('esa tarea de una sola vez ya pasó de hora: crea otra nueva');
    }
    // Al reanudar una «cada N horas», cuenta desde ahora: no recupera las que pasaron en pausa.
    this.db.prepare('UPDATE programadas SET activa=?, base_at=CASE WHEN ?=1 AND cuando=\'cada\' THEN ? ELSE base_at END WHERE id=?')
      .run(activa ? 1 : 0, activa ? 1 : 0, this.iso(), p.id);
    return this.get(id);
  }

  borrar(id) {
    const p = this.get(id);
    if (!p) throw new Error('esa programada no existe');
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM programadas_ejecuciones WHERE programada_id=?').run(p.id);
      this.db.prepare('DELETE FROM programadas WHERE id=?').run(p.id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.store.event('programada.borrada', p.agent_id, { programada: p.id });
    return { ok: true };
  }

  // ---------------------------------------------------------------- el reloj

  /** Lo que toca en este minuto. Devuelve las ejecuciones lanzadas o saltadas. */
  tick() {
    const ms = this.ahora();
    const l = horaLocal(ms, this.zona);
    const hechas = [];
    const activas = this.db.prepare("SELECT * FROM programadas WHERE activa=1 AND cuando<>'evento'").all();
    for (const p of activas) {
      let clave = null;
      if (p.cuando === 'una_vez') {
        const toca = new Date(p.ejecutar_en || 0).getTime();
        if (!toca || ms < toca) continue;
        // Se apaga antes de lanzar: pase lo que pase, solo sale una vez.
        this.db.prepare('UPDATE programadas SET activa=0 WHERE id=?').run(p.id);
        const r = this.lanzar(p, `u${p.ejecutar_en}`, { por: 'una sola vez, a la hora pedida', tarde: ms - toca > VENTANA_MIN * 60000 });
        if (r) hechas.push(r);
        continue;
      }
      if (p.cuando === 'cada') {
        const toca = new Date(p.base_at || p.created_at).getTime() + p.cada_horas * 3600000;
        if (ms < toca) continue;
        clave = `c${this.iso(toca).slice(0, 16)}`;
        // La siguiente cuenta desde ahora, no desde la que tocaba: tras un
        // apagón largo no sale una ráfaga de ejecuciones atrasadas.
        this.db.prepare('UPDATE programadas SET base_at=? WHERE id=?').run(this.iso(ms), p.id);
      } else {
        const h = minutosDe(p.hora);
        if (h === null || l.min < h || l.min >= h + VENTANA_MIN) continue;
        if (p.cuando === 'semanal' && !String(p.dias).split(',').map(Number).includes(l.dia)) continue;
        // Creada después de la hora de hoy: empieza mañana.
        const hoyALaHora = ms - ((l.min - h) * 60 + l.seg) * 1000 - (ms % 1000);
        if (new Date(p.created_at).getTime() > hoyALaHora) continue;
        clave = `d${l.fecha}`;
      }
      const r = this.lanzar(p, clave, { por: describir(p) });
      if (r) hechas.push(r);
    }
    return hechas;
  }

  /** «Ejecutar ahora». */
  ejecutarAhora(id) {
    const p = this.get(id);
    if (!p) throw new Error('esa programada no existe');
    // Una «una sola vez» pendiente que se lanza a mano ya no vuelve a salir sola.
    if (p.cuando === 'una_vez' && p.activa) this.db.prepare('UPDATE programadas SET activa=0 WHERE id=?').run(p.id);
    return this.lanzar(p, `m${this.ahora()}`, { por: 'a mano («Ejecutar ahora»)', manual: true });
  }

  /**
   * Un evento del sistema. `projectId` es el proyecto donde pasó; `detalle`
   * se añade al encargo para que el especialista sepa qué lo disparó.
   */
  alEvento(evento, projectId, detalle) {
    if (!EVENTOS[evento] || !projectId) return [];
    const ps = this.db.prepare("SELECT * FROM programadas WHERE activa=1 AND cuando='evento' AND evento=? AND project_id=?").all(evento, projectId);
    const ms = this.ahora();
    const hechas = [];
    for (const p of ps) {
      const hace1h = this.iso(ms - 3600000);
      const n = this.db.prepare("SELECT COUNT(*) n FROM programadas_ejecuciones WHERE programada_id=? AND turn_id IS NOT NULL AND created_at>?").get(p.id, hace1h).n;
      if (n >= (p.tope_hora || TOPE_HORA_DEF)) {
        // Sin fila nueva: una cadena de eventos no debe llenar el historial.
        this.db.prepare("UPDATE programadas SET ultimo_estado='tope', ultimo_motivo=?, ultima_at=? WHERE id=?")
          .run(`No se lanzó: ya van ${n} en la última hora (tope ${p.tope_hora}).`, this.iso(ms), p.id);
        this.store.event('programada.tope', p.agent_id, { programada: p.id, evento, n });
        continue;
      }
      const r = this.lanzar(p, `e${ms}-${Math.random().toString(36).slice(2, 8)}`, { por: EVENTOS[evento], detalle });
      if (r) hechas.push(r);
    }
    return hechas;
  }

  /** Registra la ejecución (la clave impide la doble) y, si hay cupo, encola el turno. */
  lanzar(p, clave, { por, detalle = null, manual = false, tarde = false }) {
    const ms = this.ahora();
    try {
      this.db.prepare(`INSERT INTO programadas_ejecuciones (programada_id,clave,estado,created_at) VALUES (?,?,'en_cola',?)`).run(p.id, clave, this.iso(ms));
    } catch (e) {
      if (/UNIQUE/i.test(e.message)) return null;     // ya se lanzó en este hueco (p. ej. tras reiniciar)
      throw e;
    }
    const ej = this.db.prepare('SELECT * FROM programadas_ejecuciones WHERE programada_id=? AND clave=?').get(p.id, clave);
    const saltar = (motivo) => {
      this.db.prepare("UPDATE programadas_ejecuciones SET estado='saltada',motivo=?,ended_at=? WHERE id=?").run(motivo, this.iso(ms), ej.id);
      this.db.prepare("UPDATE programadas SET ultimo_estado='saltada',ultimo_motivo=?,ultima_at=? WHERE id=?").run(motivo, this.iso(ms), p.id);
      this.store.event('programada.saltada', p.agent_id, { programada: p.id, motivo });
      return { ...ej, estado: 'saltada', motivo };
    };
    if (tarde) return saltar('el servidor estaba parado y pasó más de una hora de su hora: no se lanzó');
    const agente = this.store.getAgent(p.agent_id);
    const proyecto = this.store.getProject(p.project_id);
    if (!agente || agente.archived || !proyecto) return saltar('el especialista ya no existe o está archivado');
    // Una que tarda más que su intervalo no se apila sobre sí misma.
    const viva = this.db.prepare(`SELECT e.id FROM programadas_ejecuciones e JOIN turns t ON t.id=e.turn_id
                                   WHERE e.programada_id=? AND e.estado='en_cola' AND t.status IN ('pending','running','esperando_cuota')`).get(p.id);
    if (viva && !manual && p.cuando !== 'evento') return saltar('la ejecución anterior todavía no ha terminado');
    const c = uso.cupo(this.store, this.cfg, proyecto, agente);
    if (!c.ok) return saltar(`sin cupo: ${c.motivo}`);

    // Por qué sale: la regla (o el evento) y, si fue a mano, eso.
    const porQue = p.cuando === 'evento' ? EVENTOS[p.evento] : manual ? `${describir(p)}; lanzada a mano` : describir(p);
    const prompt = `[TAREA PROGRAMADA · ${porQue}]\n${p.prompt}` +
      (detalle ? `\n\nQué la disparó:\n${String(detalle).slice(0, 4000)}` : '') +
      '\n\nAl terminar, resume en pocas líneas el resultado: si todo fue bien o qué falló. Ese resumen le llega al usuario como aviso.';
    this.store.addMessage(agente.id, 'system', `⏰ Tarea programada (${porQue}): ${p.prompt}`, { programada: p.id, ejecucion: ej.id });
    const turnId = this.store.enqueueTurn({ agentId: agente.id, prompt, origin: 'programada' });
    this.db.prepare('UPDATE programadas_ejecuciones SET turn_id=? WHERE id=?').run(turnId, ej.id);
    this.db.prepare("UPDATE programadas SET ultimo_estado='en_cola',ultimo_motivo=NULL,ultimo_turn_id=?,ultima_at=? WHERE id=?").run(turnId, this.iso(ms), p.id);
    this.store.event('programada.lanzada', agente.id, { programada: p.id, turn_id: turnId, por });
    return { ...ej, turn_id: turnId };
  }

  // ------------------------------------------------------------ fin de turno

  /** Desde Store.finishTurn: resultado de una programada o disparador «un turno falla». */
  alTerminarTurno(turn, status, result, error) {
    if (turn.origin === 'programada') {
      const ej = this.db.prepare('SELECT * FROM programadas_ejecuciones WHERE turn_id=?').get(turn.id);
      if (!ej) return;
      const bien = status === 'done';
      const texto = bien ? String(result || '').slice(0, 4000) : (status === 'cancelado' ? 'Detenida por el usuario.' : `Falló: ${error || status}`);
      this.db.prepare('UPDATE programadas_ejecuciones SET estado=?,resultado=?,ended_at=? WHERE id=?').run(bien ? 'hecha' : 'error', texto, this.iso(), ej.id);
      this.db.prepare('UPDATE programadas SET ultimo_estado=?,ultimo_resultado=?,ultimo_motivo=NULL,ultima_at=? WHERE id=?')
        .run(bien ? 'hecha' : 'error', texto, this.iso(), ej.programada_id);
      const p = this.get(ej.programada_id);
      const agente = this.store.getAgent(turn.agent_id);
      if (this.avisar && p && agente && status !== 'cancelado') {
        Promise.resolve().then(() => this.avisar({
          titulo: `⏰ ${agente.name}${bien ? '' : ' falló'}: ${p.prompt.slice(0, 60)}`,
          cuerpo: texto.replace(/\s+/g, ' ').slice(0, 180),
          agente: agente.id, etiqueta: `programada-${p.id}`, urgente: !bien
        })).catch((e) => this.store.event('push.error', agente.id, { error: e.message }));
      }
      return;
    }
    // Los turnos de programadas no disparan otros (arriba): sin cadenas.
    if ((status === 'error' || status === 'timeout') && turn.modo !== 'revision') {
      const agente = this.store.getAgent(turn.agent_id);
      if (agente) this.alEvento('turno_falla', agente.project_id, `Falló el turno #${turn.id} de ${agente.name}: ${String(error || status).slice(0, 1500)}`);
    }
  }
}

module.exports = { Programadas, describir, horaLocal, EVENTOS, CUANDO, UNA_VEZ_MAX_MIN, UNA_VEZ_PENDIENTES };

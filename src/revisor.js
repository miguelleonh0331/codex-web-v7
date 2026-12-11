'use strict';
/**
 * Especialista revisor (fase 4 de docs/PLAN_PRODUCTIVIDAD.md).
 *
 * Por proyecto se elige que especialista revisa y si lo hace «a mano»
 * (boton «Pedir revision») o «automatico» (tras cada turno con cambios).
 * La revision es un turno de modo 'revision': la misma jaula de solo
 * lectura que el modo plan, el proveedor en solo lectura y el puente
 * cerrado. Recibe solo las diferencias del turno y la lista de archivos
 * tocados, y responde con un JSON fijo que aqui se convierte en hallazgos
 * (gravedad, archivo, linea, explicacion). Lo que no sea ese JSON se guarda
 * tal cual y se muestra como texto: nunca rompe nada.
 *
 * Sin bucles: la correccion que sale de unos hallazgos no se vuelve a
 * revisar sola. Una ronda automatica por turno; lo demas lo decide el usuario.
 */
const gitProyecto = require('./git');
const uso = require('./uso');

const TOPE_DIFF = 60000;
const MODOS = ['mano', 'auto'];
const GRAVEDADES = ['alta', 'media', 'baja'];
const ahora = () => new Date().toISOString();

const INSTRUCCIONES = `Eres el REVISOR de código de este proyecto. Revisa SOLO los cambios de un turno de otro especialista.
Es una revisión de SOLO LECTURA: no puedes cambiar archivos, crear tareas ni escribir a nadie. Puedes leer los archivos del proyecto para entender el contexto.
Busca problemas reales: errores de lógica, cosas que se rompen o no funcionan, casos que fallan, seguridad, datos que se pierden. No comentes estilo ni gustos.

FORMATO DE RESPUESTA DEL REVISOR: responde SOLO con un objeto JSON, sin texto antes ni después:
{"resumen": "una frase con tu valoración", "hallazgos": [{"gravedad": "alta|media|baja", "archivo": "ruta/relativa/del/archivo", "linea": 12, "explicacion": "qué está mal y cómo arreglarlo"}]}
- "linea" es el número de línea del archivo DESPUÉS del cambio (0 si es del archivo entero).
- "alta": rompe algo o es peligroso; "media": fallará en algún caso; "baja": mejora menor pero real.
- Si no encuentras nada, devuelve "hallazgos": [].`;

/** Lee la respuesta del revisor. Devuelve { resumen, hallazgos } o null si no es el JSON pedido. */
function parsear(texto) {
  const s = String(texto || '');
  const candidatos = [];
  for (const m of s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidatos.push(m[1]);
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i >= 0 && j > i) candidatos.push(s.slice(i, j + 1));
  for (const c of candidatos) {
    let o;
    try { o = JSON.parse(c); } catch { continue; }
    if (!o || typeof o !== 'object' || !Array.isArray(o.hallazgos)) continue;
    const hallazgos = o.hallazgos.filter((h) => h && typeof h === 'object').map((h) => {
      const g = String(h.gravedad || h.severity || '').toLowerCase();
      const gravedad = /alta|high|crit|grave|seria/.test(g) ? 'alta' : /baja|low|menor|minor/.test(g) ? 'baja' : 'media';
      const linea = Number.parseInt(h.linea ?? h.line, 10);
      return {
        gravedad,
        ruta: String(h.archivo || h.ruta || h.file || '').trim().replace(/^\.\//, '').slice(0, 500) || null,
        linea: Number.isFinite(linea) && linea >= 0 ? linea : null,
        texto: String(h.explicacion || h.texto || h.mensaje || h.message || '').trim().slice(0, 2000)
      };
    }).filter((h) => h.texto).slice(0, 50);
    return { resumen: String(o.resumen || o.summary || '').trim().slice(0, 1000), hallazgos };
  }
  return null;
}

class Revisor {
  constructor(store, cfg) {
    this.store = store;
    this.cfg = cfg;
    store.revisor = this;
  }

  get db() { return this.store.db; }

  tx(fn) {
    this.db.exec('BEGIN');
    try { fn(); this.db.exec('COMMIT'); } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  config(projectId) {
    const p = this.store.getProject(projectId);
    if (!p) return null;
    const r = p.revisor_id ? this.store.getAgent(p.revisor_id) : null;
    const valido = r && !r.archived && r.project_id === p.id;
    return { revisorId: valido ? r.id : null, revisor: valido ? { id: r.id, name: r.name } : null, modo: MODOS.includes(p.revisor_modo) ? p.revisor_modo : 'mano' };
  }

  configurar(projectId, { revisorId, modo }) {
    const p = this.store.getProject(projectId);
    if (!p) throw new Error('no existe ese proyecto');
    const campos = {};
    if (revisorId !== undefined) {
      if (revisorId) {
        const a = this.store.getAgent(revisorId);
        if (!a || a.archived || a.project_id !== p.id) throw new Error('ese especialista no es de este proyecto');
      }
      campos.revisor_id = revisorId || null;
    }
    if (modo !== undefined) {
      if (!MODOS.includes(modo)) throw new Error('modo: «mano» o «auto»');
      campos.revisor_modo = modo;
    }
    this.store.updateProject(p.id, campos);
    return this.config(p.id);
  }

  /** ¿Queda cupo para un turno del revisor? Los mismos topes que la cola y la ventana de uso de su proveedor. */
  cupo(proyecto, revisor) {
    const zona = this.cfg.zonaHoraria;
    const topeDia = Number(this.cfg.topeGastoDiario) || 0;
    if (topeDia > 0 && this.store.gastoDelDia(zona).total >= topeDia) return { ok: false, motivo: `se alcanzó el tope de gasto diario (${topeDia} $)` };
    const topeProyecto = Number(proyecto.tope_gasto) || 0;
    if (topeProyecto > 0 && this.store.gastoDelDia(zona, undefined, proyecto.id).total >= topeProyecto) {
      return { ok: false, motivo: `el proyecto alcanzó su tope de gasto de hoy (${topeProyecto} $)` };
    }
    try {
      const u = uso.delProyecto(this.store, proyecto, revisor.id);
      const prov = u.proveedores.find((x) => x.especialistas.includes(revisor.name)) || u.proveedores[0];
      const lleno = ((prov && prov.limites) || []).find((l) => (l.faltan_seg === null || l.faltan_seg > 0)
        && (l.estado === 'rejected' || (l.usado_pct !== null && l.usado_pct >= 100)));
      if (lleno) {
        const quien = prov.proveedor === 'codex' ? 'Codex' : 'Claude';
        const cuando = lleno.faltan_seg ? `; se reinicia en ${lleno.faltan_seg >= 3600 ? `${Math.round(lleno.faltan_seg / 3600)} h` : `${Math.ceil(lleno.faltan_seg / 60)} min`}` : '';
        return { ok: false, motivo: `${quien} sin cupo: la ventana de ${lleno.etiqueta} está al ${lleno.usado_pct ?? 100} %${cuando}` };
      }
    } catch { /* sin datos de uso: no se bloquea por eso */ }
    return { ok: true };
  }

  registrar(projectId, puntoId, revisorId, { automatica, estado, motivo = null, turnId = null }) {
    const info = this.db.prepare(`INSERT INTO revisiones (project_id,punto_id,revisor_id,turn_id,automatica,estado,motivo,created_at,ended_at)
                                  VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(projectId, puntoId, revisorId, turnId, automatica ? 1 : 0, estado, motivo, ahora(), estado === 'en_cola' ? null : ahora());
    return Number(info.lastInsertRowid);
  }

  /**
   * Encola la revision del punto. Devuelve { revision, estado, motivo }.
   * Lanza si la peticion no tiene sentido (sin revisor, punto ajeno…).
   */
  async pedir(projectId, puntoId, { automatica = false } = {}) {
    const proyecto = this.store.getProject(projectId);
    const punto = this.store.getPunto(puntoId);
    if (!proyecto || !punto || punto.project_id !== proyecto.id) throw new Error('ese punto no es de este proyecto');
    if (punto.tipo !== 'turno' || !punto.despues) throw new Error('solo se revisan los turnos con cambios');
    const cfg = this.config(proyecto.id);
    if (!cfg.revisor) throw new Error('elige primero quién revisa (arriba de «Versiones»)');
    const revisor = this.store.getAgent(cfg.revisorId);
    const enCola = this.db.prepare("SELECT id FROM revisiones WHERE punto_id=? AND estado='en_cola' ORDER BY id DESC LIMIT 1").get(punto.id);
    if (enCola) return { revision: enCola.id, estado: 'en_cola' };
    if (revisor.id === punto.agent_id) {
      const motivo = `${revisor.name} hizo este turno: un especialista no se revisa a sí mismo. Elige otro revisor.`;
      return { revision: this.registrar(proyecto.id, punto.id, revisor.id, { automatica, estado: 'omitida', motivo }), estado: 'omitida', motivo };
    }
    const cupo = this.cupo(proyecto, revisor);
    if (!cupo.ok) {
      const motivo = `No se revisó: ${cupo.motivo}.`;
      const id = this.registrar(proyecto.id, punto.id, revisor.id, { automatica, estado: 'sin_cupo', motivo });
      this.store.event('revisor.sin_cupo', revisor.id, { punto: punto.id, motivo: cupo.motivo });
      return { revision: id, estado: 'sin_cupo', motivo };
    }
    const raiz = proyecto.ruta_principal;
    const diff = await gitProyecto.diffUnificado(raiz, punto.antes, punto.despues, { tope: TOPE_DIFF });
    const autor = punto.agent_id ? this.store.getAgent(punto.agent_id) : null;
    const LETRA = { A: 'nuevo', M: 'cambiado', T: 'cambiado', D: 'borrado' };
    const prompt = `${INSTRUCCIONES}

Turno a revisar: #${punto.turn_id || '?'} de ${autor ? autor.name : 'un especialista'} (punto #${punto.id}), en la carpeta ${raiz}.
Archivos tocados (${punto.n}):
${punto.archivos.map((a) => `- ${a.ruta} (${LETRA[a.estado] || 'cambiado'})`).join('\n')}${punto.n > punto.archivos.length ? `\n- … y ${punto.n - punto.archivos.length} más` : ''}

Diferencias (git diff, antes → después):
\`\`\`diff
${diff.texto}
\`\`\`${diff.recortado ? '\nLas diferencias están recortadas: lee los archivos tocados para ver el resto.' : ''}

Responde ahora con el JSON.`;
    const turnId = this.store.enqueueTurn({ agentId: revisor.id, prompt, origin: 'revision', modo: 'revision' });
    const id = this.registrar(proyecto.id, punto.id, revisor.id, { automatica, estado: 'en_cola', turnId });
    this.store.addMessage(revisor.id, 'system', `🔍 Revisión ${automatica ? 'automática ' : ''}del turno #${punto.turn_id || punto.id} de ${autor ? autor.name : 'otro especialista'} (${punto.n} ${punto.n === 1 ? 'archivo' : 'archivos'}). Solo lectura.`, { turn_id: turnId, revision_id: id });
    this.store.event('revisor.pedida', revisor.id, { punto: punto.id, revision: id, turn_id: turnId, automatica });
    return { revision: id, estado: 'en_cola' };
  }

  /** Tras un turno con cambios: revision automatica si el proyecto la tiene puesta. */
  async alCrearPunto(puntoId, turn) {
    const punto = this.store.getPunto(puntoId);
    if (!punto || punto.tipo !== 'turno' || !turn || turn.modo) return null;
    const cfg = this.config(punto.project_id);
    if (!cfg || cfg.modo !== 'auto' || !cfg.revisor) return null;
    // Una ronda: la correccion de unos hallazgos no se revisa sola otra vez.
    if (turn.task_id && this.db.prepare('SELECT 1 FROM hallazgos WHERE task_id=? LIMIT 1').get(turn.task_id)) {
      this.store.event('revisor.omitida', cfg.revisorId, { punto: punto.id, motivo: 'corrección de una revisión' });
      return null;
    }
    return this.pedir(punto.project_id, punto.id, { automatica: true });
  }

  alTerminar(turn, status, result, error) {
    const rev = this.db.prepare('SELECT * FROM revisiones WHERE turn_id=?').get(turn.id);
    if (!rev) return;
    if (status !== 'done') {
      const motivo = status === 'cancelado' ? 'Revisión detenida por el usuario.' : `La revisión falló: ${error || 'sin detalle'}`;
      this.db.prepare("UPDATE revisiones SET estado='error',motivo=?,ended_at=? WHERE id=?").run(motivo, ahora(), rev.id);
      this.store.event('revisor.error', rev.revisor_id, { revision: rev.id, error: error || status });
      return;
    }
    const r = parsear(result);
    if (!r) {
      this.db.prepare("UPDATE revisiones SET estado='mal_formada',texto=?,motivo=?,ended_at=? WHERE id=?")
        .run(String(result || '').slice(0, 20000), 'El revisor no respondió con el formato pedido: se muestra su texto tal cual.', ahora(), rev.id);
      this.store.event('revisor.mal_formada', rev.revisor_id, { revision: rev.id });
      return;
    }
    const ins = this.db.prepare('INSERT INTO hallazgos (revision_id,punto_id,gravedad,ruta,linea,texto,created_at) VALUES (?,?,?,?,?,?,?)');
    this.tx(() => {
      for (const h of r.hallazgos) ins.run(rev.id, rev.punto_id, h.gravedad, h.ruta, h.linea, h.texto, ahora());
      this.db.prepare("UPDATE revisiones SET estado='hecha',resumen=?,ended_at=? WHERE id=?").run(r.resumen || null, ahora(), rev.id);
    });
    const punto = this.store.getPunto(rev.punto_id);
    const revisor = this.store.getAgent(rev.revisor_id);
    const jefe = this.store.getArquitecto(rev.project_id);
    const altas = r.hallazgos.filter((h) => h.gravedad === 'alta').length;
    if (jefe && punto) {
      const n = r.hallazgos.length;
      this.store.addMessage(jefe.id, 'system', n
        ? `🔍 ${revisor ? revisor.name : 'El revisor'} revisó el turno #${punto.turn_id || punto.id}: ${n} ${n === 1 ? 'hallazgo' : 'hallazgos'}${altas ? ` (${altas} ${altas === 1 ? 'grave' : 'graves'})` : ''}. Ábrelo con «Revisar cambios».`
        : `🔍 ${revisor ? revisor.name : 'El revisor'} revisó el turno #${punto.turn_id || punto.id} y no encontró problemas.`, { punto_id: punto.id, revision_id: rev.id });
    }
    this.store.event('revisor.hecha', rev.revisor_id, { revision: rev.id, punto: rev.punto_id, hallazgos: r.hallazgos.length, altas });
  }

  /** La ultima revision del punto y todos sus hallazgos. */
  estadoDe(puntoId) {
    const revision = this.db.prepare('SELECT r.*, a.name AS revisor_name FROM revisiones r LEFT JOIN agents a ON a.id = r.revisor_id WHERE r.punto_id=? ORDER BY r.id DESC LIMIT 1').get(Number(puntoId)) || null;
    const hallazgos = this.db.prepare('SELECT * FROM hallazgos WHERE punto_id=? ORDER BY id').all(Number(puntoId));
    return { revision, hallazgos };
  }

  /** Por punto del proyecto: estado de su ultima revision y hallazgos pendientes. */
  resumen(projectId) {
    const out = new Map();
    for (const r of this.db.prepare(`SELECT punto_id, estado FROM revisiones WHERE id IN
        (SELECT MAX(id) FROM revisiones WHERE project_id=? GROUP BY punto_id)`).all(projectId)) {
      out.set(r.punto_id, { estado: r.estado, pendientes: 0, altas: 0 });
    }
    for (const h of this.db.prepare(`SELECT h.punto_id, h.gravedad FROM hallazgos h JOIN revisiones r ON r.id = h.revision_id
        WHERE r.project_id=? AND h.estado='pendiente'`).all(projectId)) {
      const x = out.get(h.punto_id) || { estado: 'hecha', pendientes: 0, altas: 0 };
      x.pendientes += 1;
      if (h.gravedad === 'alta') x.altas += 1;
      out.set(h.punto_id, x);
    }
    return out;
  }

  hallazgosDe(projectId, ids) {
    const lista = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Boolean).slice(0, 100);
    if (!lista.length) return [];
    return this.db.prepare(`SELECT h.* FROM hallazgos h JOIN revisiones r ON r.id = h.revision_id
        WHERE r.project_id=? AND h.id IN (${lista.map(() => '?').join(',')})`).all(projectId, ...lista);
  }

  /** «Enviar al autor»: una tarea para quien hizo el turno con los hallazgos elegidos. */
  enviar(projectId, ids) {
    const hs = this.hallazgosDe(projectId, ids).filter((h) => h.estado === 'pendiente');
    if (!hs.length) throw new Error('no hay hallazgos pendientes que enviar');
    if (new Set(hs.map((h) => h.punto_id)).size > 1) throw new Error('envía los hallazgos de un turno cada vez');
    const punto = this.store.getPunto(hs[0].punto_id);
    const jefe = this.store.getArquitecto(projectId);
    if (!punto || !jefe) throw new Error('el turno o el Jefe Maestro ya no existen');
    const rev = this.db.prepare('SELECT * FROM revisiones WHERE id=?').get(hs[0].revision_id);
    const revisor = rev && rev.revisor_id ? this.store.getAgent(rev.revisor_id) : null;
    const autorFila = punto.agent_id ? this.store.getAgent(punto.agent_id) : null;
    const autor = autorFila && !autorFila.archived ? autorFila : jefe;
    const turno = punto.turn_id ? `turno #${punto.turn_id} (punto #${punto.id})` : `turno del punto #${punto.id}`;
    const texto = `${revisor ? revisor.name : 'El revisor'} revisó tu ${turno} y encontró esto:\n`
      + hs.map((h) => `- [${h.gravedad.toUpperCase()}] ${h.ruta || '(sin archivo)'}${h.linea ? `:${h.linea}` : ''} — ${h.texto}`).join('\n')
      + '\n\nCorrige cada punto. Si alguno no es un problema real, explícalo en tu resultado en vez de cambiar el código.';
    const tarea = this.store.workflow.create(jefe, { owner: autor.id, title: `Revisión de ${revisor ? revisor.name : 'el revisor'}: ${hs.length} ${hs.length === 1 ? 'hallazgo' : 'hallazgos'} en el turno #${punto.turn_id || punto.id}`,
      instructions: texto, acceptance: 'Cada hallazgo corregido (o explicado por qué no) y el resultado comprobado.' });
    const upd = this.db.prepare("UPDATE hallazgos SET estado='enviado',task_id=? WHERE id=?");
    this.tx(() => { for (const h of hs) upd.run(tarea.id, h.id); });
    this.store.addMessage(jefe.id, 'system', `📝 Enviaste ${hs.length} ${hs.length === 1 ? 'hallazgo' : 'hallazgos'} del revisor a ${autor.name} sobre su turno #${punto.turn_id || punto.id}.`, { task_id: tarea.id });
    this.store.event('revisor.enviados', autor.id, { punto: punto.id, n: hs.length, task_id: tarea.id });
    return { task_id: tarea.id, autor: autor.name, n: hs.length };
  }

  ignorar(projectId, ids) {
    const hs = this.hallazgosDe(projectId, ids).filter((h) => h.estado === 'pendiente');
    const upd = this.db.prepare("UPDATE hallazgos SET estado='ignorado' WHERE id=?");
    this.tx(() => { for (const h of hs) upd.run(h.id); });
    return { n: hs.length };
  }
}

module.exports = { Revisor, parsear, INSTRUCCIONES, GRAVEDADES };

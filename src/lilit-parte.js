'use strict';
/**
 * Parte de LILIT por proyecto: solo lo nuevo, y una checklist.
 *
 * El boton Estado contaba lo mismo cada vez (quien trabaja, los mismos
 * avisos) y de todos los proyectos mezclados. Ahora:
 *
 *   - Habla del proyecto abierto. De los demas solo dice cuantas novedades
 *     tienen, y solo si han crecido desde la ultima vez que lo dijo.
 *   - Recuerda en la base (no en el navegador) que te conto por ultima vez
 *     de cada proyecto: estado de cada tarea, avisos dichos y quien
 *     trabajaba. Sirve igual en el movil y en el ordenador, y tras recargar.
 *   - Lo que no cambio no se repite. Sin nada nuevo, lo dice en una frase.
 *
 * La checklist sale de las tareas que crea Jefe Maestro (work_tasks):
 * pendiente de ti, en curso y hecho. No hay lista aparte que mantener.
 */
const lilit = require('./lilit');

const SCHEMA = `CREATE TABLE IF NOT EXISTS lilit_visto (
  project_id TEXT PRIMARY KEY, marca TEXT NOT NULL, visto_en TEXT NOT NULL
)`;

const EN_CURSO = new Set(['pending', 'queued', 'blocked', 'running', 'validating', 'review', 'interrupted', 'error']);
const ETIQUETA = {
  pending: 'Esperando a otra tarea', queued: 'En cola', blocked: 'Bloqueada', running: 'Trabajando',
  review: 'Jefe Maestro coordina', validating: 'Validando', attention: 'Necesita tu prueba', done: 'Hecha',
  error: 'Falló un intento', interrupted: 'Recuperando', cancelled: 'Cancelada'
};
const HECHAS_MAX = 15;
// La primera vez que se pide el parte de un proyecto no hay nada guardado:
// se cuenta lo que cambio en el ultimo dia, no todo el historial.
const SIN_MARCA_MS = 24 * 60 * 60 * 1000;

/**
 * Que tipo de noticia es pasar de un estado a otro. Los pasos internos
 * (validando, coordinando, en cola) no se cuentan: son ruido.
 */
function tipoCambio(antes, ahora) {
  if (antes === ahora) return null;
  if (ahora === 'done') return 'terminada';
  if (ahora === 'attention') return 'tuya';
  if (ahora === 'error') return 'fallo';
  if (ahora === 'cancelled') return antes ? 'cancelada' : null;
  if (ahora === 'running') return 'empezo';
  if (!antes) return 'nueva';
  return null;
}

const FRASES = {
  tuya: (n) => (n === 1 ? 'Necesita tu prueba' : `Necesitan tu prueba ${n} tareas`),
  fallo: (n) => (n === 1 ? 'Falló un intento en' : `Fallaron ${n} tareas`),
  terminada: (n) => (n === 1 ? 'Terminó' : `Terminaron ${n} tareas`),
  empezo: (n) => (n === 1 ? 'Empezó' : `Empezaron ${n} tareas`),
  nueva: (n) => (n === 1 ? 'Tarea nueva' : `${n} tareas nuevas`),
  cancelada: (n) => (n === 1 ? 'Se canceló' : `Se cancelaron ${n} tareas`)
};
const ORDEN = ['tuya', 'fallo', 'terminada', 'empezo', 'nueva', 'cancelada'];

function lista(nombres) {
  const ns = nombres.slice(0, 3);
  const resto = nombres.length - ns.length;
  if (resto > 0) return `${ns.join(', ')} y ${resto} más`;
  return ns.length === 1 ? ns[0] : `${ns.slice(0, -1).join(', ')} y ${ns[ns.length - 1]}`;
}

/** Las noticias de tareas agrupadas en frases cortas, para decirlas de oido. */
function frasesDeCambios(cambios) {
  const out = [];
  for (const tipo of ORDEN) {
    const grupo = cambios.filter((c) => c.tipo === tipo);
    if (grupo.length) out.push(`${FRASES[tipo](grupo.length)}: ${lista(grupo.map((c) => c.titulo))}.`);
  }
  return out;
}

class ParteLilit {
  constructor({ store, cfg = {}, resumenes = null }) {
    this.store = store;
    this.db = store.db;
    this.cfg = cfg;
    this.resumenes = resumenes;
    this.db.exec(SCHEMA);
  }

  _sql(q, ...p) { try { return this.db.prepare(q).all(...p); } catch { return []; } }

  _tareas(projectId) {
    return this._sql(`SELECT id, parent_id, owner_id, title, status, updated_at FROM work_tasks
      WHERE project_id = ? ORDER BY updated_at DESC`, projectId);
  }

  _marca(projectId) {
    const r = this._sql('SELECT marca, visto_en FROM lilit_visto WHERE project_id = ?', projectId)[0];
    if (!r) return null;
    try { return { marca: JSON.parse(r.marca), vistoEn: r.visto_en }; } catch { return null; }
  }

  /** Tareas que cambiaron de forma que merece contarse, frente a lo ya contado. */
  _cambios(tareas, previa, nombres) {
    const antes = previa ? (previa.marca.tareas || {}) : {};
    const limite = Date.now() - SIN_MARCA_MS;
    const out = [];
    for (const t of tareas) {
      // Sin nada guardado, lo anterior a un dia se da por sabido.
      if (!previa && Date.parse(t.updated_at) < limite) continue;
      const tipo = tipoCambio(antes[t.id], t.status);
      if (tipo) out.push({ id: t.id, titulo: t.title, tipo, quien: nombres.get(t.owner_id) || null });
    }
    return out;
  }

  _checklist(tareas, nombres, cambiadas, hallazgos, projectId) {
    const item = (t) => ({
      id: t.id, titulo: t.title, estado: t.status, etiqueta: ETIQUETA[t.status] || t.status,
      quien: nombres.get(t.owner_id) || null, actualizada: t.updated_at,
      subtarea: !!t.parent_id, nuevo: cambiadas.has(t.id)
    });
    // Para responder desde la propia checklist: el aviso abierto de cada
    // tarea que espera tu prueba, con las opciones que dio Jefe Maestro.
    const avisos = new Map();
    for (const n of this._sql(`SELECT id, task_id, body, opciones FROM work_notices
      WHERE project_id = ? AND kind = 'attention' AND resolved_at IS NULL`, projectId)) {
      let opciones = [];
      try { opciones = JSON.parse(n.opciones || '[]'); } catch { opciones = []; }
      avisos.set(n.task_id, { id: n.id, cuerpo: String(n.body || '').slice(0, 600),
        opciones: Array.isArray(opciones) ? opciones.map(String).slice(0, 6) : [] });
    }
    const tuyo = tareas.filter((t) => t.status === 'attention').map((t) => ({ ...item(t), aviso: avisos.get(t.id) || null }));
    // Un especialista que pregunta o pide permiso tambien espera algo de ti.
    for (const h of hallazgos) {
      if (h.tipo !== 'aprobacion' && h.tipo !== 'duda') continue;
      const ultimo = this._sql(`SELECT body FROM messages WHERE agent_id = ? AND role = 'assistant'
        ORDER BY id DESC LIMIT 1`, h.agente)[0];
      tuyo.push({ id: h.clave, titulo: `${h.quien} espera tu respuesta`, estado: h.tipo,
        etiqueta: h.tipo === 'aprobacion' ? 'Pide tu aprobación' : 'Te pregunta algo',
        quien: h.quien, agente: h.agente, actualizada: null, subtarea: false, nuevo: !!h.nuevo,
        pregunta: ultimo ? String(ultimo.body).slice(-600) : null });
    }
    return {
      tuyo,
      enCurso: tareas.filter((t) => EN_CURSO.has(t.status)).map(item),
      hecho: tareas.filter((t) => t.status === 'done').slice(0, HECHAS_MAX).map(item),
      hechasTotal: tareas.filter((t) => t.status === 'done').length
    };
  }

  /** Cuantas novedades tiene un proyecto sin abrir, frente a su propia marca. */
  _cuentaNovedades(projectId, oidos) {
    const nombres = new Map();
    const cambios = this._cambios(this._tareas(projectId), this._marca(projectId), nombres);
    return cambios.length + (oidos[projectId] || 0);
  }

  /**
   * El parte de un proyecto. No marca nada como visto: eso lo hace
   * marcarVisto cuando el usuario ya lo ha oido.
   */
  parte(projectId, extra = {}) {
    const proyecto = (this._sql('SELECT name FROM projects WHERE id = ?', projectId)[0] || {}).name || null;
    const previa = this._marca(projectId);
    const nombres = new Map(this._sql('SELECT id, name FROM agents WHERE project_id = ?', projectId).map((a) => [a.id, a.name]));
    const tareas = this._tareas(projectId);
    const cambios = this._cambios(tareas, previa, nombres);

    const dichas = new Set(previa ? previa.marca.claves || [] : []);
    const hallazgos = lilit.auditar(this.store, this.cfg, extra, { projectId })
      .map((h) => ({ ...h, texto: lilit.decir(h, { sinTratamiento: true }), nuevo: !dichas.has(h.clave) }));

    const act = lilit.actividad(this.store, projectId);
    const firma = [...act.trabajando].sort().join('|');
    const actividadCambio = !previa || previa.marca.trabajando !== firma;

    const resumenes = this.resumenes ? this.resumenes.noOidos(10, projectId) : [];
    const resumenesPendientes = this.resumenes ? this.resumenes.pendientes(projectId) : 0;

    // Los otros proyectos: solo cuantas novedades, y solo si son mas que la
    // ultima vez que se dijeron desde aqui.
    const oidos = this.resumenes ? this.resumenes.noOidosPorProyecto() : {};
    const otrosAntes = previa ? previa.marca.otros || {} : {};
    const otrosAhora = {};
    const otros = [];
    for (const p of this._sql('SELECT id, name FROM projects WHERE archived = 0 AND id != ? ORDER BY created_at', projectId)) {
      const n = this._cuentaNovedades(p.id, oidos);
      otrosAhora[p.id] = n;
      if (n > 0) otros.push({ projectId: p.id, nombre: p.name, n, nuevo: n > (otrosAntes[p.id] || 0) });
    }

    const cambiadas = new Set(cambios.map((c) => c.id));
    const checklist = this._checklist(tareas, nombres, cambiadas, hallazgos, projectId);
    const hallazgosNuevos = hallazgos.filter((h) => h.nuevo);
    const hayNovedades = !!(cambios.length || hallazgosNuevos.length || resumenes.length
      || otros.some((o) => o.nuevo) || (previa && actividadCambio));

    // Lo de hoy en el proyecto: tareas terminadas y gasto. Se dice de viva
    // voz solo si cambio desde el ultimo parte.
    const hoy = this._hoy(projectId, tareas);
    const firmaHoy = `${hoy.terminadas}|${hoy.gastoUsd.toFixed(1)}`;
    hoy.cambio = !previa || previa.marca.hoy !== firmaHoy;

    return {
      projectId, proyecto, vistoEn: previa ? previa.vistoEn : null,
      novedades: frasesDeCambios(cambios), cambios,
      hallazgos, hallazgosNuevos,
      actividad: { ...act, texto: lilit.decirActividad(act) }, actividadCambio,
      resumenes, resumenesPendientes,
      otros, checklist, hayNovedades, hoy,
      // Lo que hay que guardar cuando el usuario lo haya oido.
      marca: { tareas: Object.fromEntries(tareas.map((t) => [t.id, t.status])),
        claves: hallazgos.map((h) => h.clave), trabajando: firma, otros: otrosAhora, hoy: firmaHoy }
    };
  }

  _hoy(projectId, tareas) {
    let g = { total: 0, turnos: 0, desde: new Date(Date.now() - SIN_MARCA_MS).toISOString(), dia: null };
    try { g = this.store.gastoDelDia(this.cfg.zonaHoraria, undefined, projectId); } catch { /* sin tabla de turnos */ }
    return {
      dia: g.dia,
      terminadas: tareas.filter((t) => t.status === 'done' && t.updated_at >= g.desde).length,
      gastoUsd: Math.round((g.total || 0) * 100) / 100,
      turnos: g.turnos || 0
    };
  }

  /** Guarda lo que se acaba de contar, para no repetirlo. */
  marcarVisto(projectId, marca) {
    if (!projectId || !marca || typeof marca !== 'object') throw Object.assign(new Error('Falta la marca del parte.'), { http: 400 });
    const limpia = {
      tareas: marca.tareas && typeof marca.tareas === 'object' ? marca.tareas : {},
      claves: Array.isArray(marca.claves) ? marca.claves.map(String).slice(0, 500) : [],
      trabajando: String(marca.trabajando || ''),
      otros: marca.otros && typeof marca.otros === 'object' ? marca.otros : {},
      hoy: String(marca.hoy || '')
    };
    const texto = JSON.stringify(limpia);
    if (texto.length > 2_000_000) throw Object.assign(new Error('Marca demasiado grande.'), { http: 413 });
    const ahora = new Date().toISOString();
    this.db.prepare(`INSERT INTO lilit_visto (project_id, marca, visto_en) VALUES (?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET marca = excluded.marca, visto_en = excluded.visto_en`).run(projectId, texto, ahora);
    return ahora;
  }
}

module.exports = { ParteLilit, tipoCambio, frasesDeCambios, SCHEMA };

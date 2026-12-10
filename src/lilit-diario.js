'use strict';
/**
 * Resumen del dia de LILIT, por proyecto.
 *
 * A la hora que elija el usuario (por defecto las 08:00 en la zona del
 * servidor) deja, para cada proyecto, un resumen de las ultimas 24 horas: lo
 * que se termino, lo que fallo, lo que te espera, lo que sigue en curso y lo
 * gastado. Se guarda (lilit_diario) para leerlo en la pestana de LILIT y se
 * avisa al telefono.
 *
 * Se escribe aqui mismo con los datos que ya hay, sin modelo: es un recuento,
 * no hace falta redactarlo, y asi no sale ningun dato del servidor.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS lilit_diario (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, dia TEXT NOT NULL,
  texto TEXT NOT NULL, datos TEXT, creado TEXT NOT NULL, UNIQUE(project_id, dia)
);
CREATE TABLE IF NOT EXISTS lilit_kv (k TEXT PRIMARY KEY, v TEXT);
`;
const HORA_DEFECTO = '08:00';
const DIA_MS = 24 * 60 * 60 * 1000;

function lista(ns) {
  const v = ns.slice(0, 3);
  const resto = ns.length - v.length;
  if (resto > 0) return `${v.join(', ')} y ${resto} más`;
  return v.length === 1 ? v[0] : `${v.slice(0, -1).join(', ')} y ${v[v.length - 1]}`;
}

const dinero = (usd) => `${usd.toFixed(2).replace('.', ',')} dólares`;

/** El texto del resumen a partir de los recuentos. Exportado para las pruebas. */
function redactar(proyecto, d) {
  const p = [`Resumen de ${proyecto}, últimas 24 horas.`];
  if (!d.terminadas.length && !d.fallidas.length && !d.tuyas.length && !d.enCurso) {
    p.push('Sin actividad: no se terminó ni falló nada y nada te espera.');
  } else {
    if (d.terminadas.length) p.push(`${d.terminadas.length === 1 ? 'Se terminó' : `Se terminaron ${d.terminadas.length} tareas`}: ${lista(d.terminadas)}.`);
    if (d.fallidas.length) p.push(`${d.fallidas.length === 1 ? 'Falló' : `Fallaron ${d.fallidas.length}`}: ${lista(d.fallidas)}.`);
    if (d.tuyas.length) p.push(`${d.tuyas.length === 1 ? 'Te espera' : `Te esperan ${d.tuyas.length}`}: ${lista(d.tuyas)}.`);
    if (d.enCurso) p.push(`${d.enCurso === 1 ? 'Queda una tarea en curso' : `Quedan ${d.enCurso} tareas en curso`}.`);
  }
  if (d.gastoUsd > 0) p.push(`Gasto: ${dinero(d.gastoUsd)} en ${d.turnos} ${d.turnos === 1 ? 'turno' : 'turnos'}.`);
  return p.join(' ');
}

class DiarioLilit {
  constructor({ store, cfg = {}, alResumir = null }) {
    this.store = store;
    this.db = store.db;
    this.cfg = cfg;
    this.alResumir = alResumir;
    this.db.exec(SCHEMA);
  }

  _sql(q, ...p) { try { return this.db.prepare(q).all(...p); } catch { return []; } }
  _kv(k, v) {
    if (v === undefined) return (this.db.prepare('SELECT v FROM lilit_kv WHERE k=?').get(k) || {}).v;
    this.db.prepare('INSERT INTO lilit_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
    return v;
  }

  /** HH:MM, o 'off' para no generarlo. */
  hora() { return this._kv('diarioHora') || HORA_DEFECTO; }
  ponerHora(h) {
    const v = String(h || '').trim();
    if (v !== 'off' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw Object.assign(new Error('Hora no válida: usa HH:MM u off.'), { http: 400 });
    return this._kv('diarioHora', v);
  }

  /** Fecha (AAAA-MM-DD) y hora (HH:MM) ahora en la zona del servidor. */
  _ahora(fecha = new Date()) {
    const zona = this.cfg.zonaHoraria || 'UTC';
    try {
      const dia = new Intl.DateTimeFormat('sv-SE', { timeZone: zona }).format(fecha);
      const hm = new Intl.DateTimeFormat('en-GB', { timeZone: zona, hour: '2-digit', minute: '2-digit', hour12: false }).format(fecha);
      return { dia, hm };
    } catch { return { dia: fecha.toISOString().slice(0, 10), hm: fecha.toISOString().slice(11, 16) }; }
  }

  datos(projectId, hasta = new Date()) {
    const desde = new Date(hasta.getTime() - DIA_MS).toISOString();
    const tareas = this._sql('SELECT title, status, updated_at FROM work_tasks WHERE project_id = ?', projectId);
    const recientes = tareas.filter((t) => t.updated_at >= desde);
    const gasto = (this._sql(`SELECT COALESCE(SUM(cost_usd),0) total, COUNT(*) turnos FROM turns
      WHERE created_at >= ? AND agent_id IN (SELECT id FROM agents WHERE project_id = ?)`, desde, projectId)[0]) || { total: 0, turnos: 0 };
    return {
      terminadas: recientes.filter((t) => t.status === 'done').map((t) => t.title),
      fallidas: recientes.filter((t) => t.status === 'error').map((t) => t.title),
      tuyas: tareas.filter((t) => t.status === 'attention').map((t) => t.title),
      enCurso: tareas.filter((t) => ['pending', 'queued', 'blocked', 'running', 'validating', 'review', 'interrupted'].includes(t.status)).length,
      gastoUsd: Math.round((gasto.total || 0) * 100) / 100,
      turnos: gasto.turnos || 0
    };
  }

  /** Crea (o rehace) el resumen de hoy de un proyecto. */
  generar(projectId, { fecha = new Date() } = {}) {
    const p = this._sql('SELECT name FROM projects WHERE id = ?', projectId)[0];
    if (!p) throw Object.assign(new Error('Proyecto no encontrado.'), { http: 404 });
    const d = this.datos(projectId, fecha);
    const texto = redactar(p.name, d);
    const { dia } = this._ahora(fecha);
    this.db.prepare(`INSERT INTO lilit_diario (project_id, dia, texto, datos, creado) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, dia) DO UPDATE SET texto=excluded.texto, datos=excluded.datos, creado=excluded.creado`)
      .run(projectId, dia, texto, JSON.stringify(d), fecha.toISOString());
    return this.ultimo(projectId);
  }

  ultimo(projectId) {
    const r = this._sql('SELECT * FROM lilit_diario WHERE project_id = ? ORDER BY dia DESC LIMIT 1', projectId)[0];
    if (!r) return null;
    let datos = null;
    try { datos = JSON.parse(r.datos); } catch { datos = null; }
    return { id: r.id, projectId: r.project_id, dia: r.dia, texto: r.texto, datos, creado: r.creado };
  }

  /**
   * Se llama cada minuto. Pasada la hora elegida, genera el resumen de hoy
   * de los proyectos que aun no lo tienen (una vez al dia cada uno).
   */
  tick(fecha = new Date()) {
    const hora = this.hora();
    if (hora === 'off') return [];
    const { dia, hm } = this._ahora(fecha);
    // El dia de la instalacion no cuenta: si no, al arrancar pasadas las
    // 08:00 llegaria de golpe un aviso por cada proyecto.
    const inicio = this._kv('diarioInicio') || this._kv('diarioInicio', dia);
    if (dia <= inicio || hm < hora) return [];
    const hechos = [];
    for (const p of this._sql('SELECT id FROM projects WHERE archived = 0')) {
      if (this._sql('SELECT 1 FROM lilit_diario WHERE project_id = ? AND dia = ?', p.id, dia).length) continue;
      const r = this.generar(p.id, { fecha });
      hechos.push(r);
      // Al telefono solo los proyectos con algo que contar; el resto queda
      // escrito en la pestana LILIT.
      const d = r.datos || {};
      const hayAlgo = (d.terminadas || []).length || (d.fallidas || []).length || (d.tuyas || []).length || d.gastoUsd > 0;
      if (this.alResumir && hayAlgo) Promise.resolve().then(() => this.alResumir(r)).catch(() => {});
    }
    return hechos;
  }
}

module.exports = { DiarioLilit, redactar, HORA_DEFECTO };

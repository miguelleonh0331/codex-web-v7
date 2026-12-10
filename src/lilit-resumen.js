'use strict';
/**
 * Resumenes de Jefe Maestro para LILIT.
 *
 * Cada vez que Jefe Maestro (el agente es_arquitecto de un proyecto) termina
 * un turno con una respuesta, se apunta aqui y se resume en lenguaje
 * sencillo: con Groq si hay clave, y si no, con un extracto limpio del
 * propio texto. Corre en segundo plano para que el boton Estado tenga el
 * resumen listo al pulsarlo.
 *
 * Solo cuentan las respuestas de fin de turno (meta.turn_id), no el correo
 * que Jefe Maestro manda a sus especialistas (meta.to): eso es reparto de
 * trabajo, no un resultado para el usuario.
 *
 * Al instalarse no resume el historial: empieza por lo que llegue despues.
 */
const lilitGroq = require('./lilit-groq');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS lilit_resumenes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id  INTEGER NOT NULL UNIQUE,
  agent_id    TEXT NOT NULL,
  project_id  TEXT,
  proyecto    TEXT,
  estado      TEXT NOT NULL DEFAULT 'pendiente',  -- pendiente | listo
  intentos    INTEGER NOT NULL DEFAULT 0,
  resumen     TEXT,
  origen      TEXT,                               -- groq | local
  error       TEXT,
  mensaje_en  TEXT,
  creado      TEXT NOT NULL,
  listo_en    TEXT,
  oido        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lilit_resumenes_estado ON lilit_resumenes(estado, oido);
CREATE TABLE IF NOT EXISTS lilit_kv (k TEXT PRIMARY KEY, v TEXT);
`;

const MAX_INTENTOS = 3;
const POR_RONDA = 4;
const ahora = () => new Date().toISOString();

/**
 * Extracto sin modelo: quita codigo, markdown y enlaces y se queda con las
 * primeras frases. Peor que un resumen, pero nunca deja a LILIT muda.
 */
function resumenLocal(texto) {
  const limpio = String(texto || '')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .split('\n')
    // Titulos y vinetas pasan a ser frases: si no, se pegan a la siguiente.
    .map((l) => l.replace(/^\s*#+\s*/, '').replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').replace(/[*_>|]+/g, ' ').trim())
    .filter(Boolean)
    .map((l) => (/[.!?:;]$/.test(l) ? l : `${l}.`))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!limpio) return 'Jefe Maestro respondió, pero sin texto que se pueda leer en voz alta.';
  const frases = limpio.match(/[^.!?]+[.!?]+(\s|$)/g) || [limpio];
  let out = '';
  for (const f of frases) {
    if ((out + f).length > 280 && out) break;
    out += f;
  }
  out = out.trim();
  if (out.length > 300) out = `${out.slice(0, 297).replace(/\s+\S*$/, '')}...`;
  return out;
}

class ResumenesJefe {
  /**
   * @param {object} o
   * @param {object} o.cfg
   * @param {object} o.store
   * @param {Function} [o.resumir] (texto, {proyecto}) => {texto}|{error}; por defecto Groq
   * @param {Function} [o.hayModelo] () => boolean; por defecto, si hay clave de Groq
   * @param {number} [o.intervaloMs]
   */
  constructor({ cfg, store, resumir, hayModelo, intervaloMs = 15000 }) {
    this.cfg = cfg;
    this.store = store;
    this.db = store.db;
    this.resumir = resumir || ((texto, ctx) => lilitGroq.resumir(cfg, texto, ctx));
    this.hayModelo = hayModelo || (() => lilitGroq.disponible(cfg));
    this.intervaloMs = intervaloMs;
    this.reloj = null;
    this.ocupado = null;
  }

  iniciar() {
    this.db.exec(SCHEMA);
    if (this._kv('cursor') === null) {
      // Primera vez: el historial no se resume, se empieza desde aqui.
      const r = this.db.prepare('SELECT COALESCE(MAX(id), 0) m FROM messages').get();
      this._kv('cursor', String(r.m));
    }
    if (this.intervaloMs > 0) {
      this.reloj = setInterval(() => { this.ronda().catch((e) => console.error('[lilit] resumen:', e.message)); }, this.intervaloMs);
      if (this.reloj.unref) this.reloj.unref();
    }
    return this;
  }

  parar() { if (this.reloj) clearInterval(this.reloj); this.reloj = null; }

  _kv(k, v) {
    if (v === undefined) {
      const r = this.db.prepare('SELECT v FROM lilit_kv WHERE k=?').get(k);
      return r ? r.v : null;
    }
    this.db.prepare('INSERT INTO lilit_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
    return v;
  }

  /** Apunta las respuestas nuevas de Jefe Maestro. Devuelve cuantas. */
  descubrir() {
    const cursor = Number(this._kv('cursor') || 0);
    const filas = this.db.prepare(`
      SELECT m.id, m.agent_id, m.created_at, a.project_id, p.name AS proyecto
        FROM messages m
        JOIN agents a ON a.id = m.agent_id
        LEFT JOIN projects p ON p.id = a.project_id
       WHERE m.id > ? AND m.role = 'assistant' AND a.es_arquitecto = 1
         AND json_extract(m.meta, '$.turn_id') IS NOT NULL
         AND json_extract(m.meta, '$.to') IS NULL
       ORDER BY m.id LIMIT 50`).all(cursor);
    const ins = this.db.prepare(`INSERT OR IGNORE INTO lilit_resumenes
      (message_id, agent_id, project_id, proyecto, mensaje_en, creado) VALUES (?,?,?,?,?,?)`);
    for (const f of filas) ins.run(f.id, f.agent_id, f.project_id, f.proyecto, f.created_at, ahora());
    // El cursor avanza sobre todos los mensajes ya vistos, no solo los de Jefe Maestro.
    const max = filas.length === 50
      ? filas[filas.length - 1].id
      : this.db.prepare('SELECT COALESCE(MAX(id), 0) m FROM messages').get().m;
    if (max > cursor) this._kv('cursor', String(max));
    return filas.length;
  }

  /** Resume lo pendiente, de uno en uno. */
  async procesar(limite = POR_RONDA) {
    const pend = this.db.prepare(`SELECT r.*, m.body FROM lilit_resumenes r
      JOIN messages m ON m.id = r.message_id
      WHERE r.estado = 'pendiente' ORDER BY r.id LIMIT ?`).all(limite);
    for (const r of pend) await this._resumirUno(r);
    return pend.length;
  }

  async _resumirUno(r) {
    const local = () => this.db.prepare(`UPDATE lilit_resumenes
      SET estado='listo', resumen=?, origen='local', listo_en=? WHERE id=?`).run(resumenLocal(r.body), ahora(), r.id);
    if (!this.hayModelo()) { local(); return; }
    let out;
    try { out = await this.resumir(r.body, { proyecto: r.proyecto }); } catch (e) { out = { error: e.message }; }
    if (out && out.texto) {
      this.db.prepare(`UPDATE lilit_resumenes SET estado='listo', resumen=?, origen='groq', error=NULL, listo_en=?,
        intentos=intentos+1 WHERE id=?`).run(out.texto, ahora(), r.id);
      return;
    }
    const intentos = r.intentos + 1;
    this.db.prepare('UPDATE lilit_resumenes SET intentos=?, error=? WHERE id=?')
      .run(intentos, String((out && out.error) || 'sin respuesta').slice(0, 300), r.id);
    // Tras varios fallos se da el extracto: mejor eso que esperar para siempre.
    if (intentos >= MAX_INTENTOS) local();
  }

  /** Una vuelta completa. Si ya hay una en marcha, espera a esa. */
  ronda() {
    if (this.ocupado) return this.ocupado;
    this.ocupado = (async () => {
      try { this.descubrir(); await this.procesar(); } finally { this.ocupado = null; }
    })();
    return this.ocupado;
  }

  _fila(r) {
    return {
      id: r.id, messageId: r.message_id, agentId: r.agent_id, projectId: r.project_id,
      proyecto: r.proyecto, estado: r.estado, resumen: r.resumen, origen: r.origen,
      error: r.error, intentos: r.intentos, en: r.mensaje_en, oido: !!r.oido
    };
  }

  /** Los ultimos resumenes, del mas nuevo al mas viejo. */
  listar({ limite = 15, projectId = null } = {}) {
    const filas = this.db.prepare(`SELECT * FROM lilit_resumenes
      WHERE (? IS NULL OR project_id = ?) ORDER BY id DESC LIMIT ?`)
      .all(projectId, projectId, Math.min(Math.max(Number(limite) || 15, 1), 100));
    return filas.map((r) => this._fila(r));
  }

  /** Listos y aun no contados al usuario, del mas viejo al mas nuevo. */
  noOidos(limite = 10, projectId = null) {
    return this.db.prepare(`SELECT * FROM (SELECT * FROM lilit_resumenes WHERE estado='listo' AND oido=0
      AND (? IS NULL OR project_id = ?) ORDER BY id DESC LIMIT ?) ORDER BY id`)
      .all(projectId, projectId, limite).map((r) => this._fila(r));
  }

  /** Sin oir, por proyecto: para decir "en el otro proyecto hay N". */
  noOidosPorProyecto() {
    const out = {};
    for (const r of this.db.prepare(`SELECT project_id p, COUNT(*) c FROM lilit_resumenes
      WHERE estado='listo' AND oido=0 GROUP BY project_id`).all()) out[r.p] = r.c;
    return out;
  }

  pendientes(projectId = null) {
    return this.db.prepare(`SELECT COUNT(*) c FROM lilit_resumenes WHERE estado='pendiente'
      AND (? IS NULL OR project_id = ?)`).get(projectId, projectId).c;
  }

  marcarOidos(ids) {
    const lista = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isInteger).slice(0, 200);
    const up = this.db.prepare('UPDATE lilit_resumenes SET oido=1 WHERE id=?');
    for (const id of lista) up.run(id);
    return lista.length;
  }

  /** Vuelve a resumir uno (por ejemplo, tras poner la clave de Groq). */
  async rehacer(id) {
    const r = this.db.prepare('SELECT r.*, m.body FROM lilit_resumenes r JOIN messages m ON m.id=r.message_id WHERE r.id=?').get(Number(id));
    if (!r) { const e = new Error('resumen no encontrado'); e.http = 404; throw e; }
    this.db.prepare("UPDATE lilit_resumenes SET estado='pendiente', intentos=0, error=NULL, oido=0 WHERE id=?").run(r.id);
    await this._resumirUno({ ...r, intentos: MAX_INTENTOS - 1 });   // un solo intento: el usuario esta esperando
    return this._fila(this.db.prepare('SELECT * FROM lilit_resumenes WHERE id=?').get(r.id));
  }
}

module.exports = { ResumenesJefe, resumenLocal, SCHEMA };

'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const path = require('node:path');

const SCHEMA = `
PRAGMA journal_mode = WAL;
-- Sin esto, dos escrituras a la vez dan "database is locked" al instante y
-- el error subia hasta tumbar el servicio. Con WAL los bloqueos duran
-- milisegundos: esperar cinco segundos es de sobra y nunca se nota.
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

-- ========================================================================
-- PROYECTOS (v6). Cada proyecto es un piso: su carpeta, su cuenta, su
-- equipo. El nombre del especialista deja de ser unico en toda la
-- instalacion y pasa a serlo DENTRO del proyecto (ver UNIQUE mas abajo).
-- ========================================================================
CREATE TABLE IF NOT EXISTS projects (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL UNIQUE,
  proveedor      TEXT NOT NULL DEFAULT 'claude',   -- claude | codex: la cuenta de este piso
  session_dir    TEXT NOT NULL,                    -- CLAUDE_CONFIG_DIR exclusivo de este proyecto
  ruta_principal TEXT NOT NULL,                    -- donde viven /contracts y la documentacion
  max_turnos     INTEGER,                          -- tope de turnos simultaneos de ESTE piso
  tope_gasto     REAL,
  archived       INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- Rutas del proyecto: la principal (donde viven los contratos) y las
-- secundarias que se van sumando con el boton "+". Cada una es ademas la
-- UNIDAD de concesion de acceso real al sistema de ficheros (ver permisos.js):
-- declarar una ruta aqui y poder escribirla de verdad son dos pasos, pero
-- comparten esta misma fila.
CREATE TABLE IF NOT EXISTS project_paths (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL,
  ruta        TEXT NOT NULL,
  principal   INTEGER NOT NULL DEFAULT 0,
  concedida   INTEGER NOT NULL DEFAULT 0,   -- 1 cuando el ayudante de root ya dio el acceso real
  created_at  TEXT NOT NULL,
  UNIQUE(project_id, ruta)
);

-- Servicios que este proyecto puede reiniciar. Lista blanca: reiniciar un
-- servicio es una HERRAMIENTA que el servidor ejecuta por el agente, nunca
-- un "sudo systemctl" en manos del agente.
CREATE TABLE IF NOT EXISTS project_services (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL,
  servicio    TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  UNIQUE(project_id, servicio)
);

-- El contrato es la MISMA cosa que la jaula: lo que un especialista puede
-- escribir aqui es exactamente lo que su turno puede escribir en disco.
-- El documento legible vive en <ruta_principal>/contracts/<agente>.md (lo
-- escribe el arquitecto); esta fila es la fuente rapida y estructurada de
-- la que sale el sandbox en cada turno. Las dos se escriben juntas, nunca
-- por separado, para que no puedan desincronizarse.
CREATE TABLE IF NOT EXISTS contracts (
  agent_id         TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL,
  rutas_escritura  TEXT NOT NULL DEFAULT '[]',  -- JSON: array de rutas absolutas (string) que puede ESCRIBIR. Cada una
  --   deberia caer dentro de alguna project_paths de este proyecto, pero se
  --   guarda la ruta literal y no un id: asi un contrato puede acotar a una
  --   SUBCARPETA de una ruta registrada (p.ej. el arquitecto solo escribe
  --   <principal>/contracts, no todo <principal>).
  alcance          TEXT,                        -- lo que puede y no puede hacer, en prosa
  fichero          TEXT,                        -- ruta del .md legible dentro de /contracts
  actualizado_por  TEXT,                        -- 'arquitecto' | 'usuario'
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  name          TEXT NOT NULL,
  area          TEXT,
  instructions  TEXT NOT NULL,
  model         TEXT,
  status        TEXT NOT NULL DEFAULT 'idle',
  session_id    TEXT,
  home          TEXT NOT NULL,
  workspace     TEXT NOT NULL,
  es_arquitecto INTEGER NOT NULL DEFAULT 0,  -- jefe del piso: inamovible, sin contrato de escritura de codigo
  archived      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   TEXT NOT NULL,
  role       TEXT NOT NULL,              -- user | assistant | peer | system
  body       TEXT NOT NULL,
  meta       TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_agent ON messages(agent_id, id);

CREATE TABLE IF NOT EXISTS mailbox (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  from_agent   TEXT NOT NULL,
  to_agent     TEXT NOT NULL,
  body         TEXT NOT NULL,
  chain_id     TEXT NOT NULL,
  hop          INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'queued',  -- queued | delivered | blocked
  reason       TEXT,
  created_at   TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mailbox_to ON mailbox(to_agent, status);

CREATE TABLE IF NOT EXISTS turns (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   TEXT NOT NULL,
  prompt     TEXT NOT NULL,
  origin     TEXT NOT NULL,              -- user | peer | system
  mailbox_id INTEGER,
  chain_id   TEXT,
  hop        INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'pending', -- pending | running | esperando_cuota | done | error | timeout
  result     TEXT,
  error      TEXT,
  cost_usd   REAL,
  num_turns  INTEGER,
  session_id TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at   TEXT
);
-- Un intento por lanzamiento: conserva tiempo y uso aunque el turno reintente.
CREATE TABLE IF NOT EXISTS turn_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id INTEGER NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, status TEXT NOT NULL,
  proveedor TEXT, modelo TEXT, detalle TEXT
);
CREATE INDEX IF NOT EXISTS idx_turn_runs_turn ON turn_runs(turn_id);
CREATE INDEX IF NOT EXISTS idx_turns_status ON turns(status, id);
-- El historico de contexto se consulta por agente en cada sondeo de la web.
-- Sin este indice era un barrido de la tabla entera, catorce veces cada dos
-- segundos y medio: con cien turnos no se nota, con diez mil si.
CREATE INDEX IF NOT EXISTS idx_turns_agente ON turns(agent_id, id);

CREATE TABLE IF NOT EXISTS claims (
  path       TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL,
  note       TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS actividad (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   TEXT NOT NULL,
  turn_id    INTEGER,
  tipo       TEXT NOT NULL,               -- herramienta | texto | fin
  herramienta TEXT,
  resumen    TEXT,
  detalle    TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actividad_agente ON actividad(agent_id, id);

CREATE TABLE IF NOT EXISTS limites (
  tipo        TEXT PRIMARY KEY,            -- five_hour | seven_day | seven_day_opus...
  utilizacion REAL,                        -- 0..1, solo llega cerca del limite
  reinicia_en INTEGER,                     -- epoch en segundos
  estado      TEXT,
  sobreuso    INTEGER NOT NULL DEFAULT 0,
  visto_en    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS limites_proyecto (
  project_id TEXT NOT NULL,
  proveedor TEXT NOT NULL,
  tipo TEXT NOT NULL,
  utilizacion REAL,
  reinicia_en INTEGER,
  estado TEXT,
  sobreuso INTEGER NOT NULL DEFAULT 0,
  visto_en TEXT NOT NULL,
  PRIMARY KEY (project_id, proveedor, tipo)
);

-- ========================================================================
-- CUENTAS (bano/pool de sesiones). Una cuenta es una sesion de proveedor
-- (codex o claude) que NO pertenece a un proyecto fijo: vive en su propia
-- carpeta real y se puede asignar y reasignar a cualquier proyecto del
-- mismo proveedor. "asignar" copia su credencial dentro de la carpeta de
-- sesion del proyecto (el mismo archivo que escribiria un login manual);
-- "liberar" primero guarda de vuelta la credencial mas reciente del
-- proyecto en la carpeta propia de la cuenta, para no perder una renovacion
-- de token que haya ocurrido mientras estaba en uso.
-- ========================================================================
CREATE TABLE IF NOT EXISTS cuentas (
  id           TEXT PRIMARY KEY,
  proveedor    TEXT NOT NULL,                      -- codex | claude
  etiqueta     TEXT NOT NULL,
  session_dir  TEXT NOT NULL,                       -- carpeta propia y real de esta cuenta
  estado       TEXT NOT NULL DEFAULT 'conectando',  -- conectando | libre | asignada
  project_id   TEXT,                                -- proyecto al que esta asignada ahora, si alguno
  cuenta_email TEXT,
  plan         TEXT,
  archived     INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cuentas_proveedor ON cuentas(proveedor, estado, archived);

-- Cuentas eliminadas, para que la otra instalación del baúl sincronizado las
-- elimine también (docs/SYNC_BAUL.md).
CREATE TABLE IF NOT EXISTS cuentas_borradas (
  id         TEXT PRIMARY KEY,
  borrada_en TEXT NOT NULL
);

-- Equipo de instalaciones (src/equipo.js): quién soy (id, claves, dirección),
-- con quién comparto el baúl y qué credencial tiene ya cada uno.
CREATE TABLE IF NOT EXISTS equipo_ajustes (
  k TEXT PRIMARY KEY,
  v TEXT
);
CREATE TABLE IF NOT EXISTS equipo (
  id         TEXT PRIMARY KEY,
  nombre     TEXT NOT NULL,
  base       TEXT NOT NULL,
  publica    TEXT NOT NULL,
  estado     TEXT NOT NULL,     -- esperando | activo | solicitud
  ultimo_ok  TEXT,
  error      TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS equipo_huellas (
  miembro_id TEXT NOT NULL,
  cuenta_id  TEXT NOT NULL,
  huella     TEXT NOT NULL,
  PRIMARY KEY (miembro_id, cuenta_id)
);

-- Misma forma que limites_proyecto, pero para cuentas del pool que todavia
-- no estan asignadas a ningun proyecto (o para ver su ventana sin depender
-- de que proyecto las tiene ahora mismo).
CREATE TABLE IF NOT EXISTS limites_cuenta (
  cuenta_id   TEXT NOT NULL,
  proveedor   TEXT NOT NULL,
  tipo        TEXT NOT NULL,
  utilizacion REAL,
  reinicia_en INTEGER,
  estado      TEXT,
  sobreuso    INTEGER NOT NULL DEFAULT 0,
  visto_en    TEXT NOT NULL,
  PRIMARY KEY (cuenta_id, proveedor, tipo)
);

-- Cuentas por API key (src/claves.js): lo gastado, y lo apartado por los
-- turnos en marcha (abierto = 1). El total por conversacion sirve para saber
-- lo que costo cada turno: el CLI informa del acumulado.
CREATE TABLE IF NOT EXISTS gasto_claves (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  cuenta_id  TEXT NOT NULL,
  origen     TEXT NOT NULL,          -- turno:<id> | sistema:<id>
  usd        REAL NOT NULL,
  abierto    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gasto_claves ON gasto_claves(cuenta_id, created_at);
CREATE TABLE IF NOT EXISTS sesion_consumo (
  sesion     TEXT PRIMARY KEY,
  datos      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  agent_id   TEXT,
  data       TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_id ON events(id);

CREATE TABLE IF NOT EXISTS externos (
  id          TEXT PRIMARY KEY,
  nombre      TEXT NOT NULL UNIQUE,
  huella      TEXT NOT NULL,          -- sha256 del token; el token no se guarda
  nota        TEXT,
  activo      INTEGER NOT NULL DEFAULT 1,
  ultimo_visto TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS externo_cola (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  externo_id TEXT NOT NULL,
  de_agente  TEXT,                    -- quien del equipo le escribe
  cuerpo     TEXT NOT NULL,
  entregado  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS guardia (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id    INTEGER,
  agent_id   TEXT,
  cambios    TEXT NOT NULL,          -- lista de rutas tocadas
  foto       TEXT NOT NULL,          -- donde esta la copia para deshacer
  revertido  INTEGER NOT NULL DEFAULT 0,
  visto      INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subs (
  endpoint   TEXT PRIMARY KEY,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  agente     TEXT,
  created_at TEXT NOT NULL
);

-- Puntos de restauracion (fase 1 de docs/PLAN_PRODUCTIVIDAD.md): un turno que
-- cambio archivos del proyecto, o una vuelta atras. antes/despues son commits
-- sueltos colgados de refs/codex-web/puntos/<id>-antes|despues en el repo.
CREATE TABLE IF NOT EXISTS puntos (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL,
  turn_id     INTEGER,
  agent_id    TEXT,
  tipo        TEXT NOT NULL,             -- turno | restauracion
  antes       TEXT NOT NULL,
  despues     TEXT,
  archivos    TEXT NOT NULL,             -- JSON [{estado,ruta}] (los 300 primeros)
  n           INTEGER NOT NULL DEFAULT 0,
  detalle     TEXT,                      -- JSON libre (simultaneos, destino…)
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_puntos_proyecto ON puntos(project_id, id);

-- Fase 4: revisiones del especialista revisor y sus hallazgos.
CREATE TABLE IF NOT EXISTS revisiones (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL,
  punto_id    INTEGER NOT NULL,
  revisor_id  TEXT,
  turn_id     INTEGER,
  automatica  INTEGER NOT NULL DEFAULT 0,
  estado      TEXT NOT NULL,             -- en_cola | hecha | mal_formada | error | sin_cupo
  resumen     TEXT,
  texto       TEXT,                      -- respuesta tal cual (si no era JSON valido)
  motivo      TEXT,
  created_at  TEXT NOT NULL,
  ended_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_revisiones_punto ON revisiones(punto_id, id);
CREATE TABLE IF NOT EXISTS hallazgos (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  revision_id  INTEGER NOT NULL,
  punto_id     INTEGER NOT NULL,
  gravedad     TEXT NOT NULL,            -- alta | media | baja
  ruta         TEXT,
  linea        INTEGER,
  texto        TEXT NOT NULL,
  estado       TEXT NOT NULL DEFAULT 'pendiente', -- pendiente | enviado | ignorado
  task_id      TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hallazgos_punto ON hallazgos(punto_id, id);
CREATE INDEX IF NOT EXISTS idx_hallazgos_tarea ON hallazgos(task_id);
-- Tareas programadas y disparadores (fase 5). La clave de cada ejecucion
-- (dia, hueco de horas, instante del evento) es unica por programada: un
-- reinicio dentro del mismo minuto no la lanza dos veces.
CREATE TABLE IF NOT EXISTS programadas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  cuando TEXT NOT NULL,
  hora TEXT,
  cada_horas INTEGER,
  dias TEXT,
  evento TEXT,
  tope_hora INTEGER,
  activa INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  base_at TEXT,
  ultima_at TEXT,
  ultimo_estado TEXT,
  ultimo_resultado TEXT,
  ultimo_motivo TEXT,
  ultimo_turn_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_programadas_proyecto ON programadas(project_id, id);
CREATE TABLE IF NOT EXISTS programadas_ejecuciones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  programada_id INTEGER NOT NULL,
  clave TEXT NOT NULL,
  turn_id INTEGER,
  estado TEXT NOT NULL,
  motivo TEXT,
  resultado TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE(programada_id, clave)
);
CREATE INDEX IF NOT EXISTS idx_prog_ejec_turno ON programadas_ejecuciones(turn_id);

-- Lo escrito y sin enviar en un chat, para no perderlo al recargar o al
-- cambiar de dispositivo. Clave: «agente:<id>» o «sistema:<id de chat>».
CREATE TABLE IF NOT EXISTS borradores (
  clave      TEXT PRIMARY KEY,
  texto      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id, archived);
CREATE INDEX IF NOT EXISTS idx_paths_project ON project_paths(project_id);
CREATE INDEX IF NOT EXISTS idx_services_project ON project_services(project_id);
`;

function now() { return new Date().toISOString(); }
function uid(prefix) { return `${prefix}-${crypto.randomUUID()}`; }

// Migraciones aditivas: cada columna nueva se anade si falta, para que una base
// ya existente siga funcionando sin tocarla a mano.
const COLUMNAS_NUEVAS = [
  ['agents', 'avatar_seed', 'TEXT'],
  ['agents', 'effort', 'TEXT'],
  ['agents', 'avatar_color', 'TEXT'],
  ['turns', 'ctx_usado', 'INTEGER'],      // historico: cuanto contexto dejo el turno
  ['turns', 'ctx_ventana', 'INTEGER'],
  ['agents', 'ctx_usado', 'INTEGER'],
  ['agents', 'ctx_ventana', 'INTEGER'],
  ['agents', 'ctx_modelo', 'TEXT'],
  ['agents', 'ctx_visto', 'TEXT'],
  ['agents', 'notas', 'TEXT'],       // apuntes del usuario, nunca llegan al modelo
  ['turns', 'proximo_intento', 'TEXT'],  // cuando volver a intentarlo tras un limite
  ['turns', 'reintentos', 'INTEGER'],
  ['turns', 'espera_desde', 'TEXT'],     // primer choque: sirve para el tope de 24 h
  ['agents', 'proveedor', 'TEXT'],       // claude | codex; null = el de la instalacion
  ['agents', 'recepcion', 'INTEGER'],    // 1 = atiende peticiones de fuera
  // Tokens por turno. El coste en dolares solo lo informa Claude; los tokens
  // los dan los dos, y son lo unico comparable entre proveedores.
  ['turns', 'tok_entrada', 'INTEGER'],
  ['turns', 'tok_salida', 'INTEGER'],
  ['turns', 'tok_cache', 'INTEGER'],
  ['turns', 'proveedor', 'TEXT'],
  ['turns', 'modelo', 'TEXT'],
  // Revision de un turno (fase 3): null = sin revisar | 'aprobado' | 'descartado'.
  ['puntos', 'revision', 'TEXT'],
  ['puntos', 'revisado_at', 'TEXT'],
  // Fase 4: especialista revisor por proyecto ('mano' | 'auto').
  ['projects', 'revisor_id', 'TEXT'],
  ['projects', 'revisor_modo', 'TEXT'],
  ['projects', 'vista_puerto', 'INTEGER'],
  ['projects', 'vista_comando', 'TEXT'],
  // Baúl sincronizado (docs/SYNC_BAUL.md): quién la usa fuera, y la huella y
  // fecha de su credencial (la de aquí y la última que confirmó la otra parte).
  ['cuentas', 'remota', 'TEXT'],
  ['cuentas', 'cred_huella', 'TEXT'],
  ['cuentas', 'cred_at', 'TEXT'],
  ['cuentas', 'huella_sync', 'TEXT'],
  // Equipo de instalaciones: cuándo cambió por última vez quién la usa.
  ['cuentas', 'uso_at', 'TEXT'],
  // Lo ultimo que se supo de su sesion (src/salud-cuentas.js) y si la usa Sistema ahora.
  ['cuentas', 'prueba', 'TEXT'],
  ['cuentas', 'reserva', 'TEXT'],
  // Cuentas por API key (src/claves.js): null = sesión normal | 'clave', con sus límites en USD.
  ['cuentas', 'tipo', 'TEXT'],
  ['cuentas', 'tope_turno', 'REAL'],
  ['cuentas', 'tope_diario', 'REAL'],
  // Programadas «una sola vez»: cuándo toca (ISO) y quién la pidió (usuario o el id del especialista).
  ['programadas', 'ejecutar_en', 'TEXT'],
  ['programadas', 'creada_por', 'TEXT']
];

function migrar(db) {
  for (const [tabla, columna, tipo] of COLUMNAS_NUEVAS) {
    const cols = db.prepare(`PRAGMA table_info(${tabla})`).all().map((c) => c.name);
    if (!cols.includes(columna)) db.exec(`ALTER TABLE ${tabla} ADD COLUMN ${columna} ${tipo}`);
  }
}

function open(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  migrar(db);
  return db;
}

class Store {
  constructor(dbPath) {
    this.db = open(dbPath);
    this.workflow = new (require('./workflow').Workflow)(this);
  }

  // ---------- eventos ----------
  /**
   * Busca en la conversacion de UN especialista.
   *
   * Solo la suya: un especialista no ve lo que hablaste con otro, igual que
   * no ve sus archivos. Para eso tiene ask_team.
   *
   * Es busqueda literal sobre el texto guardado. Devuelve lo mas reciente
   * primero y recorta cada resultado, porque esto se le entrega al modelo y
   * cada linea que devuelve le ocupa contexto.
   */
  buscarEnHistorial(agentId, consulta, { limite = 8, recorte = 500 } = {}) {
    const q = String(consulta || '').trim();
    if (!q) return [];
    const filas = this.db.prepare(
      `SELECT id, role, body, created_at FROM messages
        WHERE agent_id = ? AND conversation_id = 'user' AND body LIKE ? ESCAPE '\\'
        ORDER BY id DESC LIMIT ?`
    ).all(agentId, `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, limite);

    return filas.map((f) => {
      // Se recorta alrededor de la coincidencia, no por el principio: lo
      // util suele estar donde aparece la palabra, no en la primera linea.
      const pos = f.body.toLowerCase().indexOf(q.toLowerCase());
      const desde = Math.max(0, pos - Math.floor(recorte / 3));
      const trozo = f.body.slice(desde, desde + recorte);
      return {
        id: f.id,
        role: f.role,
        fecha: f.created_at,
        texto: (desde > 0 ? '…' : '') + trozo + (desde + recorte < f.body.length ? '…' : '')
      };
    });
  }

  /**
   * Gasto del dia, en dolares.
   *
   * El dia es el de TU zona horaria, no el UTC. Con las marcas en UTC y el
   * usuario en Lima, el contador se reiniciaba a las 19:00, en mitad de la
   * tarde de trabajo. Se compara contra el instante en que empieza hoy
   * donde vives.
   */
  gastoDelDia(zona, dia, projectId = null) {
    const z = zona || 'UTC';
    const ahora = new Date();
    let etiqueta = dia;
    if (!etiqueta) {
      try {
        etiqueta = new Intl.DateTimeFormat('sv-SE', { timeZone: z }).format(ahora);  // AAAA-MM-DD
      } catch { etiqueta = ahora.toISOString().slice(0, 10); }
    }
    // Instante en que empieza ese dia en esa zona, expresado en UTC.
    let desde;
    try {
      const mediodia = new Date(`${etiqueta}T12:00:00Z`);
      const local = new Intl.DateTimeFormat('en-US', {
        timeZone: z, hour12: false, hour: '2-digit', minute: '2-digit'
      }).formatToParts(mediodia);
      const h = Number(local.find((x) => x.type === 'hour').value);
      const mi = Number(local.find((x) => x.type === 'minute').value);
      const desfaseMin = (h * 60 + mi) - (12 * 60);
      desde = new Date(Date.parse(`${etiqueta}T00:00:00Z`) - desfaseMin * 60000).toISOString();
    } catch {
      desde = `${etiqueta}T00:00:00.000Z`;
    }
    const hasta = new Date(Date.parse(desde) + 86400000).toISOString();
    const r = this.db.prepare(
      `SELECT COALESCE(SUM(cost_usd),0) total, COUNT(*) turnos FROM turns
        WHERE created_at >= ? AND created_at < ?
          AND (? IS NULL OR agent_id IN (SELECT id FROM agents WHERE project_id = ?))`
    ).get(desde, hasta, projectId, projectId);
    return { dia: etiqueta, zona: z, desde, total: r.total, turnos: r.turnos };
  }

  // --- agentes de fuera ---
  //
  // Un agente que corre en otra maquina (un PC, otro VPS) y coordina con el
  // equipo. No ejecuta turnos aqui: solo escribe a quien atiende la puerta y
  // recoge lo que le contesten. Su credencial es distinta y mas estrecha que
  // la del puente interno, que abre demasiado.

  crearExterno({ id, nombre, huella, nota }) {
    this.db.prepare('INSERT INTO externos (id, nombre, huella, nota, created_at) VALUES (?,?,?,?,?)')
      .run(id, nombre, huella, nota || null, now());
    return this.externo(id);
  }

  externo(id) { return this.db.prepare('SELECT * FROM externos WHERE id = ?').get(id); }
  externoPorNombre(n) { return this.db.prepare('SELECT * FROM externos WHERE nombre = ?').get(n); }
  externoPorHuella(h) {
    return this.db.prepare('SELECT * FROM externos WHERE huella = ? AND activo = 1').get(h);
  }
  listarExternos() {
    return this.db.prepare('SELECT id, nombre, nota, activo, ultimo_visto, created_at FROM externos ORDER BY created_at DESC').all();
  }
  revocarExterno(id) { this.db.prepare('UPDATE externos SET activo = 0 WHERE id = ?').run(id); }
  borrarExterno(id) {
    this.db.prepare('DELETE FROM externo_cola WHERE externo_id = ?').run(id);
    this.db.prepare('DELETE FROM externos WHERE id = ?').run(id);
  }
  vistoExterno(id) { this.db.prepare('UPDATE externos SET ultimo_visto = ? WHERE id = ?').run(now(), id); }

  /** Mensaje del equipo hacia fuera. Espera a que el de fuera lo recoja. */
  encolarParaExterno(externoId, deAgente, cuerpo) {
    const i = this.db.prepare('INSERT INTO externo_cola (externo_id, de_agente, cuerpo, created_at) VALUES (?,?,?,?)')
      .run(externoId, deAgente || null, cuerpo, now());
    return Number(i.lastInsertRowid);
  }

  /** Lo que tiene pendiente de recoger, y se marca entregado al dárselo. */
  recogerDeCola(externoId, limite = 20) {
    const filas = this.db.prepare(
      'SELECT * FROM externo_cola WHERE externo_id = ? AND entregado = 0 ORDER BY id ASC LIMIT ?'
    ).all(externoId, limite);
    for (const f of filas) this.db.prepare('UPDATE externo_cola SET entregado = 1 WHERE id = ?').run(f.id);
    return filas;
  }

  pendientesExterno(externoId) {
    return this.db.prepare('SELECT COUNT(*) c FROM externo_cola WHERE externo_id = ? AND entregado = 0')
      .get(externoId).c;
  }

  /** Quien atiende la puerta. Sin nadie marcado, no se recibe nada de fuera. */
  recepcionistas() {
    return this.db.prepare('SELECT * FROM agents WHERE recepcion = 1 AND archived = 0').all();
  }

  // --- guardia de rutas protegidas ---

  registrarIncidente({ turnId, agentId, cambios, foto }) {
    const info = this.db.prepare(
      `INSERT INTO guardia (turn_id, agent_id, cambios, foto, created_at) VALUES (?,?,?,?,?)`)
      .run(turnId || null, agentId || null, JSON.stringify(cambios), foto, now());
    return Number(info.lastInsertRowid);
  }

  // ---------- puntos de restauracion (fase 1) ----------
  registrarPunto({ projectId, turnId = null, agentId = null, tipo, antes, despues = null, archivos = [], detalle = null }) {
    const info = this.db.prepare(
      `INSERT INTO puntos (project_id, turn_id, agent_id, tipo, antes, despues, archivos, n, detalle, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(projectId, turnId, agentId, tipo, antes, despues, JSON.stringify(archivos.slice(0, 300)),
        archivos.length, detalle ? JSON.stringify(detalle) : null, now());
    return Number(info.lastInsertRowid);
  }

  /** Puntos de un proyecto, del mas nuevo al mas viejo, con el nombre del especialista. */
  listarPuntos(projectId, limite = 100) {
    return this.db.prepare(
      `SELECT p.*, a.name AS agent_name FROM puntos p LEFT JOIN agents a ON a.id = p.agent_id
       WHERE p.project_id = ? ORDER BY p.id DESC LIMIT ?`).all(projectId, limite)
      .map((r) => ({ ...r, archivos: JSON.parse(r.archivos), detalle: r.detalle ? JSON.parse(r.detalle) : null }));
  }

  getPunto(id) {
    const r = this.db.prepare('SELECT * FROM puntos WHERE id = ?').get(Number(id));
    return r ? { ...r, archivos: JSON.parse(r.archivos), detalle: r.detalle ? JSON.parse(r.detalle) : null } : null;
  }

  /**
   * Ids que sobran: se guarda un punto si esta entre los `minimo` mas nuevos
   * O tiene menos de `dias` dias (lo que guarde mas).
   */
  puntosSobrantes(projectId, { minimo = 200, dias = 14 } = {}) {
    const corte = new Date(Date.now() - dias * 86400000).toISOString();
    return this.db.prepare(
      `SELECT id FROM puntos WHERE project_id = ? AND created_at < ?
         AND id NOT IN (SELECT id FROM puntos WHERE project_id = ? ORDER BY id DESC LIMIT ?)`)
      .all(projectId, corte, projectId, minimo).map((r) => r.id);
  }

  borrarPunto(id) {
    this.db.prepare('DELETE FROM puntos WHERE id = ?').run(Number(id));
  }

  /** Marca la revision de un turno: 'aprobado' | 'descartado' | null (volver a sin revisar). */
  revisarPunto(id, revision) {
    const v = ['aprobado', 'descartado'].includes(revision) ? revision : null;
    this.db.prepare('UPDATE puntos SET revision = ?, revisado_at = ? WHERE id = ?').run(v, v ? now() : null, Number(id));
  }

  /** Da por revisados todos los turnos pendientes de un proyecto; solo marca, no toca archivos. Devuelve cuantos. */
  aprobarPuntosPendientes(projectId) {
    return Number(this.db.prepare("UPDATE puntos SET revision = 'aprobado', revisado_at = ? WHERE project_id = ? AND tipo = 'turno' AND revision IS NULL")
      .run(now(), projectId).changes);
  }

  /** Turnos con cambios que nadie ha revisado todavia (fase 3). */
  puntosSinRevisar(projectId) {
    return this.db.prepare("SELECT COUNT(*) n FROM puntos WHERE project_id = ? AND tipo = 'turno' AND revision IS NULL").get(projectId).n;
  }

  incidentes(limite = 30) {
    return this.db.prepare('SELECT * FROM guardia ORDER BY id DESC LIMIT ?').all(limite)
      .map((r) => ({ ...r, cambios: JSON.parse(r.cambios) }));
  }

  incidente(id) {
    const r = this.db.prepare('SELECT * FROM guardia WHERE id = ?').get(id);
    return r ? { ...r, cambios: JSON.parse(r.cambios) } : null;
  }

  marcarIncidente(id, campos) {
    const permitidos = ['revertido', 'visto'];
    const k = Object.keys(campos).filter((x) => permitidos.includes(x));
    if (!k.length) return;
    this.db.prepare(`UPDATE guardia SET ${k.map((x) => `${x} = ?`).join(', ')} WHERE id = ?`)
      .run(...k.map((x) => campos[x]), id);
  }

  // --- suscripciones a notificaciones ---

  /**
   * El endpoint es la clave primaria: si el navegador renueva la suscripcion
   * con el mismo endpoint se actualiza en vez de duplicar, que es lo que
   * provocaria recibir el mismo aviso dos veces.
   */
  guardarSuscripcion({ endpoint, p256dh, auth }) {
    this.db.prepare(`INSERT INTO push_subs (endpoint, p256dh, auth, created_at)
      VALUES (?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`)
      .run(endpoint, p256dh, auth, now());
  }

  borrarSuscripcion(endpoint) {
    this.db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(endpoint);
  }

  suscripciones() {
    return this.db.prepare('SELECT * FROM push_subs').all();
  }

  /**
   * Apunte para el registro de actividad.
   *
   * Nunca lanza: esto es telemetria. Perder una linea del registro no puede
   * tumbar un turno que ya se hizo, y menos el servicio entero.
   */
  event(kind, agentId, data) {
    try {
      this.db.prepare('INSERT INTO events (kind, agent_id, data, created_at) VALUES (?,?,?,?)')
        .run(kind, agentId || null, data ? JSON.stringify(data) : null, now());
    } catch (e) {
      // Se deja constancia por consola y se sigue.
      console.error(`[v4] no se pudo registrar el evento ${kind}: ${e.message}`);
    }
  }

  listEvents(sinceId = 0, limit = 200) {
    return this.db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id DESC LIMIT ?').all(sinceId, limit);
  }

  // ---------- actividad en vivo ----------
  /**
   * Deja constancia de cada herramienta que usa el especialista. Se poda a los
   * ultimos MAX por agente: un turno largo son cientos de llamadas y la base no
   * debe crecer sin freno.
   */
  registrarActividad(agentId, turnId, { tipo, herramienta, resumen, detalle }, max = 200) {
    this.db.prepare(`INSERT INTO actividad (agent_id, turn_id, tipo, herramienta, resumen, detalle, created_at)
                     VALUES (?,?,?,?,?,?,?)`)
      .run(agentId, turnId || null, tipo, herramienta || null,
           (resumen || '').slice(0, 400), detalle ? String(detalle).slice(0, 4000) : null, now());

    this.db.prepare(`DELETE FROM actividad WHERE agent_id = ? AND id NOT IN
                     (SELECT id FROM actividad WHERE agent_id = ? ORDER BY id DESC LIMIT ?)`)
      .run(agentId, agentId, max);
  }

  listarActividad(agentId, desde = 0, limite = 150) {
    return this.db.prepare('SELECT * FROM actividad WHERE agent_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
      .all(agentId, desde, limite);
  }

  /** Contexto consumido en el ultimo turno, con la ventana real de su modelo. */
  guardarContexto(agentId, { usado, ventana, modelo, turnId = null }) {
    this.db.prepare('UPDATE agents SET ctx_usado = ?, ctx_ventana = ?, ctx_modelo = ?, ctx_visto = ? WHERE id = ?')
      .run(usado || null, ventana || null, modelo || null, now(), agentId);

    // Historico por turno. El valor de agents se pisa en cada medida, asi que
    // sin esto no hay forma de saber cuanto crece el contexto turno a turno,
    // que es lo que permite decir "le quedan tres turnos" en vez de un
    // porcentaje suelto.
    if (turnId) {
      this.db.prepare('UPDATE turns SET ctx_usado = ?, ctx_ventana = ? WHERE id = ?')
        .run(usado || null, ventana || null, turnId);
    }
  }

  /**
   * Cuanto crece el contexto de un agente por turno, y cuantos turnos le
   * quedan a ese ritmo. Devuelve null si aun no hay historico suficiente:
   * mas vale no decir nada que dar una cifra inventada.
   */
  ritmoContexto(agentId, { minimo = 3 } = {}) {
    const filas = this.db.prepare(
      `SELECT ctx_usado u FROM turns
        WHERE agent_id = ? AND ctx_usado > 0
        ORDER BY id DESC LIMIT 12`).all(agentId).reverse();
    if (filas.length < minimo) return null;

    // Solo las subidas: una compactacion deja un salto hacia abajo que no es
    // crecimiento y hundiria la media.
    const saltos = [];
    for (let i = 1; i < filas.length; i++) {
      const d = filas[i].u - filas[i - 1].u;
      if (d > 0) saltos.push(d);
    }
    if (!saltos.length) return null;

    // Mediana, no media: un turno que leyo un archivo enorme no debe decidir
    // la prevision de los demas.
    saltos.sort((a, b) => a - b);
    const porTurno = saltos[Math.floor(saltos.length / 2)];
    const a = this.getAgent(agentId);
    if (!a || !a.ctx_ventana || !a.ctx_usado) return null;

    const libre = Math.max(0, a.ctx_ventana - a.ctx_usado);
    return {
      porTurno,
      muestras: saltos.length,
      turnosRestantes: porTurno > 0 ? Math.floor(libre / porTurno) : null
    };
  }

  // ---------- limites de uso del proveedor ----------
  /** Guarda el ultimo aviso de cada ventana tal y como lo manda el CLI. */
  guardarLimite(info, projectId = null, proveedor = 'claude') {
    if (projectId) {
      if (!info || !info.rateLimitType) return;
      this.db.prepare(`INSERT INTO limites_proyecto
        (project_id,proveedor,tipo,utilizacion,reinicia_en,estado,sobreuso,visto_en)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(project_id,proveedor,tipo) DO UPDATE SET
        utilizacion=CASE
          -- Un aviso del turno sin % (Claude solo lo da cerca del limite) no borra
          -- el % leido de la pagina de uso si sigue siendo la misma ventana.
          WHEN excluded.utilizacion IS NULL AND limites_proyecto.utilizacion IS NOT NULL
           AND (limites_proyecto.reinicia_en IS NULL OR excluded.reinicia_en IS NULL
                OR ABS(limites_proyecto.reinicia_en - excluded.reinicia_en) < 300)
          THEN limites_proyecto.utilizacion ELSE excluded.utilizacion END,
        reinicia_en=excluded.reinicia_en,
        estado=excluded.estado,sobreuso=excluded.sobreuso,visto_en=excluded.visto_en`)
        .run(projectId, proveedor, String(info.rateLimitType),
          typeof info.utilization === 'number' ? info.utilization : null,
          Number(info.resetsAt) || null, String(info.status || ''), info.isUsingOverage ? 1 : 0, now());
      return;
    }
    if (!info || !info.rateLimitType) return;
    this.db.prepare(`INSERT INTO limites (tipo, utilizacion, reinicia_en, estado, sobreuso, visto_en)
                     VALUES (?,?,?,?,?,?)
                     ON CONFLICT(tipo) DO UPDATE SET
                       utilizacion = excluded.utilizacion,
                       reinicia_en = excluded.reinicia_en,
                       estado = excluded.estado,
                       sobreuso = excluded.sobreuso,
                       visto_en = excluded.visto_en`)
      .run(String(info.rateLimitType),
           typeof info.utilization === 'number' ? info.utilization : null,
           Number(info.resetsAt) || null,
           String(info.status || ''),
           info.isUsingOverage ? 1 : 0,
           now());
  }

  listarLimites(projectId = null, proveedor = 'claude') {
    if (projectId) return this.db.prepare(
      'SELECT * FROM limites_proyecto WHERE project_id=? AND proveedor=? ORDER BY tipo'
    ).all(projectId, proveedor);
    return this.db.prepare('SELECT * FROM limites ORDER BY tipo').all();
  }

  // ---------- cuentas (bano/pool de sesiones de proveedor) ----------
  crearCuenta({ id, proveedor, etiqueta, sessionDir, tipo = null }) {
    const prov = String(proveedor || '').trim();
    // DeepSeek y quotum no tienen inicio de sesión: solo existen por API key.
    if (prov !== 'codex' && prov !== 'claude' && !(['deepseek', 'quotum'].includes(prov) && tipo === 'clave')) throw new Error('proveedor debe ser codex o claude');
    const et = String(etiqueta || '').trim();
    if (!et) throw new Error('la cuenta necesita una etiqueta');
    const ts = now();
    this.db.prepare(`INSERT INTO cuentas (id,proveedor,etiqueta,session_dir,tipo,estado,created_at,updated_at)
                     VALUES (?,?,?,?,?,'conectando',?,?)`)
      .run(id, prov, et, sessionDir, tipo, ts, ts);
    this.event('cuenta.creada', null, { cuenta_id: id, proveedor: prov, etiqueta: et });
    this.cuentaCambiada();
    return this.getCuenta(id);
  }

  getCuenta(id) {
    return this.db.prepare('SELECT * FROM cuentas WHERE id = ?').get(id) || null;
  }

  listarCuentas(includeArchived = false) {
    const sql = includeArchived
      ? 'SELECT * FROM cuentas ORDER BY proveedor, created_at'
      : 'SELECT * FROM cuentas WHERE archived = 0 ORDER BY proveedor, created_at';
    return this.db.prepare(sql).all();
  }

  updateCuenta(id, fields) {
    const allowed = ['etiqueta', 'estado', 'project_id', 'cuenta_email', 'plan', 'archived', 'remota', 'cred_huella', 'cred_at', 'huella_sync', 'tope_turno', 'tope_diario'];
    const keys = Object.keys(fields);
    const fuera = keys.filter((k) => !allowed.includes(k));
    if (fuera.length) throw new Error(`campos no permitidos en updateCuenta: ${fuera.join(', ')}`);
    if (!keys.length) return this.getCuenta(id);
    // Equipo de instalaciones: tomarla o soltarla es un cambio de dueño, con su hora.
    if ('estado' in fields) {
      const antes = this.getCuenta(id);
      if (antes && antes.estado !== fields.estado && (antes.estado === 'asignada' || fields.estado === 'asignada')) {
        this.db.prepare('UPDATE cuentas SET uso_at = ?, remota = NULL WHERE id = ?').run(now(), id);
      }
    }
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE cuentas SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), now(), id);
    this.cuentaCambiada();
    return this.getCuenta(id);
  }

  borrarCuenta(id) {
    this.db.prepare('DELETE FROM cuentas WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM limites_cuenta WHERE cuenta_id = ?').run(id);
    // Para el baúl sincronizado: la otra instalación la elimina también.
    this.db.prepare('INSERT INTO cuentas_borradas (id, borrada_en) VALUES (?, ?) ON CONFLICT(id) DO NOTHING').run(id, now());
    this.cuentaCambiada();
  }

  /** El baúl cambió: el cliente del baúl sincronizado lo manda al principal (server.js lo engancha). */
  cuentaCambiada() {
    if (typeof this.alCambiarCuenta === 'function' && !this.aplicandoSync) {
      try { this.alCambiarCuenta(); } catch { /* la sincronización nunca tumba una escritura */ }
    }
  }

  /** Eliminadas en este baúl (o recibidas como eliminadas), para la sincronización. */
  listarCuentasBorradas() {
    return this.db.prepare('SELECT id, borrada_en FROM cuentas_borradas ORDER BY borrada_en').all();
  }

  cuentaBorrada(id) {
    return !!this.db.prepare('SELECT 1 FROM cuentas_borradas WHERE id = ?').get(id);
  }

  /**
   * Datos de la sincronización (remota, huellas): no cuentan como cambio de
   * la cuenta, así que no tocan updated_at.
   */
  marcarSyncCuenta(id, fields) {
    const allowed = ['remota', 'cred_huella', 'cred_at', 'huella_sync', 'uso_at', 'prueba'];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (!keys.length) return;
    this.db.prepare(`UPDATE cuentas SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), id);
  }

  /**
   * Sistema usa la cuenta sin asignarla a un proyecto: mientras dura el turno
   * es de esta instalacion, igual que una asignada (`motivo` null la suelta).
   */
  reservarCuenta(id, motivo) {
    this.db.prepare(`UPDATE cuentas SET reserva = ?,
        uso_at = CASE WHEN estado = 'asignada' THEN uso_at ELSE ? END,
        remota = CASE WHEN estado = 'asignada' THEN remota ELSE NULL END WHERE id = ?`).run(motivo, now(), id);
    this.cuentaCambiada();
  }

  /** Ya no hay equipo con quien compartirlas (o salio ese miembro): nadie las tiene fuera. */
  olvidarRemotas(nombre = null) {
    this.db.prepare('UPDATE cuentas SET remota = NULL WHERE remota IS NOT NULL AND (? IS NULL OR remota = ?)').run(nombre, nombre);
  }

  /**
   * Al entrar en un equipo, lo que aqui esta libre no opina sobre quien usa la
   * cuenta: con la fecha de aqui, un «libre» mas reciente taparia el «en uso»
   * de quien si la tiene. Las que se usan aqui conservan su fecha.
   */
  olvidarUsos() {
    this.db.prepare("UPDATE cuentas SET remota = NULL, uso_at = '1970-01-01T00:00:00.000Z' WHERE estado <> 'asignada' AND reserva IS NULL").run();
  }

  // ---------- equipo de instalaciones (src/equipo.js) ----------

  ajusteEquipo(k) {
    const r = this.db.prepare('SELECT v FROM equipo_ajustes WHERE k = ?').get(k);
    return r ? r.v : null;
  }

  ponerAjusteEquipo(k, v) {
    this.db.prepare('INSERT INTO equipo_ajustes (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  listarEquipo() {
    return this.db.prepare('SELECT * FROM equipo ORDER BY created_at').all();
  }

  getMiembroEquipo(id) {
    return this.db.prepare('SELECT * FROM equipo WHERE id = ?').get(id) || null;
  }

  guardarMiembroEquipo({ id, nombre, base, publica, estado }) {
    this.db.prepare(`INSERT INTO equipo (id, nombre, base, publica, estado, created_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET nombre = excluded.nombre, base = excluded.base, publica = excluded.publica, estado = excluded.estado`)
      .run(id, nombre, base, publica, estado, now());
    return this.getMiembroEquipo(id);
  }

  actualizarMiembroEquipo(id, fields) {
    const keys = Object.keys(fields).filter((k) => ['nombre', 'base', 'estado', 'ultimo_ok', 'error'].includes(k));
    if (!keys.length) return;
    this.db.prepare(`UPDATE equipo SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), id);
  }

  borrarMiembroEquipo(id) {
    this.db.prepare('DELETE FROM equipo WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM equipo_huellas WHERE miembro_id = ?').run(id);
  }

  /** La huella de credencial que un miembro dijo tener de una cuenta. */
  ponerHuellaEquipo(miembroId, cuentaId, huella) {
    this.db.prepare(`INSERT INTO equipo_huellas (miembro_id, cuenta_id, huella) VALUES (?,?,?)
      ON CONFLICT(miembro_id, cuenta_id) DO UPDATE SET huella = excluded.huella`).run(miembroId, cuentaId, huella);
  }

  huellasEquipo(miembroId) {
    return new Map(this.db.prepare('SELECT cuenta_id, huella FROM equipo_huellas WHERE miembro_id = ?').all(miembroId).map((r) => [r.cuenta_id, r.huella]));
  }

  guardarLimiteCuenta(info, cuentaId, proveedor) {
    if (!info || !info.rateLimitType || !cuentaId) return;
    this.db.prepare(`INSERT INTO limites_cuenta
      (cuenta_id,proveedor,tipo,utilizacion,reinicia_en,estado,sobreuso,visto_en)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(cuenta_id,proveedor,tipo) DO UPDATE SET
      utilizacion=excluded.utilizacion,reinicia_en=excluded.reinicia_en,
      estado=excluded.estado,sobreuso=excluded.sobreuso,visto_en=excluded.visto_en`)
      .run(cuentaId, proveedor, String(info.rateLimitType),
        typeof info.utilization === 'number' ? info.utilization : null,
        Number(info.resetsAt) || null, String(info.status || ''), info.isUsingOverage ? 1 : 0, now());
  }

  /** Límite recibido por la sincronización: conserva cuándo se vio y no pisa uno más nuevo. */
  guardarLimiteCuentaSync(l, cuentaId, proveedor) {
    if (!l || !l.tipo || !l.visto_en) return;
    this.db.prepare(`INSERT INTO limites_cuenta
      (cuenta_id,proveedor,tipo,utilizacion,reinicia_en,estado,sobreuso,visto_en)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(cuenta_id,proveedor,tipo) DO UPDATE SET
      utilizacion=excluded.utilizacion,reinicia_en=excluded.reinicia_en,
      estado=excluded.estado,sobreuso=excluded.sobreuso,visto_en=excluded.visto_en
      WHERE excluded.visto_en > limites_cuenta.visto_en`)
      .run(cuentaId, proveedor, String(l.tipo), typeof l.utilizacion === 'number' ? l.utilizacion : null,
        Number(l.reinicia_en) || null, String(l.estado || ''), l.sobreuso ? 1 : 0, String(l.visto_en));
  }

  listarLimitesCuenta(cuentaId, proveedor) {
    return this.db.prepare('SELECT * FROM limites_cuenta WHERE cuenta_id=? AND proveedor=? ORDER BY tipo')
      .all(cuentaId, proveedor);
  }

  // ---------- proyectos (pisos) ----------
  // Un proyecto nace con su ruta principal: ahi viven los contratos y la
  // documentacion que mantiene el arquitecto. Las rutas secundarias se
  // añaden despues, una a una, con addProjectPath.
  createProject({ id, name, proveedor, sessionDir, rutaPrincipal, maxTurnos, topeGasto }) {
    const n = String(name || '').trim();
    if (!n) throw new Error('el proyecto necesita un nombre');
    if (!rutaPrincipal) throw new Error('el proyecto necesita su ruta principal de trabajo');
    if (this.getProjectByName(n)) throw new Error(`ya existe un proyecto llamado "${n}"`);
    const ts = now();
    this.db.prepare(`INSERT INTO projects
        (id,name,proveedor,session_dir,ruta_principal,max_turnos,tope_gasto,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id, n, proveedor || 'claude', sessionDir, rutaPrincipal,
           maxTurnos || null, topeGasto || null, ts, ts);
    this.addProjectPath(id, rutaPrincipal, true);
    this.event('project.created', null, { project_id: id, name: n });
    return this.getProject(id);
  }

  getProject(id) {
    return this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) || null;
  }

  getProjectByName(name) {
    return this.db.prepare('SELECT * FROM projects WHERE lower(name) = lower(?)').get(name) || null;
  }

  listProjects(includeArchived = false) {
    const sql = includeArchived
      ? 'SELECT * FROM projects ORDER BY created_at'
      : 'SELECT * FROM projects WHERE archived = 0 ORDER BY created_at';
    return this.db.prepare(sql).all();
  }

  updateProject(id, fields) {
    const allowed = ['proveedor', 'max_turnos', 'tope_gasto', 'archived', 'revisor_id', 'revisor_modo', 'vista_puerto', 'vista_comando'];
    const keys = Object.keys(fields);
    const fuera = keys.filter((k) => !allowed.includes(k));
    if (fuera.length) throw new Error(`campos no permitidos en updateProject: ${fuera.join(', ')}`);
    if (!keys.length) return this.getProject(id);
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE projects SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), now(), id);
    return this.getProject(id);
  }

  /** El boton "+" de rutas. `concedida` empieza en 0: el acceso real de sistema es un paso aparte. */
  addProjectPath(projectId, ruta, principal = false) {
    const limpia = String(ruta || '').trim();
    // Absoluta según el sistema: /srv/... en Linux; C:\... (o /...) en Windows.
    if (!path.isAbsolute(limpia)) throw new Error('la ruta debe ser absoluta');
    try {
      this.db.prepare(`INSERT INTO project_paths (project_id,ruta,principal,created_at) VALUES (?,?,?,?)`)
        .run(projectId, limpia, principal ? 1 : 0, now());
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new Error(`la ruta "${limpia}" ya esta registrada en este proyecto`);
      throw e;
    }
    this.event('project.path.added', null, { project_id: projectId, ruta: limpia, principal: !!principal });
    return this.listProjectPaths(projectId);
  }

  listProjectPaths(projectId) {
    return this.db.prepare('SELECT * FROM project_paths WHERE project_id = ? ORDER BY principal DESC, id ASC').all(projectId);
  }

  marcarRutaConcedida(id, concedida) {
    this.db.prepare('UPDATE project_paths SET concedida = ? WHERE id = ?').run(concedida ? 1 : 0, id);
  }

  /** El boton "+" de servicios: la lista blanca de lo que este piso puede reiniciar. */
  addProjectService(projectId, servicio) {
    const limpio = String(servicio || '').trim();
    if (!limpio) throw new Error('indica el nombre del servicio');
    try {
      this.db.prepare(`INSERT INTO project_services (project_id,servicio,created_at) VALUES (?,?,?)`)
        .run(projectId, limpio, now());
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new Error(`"${limpio}" ya esta en la lista de este proyecto`);
      throw e;
    }
    return this.listProjectServices(projectId);
  }

  listProjectServices(projectId) {
    return this.db.prepare('SELECT * FROM project_services WHERE project_id = ? ORDER BY servicio').all(projectId);
  }

  /** Quita una ruta de la lista declarada. No retira el acceso REAL ya
   * concedido (eso es un paso de sistema aparte, irreversible desde aqui a
   * proposito): solo dice "ya no es del proyecto". */
  removeProjectPath(projectId, pathId) {
    const fila = this.db.prepare('SELECT * FROM project_paths WHERE id = ? AND project_id = ?').get(pathId, projectId);
    if (!fila) throw new Error('esa ruta no pertenece a este proyecto');
    if (fila.principal) throw new Error('la ruta principal no se puede quitar: elige antes otra como principal');
    this.db.prepare('DELETE FROM project_paths WHERE id = ?').run(pathId);
    return this.listProjectPaths(projectId);
  }

  /**
   * Otra de sus rutas pasa a ser la principal (la carpeta de trabajo, el
   * editor, el historial y los contratos legibles). La anterior queda como
   * una ruta más, que ya se puede quitar. Todo o nada.
   */
  hacerPrincipal(projectId, pathId) {
    const fila = this.db.prepare('SELECT * FROM project_paths WHERE id = ? AND project_id = ?').get(pathId, projectId);
    if (!fila) throw new Error('esa ruta no pertenece a este proyecto');
    if (fila.principal) return this.listProjectPaths(projectId);
    const anterior = (this.getProject(projectId) || {}).ruta_principal || null;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE project_paths SET principal = 0 WHERE project_id = ?').run(projectId);
      this.db.prepare('UPDATE project_paths SET principal = 1 WHERE id = ?').run(pathId);
      this.db.prepare('UPDATE projects SET ruta_principal = ?, updated_at = ? WHERE id = ?').run(fila.ruta, now(), projectId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.event('project.principal', null, { project_id: projectId, anterior, nueva: fila.ruta });
    return this.listProjectPaths(projectId);
  }

  removeProjectService(projectId, serviceId) {
    this.db.prepare('DELETE FROM project_services WHERE id = ? AND project_id = ?').run(serviceId, projectId);
    return this.listProjectServices(projectId);
  }

  /** ¿Puede este proyecto pedir el reinicio de este servicio? La pregunta que hace jaula.js antes de obedecer. */
  proyectoPuedeReiniciar(projectId, servicio) {
    return !!this.db.prepare('SELECT 1 FROM project_services WHERE project_id = ? AND servicio = ?')
      .get(projectId, servicio);
  }

  // ---------- contratos ----------
  // El contrato y la jaula son la misma cosa: lo que aqui dice que un
  // especialista puede ESCRIBIR es exactamente lo que su proximo turno
  // podra escribir en disco. rutasEscritura es un subconjunto (por id) de
  // project_paths; fichero es el .md legible que el arquitecto mantiene
  // dentro de <ruta_principal>/contracts/.
  setContract(agentId, { projectId, rutasEscritura, alcance, fichero, actualizadoPor }) {
    const ts = now();
    const existe = this.getContract(agentId);
    const json = JSON.stringify(rutasEscritura || []);
    if (existe) {
      this.db.prepare(`UPDATE contracts SET rutas_escritura=?, alcance=?, fichero=?, actualizado_por=?, updated_at=? WHERE agent_id=?`)
        .run(json, alcance || existe.alcance, fichero || existe.fichero, actualizadoPor || null, ts, agentId);
    } else {
      this.db.prepare(`INSERT INTO contracts (agent_id,project_id,rutas_escritura,alcance,fichero,actualizado_por,created_at,updated_at)
                       VALUES (?,?,?,?,?,?,?,?)`)
        .run(agentId, projectId, json, alcance || null, fichero || null, actualizadoPor || null, ts, ts);
    }
    this.event('contract.updated', agentId, { project_id: projectId, rutas: (rutasEscritura || []).length });
    return this.getContract(agentId);
  }

  getContract(agentId) {
    const c = this.db.prepare('SELECT * FROM contracts WHERE agent_id = ?').get(agentId);
    if (!c) return null;
    return { ...c, rutas_escritura: JSON.parse(c.rutas_escritura || '[]') };
  }

  // ---------- agentes ----------
  // El nombre es unico DENTRO del proyecto, no en toda la instalacion: el
  // piso Viexperu y el piso Zynervox pueden tener cada uno su "Backend".
  // Y resolveAgent/getAgentByName SIEMPRE llevan projectId: son la puerta
  // por la que un especialista encuentra a otro, y un piso no ve al de al
  // lado. Sin el projectId aqui, cualquier filtro de herramientas de mas
  // arriba seria decorativo.
  createAgent({ id, projectId, name, area, instructions, model, effort, home, workspace, avatarSeed, esArquitecto }) {
    if (!projectId) throw new Error('todo especialista nace dentro de un proyecto');
    const ts = now();
    this.db.prepare(`INSERT INTO agents
        (id,project_id,name,area,instructions,model,effort,status,home,workspace,avatar_seed,es_arquitecto,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'idle',?,?,?,?,?,?)`)
      .run(id, projectId, name, area || null, instructions, model || null, effort || null,
           home, workspace, avatarSeed || id, esArquitecto ? 1 : 0, ts, ts);
    this.event('agent.created', id, { name, area, project_id: projectId });
    return this.getAgent(id);
  }

  getAgent(id) {
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) || null;
  }

  /** Solo dentro del proyecto: es la frontera real del "piso". */
  getAgentByName(projectId, name) {
    return this.db.prepare('SELECT * FROM agents WHERE project_id = ? AND lower(name) = lower(?)')
      .get(projectId, name) || null;
  }

  /**
   * Busca un especialista QUE EL PROYECTO `projectId` puede ver.
   *
   * No admite resolver por id a ciegas: si el id pertenece a otro proyecto,
   * se devuelve null como si no existiera. Un agente de Viexperu que
   * consiga por cualquier via el id de uno de Zynervox no puede usarlo
   * para alcanzarlo: list_agents nunca se lo dara y esto se lo niega igual.
   */
  resolveAgent(projectId, ref) {
    if (!ref) return null;
    const porId = this.getAgent(ref);
    if (porId) return porId.project_id === projectId ? porId : null;
    return this.getAgentByName(projectId, ref);
  }

  listAgents(projectId, includeArchived = false) {
    const sql = includeArchived
      ? 'SELECT * FROM agents WHERE project_id = ? ORDER BY es_arquitecto DESC, created_at'
      : 'SELECT * FROM agents WHERE project_id = ? AND archived = 0 ORDER BY es_arquitecto DESC, created_at';
    return this.db.prepare(sql).all(projectId);
  }

  /** El jefe del piso: inamovible, uno por proyecto. */
  getArquitecto(projectId) {
    return this.db.prepare('SELECT * FROM agents WHERE project_id = ? AND es_arquitecto = 1 LIMIT 1').get(projectId) || null;
  }

  /** Todos los especialistas de la instalacion, de cualquier piso: solo para la barra lateral y LILIT. */
  listAllAgents(includeArchived = false) {
    const sql = includeArchived
      ? 'SELECT * FROM agents ORDER BY project_id, created_at'
      : 'SELECT * FROM agents WHERE archived = 0 ORDER BY project_id, created_at';
    return this.db.prepare(sql).all();
  }

  updateAgent(id, fields) {
    const allowed = ['name', 'area', 'instructions', 'model', 'effort', 'status',
      'session_id', 'archived', 'avatar_seed', 'avatar_color', 'notas', 'proveedor', 'recepcion'];
    const keys = Object.keys(fields);
    // Antes se filtraban en silencio los campos desconocidos: anadir una
    // columna y olvidarse de esta lista daba un guardado que decia "ok" y no
    // escribia nada. Mejor romper aqui, donde se ve, que mentir al usuario.
    const fuera = keys.filter((k) => !allowed.includes(k));
    if (fuera.length) throw new Error(`campos no permitidos en updateAgent: ${fuera.join(', ')}`);
    if (!keys.length) return this.getAgent(id);
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE agents SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), now(), id);
    return this.getAgent(id);
  }

  /** Borrado definitivo: lo usa el autodiagnostico con sus propios agentes. */
  borrarAgente(id) {
    for (const t of ['messages', 'actividad', 'turns']) {
      this.db.prepare(`DELETE FROM ${t} WHERE agent_id = ?`).run(id);
    }
    this.db.prepare('DELETE FROM mailbox WHERE from_agent = ? OR to_agent = ?').run(id, id);
    this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
  }

  // ---------- mensajes de la conversacion ----------
  addMessage(agentId, role, body, meta) {
    if (role === 'peer' && meta?.mailbox_id) {
      const existing = this.db.prepare("SELECT id FROM messages WHERE role='assistant' AND json_extract(meta,'$.mailbox_id')=? LIMIT 1").get(meta.mailbox_id);
      if (existing) return existing.id;
    }
    const ts = now();
    const info = this.db.prepare('INSERT INTO messages (agent_id, role, body, meta, created_at) VALUES (?,?,?,?,?)')
      .run(agentId, role, body, meta ? JSON.stringify(meta) : null, ts);
    const id = Number(info.lastInsertRowid);
    this.db.prepare('UPDATE messages SET conversation_id=? WHERE id=?')
      .run(this.workflow.channel(agentId, meta, role), id);
    return id;
  }

  /**
   * Mensajes de un especialista.
   *
   * Por defecto devuelve los ULTIMOS, no los primeros: una conversacion
   * larga se lee por el final. Antes cortaba por arriba con LIMIT sobre un
   * orden ascendente, asi que al pasar de 500 mensajes dejaba de verse lo
   * reciente, que es justo lo que se mira.
   */
  listMessages(agentId, { limite = 120, desde = 0 } = {}) {
    if (desde > 0) {
      // Solo lo nuevo: es lo que pide el sondeo cada pocos segundos.
      return this.db.prepare(
        'SELECT * FROM messages WHERE agent_id = ? AND id > ? ORDER BY id ASC'
      ).all(agentId, desde);
    }
    const filas = this.db.prepare(
      'SELECT * FROM messages WHERE agent_id = ? ORDER BY id DESC LIMIT ?'
    ).all(agentId, limite);
    return filas.reverse();
  }

  /** Cuantos hay en total y cual es el mas antiguo que se devolvio. */
  contarMensajes(agentId) {
    return this.db.prepare('SELECT COUNT(*) c FROM messages WHERE agent_id = ?').get(agentId).c;
  }

  /** Los anteriores a uno dado, para ir cargando hacia arriba. */
  mensajesAnteriores(agentId, antesDe, limite = 100) {
    const filas = this.db.prepare(
      'SELECT * FROM messages WHERE agent_id = ? AND id < ? ORDER BY id DESC LIMIT ?'
    ).all(agentId, antesDe, limite);
    return filas.reverse();
  }

  /** Ultimo mensaje de cada agente: con eso la interfaz sabe que hay sin leer. */
  ultimosMensajes() {
    return this.db.prepare(`
      SELECT m.agent_id, m.id, m.role, m.created_at
      FROM messages m
      JOIN (SELECT agent_id, MAX(id) AS maximo FROM messages WHERE conversation_id='user' GROUP BY agent_id) u
        ON u.agent_id = m.agent_id AND u.maximo = m.id`).all();
  }

  // ---------- buzon entre agentes ----------
  queueMail({ fromAgent, toAgent, body, chainId, hop }) {
    const ts = now();
    const info = this.db.prepare(`INSERT INTO mailbox (from_agent,to_agent,body,chain_id,hop,status,created_at)
                                  VALUES (?,?,?,?,?,'queued',?)`)
      .run(fromAgent, toAgent, body, chainId, hop, ts);
    const id = Number(info.lastInsertRowid);
    this.addMessage(fromAgent, 'assistant', body, { conversation_id: require('./workflow').pair(fromAgent, toAgent), to: toAgent, mailbox_id: id });
    this.event('mail.queued', fromAgent, { mailbox_id: id, to: toAgent, chain_id: chainId, hop });
    return id;
  }

  blockMail({ fromAgent, toAgent, body, chainId, hop, reason }) {
    const ts = now();
    const info = this.db.prepare(`INSERT INTO mailbox (from_agent,to_agent,body,chain_id,hop,status,reason,created_at)
                                  VALUES (?,?,?,?,?,'blocked',?,?)`)
      .run(fromAgent, toAgent, body, chainId, hop, reason, ts);
    this.event('mail.blocked', fromAgent, { to: toAgent, reason });
    return Number(info.lastInsertRowid);
  }

  markMailDelivered(id) {
    this.db.prepare("UPDATE mailbox SET status = 'delivered', delivered_at = ? WHERE id = ?").run(now(), id);
  }

  recentMailFrom(fromAgent, toAgent, body, windowMs) {
    const since = new Date(Date.now() - windowMs).toISOString();
    return this.db.prepare(`SELECT * FROM mailbox WHERE from_agent = ? AND to_agent = ? AND body = ? AND created_at > ?`)
      .get(fromAgent, toAgent, body, since) || null;
  }

  listMailbox(limit = 200) {
    return this.db.prepare('SELECT * FROM mailbox ORDER BY id DESC LIMIT ?').all(limit);
  }

  inboxFor(agentId, limit = 50) {
    return this.db.prepare(`SELECT * FROM mailbox WHERE to_agent = ? ORDER BY id DESC LIMIT ?`).all(agentId, limit);
  }

  // ---------- turnos ----------
  enqueueTurn({ agentId, prompt, origin, mailboxId = null, chainId = null, hop = 0, conversationId = null, taskId = null, modo = null }) {
    const info = this.db.prepare(`INSERT INTO turns (agent_id,prompt,origin,mailbox_id,chain_id,hop,status,created_at)
                                  VALUES (?,?,?,?,?,?,'pending',?)`)
      .run(agentId, prompt, origin, mailboxId, chainId, hop, now());
    const id = Number(info.lastInsertRowid);
    const channel = conversationId || this.workflow.channel(agentId, mailboxId ? { mailbox_id: mailboxId } : null, origin === 'peer' ? 'peer' : 'user');
    this.db.prepare('UPDATE turns SET conversation_id=?,task_id=?,modo=? WHERE id=?').run(channel, taskId, modo === 'plan' || modo === 'revision' ? modo : null, id);
    this.event('turn.queued', agentId, { turn_id: id, origin });
    return id;
  }

  /**
   * Turnos listos para salir: los pendientes de siempre y los que quedaron
   * esperando cuota y ya cumplieron su espera. Los primeros van antes por
   * orden de id, que es el orden en que los pediste.
   */
  nextPendingTurns(limit) {
    return this.db.prepare(
      `SELECT * FROM turns
        WHERE status = 'pending'
           OR (status = 'esperando_cuota' AND proximo_intento <= ?)
        ORDER BY id ASC LIMIT ?`).all(now(), limit);
  }

  /** Cola independiente: un candidato por agente, sin bloquear por mensajes duplicados. */
  nextPendingForProject(projectId, limit) {
    return this.db.prepare(`SELECT * FROM (
      SELECT t.*, ROW_NUMBER() OVER (PARTITION BY t.agent_id ORDER BY t.id) AS posicion
      FROM turns t JOIN agents a ON a.id=t.agent_id
      WHERE a.project_id=? AND a.archived=0
        AND (t.status='pending' OR (t.status='esperando_cuota' AND t.proximo_intento <= ?))
        AND NOT EXISTS (SELECT 1 FROM turns r WHERE r.agent_id=t.agent_id AND r.status='running')
    ) WHERE posicion=1 ORDER BY id LIMIT ?`).all(projectId, now(), limit);
  }

  queueCounts(projectId = null) {
    return this.db.prepare(`SELECT
      COALESCE(SUM(t.status='running'),0) AS running,
      COALESCE(SUM(t.status='pending' OR (t.status='esperando_cuota' AND t.proximo_intento <= ?)),0) AS pending,
      COALESCE(SUM(t.status='esperando_cuota'),0) AS waiting
      FROM turns t JOIN agents a ON a.id=t.agent_id
      WHERE a.archived=0 AND (? IS NULL OR a.project_id=?)`).get(now(), projectId, projectId);
  }

  /** Aparca un turno hasta una hora concreta en vez de darlo por perdido. */
  esperarCuota(id, proximo, motivo, detalle = null) {
    this.cerrarIntento(id, 'esperando_cuota', detalle);
    const t = this.db.prepare('SELECT reintentos, espera_desde FROM turns WHERE id = ?').get(id);
    this.db.prepare(
      `UPDATE turns SET status = 'esperando_cuota', proximo_intento = ?,
                        reintentos = ?, espera_desde = ?, error = ?
       WHERE id = ?`)
      .run(proximo, ((t && t.reintentos) || 0) + 1,
           (t && t.espera_desde) || now(), motivo, id);
  }

  /** Turnos aparcados, para pintarlos en la interfaz. */
  turnosEnEspera() {
    return this.db.prepare(
      "SELECT * FROM turns WHERE status = 'esperando_cuota' ORDER BY proximo_intento ASC").all();
  }

  runningCount() {
    return this.db.prepare("SELECT COUNT(*) AS c FROM turns WHERE status = 'running'").get().c;
  }

  /** Turnos en marcha de UN piso: el tope de concurrencia es por proyecto, no solo global. */
  runningCountForProject(projectId) {
    return this.db.prepare(
      `SELECT COUNT(*) AS c FROM turns t JOIN agents a ON a.id = t.agent_id
        WHERE t.status = 'running' AND a.project_id = ?`
    ).get(projectId).c;
  }

  agentHasRunningTurn(agentId) {
    return this.db.prepare("SELECT COUNT(*) AS c FROM turns WHERE status = 'running' AND agent_id = ?").get(agentId).c > 0;
  }

  /**
   * La compactacion en marcha de un especialista, o null. Con ella la pantalla
   * bloquea su chat mientras resume la conversacion. Solo cuenta la que corre:
   * una en cola puede esperar cupo o cuota un buen rato y bloquear el chat
   * todo ese tiempo seria peor que no avisar.
   */
  compactacionDe(agentId) {
    const t = this.db.prepare(
      `SELECT id, started_at FROM turns WHERE agent_id = ? AND origin = 'compactar'
        AND status = 'running' ORDER BY id DESC LIMIT 1`).get(agentId);
    return t ? { turno: t.id, desde: t.started_at || null } : null;
  }

  /** Borrador de un chat: { texto, actualizado } (texto vacio si no hay). */
  borrador(clave) {
    const r = this.db.prepare('SELECT texto, updated_at FROM borradores WHERE clave = ?').get(clave);
    return { texto: r ? r.texto : '', actualizado: r ? r.updated_at : null };
  }

  /** Guarda el borrador; vacio (o solo espacios) lo borra. */
  guardarBorrador(clave, texto) {
    const t = String(texto || '').slice(0, Store.MAX_BORRADOR);
    if (!t.trim()) { this.borrarBorrador(clave); return this.borrador(clave); }
    this.db.prepare(`INSERT INTO borradores (clave, texto, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(clave) DO UPDATE SET texto = excluded.texto, updated_at = excluded.updated_at`).run(clave, t, now());
    return this.borrador(clave);
  }

  borrarBorrador(clave) {
    this.db.prepare('DELETE FROM borradores WHERE clave = ?').run(clave);
  }

  cerrarIntento(id, status, detalle = null) {
    this.db.prepare("UPDATE turn_runs SET ended_at=?,status=?,detalle=COALESCE(?,detalle),proveedor=COALESCE(?,proveedor),modelo=COALESCE(?,modelo) WHERE turn_id=? AND ended_at IS NULL")
      .run(now(), status, detalle ? JSON.stringify(detalle) : null, detalle?.proveedor || null, detalle?.modelo || null, id);
  }

  markTurnRunning(id, { proveedor = null, modelo = null } = {}) {
    this.db.prepare("UPDATE turns SET status = 'running', started_at = ? WHERE id = ?").run(now(), id);
    this.db.prepare("INSERT INTO turn_runs(turn_id,started_at,status,proveedor,modelo) VALUES (?,?,'running',?,?)")
      .run(id, now(), proveedor, modelo);
    const turn = this.getTurn(id);
    if (turn?.task_id) this.db.prepare("UPDATE work_tasks SET turn_id=?,status=CASE WHEN status='attention' THEN status ELSE 'running' END,updated_at=? WHERE id=? AND owner_id=? AND status NOT IN ('done','cancelled')")
      .run(id, now(), turn.task_id, turn.agent_id);
  }

  finishTurn(id, { status, result, error, cost, numTurns, sessionId, uso, proveedor, modelo, modelUsage }) {
    this.cerrarIntento(id, status, { uso, modelUsage, cost_usd: cost ?? null, proveedor, modelo });
    const turn = this.getTurn(id);
    if (turn && sessionId) this.workflow.saveSession(turn.agent_id, turn.conversation_id, sessionId);
    // Los tokens se guardan aqui y no en otro sitio porque es el unico
    // momento en que se conocen: el proveedor los entrega al cerrar el turno.
    const u = uso || {};
    this.db.prepare(`UPDATE turns SET status = ?, result = ?, error = ?, cost_usd = ?, num_turns = ?,
                       session_id = ?, tok_entrada = ?, tok_salida = ?, tok_cache = ?,
                       proveedor = ?, modelo = ?, ended_at = ?
                     WHERE id = ?`)
      .run(status, result || null, error || null, cost ?? null, numTurns ?? null, sessionId || null,
        u.input_tokens ?? null, u.output_tokens ?? null,
        (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) || null,
        proveedor || null, modelo || null, now(), id);
    if (turn) this.workflow.finish(turn, status, result, error);
    // Turno del especialista revisor (fase 4): sus hallazgos se guardan aqui,
    // el unico sitio por el que pasan todos los finales (bien, error, parado).
    if (turn && turn.modo === 'revision' && this.revisor) {
      try { this.revisor.alTerminar(turn, status, result, error); } catch (e) { this.event('revisor.error', turn.agent_id, { turn_id: id, error: e.message }); }
    }
    // Tareas programadas (fase 5): su resultado y el disparador «un turno falla».
    if (turn && this.programadas) {
      try { this.programadas.alTerminarTurno(turn, status, result, error); } catch (e) { this.event('programada.error', turn.agent_id, { turn_id: id, error: e.message }); }
    }
  }

  /**
   * Gasto y consumo por especialista.
   *
   * Dos monedas distintas a proposito: los dolares solo los informa Claude,
   * los tokens los dan ambos. Para comparar proveedores sirven los tokens;
   * para saber lo que te cuesta, los dolares.
   */
  informeUso({ dias = 7, zona = 'UTC', projectId = null } = {}) {
    const desde = new Date(Date.now() - dias * 86400000).toISOString();
    const filas = this.db.prepare(`
      SELECT a.id, a.name, a.archived,
             COALESCE(t.proveedor, a.proveedor, 'claude') prov,
             COUNT(*)                                turnos,
             SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END) hechos,
             COALESCE(SUM(t.cost_usd), 0)            coste,
             COALESCE(SUM(t.tok_entrada), 0)         entrada,
             COALESCE(SUM(t.tok_salida), 0)          salida,
             COALESCE(SUM(t.tok_cache), 0)           cache,
             MAX(t.ended_at)                         ultimo
        FROM turns t JOIN agents a ON a.id = t.agent_id
       WHERE t.created_at >= ? AND t.ended_at IS NOT NULL
         AND (? IS NULL OR a.project_id=?)
       GROUP BY a.id, prov
       ORDER BY coste DESC, entrada DESC`).all(desde, projectId, projectId);

    return filas.map((f) => {
      // Cuantos turnos de este especialista traian coste. Si ninguno, el
      // cero no significa "gratis" sino "su proveedor no lo informa", y
      // mezclarlos en el total enganaria.
      const conCoste = this.db.prepare(
        'SELECT COUNT(*) c FROM turns WHERE agent_id = ? AND cost_usd > 0'
      ).get(f.id).c;
      return {
        ...f,
        archived: !!f.archived,
        costeConocido: conCoste > 0,
        // Lo util para decidir a quien mover de proveedor no es el total,
        // sino lo que cuesta cada vez que trabaja.
        costePorTurno: f.turnos ? f.coste / f.turnos : 0,
        // La lectura de cache tambien es contexto procesado: dejarla fuera
        // da la impresion de que un turno largo consumio ocho tokens.
        tokens: f.entrada + f.cache + f.salida
      };
    });
  }

  /** Gasto por dia, para ver la tendencia. */
  gastoPorDia(dias = 14, projectId = null) {
    const desde = new Date(Date.now() - dias * 86400000).toISOString();
    return this.db.prepare(`
      SELECT substr(created_at, 1, 10) dia,
             COUNT(*) turnos,
             COALESCE(SUM(cost_usd), 0) coste,
             COALESCE(SUM(tok_entrada), 0) + COALESCE(SUM(tok_salida), 0) tokens
        FROM turns WHERE created_at >= ? AND ended_at IS NOT NULL
         AND (? IS NULL OR agent_id IN (SELECT id FROM agents WHERE project_id=?))
       GROUP BY dia ORDER BY dia DESC`).all(desde, projectId, projectId);
  }

  getTurn(id) {
    return this.db.prepare('SELECT * FROM turns WHERE id = ?').get(id) || null;
  }

  listTurns(limit = 100) {
    return this.db.prepare('SELECT * FROM turns ORDER BY id DESC LIMIT ?').all(limit);
  }

  // Recupera turnos que quedaron 'running' tras un reinicio del servicio.
  recoverStaleTurns() {
    const stale = this.db.prepare("SELECT id FROM turns WHERE status = 'running'").all();
    if (stale.length) {
      for (const t of stale) this.cerrarIntento(t.id, 'interrupted');
      this.db.prepare("UPDATE turns SET status = 'error', error = 'interrumpido por reinicio del servicio', ended_at = ? WHERE status = 'running'")
        .run(now());
      this.db.prepare("UPDATE agents SET status = 'idle' WHERE status = 'working'").run();
    }
    return stale.length;
  }

  // ---------- reservas de archivos ----------
  claim(paths, agentId, note) {
    const taken = [];
    const done = [];
    for (const p of paths) {
      const existing = this.db.prepare('SELECT * FROM claims WHERE path = ?').get(p);
      if (existing && existing.agent_id !== agentId) { taken.push({ path: p, agent_id: existing.agent_id }); continue; }
      this.db.prepare('INSERT OR REPLACE INTO claims (path, agent_id, note, created_at) VALUES (?,?,?,?)')
        .run(p, agentId, note || null, now());
      done.push(p);
    }
    this.event('claim', agentId, { claimed: done, rejected: taken });
    return { claimed: done, rejected: taken };
  }

  release(paths, agentId) {
    const released = [];
    for (const p of paths) {
      const existing = this.db.prepare('SELECT * FROM claims WHERE path = ?').get(p);
      if (existing && existing.agent_id === agentId) {
        this.db.prepare('DELETE FROM claims WHERE path = ?').run(p);
        released.push(p);
      }
    }
    this.event('claim.release', agentId, { released });
    return released;
  }

  listClaims() {
    return this.db.prepare('SELECT * FROM claims ORDER BY created_at').all();
  }

  releaseAllFor(agentId) {
    this.db.prepare('DELETE FROM claims WHERE agent_id = ?').run(agentId);
  }
}

// Un borrador es texto escrito a mano: 100 KB sobra y evita llenar la base.
Store.MAX_BORRADOR = 100000;

module.exports = { Store, now, uid };

'use strict';
/**
 * Chat de sistema: un agente autonomo con control total del servidor.
 *
 * No pertenece a ningun proyecto ni pasa por especialistas o Jefe Maestro.
 * El usuario habla directamente con un CLI (Claude Code o Codex) que corre
 * como el usuario del servicio, sin jaula y con sudo libre: es root.
 *
 * Decisiones que conviene no deshacer sin pensarlo:
 *
 * - Cada turno corre en su PROPIA unidad transitoria de systemd
 *   (systemd-run), fuera del servicio codex-web y de su blindaje. Si el
 *   agente reinicia codex-web —lo mas probable que toque— no se corta a si
 *   mismo. La salida va a un archivo que este modulo lee segun crece; al
 *   arrancar, los turnos que seguian vivos se vuelven a enganchar.
 *
 * - La conversacion vive en una carpeta FIJA del chat (CLAUDE_CONFIG_DIR y
 *   CODEX_HOME propios), no en la de la cuenta. Antes de cada turno se copia
 *   ahi la credencial de la cuenta elegida y al terminar, si el CLI la
 *   renovo, se devuelve a su origen. Asi se cambia de cuenta sin perder el
 *   hilo, y una renovacion de token no deja inservible la cuenta original.
 *
 * - Todo queda registrado: cada turno (cuenta, modelo, esfuerzo, tokens,
 *   coste) y cada accion del agente (comando, salida, codigo de salida) en
 *   la base, mas una copia diaria en JSONL y la salida cruda de cada turno.
 *   Un agente con root puede borrar cualquier registro local: esto deja
 *   constancia, no es a prueba de un root que quiera ocultarse.
 *
 * - Si la cuenta se queda sin cuota y el chat lo permite, el turno se repite
 *   solo con la siguiente cuenta del mismo proveedor que tenga cuota.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const proveedores = require('./proveedores');
const navegador = require('./navegador');
const habitos = require('./habitos');
const { cuandoVuelve } = require('./cuota');
const { explicarSesion } = require('./cuentas');
const claves = require('./claves');
const consumo = require('./consumo');
const salud = require('./salud-cuentas');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sistema_chats (
  id            TEXT PRIMARY KEY,
  titulo        TEXT NOT NULL,
  proveedor     TEXT NOT NULL,
  modelo        TEXT,
  esfuerzo      TEXT,
  cuenta_id     TEXT NOT NULL DEFAULT 'instalacion',
  auto_cuenta   INTEGER NOT NULL DEFAULT 1,
  sesion_claude TEXT,
  sesion_codex  TEXT,
  sesion_deepseek TEXT,
  sesion_quotum TEXT,
  archived      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sistema_mensajes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    TEXT NOT NULL,
  rol        TEXT NOT NULL,          -- usuario | agente | sistema
  texto      TEXT NOT NULL,
  turno_id   INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sistema_mensajes_chat ON sistema_mensajes(chat_id, id);
CREATE TABLE IF NOT EXISTS sistema_turnos (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id       TEXT NOT NULL,
  intento       INTEGER NOT NULL DEFAULT 1,
  unidad        TEXT,
  pid           INTEGER,
  proveedor     TEXT NOT NULL,
  modelo        TEXT,
  esfuerzo      TEXT,
  cuenta_id     TEXT,
  cuenta_etiqueta TEXT,
  estado        TEXT NOT NULL,       -- en_curso | ok | error | detenido | sin_cuota
  prompt        TEXT NOT NULL,
  error         TEXT,
  sesion_id     TEXT,
  tokens_entrada INTEGER,
  tokens_salida  INTEGER,
  tokens_cache   INTEGER,
  coste_usd     REAL,
  salida        TEXT,                -- archivo con la salida cruda del CLI
  leido         INTEGER NOT NULL DEFAULT 0,
  contexto      TEXT,                -- credencial instalada y cuentas probadas (JSON)
  tipo          TEXT,                -- null = mensaje normal | compactar
  inicio        TEXT NOT NULL,
  fin           TEXT
);
CREATE INDEX IF NOT EXISTS idx_sistema_turnos_chat ON sistema_turnos(chat_id, id);
CREATE INDEX IF NOT EXISTS idx_sistema_turnos_estado ON sistema_turnos(estado);
CREATE TABLE IF NOT EXISTS sistema_acciones (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  turno_id   INTEGER NOT NULL,
  chat_id    TEXT NOT NULL,
  ref        TEXT,
  tipo       TEXT NOT NULL,          -- comando | herramienta | texto | archivo
  herramienta TEXT,
  entrada    TEXT,
  salida     TEXT,
  codigo     INTEGER,
  es_error   INTEGER NOT NULL DEFAULT 0,
  inicio     TEXT NOT NULL,
  fin        TEXT
);
CREATE INDEX IF NOT EXISTS idx_sistema_acciones_chat ON sistema_acciones(chat_id, id);
CREATE INDEX IF NOT EXISTS idx_sistema_acciones_ref ON sistema_acciones(turno_id, ref);
`;

const ESFUERZOS_CLAUDE = ['low', 'medium', 'high', 'xhigh', 'max'];
// Cada proveedor guarda su conversacion a su manera: una columna por cada uno.
const COL_SESION = { claude: 'sesion_claude', codex: 'sesion_codex', deepseek: 'sesion_deepseek', quotum: 'sesion_quotum' };
const MAX_SALIDA = 20000;          // caracteres de salida guardados por accion
const MAX_INTENTOS = 6;            // cambios de cuenta por mensaje, como mucho
const INSTALACION = 'instalacion';
// Encabezado de la lista de archivos adjuntos dentro del prompt (tambien sirve
// para recuperar las imagenes al reintentar con otra cuenta).
const MARCA_ADJUNTOS = 'Archivos adjuntos (abrelos con tu herramienta de lectura):';
const EXT_IMAGEN = /\.(png|jpe?g|gif|webp|bmp)$/i;
// Compactar: Claude entiende /compact sobre su sesion; Codex no tiene ese
// comando en «exec» y se compacta por su app-server (thread/compact/start).
const COMPACTAR = 'compactar';
const PROMPT_COMPACTAR = '/compact';
const MAX_COMPACTAR_MS = 15 * 60 * 1000;

const ahora = () => new Date().toISOString();
const recortar = (s, n = MAX_SALIDA) => {
  const t = typeof s === 'string' ? s : (s == null ? '' : JSON.stringify(s));
  return t.length > n ? t.slice(0, n) + `\n… [${t.length - n} caracteres mas en la salida cruda del turno]` : t;
};
const hashArchivo = (f) => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return null; }
};

/** Mismo criterio que el orquestador: el CLI avisa en ingles. */
function esLimiteDeCuota(error) {
  const t = String(error || '');
  return /hit your \d+-hour limit/i.test(t) || /usage limit/i.test(t) || /rate.?limit/i.test(t) ||
    /\bquota\b/i.test(t) || /limit reached/i.test(t) || /resets? \d{1,2}(:\d{2})?\s*(am|pm)/i.test(t);
}

function archivoCredencial(proveedor, dir) {
  return proveedor === 'codex' ? path.join(dir, 'auth.json') : path.join(dir, '.credentials.json');
}

// ------------------------------------------------------------- lanzadores

/**
 * Lanzador de produccion: una unidad transitoria de systemd por turno, con
 * la salida a archivo. Sobrevive a un reinicio de codex-web.
 */
class LanzadorSystemd {
  constructor({ sudo = 'sudo', systemdRun = 'systemd-run', systemctl = 'systemctl', env = '/usr/bin/env', graciaMs = 8000 } = {}) {
    this.sudo = sudo; this.systemdRun = systemdRun; this.systemctl = systemctl;
    // Con SELinux, una unidad que ejecuta directamente un binario sin
    // etiqueta de programa (el claude.exe de node_modules) se queda en init_t
    // y no puede abrir conexiones: el CLI ve ECONNREFUSED. /usr/bin/env es
    // bin_t y hace la transicion al dominio normal de servicio.
    this.env = env;
    this.graciaMs = graciaMs;
    this.nombre = 'systemd';
  }
  _exec(args, timeout = 20000) {
    return new Promise((resolve) => execFile(this.sudo, ['-n', ...args], { timeout }, (err, stdout, stderr) =>
      resolve({ ok: !err, codigo: err ? (err.code ?? 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') })));
  }
  async lanzar({ unidad, bin, args, env, cwd, salida, errores }) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const gid = typeof process.getgid === 'function' ? process.getgid() : null;
    // Sin --no-block: systemd-run vuelve cuando la unidad ya esta activa, y
    // el vigilante no la confunde con una que ya termino.
    const a = [this.systemdRun, '--unit', unidad, '--collect', '--quiet',
      '-p', `WorkingDirectory=${cwd}`,
      '-p', `StandardOutput=append:${salida}`,
      '-p', `StandardError=append:${errores}`];
    if (uid !== null) a.push('--uid', String(uid));
    if (gid !== null) a.push('--gid', String(gid));
    for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== null) a.push('--setenv', `${k}=${v}`);
    a.push('--', ...(this.env ? [this.env] : []), bin, ...args);
    const r = await this._exec(a);
    if (!r.ok) {
      const detalle = (r.stderr || r.stdout).trim();
      // Sin la regla de --system-chat, sudo pide contraseña: decir qué falta.
      if (/password is required|contrase.a|a terminal is required|no tty present|not allowed to execute|may not run sudo/i.test(detalle)) {
        throw new Error('El chat de sistema no está activado en este servidor: el usuario del servicio no tiene sudo sin contraseña. '
          + 'Se activa reinstalando con «sudo ./install.sh --system-chat» (equivale a dar root a codex-web). '
          + `Detalle: ${detalle.slice(0, 200)}`);
      }
      throw new Error(`systemd-run fallo (${r.codigo}): ${detalle.slice(0, 400)}`);
    }
    return { unidad, pid: null };
  }
  async vivo(turno) {
    if (!turno.unidad) return false;
    const r = await new Promise((resolve) => execFile(this.systemctl, ['is-active', `${turno.unidad}.service`],
      { timeout: 10000 }, (err, stdout) => resolve(String(stdout || '').trim())));
    if (r === 'active' || r === 'activating' || r === 'deactivating' || r === 'reloading') return true;
    // Margen al arrancar: una unidad recien pedida puede figurar aun como
    // inactiva. Despues, inactiva o desconocida (--collect) es que termino.
    const edad = Date.now() - Date.parse(turno.inicio || 0);
    return r !== 'failed' && edad >= 0 && edad < this.graciaMs;
  }
  async detener(turno) {
    if (!turno.unidad) return;
    await this._exec([this.systemctl, 'stop', `${turno.unidad}.service`], 60000);
  }
}

/**
 * Lanzador sin systemd: proceso desacoplado con la salida a archivo. Para
 * hosts sin systemd y para las pruebas. No sobrevive a un reinicio del
 * propio codex-web si este mata su grupo de procesos.
 */
class LanzadorDirecto {
  constructor() { this.nombre = 'directo'; }
  async lanzar({ unidad, bin, args, env, cwd, salida, errores }) {
    const out = fs.openSync(salida, 'a');
    const err = fs.openSync(errores, 'a');
    const child = spawn(bin, args, { cwd, env, detached: true, stdio: ['ignore', out, err], windowsHide: true });
    fs.closeSync(out); fs.closeSync(err);
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    return { unidad, pid: child.pid };
  }
  async vivo(turno) {
    if (!turno.pid) return false;
    try { process.kill(turno.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  }
  async detener(turno) {
    if (!turno.pid) return;
    try { process.kill(process.platform === 'win32' ? turno.pid : -turno.pid, 'SIGTERM'); }
    catch { try { process.kill(turno.pid, 'SIGTERM'); } catch { /* ya no estaba */ } }
  }
}

// --------------------------------------------------------------- el modulo

class Sistema {
  /**
   * @param {object} o
   * @param {object} o.cfg       configuracion de la instalacion
   * @param {object} o.store     Store (db.js)
   * @param {object} [o.lanzador] LanzadorSystemd | LanzadorDirecto (o uno de pruebas)
   * @param {object} [o.binarios] { claude: {bin, pre:[]}, codex: {...} } para pruebas
   * @param {number} [o.intervaloMs] cada cuanto se lee la salida de los turnos vivos
   */
  constructor({ cfg, store, lanzador, binarios, intervaloMs = 700 }) {
    this.cfg = cfg;
    this.store = store;
    this.db = store.db;
    this.base = cfg.sistemaDir || path.join(cfg.dataDir, 'sistema');
    this.dirRegistro = cfg.sistemaRegistroDir || path.join(this.base, 'registro');
    this.lanzador = lanzador || (this._usarSystemd() ? new LanzadorSystemd() : new LanzadorDirecto());
    // sistemaBinarios en la configuracion solo sirve para probar con un CLI falso.
    this.binarios = binarios || cfg.sistemaBinarios || {};
    this.intervaloMs = intervaloMs;
    this.vivos = new Map();      // turnoId -> { bolsa, final, resto, ultimoLimite }
    this.agotadas = new Map();   // `${proveedor}:${cuentaId}` -> ms hasta que vuelve la cuota
    this.reloj = null;
    this.ocupado = false;
    this.compactaciones = new Map();   // turnoId -> proceso del app-server de Codex
  }

  _usarSystemd() {
    if (this.cfg.sistemaLanzador === 'directo') return false;
    if (this.cfg.sistemaLanzador === 'systemd') return true;
    return process.platform === 'linux' && fs.existsSync('/run/systemd/system');
  }

  /** Crea tablas y carpetas, y vuelve a enganchar los turnos que seguian vivos. */
  iniciar() {
    this.db.exec(SCHEMA);
    // Instalaciones anteriores: la columna tipo llego despues de la tabla.
    const cols = this.db.prepare('PRAGMA table_info(sistema_turnos)').all().map((c) => c.name);
    if (!cols.includes('tipo')) this.db.exec('ALTER TABLE sistema_turnos ADD COLUMN tipo TEXT');
    const colsChat = this.db.prepare('PRAGMA table_info(sistema_chats)').all().map((c) => c.name);
    if (!colsChat.includes('sesion_deepseek')) this.db.exec('ALTER TABLE sistema_chats ADD COLUMN sesion_deepseek TEXT');
    if (!colsChat.includes('sesion_quotum')) this.db.exec('ALTER TABLE sistema_chats ADD COLUMN sesion_quotum TEXT');
    fs.mkdirSync(this.base, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.dirRegistro, { recursive: true, mode: 0o700 });
    for (const t of this.db.prepare("SELECT * FROM sistema_turnos WHERE estado='en_curso'").all()) {
      // La compactacion de Codex corre dentro de este proceso (app-server por
      // stdio), no en una unidad aparte: si el servicio se reinicio, murio con el.
      if (t.tipo === COMPACTAR && t.proveedor === 'codex') {
        this._cerrar(t, { estado: 'error', error: 'compactacion interrumpida por un reinicio del servicio' });
        this._mensaje(t.chat_id, 'sistema', 'La compactación se interrumpió porque el servicio se reinició. La conversación sigue como estaba: puedes volver a compactar.', t.id);
        continue;
      }
      let ctx = {};
      try { ctx = JSON.parse(t.contexto || '{}'); } catch { /* sin contexto */ }
      this.vivos.set(t.id, { bolsa: {}, final: null, resto: '', reenganchado: true, credencial: ctx.credencial || null, probadas: ctx.probadas || [t.cuenta_id], ...this._pagoDe(t) });
      this._registrar({ tipo: 'turno.reenganchado', chat_id: t.chat_id, turno_id: t.id, unidad: t.unidad });
    }
    // Reservas de turnos que ya no existen (corte del servicio).
    if (typeof this.store.reservarCuenta === 'function') for (const c of this.store.listarCuentas()) this._soltarCuenta(`pool:${c.id}`);
    // Lo ya leido de un turno reenganchado se vuelve a interpretar desde el
    // principio para reconstruir el estado (sesion, texto); las acciones ya
    // guardadas no se duplican porque se buscan por su referencia.
    for (const id of this.vivos.keys()) this.db.prepare('UPDATE sistema_turnos SET leido=0 WHERE id=?').run(id);
    this.reloj = setInterval(() => { this.vigilar().catch((e) => console.warn('[sistema]', e.message)); }, this.intervaloMs);
    if (this.reloj.unref) this.reloj.unref();
    return this;
  }

  parar() { if (this.reloj) clearInterval(this.reloj); this.reloj = null; }

  // ------------------------------------------------------------ opciones

  /** Proveedores, modelos, esfuerzos y cuentas que se pueden elegir. */
  opciones() {
    const lista = proveedores.disponibles(this.cfg, { sistema: true }).map((p) => ({
      ...p,
      esfuerzos: p.nombre === 'claude' ? ESFUERZOS_CLAUDE : (p.esfuerzos || []),
      cuentas: this.cuentas(p.nombre).map(({ dir, ...c }) => c)
    }));
    return { proveedores: lista, lanzador: this.lanzador.nombre, host: os.hostname(), navegador: navegador.disponible(this.cfg) };
  }

  /** Boton «Navegador»: abre el Chrome de Sistema o lo trae al frente. */
  async abrirNavegador() {
    if (!navegador.disponible(this.cfg)) throw Object.assign(new Error('No hay navegador en esta instalacion (falta Chrome o Edge).'), { http: 409 });
    const perfil = navegador.dirPerfil(this.cfg);
    const yaAbierto = !!(await navegador.puerto(perfil));
    const p = await navegador.asegurar({ bin: navegador.rutaNavegador(this.cfg), perfil });
    if (yaAbierto) await navegador.alFrente(p).catch(() => {});
    this._registrar({ tipo: 'navegador.abrir', ya_abierto: yaAbierto });
    return { ok: true, yaAbierto };
  }

  /** Boton «Iniciar sesion»: el mismo perfil, como Chrome normal (sin control). */
  async navegadorSesion(url) {
    if (!navegador.disponible(this.cfg)) throw Object.assign(new Error('No hay navegador en esta instalacion (falta Chrome o Edge).'), { http: 409 });
    if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
    const r = await navegador.abrirParaSesion({ bin: navegador.rutaNavegador(this.cfg), perfil: navegador.dirPerfil(this.cfg), url: url || undefined });
    this._registrar({ tipo: 'navegador.sesion', ...r });
    return { ok: true, ...r };
  }

  async estadoNavegador() {
    if (!navegador.disponible(this.cfg)) return { disponible: false };
    return { disponible: true, estado: await navegador.estado(navegador.dirPerfil(this.cfg)) };
  }

  /**
   * Cuentas usables por un proveedor: la sesion de la instalacion, las del
   * pool y las sesiones de cada proyecto. Solo las que tienen credencial.
   * `dir` es donde vive HOY la credencial de esa cuenta (su origen).
   */
  cuentas(proveedor) {
    // Las de pago por API key, siempre al final: nunca salen elegidas por defecto.
    const dePago = [];
    const out = [];
    const vistos = new Set();
    const agregar = (c) => {
      const real = path.resolve(c.dir);
      if (vistos.has(real)) return;
      vistos.add(real);
      const f = archivoCredencial(proveedor, c.dir);
      if (!fs.existsSync(f)) return;
      const ag = this.agotadas.get(`${proveedor}:${c.id}`);
      out.push({ ...c, agotada_hasta: ag && ag > Date.now() ? new Date(ag).toISOString() : null });
    };
    const dirInstalacion = proveedor === 'codex'
      ? (this.cfg.sessionDirCodex || path.join(this.cfg.dataDir, 'session-codex'))
      : this.cfg.sessionDir;
    if (dirInstalacion && !claves.soloClave(proveedor)) agregar({ id: INSTALACION, etiqueta: 'Sesion de la instalacion', origen: 'instalacion', dir: dirInstalacion });
    const pool = typeof this.store.listarCuentas === 'function' ? this.store.listarCuentas() : [];
    for (const c of pool) {
      if (c.proveedor !== proveedor || c.estado === 'conectando') continue;
      if (claves.esClave(c)) {
        if (claves.tiene(c)) dePago.push({ id: `pool:${c.id}`, etiqueta: c.etiqueta, email: null, plan: c.plan, origen: 'pool', dir: c.session_dir, clave: true, ...claves.resumen(this.store, this.cfg, c) });
        continue;
      }
      let dir = c.session_dir;
      // Asignada a un proyecto: la credencial al dia esta en el proyecto.
      if (c.estado === 'asignada' && c.project_id) {
        const p = this.store.getProject(c.project_id);
        if (p && p.session_dir) dir = p.session_dir;
      }
      agregar({ id: `pool:${c.id}`, etiqueta: c.etiqueta, email: c.cuenta_email || null, plan: c.plan || null, origen: 'pool', dir,
        fuera: c.remota || null, caducada: (salud.deCuenta(this.store, c) || {}).estado === 'caducada' });
    }
    const proyectos = typeof this.store.listProjects === 'function' ? this.store.listProjects() : [];
    for (const p of proyectos) {
      if (!p.session_dir || claves.soloClave(proveedor)) continue;
      agregar({ id: `proyecto:${p.id}`, etiqueta: `Proyecto ${p.name}`, origen: 'proyecto', dir: p.session_dir });
    }
    return [...out, ...dePago];
  }

  /** La que se usa cuando no hay una elegida: nunca una de pago, salvo donde solo hay de esas (DeepSeek, quotum). */
  _cuentaPorDefecto(proveedor) {
    const puede = this.cuentas(proveedor).filter((c) => (!c.clave || claves.soloClave(proveedor)) && !c.fuera);
    return puede.find((c) => !c.caducada) || puede[0] || null;
  }

  /** Lo que hace falta para medir y cerrar un turno de pago tras un reinicio del servicio. */
  _pagoDe(t) {
    const chat = this.getChat(t.chat_id);
    const pago = claves.retomar(this.store, `sistema:${t.id}`, chat && chat[COL_SESION[t.proveedor]]);
    return pago ? { pago, tapar: claves.tapador(pago) } : {};
  }

  _cuenta(proveedor, id) {
    return this.cuentas(proveedor).find((c) => c.id === id) || null;
  }

  // --------------------------------------------------------------- chats

  _validar({ proveedor, modelo, esfuerzo }) {
    const p = proveedores.DE_SISTEMA[proveedor];
    if (!p || (proveedor === 'quotum' && this.cfg.quotum !== true)) throw new Error(`proveedor desconocido: ${proveedor}`);
    const esfuerzos = proveedor === 'claude' ? ESFUERZOS_CLAUDE : (p.esfuerzos || []);
    if (esfuerzo && !esfuerzos.includes(esfuerzo)) throw new Error(`esfuerzo no admitido por ${proveedor}: ${esfuerzo}`);
    if (modelo && !/^[A-Za-z0-9._:\[\]-]{1,80}$/.test(modelo)) throw new Error('nombre de modelo invalido');
  }

  crearChat({ titulo, proveedor = proveedores.POR_DEFECTO, modelo = null, esfuerzo = null, cuentaId = INSTALACION, autoCuenta = true } = {}) {
    this._validar({ proveedor, modelo, esfuerzo });
    const id = 'sis-' + crypto.randomUUID();
    const t = ahora();
    this.db.prepare(`INSERT INTO sistema_chats (id,titulo,proveedor,modelo,esfuerzo,cuenta_id,auto_cuenta,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, String(titulo || 'Chat de sistema').slice(0, 120), proveedor,
      modelo || null, esfuerzo || null, cuentaId || INSTALACION, autoCuenta ? 1 : 0, t, t);
    this._registrar({ tipo: 'chat.creado', chat_id: id, proveedor, modelo, esfuerzo, cuenta_id: cuentaId });
    return this.getChat(id);
  }

  getChat(id) {
    return this.db.prepare('SELECT * FROM sistema_chats WHERE id=?').get(id) || null;
  }

  listarChats({ archivados = false } = {}) {
    return this.db.prepare(`SELECT c.*,
        (SELECT estado FROM sistema_turnos t WHERE t.chat_id=c.id ORDER BY t.id DESC LIMIT 1) AS ultimo_estado,
        (SELECT COUNT(*) FROM sistema_mensajes m WHERE m.chat_id=c.id) AS mensajes
      FROM sistema_chats c WHERE c.archived = ? ORDER BY c.updated_at DESC`).all(archivados ? 1 : 0);
  }

  actualizarChat(id, campos = {}) {
    const chat = this.getChat(id);
    if (!chat) throw new Error('chat no encontrado');
    const cambios = {};
    if (campos.titulo !== undefined) cambios.titulo = String(campos.titulo || '').trim().slice(0, 120) || chat.titulo;
    for (const k of ['proveedor', 'modelo', 'esfuerzo']) if (campos[k] !== undefined) cambios[k] = campos[k] || null;
    if (campos.cuentaId !== undefined) cambios.cuenta_id = campos.cuentaId || INSTALACION;
    if (campos.autoCuenta !== undefined) cambios.auto_cuenta = campos.autoCuenta ? 1 : 0;
    if (campos.archived !== undefined) cambios.archived = campos.archived ? 1 : 0;
    const final = { ...chat, ...cambios };
    if (!final.proveedor) throw new Error('falta proveedor');
    // Al cambiar de proveedor, el modelo y el esfuerzo del anterior no valen.
    if (cambios.proveedor && cambios.proveedor !== chat.proveedor) {
      if (campos.modelo === undefined) final.modelo = cambios.modelo = null;
      if (campos.esfuerzo === undefined) final.esfuerzo = cambios.esfuerzo = null;
    }
    this._validar(final);
    const keys = Object.keys(cambios);
    if (!keys.length) return chat;
    this.db.prepare(`UPDATE sistema_chats SET ${keys.map((k) => `${k}=?`).join(',')}, updated_at=? WHERE id=?`)
      .run(...keys.map((k) => cambios[k]), ahora(), id);
    this._registrar({ tipo: 'chat.actualizado', chat_id: id, cambios });
    return this.getChat(id);
  }

  /**
   * Borra un chat para siempre: conversacion, turnos, adjuntos y su carpeta.
   * Lo hecho en el equipo no se deshace, y quedan el registro diario y el
   * gasto de las cuentas de pago (gasto_claves): si no, borrar reiniciaria el
   * limite del dia. Primero la carpeta: si algo la tiene abierta el chat sigue
   * en la lista y se puede repetir.
   */
  borrarChat(id) {
    const chat = this.getChat(id);
    if (!chat) throw Object.assign(new Error('chat no encontrado'), { http: 404 });
    if (this.turnoActivo(id)) throw Object.assign(new Error('el agente esta trabajando en este chat; detenlo antes de borrarlo'), { http: 409 });
    try { fs.rmSync(this._dirChat(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch (e) { throw Object.assign(new Error(`no se pudieron borrar los archivos del chat (${e.code || e.message}); puede que algun programa los tenga abiertos. Prueba otra vez en un momento`), { http: 409 }); }
    this.db.exec('BEGIN');
    try {
      for (const tabla of ['sistema_acciones', 'sistema_mensajes', 'sistema_turnos']) this.db.prepare(`DELETE FROM ${tabla} WHERE chat_id=?`).run(id);
      this.db.prepare('DELETE FROM sistema_chats WHERE id=?').run(id);
      this.store.borrarBorrador(`sistema:${id}`);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this._registrar({ tipo: 'chat.borrado', chat_id: id, titulo: chat.titulo });
    return { ok: true };
  }

  mensajes(chatId, { desde = 0, limite = 300 } = {}) {
    return this.db.prepare('SELECT * FROM sistema_mensajes WHERE chat_id=? AND id>? ORDER BY id LIMIT ?').all(chatId, desde, limite);
  }

  acciones(chatId, { desde = 0, limite = 500 } = {}) {
    return this.db.prepare('SELECT * FROM sistema_acciones WHERE chat_id=? AND id>? ORDER BY id LIMIT ?').all(chatId, desde, limite);
  }

  turnos(chatId, { limite = 50 } = {}) {
    return this.db.prepare('SELECT * FROM sistema_turnos WHERE chat_id=? ORDER BY id DESC LIMIT ?').all(chatId, limite);
  }

  turno(id) { return this.db.prepare('SELECT * FROM sistema_turnos WHERE id=?').get(id) || null; }

  turnoActivo(chatId) {
    return this.db.prepare("SELECT * FROM sistema_turnos WHERE chat_id=? AND estado='en_curso' ORDER BY id DESC LIMIT 1").get(chatId) || null;
  }

  /** Lo que la pagina necesita en cada sondeo. */
  estado(chatId, { desdeMensaje = 0, desdeAccion = 0 } = {}) {
    const chat = this.getChat(chatId);
    if (!chat) return null;
    const cuenta = this._cuenta(chat.proveedor, chat.cuenta_id);
    let limites = [];
    if (chat.cuenta_id.startsWith('pool:') && typeof this.store.listarLimitesCuenta === 'function') {
      limites = this.store.listarLimitesCuenta(chat.cuenta_id.slice(5), chat.proveedor);
    } else if (chat.cuenta_id.startsWith('proyecto:') && typeof this.store.listarLimites === 'function') {
      limites = this.store.listarLimites(chat.cuenta_id.slice(9), chat.proveedor);
    } else if (chat.cuenta_id === INSTALACION && chat.proveedor === 'claude' && typeof this.store.listarLimites === 'function') {
      limites = this.store.listarLimites();
    }
    return {
      chat,
      cuenta: cuenta ? (({ dir, ...c }) => c)(cuenta) : null,
      limites,
      activo: this.turnoActivo(chatId),
      mensajes: this.mensajes(chatId, { desde: desdeMensaje }),
      acciones: this.acciones(chatId, { desde: desdeAccion })
    };
  }

  // ------------------------------------------------------------- turnos

  /** El usuario escribe: se guarda el mensaje y se lanza el agente. */
  /**
   * `adjuntos`: nombres de archivos ya subidos a este chat (guardarAdjunto).
   * Solo se aceptan los que existen en la carpeta de adjuntos del propio chat:
   * la ruta la pone el servidor, nunca el navegador.
   */
  async enviar(chatId, texto, adjuntos = []) {
    const chat = this.getChat(chatId);
    if (!chat) throw Object.assign(new Error('chat no encontrado'), { http: 404 });
    if (chat.archived) throw Object.assign(new Error('el chat esta archivado'), { http: 409 });
    const limpio = String(texto || '').trim();
    const archivos = (Array.isArray(adjuntos) ? adjuntos : []).slice(0, 20)
      .map((n) => this.rutaAdjunto(chatId, n)).filter(Boolean);
    if (!limpio && !archivos.length) throw Object.assign(new Error('mensaje vacio'), { http: 400 });
    if (this.turnoActivo(chatId)) throw Object.assign(new Error('el agente ya esta trabajando en este chat; espera o detenlo'), { http: 409 });
    const visible = archivos.length
      ? `${limpio}${limpio ? '\n\n' : ''}📎 ${archivos.map((r) => path.basename(r)).join(' · ')}` : limpio;
    const prompt = archivos.length
      ? `${limpio || 'Revisa los archivos adjuntos.'}\n\n${MARCA_ADJUNTOS}\n${archivos.map((r) => `- ${r}`).join('\n')}` : limpio;
    const msg = this._mensaje(chatId, 'usuario', visible, null);
    this.store.borrarBorrador(`sistema:${chatId}`);   // enviado: que no reaparezca en otro dispositivo
    this.db.prepare('UPDATE sistema_chats SET updated_at=? WHERE id=?').run(ahora(), chatId);
    const turno = await this._lanzar(chat, prompt, { intento: 1, probadas: [] });
    return { mensaje: msg, turno };
  }

  _dirAdjuntos(chatId) { return path.join(this._dirChat(chatId), 'adjuntos'); }

  /** Guarda un archivo subido al chat; el nombre ya viene saneado. */
  guardarAdjunto(chatId, nombre, datos) {
    if (!this.getChat(chatId)) throw Object.assign(new Error('chat no encontrado'), { http: 404 });
    if (!datos || !datos.length) throw Object.assign(new Error('archivo vacio'), { http: 400 });
    const dir = this._dirAdjuntos(chatId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sello = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    let final = `${sello}-${nombre}`;
    for (let n = 1; fs.existsSync(path.join(dir, final)); n++) final = `${sello}-${n}-${nombre}`;
    const ruta = path.join(dir, final);
    fs.writeFileSync(ruta, datos, { mode: 0o600 });
    this._registrar({ tipo: 'adjunto', chat_id: chatId, archivo: final, bytes: datos.length });
    return { nombre: final, ruta, bytes: datos.length, esImagen: EXT_IMAGEN.test(final) };
  }

  /** Ruta de un adjunto de este chat, o null si el nombre no es uno suyo. */
  rutaAdjunto(chatId, nombre) {
    const n = String(nombre || '');
    if (!n || n !== path.basename(n) || n.startsWith('.')) return null;
    const ruta = path.join(this._dirAdjuntos(chatId), n);
    return fs.existsSync(ruta) && fs.statSync(ruta).isFile() ? ruta : null;
  }

  /** Imagenes adjuntas que cita un prompt (para pasarlas a Codex con --image). */
  _imagenesDe(chat, prompt) {
    const i = String(prompt).indexOf(MARCA_ADJUNTOS);
    if (i < 0) return [];
    const dir = this._dirAdjuntos(chat.id);
    return String(prompt).slice(i).split('\n')
      .map((l) => (l.startsWith('- ') ? l.slice(2).trim() : ''))
      .filter((r) => r && path.dirname(r) === dir && EXT_IMAGEN.test(r) && fs.existsSync(r));
  }

  async detener(chatId) {
    const t = this.turnoActivo(chatId);
    if (!t) return { ok: true, sinTurno: true };
    // La compactacion de Codex es un proceso de este servicio, no una unidad.
    const app = this.compactaciones.get(t.id);
    if (app) { app.detenido = true; try { app.kill(); } catch { /* ya habia salido */ } this.compactaciones.delete(t.id); }
    await this.lanzador.detener(t).catch(() => {});
    // Se lee lo que quedara en la salida antes de cerrar.
    await this._leer(this.turno(t.id)).catch(() => {});
    const st = this.vivos.get(t.id);
    if (st) this._devolverCredencial(t, st);
    const coste = st && st.pago ? claves.cerrar(this.store, st.pago, null) : undefined;
    this.vivos.delete(t.id);
    this._cerrar(t, { estado: 'detenido', error: 'detenido por el usuario', coste_usd: coste });
    this._mensaje(chatId, 'sistema', 'Turno detenido por el usuario.', t.id);
    return { ok: true, turno: this.turno(t.id) };
  }

  _mensaje(chatId, rol, texto, turnoId) {
    const r = this.db.prepare('INSERT INTO sistema_mensajes (chat_id,rol,texto,turno_id,created_at) VALUES (?,?,?,?,?)')
      .run(chatId, rol, String(texto), turnoId, ahora());
    this._registrar({ tipo: 'mensaje', chat_id: chatId, turno_id: turnoId, rol, texto: recortar(texto, 4000) });
    return this.db.prepare('SELECT * FROM sistema_mensajes WHERE id=?').get(Number(r.lastInsertRowid));
  }

  _dirChat(chatId) { return path.join(this.base, 'chats', chatId); }

  _binario(proveedor) {
    // DeepSeek y quotum usan el programa de Claude.
    const o = this.binarios[claves.soloClave(proveedor) ? 'claude' : proveedor];
    if (o) return { bin: o.bin, pre: o.pre || [] };
    const bin = proveedores.DE_SISTEMA[proveedor].binario(this.cfg);
    return bin ? { bin, pre: [] } : null;
  }

  _promptSistema() {
    const host = os.hostname();
    return [
      `Eres el administrador autonomo del servidor ${host}. El usuario te habla desde el chat de sistema de codex-web.`,
      'Tienes control total: ejecuta como root con "sudo" (sin contrasena) cualquier comando, en cualquier carpeta o ruta.',
      'Actua de forma autonoma: no pidas permiso ni confirmacion; decide, ejecuta, comprueba el resultado y continua hasta terminar.',
      'No perteneces a ningun proyecto ni hay especialistas: haces el trabajo tu mismo.',
      'Tu turno corre en una unidad systemd propia: puedes reiniciar codex-web u otros servicios sin cortarte.',
      'Todo lo que haces queda registrado. Al terminar, resume en espanol que hiciste, que cambio y como comprobarlo.',
      ...(navegador.disponible(this.cfg) ? [
        'Tienes un navegador web: el Chrome del usuario para este chat, con su propio perfil y sus sesiones iniciadas (correo, universidad, sus webs).',
        'El usuario lo ve en su pantalla mientras lo usas. Manejalo con las herramientas navegador_* (abrir, ver, clic, escribir, tecla, desplazar, seleccionar, captura, pestanas, atras, esperar):',
        'mira la pagina con navegador_ver antes de actuar y usa los numeros [n] que devuelve. Si una web pide iniciar sesion, no la inicies tu: pide al usuario que pulse «Iniciar sesion» en Sistema (abre el mismo navegador sin tu control, porque Google y otras webs lo bloquean si esta controlado), que entre en su cuenta y que cierre esa ventana; despues sigue.'
      ] : [])
    ].join('\n');
  }

  /** Reglas comunes de trabajo (rtk, busqueda y estilo), las mismas que los especialistas. */
  _habitos(prov) {
    return [
      'HABITOS DE TRABAJO',
      habitos.reconocimiento(this.cfg),
      habitos.busqueda(prov),
      habitos.estilo(this.cfg),
      habitos.diagramas(this.cfg)
    ].filter(Boolean).join('\n\n');
  }

  /**
   * Skills por defecto en la carpeta del CLI del chat y, para Codex, los
   * habitos en el AGENTS.md de su CODEX_HOME. A Codex el prompt de sistema
   * solo le llega en el primer turno (va delante del mensaje); el AGENTS.md
   * lo lee en cada arranque, asi que tambien llega a los chats ya empezados.
   * Se reescribe en cada turno: un cambio de configuracion se aplica solo.
   */
  _prepararHabitos(prov, dirs) {
    const dir = dirs[prov];
    habitos.sembrarSkills(dir, this.cfg);
    if (prov !== 'codex') return;
    try {
      fs.writeFileSync(path.join(dir, 'AGENTS.md'),
        `<!-- Lo escribe codex-web en cada turno del chat de Sistema: los cambios se pierden. -->\n\n${this._habitos('codex')}\n`);
    } catch { /* ayuda, no requisito */ }
  }

  /** Servidor MCP del navegador para este turno, o null si no hay navegador. */
  _mcpNavegador() {
    return navegador.disponible(this.cfg) ? navegador.configMcp(this.cfg) : null;
  }

  _plan(chat, prompt, dirs, { tipo = null } = {}) {
    const prov = chat.proveedor;
    const dirCli = dirs[prov];
    const b = this._binario(prov);
    if (!b) throw new Error(proveedores.DE_SISTEMA[prov].faltaBinario);
    const sesion = chat[COL_SESION[prov]];
    // quotum, a prueba, no recibe el control total de Sistema: su carpeta y poco mas.
    const acotado = prov === 'quotum' ? proveedores.DE_SISTEMA.quotum : null;
    if (acotado && this.cfg.quotum !== true) throw new Error('quotum está apagado en esta instalación.');
    const limites = acotado && acotado.limites(this.cfg, this._dirAdjuntos(chat.id));
    const sistema = acotado ? acotado.prompt(this.cfg) : this._promptSistema();
    // Carpeta de trabajo del turno: la raiz del disco (el administrador no
    // pertenece a ningun proyecto).
    const raiz = limites ? limites.cwd : process.platform === 'win32' ? `${process.env.SystemDrive || 'C:'}\\` : '/';
    // Compactar no usa herramientas: sin navegador.
    const mcp = tipo === COMPACTAR || limites ? null : this._mcpNavegador();
    let args;
    if (prov === 'codex' && tipo === COMPACTAR) {
      // «exec» no sabe compactar: se habla con su app-server (_compactarCodex).
      args = ['app-server'];
    } else if (prov === 'codex') {
      args = ['exec'];
      if (sesion) args.push('resume', sesion);
      args.push('--json', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check');
      // «exec resume» no admite -C (codex-cli 0.174: "unexpected argument
      // '-C'"): al reanudar, la carpeta la fija cwd, que es la misma.
      if (!sesion) args.push('-C', raiz);
      if (mcp) {
        const toml = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
        args.push('-c', `mcp_servers.navegador.command=${toml(mcp.command)}`,
          '-c', `mcp_servers.navegador.args=[${mcp.args.map(toml).join(',')}]`,
          '-c', 'mcp_servers.navegador.tool_timeout_sec=120',
          ...Object.entries(mcp.env).flatMap(([k, v]) => ['-c', `mcp_servers.navegador.env.${k}=${toml(v)}`]));
      }
      if (chat.modelo) args.push('--model', chat.modelo);
      if (chat.esfuerzo) args.push('-c', `model_reasoning_effort="${chat.esfuerzo}"`);
      // Las imagenes adjuntas van tambien como imagen (Codex las ve, no solo la ruta).
      for (const img of this._imagenesDe(chat, prompt)) args.push(`--image=${img}`);
      args.push(sesion ? prompt : `${sistema}\n\n---\n\n${prompt}`);
    } else {
      args = ['-p', prompt, '--output-format', 'stream-json', '--verbose',
        ...(limites ? limites.args : ['--permission-mode', 'bypassPermissions']),
        '--append-system-prompt', limites ? sistema : `${sistema}\n\n${this._habitos('claude')}`];
      if (claves.soloClave(prov)) args.push('--model', proveedores.DE_SISTEMA[prov].modeloCli(chat.modelo));
      else if (chat.modelo) args.push('--model', chat.modelo);
      if (chat.esfuerzo) args.push('--effort', chat.esfuerzo);
      if (sesion) args.push('--resume', sesion);
      if (mcp) {
        const archivo = path.join(dirCli, 'mcp-navegador.json');
        fs.writeFileSync(archivo, JSON.stringify({ mcpServers: { navegador: mcp } }, null, 2), { mode: 0o600 });
        args.push('--mcp-config', archivo);
      }
    }
    const nodeDir = path.dirname(process.execPath);
    const PATH = [nodeDir, '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']
      .filter((d, i, a) => a.indexOf(d) === i).join(path.delimiter);
    const env = {
      // rtk delante si esta fuera de esas carpetas (o en Windows, por si el PATH del servicio no lo trae).
      PATH: habitos.pathConRtk(this.cfg, process.platform === 'win32' ? process.env.PATH : PATH),
      // El HOME real del usuario (su .ssh, su .gitconfig), no el de datos
      // que el servicio codex-web se pone a si mismo.
      HOME: (() => { try { return os.userInfo().homedir; } catch { return process.env.HOME || os.homedir(); } })(),
      LANG: process.env.LANG || 'C.UTF-8',
      V4_SISTEMA_CHAT: chat.id
    };
    if (prov === 'codex') env.CODEX_HOME = dirs.codex;
    else env.CLAUDE_CONFIG_DIR = dirCli;
    if (process.platform === 'win32') Object.assign(env, { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP });
    return { bin: b.bin, args: [...b.pre, ...args], env, cwd: raiz };
  }

  /** Elige la cuenta, instala su credencial en el chat y lanza el turno. */
  async _lanzar(chat, prompt, { intento, probadas, tipo = null }) {
    const prov = chat.proveedor;
    let cuenta = this._cuenta(prov, chat.cuenta_id);
    if (!cuenta) {
      // La cuenta elegida ya no existe o no tiene credencial: se avisa y,
      // si se puede, se usa otra en vez de fallar sin mas.
      const otra = this._cuentaPorDefecto(prov);
      if (!otra) {
        const t = this._insertarTurno(chat, prompt, intento, null, tipo);
        this._cerrar(t, { estado: 'error', error: `No hay ninguna cuenta de ${prov} con sesion iniciada.` });
        this._mensaje(chat.id, 'sistema', claves.soloClave(prov) ? `No hay ninguna cuenta de ${proveedores.DE_SISTEMA[prov].etiqueta}. Créala en Orquestador → Cuentas con tu API key.`
          : `No hay ninguna cuenta de ${prov} con sesion iniciada. Conecta una en Cuentas.${this.cuentas(prov).length ? ' Hay una de pago por API key, pero no la uso si no la eliges tú en «Cuenta».' : ''}`, t.id);
        return this.turno(t.id);
      }
      this._mensaje(chat.id, 'sistema', `La cuenta elegida no esta disponible; uso "${otra.etiqueta}".`, null);
      cuenta = otra;
      this.db.prepare('UPDATE sistema_chats SET cuenta_id=? WHERE id=?').run(cuenta.id, chat.id);
      chat = this.getChat(chat.id);
    }

    const dirChat = this._dirChat(chat.id);
    const dirs = { claude: path.join(dirChat, 'claude'), codex: path.join(dirChat, 'codex'), deepseek: path.join(dirChat, 'deepseek'), quotum: path.join(dirChat, 'quotum'), turnos: path.join(dirChat, 'turnos') };
    for (const p of ['deepseek', 'quotum']) if (prov !== p) delete dirs[p];
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    this._prepararHabitos(prov, dirs);

    const t = this._insertarTurno(chat, prompt, intento, cuenta, tipo);
    const salida = path.join(dirs.turnos, `${t.id}.jsonl`);
    const errores = path.join(dirs.turnos, `${t.id}.err`);
    fs.writeFileSync(salida, ''); fs.writeFileSync(errores, '');

    // Una cuenta del baul: antes de usarla se mira si la tiene otra instalacion
    // del equipo y se trae su sesion al dia; mientras dure el turno es de esta.
    if (cuenta.id.startsWith('pool:') && !cuenta.clave && typeof this.store.reservarCuenta === 'function') {
      if (typeof this.store.antesDeUsar === 'function') await this.store.antesDeUsar().catch(() => {});
      if ((this.turno(t.id) || {}).estado !== 'en_curso') return this.turno(t.id);   // lo detuvo (y quiza borro el chat) mientras
      cuenta = this._cuenta(prov, cuenta.id) || cuenta;
      if (cuenta.fuera) {
        const error = `La cuenta «${cuenta.etiqueta}» se está usando ahora en «${cuenta.fuera}». Espera a que termine o elige otra.`;
        this._cerrar(t, { estado: 'error', error });
        this._mensaje(chat.id, 'sistema', error, t.id);
        return this.turno(t.id);
      }
      this.store.reservarCuenta(cuenta.id.slice(5), 'sistema');
    }

    // Por API key no se copia nada al chat: se comprueban los limites y la
    // clave se lee de la cuenta al lanzar.
    let pago = null;
    if (cuenta.clave) {
      try { pago = claves.abrir(this.store, this.cfg, this.store.getCuenta(cuenta.id.slice(5)), { origen: `sistema:${t.id}`, sesion: chat[COL_SESION[prov]] }); }
      catch (e) {
        this._cerrar(t, { estado: 'error', error: e.message });
        this._mensaje(chat.id, 'sistema', e.message, t.id);
        return this.turno(t.id);
      }
    }

    // Credencial de la cuenta -> carpeta fija del chat.
    const origen = archivoCredencial(prov, cuenta.dir);
    const destino = archivoCredencial(prov, dirs[prov]);
    const credencial = pago ? null : { origen, destino, hashOrigen: hashArchivo(origen) };
    // Sin restos de una suscripcion usada antes en este chat: el CLI no debe ni verla.
    if (pago) fs.rmSync(destino, { force: true });
    if (credencial) try {
      const tmp = destino + '.nuevo';
      fs.copyFileSync(origen, tmp); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, destino);
      credencial.hashCopia = hashArchivo(destino);
    } catch (e) {
      this._cerrar(t, { estado: 'error', error: `No se pudo instalar la credencial de "${cuenta.etiqueta}": ${e.message}` });
      this._mensaje(chat.id, 'sistema', `No se pudo usar la cuenta "${cuenta.etiqueta}": ${e.message}`, t.id);
      return this.turno(t.id);
    }

    let plan;
    try {
      plan = this._plan(chat, prompt, dirs, { tipo });
      if (pago) claves.aplicar(plan, pago);
    } catch (e) {
      if (pago) claves.cerrar(this.store, pago, null);
      this._cerrar(t, { estado: 'error', error: e.message });
      this._mensaje(chat.id, 'sistema', e.message, t.id);
      return this.turno(t.id);
    }

    if (tipo === COMPACTAR && prov === 'codex') {
      this.db.prepare('UPDATE sistema_turnos SET contexto=? WHERE id=?')
        .run(JSON.stringify({ credencial, probadas: [...new Set([...probadas, cuenta.id])] }), t.id);
      this._registrar({ tipo: 'turno.inicio', chat_id: chat.id, turno_id: t.id, intento, proveedor: prov,
        cuenta_id: cuenta.id, cuenta: cuenta.etiqueta, lanzador: 'app-server', prompt: PROMPT_COMPACTAR });
      this._compactarCodex(t, chat, plan, credencial);
      return this.turno(t.id);
    }

    const unidad = `codex-sistema-${t.id}-${crypto.randomBytes(3).toString('hex')}`;
    const todas = [...new Set([...probadas, cuenta.id])];
    this.vivos.set(t.id, { bolsa: {}, final: null, resto: '', credencial, probadas: todas, ...(pago ? { pago, tapar: claves.tapador(pago) } : {}) });
    this.db.prepare('UPDATE sistema_turnos SET unidad=?, salida=?, contexto=? WHERE id=?')
      .run(unidad, salida, JSON.stringify({ credencial, probadas: todas }), t.id);
    this._registrar({
      tipo: 'turno.inicio', chat_id: chat.id, turno_id: t.id, intento, unidad, proveedor: prov,
      modelo: chat.modelo, esfuerzo: chat.esfuerzo, cuenta_id: cuenta.id, cuenta: cuenta.etiqueta,
      lanzador: this.lanzador.nombre, prompt: recortar(prompt, 4000)
    });
    try {
      const r = await this.lanzador.lanzar({ unidad, bin: plan.bin, args: plan.args, env: plan.env, cwd: plan.cwd, salida, errores });
      if (r && r.pid) this.db.prepare('UPDATE sistema_turnos SET pid=? WHERE id=?').run(r.pid, t.id);
    } catch (e) {
      this.vivos.delete(t.id);
      if (pago) claves.cerrar(this.store, pago, null);
      this._cerrar(t, { estado: 'error', error: e.message });
      this._mensaje(chat.id, 'sistema', `No se pudo lanzar el agente: ${e.message}`, t.id);
    }
    return this.turno(t.id);
  }

  _insertarTurno(chat, prompt, intento, cuenta, tipo = null) {
    const r = this.db.prepare(`INSERT INTO sistema_turnos
      (chat_id,intento,proveedor,modelo,esfuerzo,cuenta_id,cuenta_etiqueta,estado,prompt,tipo,inicio)
      VALUES (?,?,?,?,?,?,?,'en_curso',?,?,?)`).run(chat.id, intento, chat.proveedor, chat.modelo, chat.esfuerzo,
      cuenta ? cuenta.id : null, cuenta ? cuenta.etiqueta : null, prompt, tipo, ahora());
    return this.turno(Number(r.lastInsertRowid));
  }

  // ----------------------------------------------------------- compactar

  /**
   * Boton «Compactar»: el agente resume su conversacion para liberar contexto
   * y sigue en el mismo hilo. Mientras dura, el chat cuenta como trabajando
   * (no admite mensajes) y la pagina lo tapa con la capa de «compactando».
   */
  async compactar(chatId) {
    const chat = this.getChat(chatId);
    if (!chat) throw Object.assign(new Error('chat no encontrado'), { http: 404 });
    if (chat.archived) throw Object.assign(new Error('el chat esta archivado'), { http: 409 });
    if (this.turnoActivo(chatId)) throw Object.assign(new Error('el agente esta trabajando en este chat; espera a que termine o detenlo'), { http: 409 });
    const sesion = chat[COL_SESION[chat.proveedor]];
    if (!sesion) throw Object.assign(new Error('este chat todavia no tiene conversacion que compactar con este proveedor'), { http: 409 });
    this._mensaje(chatId, 'sistema', 'Compactando la conversación: el agente la resume para liberar contexto y conserva lo importante.', null);
    this.db.prepare('UPDATE sistema_chats SET updated_at=? WHERE id=?').run(ahora(), chatId);
    const turno = await this._lanzar(chat, PROMPT_COMPACTAR, { intento: 1, probadas: [], tipo: COMPACTAR });
    return { turno };
  }

  /**
   * Codex compactado por su app-server: JSON-RPC por lineas en stdio, el
   * mismo protocolo que ya usa la consulta de cuota (codex-usage.js).
   * initialize → thread/resume → thread/compact/start, y se espera a que el
   * turno de compactacion termine. Corre dentro de este proceso.
   */
  _compactarCodex(t, chat, plan, credencial) {
    const hilo = chat.sesion_codex;
    let child = null;
    let acabado = false;
    let compactado = false;
    let buffer = '';
    let stderr = '';
    let siguiente = 1;
    const pendientes = new Map();

    const terminar = (error) => {
      if (acabado) return;
      acabado = true;
      clearTimeout(reloj);
      try { if (child) child.kill(); } catch { /* ya habia salido */ }
      this.compactaciones.delete(t.id);
      this._devolverCredencial(t, { credencial });
      const actual = this.turno(t.id);
      // Lo detuvo el usuario: detener() ya cierra el turno y lo dice.
      if ((child && child.detenido) || !actual || actual.estado !== 'en_curso') return;
      if (error) {
        this._cerrar(t, { estado: 'error', error: recortar(error, 2000) });
        this._mensaje(t.chat_id, 'sistema', `No se pudo compactar: ${recortar(error, 600)}`, t.id);
      } else {
        this._cerrar(t, { estado: 'ok', sesion_id: hilo });
        this._mensaje(t.chat_id, 'sistema', 'Conversación compactada. El agente conserva un resumen de lo hablado y sigue en el mismo hilo.', t.id);
      }
    };
    const reloj = setTimeout(() => terminar('Codex no terminó de compactar en 15 minutos.'), MAX_COMPACTAR_MS);
    if (reloj.unref) reloj.unref();

    try {
      child = spawn(plan.bin, plan.args, { cwd: plan.cwd, env: plan.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) { terminar(e.message); return; }
    // Sin guardar su pid en el turno: el lanzador lo trataria como un turno
    // suyo (y en Linux mataria por grupo de procesos). Lo para detener().
    this.compactaciones.set(t.id, child);

    const escribir = (o) => { if (!acabado && child.stdin.writable) child.stdin.write(JSON.stringify(o) + '\n'); };
    const pedir = (method, params) => new Promise((res, rej) => {
      const id = siguiente++;
      pendientes.set(id, { res, rej });
      escribir({ jsonrpc: '2.0', id, method, params });
    });

    child.stdout.on('data', (trozo) => {
      buffer += trozo.toString('utf8');
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const linea = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        if (!linea.trim()) continue;
        let msg;
        try { msg = JSON.parse(linea); } catch { continue; }
        if (msg.id !== undefined && !msg.method && pendientes.has(msg.id)) {
          const { res, rej } = pendientes.get(msg.id);
          pendientes.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || 'error de Codex')); else res(msg.result);
          continue;
        }
        // Una peticion del servidor (aprobaciones): compactar no ejecuta nada,
        // asi que se rechaza para que no se quede esperando respuesta.
        if (msg.id !== undefined && msg.method) {
          escribir({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no admitido al compactar' } });
          continue;
        }
        const p = msg.params || {};
        if (msg.method === 'thread/compacted') compactado = true;
        else if (msg.method === 'item/completed' && p.item && p.item.type === 'contextCompaction') compactado = true;
        else if (msg.method === 'turn/completed') {
          const turno = p.turn || {};
          if (turno.status === 'failed') terminar((turno.error && turno.error.message) || 'Codex no pudo compactar');
          else if (compactado || turno.status === 'completed') terminar(null);
          else terminar(`el turno de compactación terminó sin compactar (${turno.status || 'sin estado'})`);
        } else if (msg.method === 'error' && !p.willRetry) {
          terminar((p.error && p.error.message) || 'error de Codex al compactar');
        }
      }
    });
    child.stderr.on('data', (c) => { stderr = (stderr + c.toString('utf8')).slice(-2000); });
    // Escribir a un proceso que acaba de morir da EPIPE: sin este oyente
    // tumbaria el servicio entero. El cierre lo cuenta 'exit'.
    child.stdin.on('error', () => {});
    child.on('error', (e) => terminar(e.message));
    child.on('exit', (codigo) => terminar(compactado ? null
      : `codex app-server se cerró antes de terminar (código ${codigo})${stderr.trim() ? ': ' + stderr.trim().slice(-300) : ''}`));

    (async () => {
      try {
        await pedir('initialize', { capabilities: {}, clientInfo: { name: 'codex-web-v7', title: 'Codex Web v7 - compactar chat de sistema', version: '1.0.0' } });
        escribir({ jsonrpc: '2.0', method: 'initialized', params: {} });
        const reanudar = { threadId: hilo, cwd: plan.cwd };
        if (chat.modelo) reanudar.model = chat.modelo;
        await pedir('thread/resume', reanudar);
        await pedir('thread/compact/start', { threadId: hilo });
      } catch (e) { terminar(e.message); }
    })();
  }

  // ---------------------------------------------------- lectura de salida

  /** Una pasada: lee lo nuevo de cada turno vivo y cierra los que acabaron. */
  async vigilar() {
    if (this.ocupado) return;
    this.ocupado = true;
    try {
      for (const id of [...this.vivos.keys()]) {
        const t = this.turno(id);
        if (!t || t.estado !== 'en_curso') { this.vivos.delete(id); continue; }
        const vivo = await this.lanzador.vivo(t).catch(() => false);
        await this._leer(t);
        // Llego a su maximo de gasto: se para y se cierra en la pasada siguiente.
        const st = this.vivos.get(id);
        if (vivo && st && st.excedido && !st.final && !st.parando) { st.parando = true; await this.lanzador.detener(t).catch(() => {}); }
        if (!vivo) {
          await this._leer(this.turno(id));    // lo ultimo que escribio al morir
          await this._terminar(this.turno(id));
        }
      }
    } finally { this.ocupado = false; }
  }

  async _leer(t) {
    if (!t || !t.salida) return;
    const st = this.vivos.get(t.id) || { bolsa: {}, final: null, resto: '' };
    if (!this.vivos.has(t.id)) this.vivos.set(t.id, st);
    let tam;
    try { tam = fs.statSync(t.salida).size; } catch { return; }
    if (tam <= t.leido) return;
    const fd = fs.openSync(t.salida, 'r');
    const buf = Buffer.alloc(tam - t.leido);
    try { fs.readSync(fd, buf, 0, buf.length, t.leido); } finally { fs.closeSync(fd); }
    this.db.prepare('UPDATE sistema_turnos SET leido=? WHERE id=?').run(tam, t.id);
    const texto = st.resto + buf.toString('utf8');
    const lineas = texto.split('\n');
    st.resto = lineas.pop();
    for (const l of lineas) {
      const s = st.tapar ? st.tapar(l.trim()) : l.trim();
      if (!s) continue;
      let ev;
      try { ev = JSON.parse(s); } catch { continue; }
      this._evento(t, st, ev);
    }
  }

  _accion(t, { ref, tipo, herramienta, entrada }) {
    if (ref) {
      const ya = this.db.prepare('SELECT id FROM sistema_acciones WHERE turno_id=? AND ref=?').get(t.id, ref);
      if (ya) return ya.id;
    }
    const r = this.db.prepare(`INSERT INTO sistema_acciones (turno_id,chat_id,ref,tipo,herramienta,entrada,inicio)
      VALUES (?,?,?,?,?,?,?)`).run(t.id, t.chat_id, ref || null, tipo, herramienta || null, recortar(entrada), ahora());
    this._registrar({ tipo: 'accion.inicio', chat_id: t.chat_id, turno_id: t.id, ref, accion: tipo, herramienta, entrada: recortar(entrada, 8000) });
    return Number(r.lastInsertRowid);
  }

  _resultadoAccion(t, ref, { salida, codigo = null, esError = false }) {
    const a = this.db.prepare('SELECT * FROM sistema_acciones WHERE turno_id=? AND ref=?').get(t.id, ref);
    if (!a || a.fin) return;
    this.db.prepare('UPDATE sistema_acciones SET salida=?, codigo=?, es_error=?, fin=? WHERE id=?')
      .run(recortar(salida), codigo, esError ? 1 : 0, ahora(), a.id);
    this._registrar({ tipo: 'accion.fin', chat_id: t.chat_id, turno_id: t.id, ref, codigo, es_error: !!esError, salida: recortar(salida, 8000) });
  }

  _evento(t, st, ev) {
    const prov = proveedores.DE_SISTEMA[t.proveedor];
    if (t.proveedor === 'codex') prov.recolectar(ev, st.bolsa);
    if (prov.esFinal(ev)) st.final = ev;
    if (st.pago && st.pago.anotar(ev)) st.excedido = true;
    const limite = prov.limiteDe(ev);
    if (limite) {
      st.ultimoLimite = limite;
      this._guardarLimite(t, limite);
    }

    if (t.proveedor !== 'codex') {
      if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) st.bolsa.sesion = ev.session_id;
      const contenido = (ev.message && Array.isArray(ev.message.content)) ? ev.message.content : [];
      if (ev.type === 'assistant') {
        for (const c of contenido) {
          if (c.type === 'tool_use') {
            const esBash = /^bash$/i.test(c.name || '');
            const entrada = esBash && c.input ? c.input.command : c.input;
            this._accion(t, { ref: c.id, tipo: esBash ? 'comando' : 'herramienta', herramienta: c.name, entrada });
          } else if (c.type === 'text' && c.text && c.text.trim()) {
            // Claude manda cada bloque en su propio evento con el mismo id de
            // mensaje: la referencia lleva el contenido para no confundirlos.
            const h = crypto.createHash('sha1').update(c.text).digest('hex').slice(0, 12);
            this._accion(t, { ref: `${ev.message.id || 'msg'}:${h}`, tipo: 'texto', entrada: c.text });
          }
        }
      }
      if (ev.type === 'user') {
        for (const c of contenido) {
          if (c.type !== 'tool_result') continue;
          const salida = Array.isArray(c.content)
            ? c.content.map((x) => (x && x.type === 'text' ? x.text : JSON.stringify(x))).join('\n')
            : c.content;
          this._resultadoAccion(t, c.tool_use_id, { salida, esError: !!c.is_error });
        }
      }
    } else {
      const it = ev.item;
      if (it && (ev.type === 'item.started' || ev.type === 'item.completed')) {
        const ref = it.id || null;
        if (it.type === 'command_execution') {
          this._accion(t, { ref, tipo: 'comando', herramienta: 'shell', entrada: it.command });
          if (ev.type === 'item.completed') {
            this._resultadoAccion(t, ref, {
              salida: it.aggregated_output, codigo: typeof it.exit_code === 'number' ? it.exit_code : null,
              esError: (typeof it.exit_code === 'number' && it.exit_code !== 0) || it.status === 'failed'
            });
          }
        } else if (it.type === 'file_change' && ev.type === 'item.completed') {
          this._accion(t, { ref, tipo: 'archivo', herramienta: 'file_change', entrada: it.changes || it });
          this._resultadoAccion(t, ref, { salida: it.status || 'completed', esError: it.status === 'failed' });
        } else if (it.type === 'agent_message' && ev.type === 'item.completed' && it.text) {
          this._accion(t, { ref, tipo: 'texto', entrada: it.text });
        } else if (ev.type === 'item.completed' && !['reasoning', 'agent_message', 'command_execution', 'file_change'].includes(it.type)) {
          this._accion(t, { ref, tipo: 'herramienta', herramienta: it.type, entrada: it });
          this._resultadoAccion(t, ref, { salida: it.result || it.status || '', esError: it.status === 'failed' });
        }
      }
    }
  }

  _guardarLimite(t, info) {
    try {
      if (!t.cuenta_id) return;
      if (t.cuenta_id.startsWith('pool:') && typeof this.store.guardarLimiteCuenta === 'function') {
        this.store.guardarLimiteCuenta(info, t.cuenta_id.slice(5), t.proveedor);
      } else if (t.cuenta_id.startsWith('proyecto:')) {
        this.store.guardarLimite(info, t.cuenta_id.slice(9), t.proveedor);
      } else if (t.cuenta_id === INSTALACION && t.proveedor === 'claude') {
        this.store.guardarLimite(info);
      }
    } catch { /* un limite mal formado no tumba el turno */ }
  }

  /** El proceso termino: resultado, credencial de vuelta, cierre o reintento. */
  async _terminar(t) {
    const st = this.vivos.get(t.id) || { bolsa: {}, final: null, resto: '' };
    // Una ultima linea sin salto de linea final.
    if (st.resto && st.resto.trim()) {
      try { this._evento(t, st, JSON.parse(st.tapar ? st.tapar(st.resto.trim()) : st.resto.trim())); } catch { /* no era JSON */ }
      st.resto = '';
    }
    let stderr = '';
    try { stderr = fs.readFileSync(t.salida.replace(/\.jsonl$/, '.err'), 'utf8').slice(-4000); } catch { /* nada */ }
    const prov = proveedores.DE_SISTEMA[t.proveedor];
    const r = prov.resultado(st.final, { stdout: '', stderr, code: null, bolsa: st.bolsa });
    const sesion = r.sessionId || st.bolsa.sesion || null;
    const coste = st.pago ? claves.cerrar(this.store, st.pago, r) : null;
    // El CLI informa del total de la conversacion: aqui solo cuenta este turno.
    if (t.proveedor !== 'codex') {
      try { consumo.ajustar(this.store, r, consumo.previo(this.store, (this.getChat(t.chat_id) || {})[COL_SESION[t.proveedor]])); } catch (e) { console.warn('[sistema] consumo:', e.message); }
    }
    if (st.pago) {
      r.cost = coste;
      try {   // la salida cruda se queda en disco: tampoco ahi la clave
        const cruda = fs.readFileSync(t.salida, 'utf8');
        if (st.tapar(cruda) !== cruda) fs.writeFileSync(t.salida, st.tapar(cruda));
      } catch { /* sin salida */ }
      if (!r.ok) r.error = st.parando ? claves.avisoTope(st.pago) : claves.explicar(st.tapar(String(r.error || '')), st.pago) || st.tapar(String(r.error || ''));
    }

    this._devolverCredencial(t, st);

    const chat = this.getChat(t.chat_id);
    if (sesion && chat) {
      this.db.prepare(`UPDATE sistema_chats SET ${COL_SESION[t.proveedor]}=?, updated_at=? WHERE id=?`)
        .run(sesion, ahora(), chat.id);
    }

    const uso = r.uso || null;
    const datos = {
      sesion_id: sesion,
      tokens_entrada: uso ? (uso.input_tokens || 0) : null,
      tokens_salida: uso ? (uso.output_tokens || 0) : null,
      tokens_cache: uso ? ((uso.cache_read_input_tokens || 0) + (uso.cache_creation_input_tokens || 0)) : null,
      coste_usd: typeof r.cost === 'number' ? r.cost : null
    };

    if (r.ok) {
      // Haber trabajado es la mejor prueba de que la sesion vale.
      if (String(t.cuenta_id).startsWith('pool:')) salud.apuntar(this.store, t.cuenta_id.slice(5), 'funciona');
      this._cerrar(t, { estado: 'ok', ...datos });
      if (t.tipo === COMPACTAR) {
        this._mensaje(t.chat_id, 'sistema', 'Conversación compactada. El agente conserva un resumen de lo hablado y sigue en el mismo hilo.', t.id);
      } else {
        this._mensaje(t.chat_id, 'agente', r.text || '(sin texto)', t.id);
      }
      this.vivos.delete(t.id);
      return;
    }

    const error = r.error || 'el agente termino sin resultado';
    // De pago no se cambia de cuenta: ni a otra de pago ni a una suscripcion.
    if (st.pago) {
      if (chat && /no conversation found|session id/i.test(error)) this.db.prepare(`UPDATE sistema_chats SET ${COL_SESION[t.proveedor]}=NULL WHERE id=?`).run(chat.id);
      this._cerrar(t, { estado: 'error', error, ...datos });
      this._mensaje(t.chat_id, 'sistema', error, t.id);
      this.vivos.delete(t.id);
      return;
    }
    const rechazado = st.ultimoLimite && /rejected|exceeded/i.test(String(st.ultimoLimite.status || ''));
    if (esLimiteDeCuota(error) || rechazado) {
      this._cerrar(t, { estado: 'sin_cuota', error, ...datos });
      const vuelve = cuandoVuelve(error, { zona: this.cfg.zonaHoraria || 'America/Lima' });
      this.agotadas.set(`${t.proveedor}:${t.cuenta_id}`, vuelve || Date.now() + 3600000);
      this.vivos.delete(t.id);
      await this._otraCuenta(t, st, error);
      return;
    }

    // Una sesion que ya no se puede reanudar no debe dejar el chat inservible.
    if (/resume|session|thread/i.test(error) && chat) {
      this.db.prepare(`UPDATE sistema_chats SET ${COL_SESION[t.proveedor]}=NULL WHERE id=?`).run(chat.id);
    }
    const explicado = explicarSesion(error, t.cuenta_etiqueta);
    if (explicado && String(t.cuenta_id).startsWith('pool:')) salud.apuntar(this.store, t.cuenta_id.slice(5), 'caducada');
    this._cerrar(t, { estado: 'error', error, ...datos });
    this._mensaje(t.chat_id, 'sistema', explicado || `El agente termino con error: ${error}`, t.id);
    this.vivos.delete(t.id);
  }

  async _otraCuenta(t, st, error) {
    const chat = this.getChat(t.chat_id);
    const probadas = st.probadas || [t.cuenta_id];
    const libre = chat && chat.auto_cuenta && t.intento < MAX_INTENTOS
      ? this.cuentas(t.proveedor).find((c) => !c.clave && !c.fuera && !c.caducada && !probadas.includes(c.id) && !c.agotada_hasta)
      : null;
    if (!libre) {
      const motivo = chat && !chat.auto_cuenta
        ? 'el cambio automatico de cuenta esta desactivado en este chat'
        : 'no queda otra cuenta de este proveedor con cuota'
          + (this.cuentas(t.proveedor).some((c) => c.clave) ? ' (hay una de pago por API key, pero solo se usa si la eliges tú en «Cuenta»)' : '');
      this._mensaje(t.chat_id, 'sistema', `La cuenta "${t.cuenta_etiqueta}" se quedo sin cuota y ${motivo}. Detalle: ${recortar(error, 400)}`, t.id);
      return;
    }
    this.db.prepare('UPDATE sistema_chats SET cuenta_id=?, updated_at=? WHERE id=?').run(libre.id, ahora(), chat.id);
    this._mensaje(t.chat_id, 'sistema', `La cuenta "${t.cuenta_etiqueta}" se quedo sin cuota. Continuo con "${libre.etiqueta}".`, t.id);
    this._registrar({ tipo: 'cuenta.cambio', chat_id: t.chat_id, turno_id: t.id, de: t.cuenta_id, a: libre.id, motivo: recortar(error, 400) });
    await this._lanzar(this.getChat(chat.id), t.prompt, { intento: t.intento + 1, probadas: [...probadas, libre.id], tipo: t.tipo || null });
  }

  /**
   * Si el CLI renovo el token durante el turno, la credencial nueva vuelve a
   * su origen. Si el origen cambio mientras tanto (otro uso de la misma
   * cuenta lo renovo), queda la que se renovo mas tarde. Una que el CLI dejo
   * sin permiso de renovacion no vuelve: borraria lo que hubiera de bueno.
   */
  _devolverCredencial(t, st) {
    const c = st.credencial;
    if (!c) return;
    const actual = hashArchivo(c.destino);
    if (!actual || actual === c.hashCopia) return;
    let nueva; let vieja;
    try { nueva = fs.readFileSync(c.destino, 'utf8'); vieja = fs.readFileSync(c.origen, 'utf8'); } catch { /* el origen ya no esta */ }
    if (nueva && salud.leer(t.proveedor, nueva).muerta) return;
    if (hashArchivo(c.origen) !== c.hashOrigen && !(vieja && salud.masNueva(t.proveedor, nueva, vieja))) {
      this._registrar({ tipo: 'credencial.conflicto', chat_id: t.chat_id, turno_id: t.id, cuenta_id: t.cuenta_id });
      return;
    }
    try {
      const tmp = c.origen + '.nuevo';
      fs.copyFileSync(c.destino, tmp); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, c.origen);
      this._registrar({ tipo: 'credencial.devuelta', chat_id: t.chat_id, turno_id: t.id, cuenta_id: t.cuenta_id });
    } catch (e) {
      this._registrar({ tipo: 'credencial.error', chat_id: t.chat_id, turno_id: t.id, cuenta_id: t.cuenta_id, error: e.message });
    }
  }

  /** La cuenta deja de ser de esta instalacion si ningun otro turno de Sistema la usa. */
  _soltarCuenta(id) {
    if (!String(id || '').startsWith('pool:') || typeof this.store.reservarCuenta !== 'function') return;
    const c = this.store.getCuenta(id.slice(5));
    if (!c || !c.reserva) return;
    if (this.db.prepare("SELECT 1 FROM sistema_turnos WHERE estado='en_curso' AND cuenta_id=?").get(id)) return;
    this.store.reservarCuenta(c.id, null);
  }

  _cerrar(t, campos) {
    const cols = ['estado', 'error', 'sesion_id', 'tokens_entrada', 'tokens_salida', 'tokens_cache', 'coste_usd'];
    const keys = cols.filter((k) => campos[k] !== undefined);
    this.db.prepare(`UPDATE sistema_turnos SET ${keys.map((k) => `${k}=?`).join(',')}, fin=? WHERE id=?`)
      .run(...keys.map((k) => campos[k]), ahora(), t.id);
    this._soltarCuenta(t.cuenta_id);
    const fin = this.turno(t.id);
    this._registrar({
      tipo: 'turno.fin', chat_id: t.chat_id, turno_id: t.id, estado: fin.estado, error: fin.error,
      tokens_entrada: fin.tokens_entrada, tokens_salida: fin.tokens_salida, coste_usd: fin.coste_usd
    });
  }

  // ------------------------------------------------------------- registro

  _registrar(entrada) {
    try {
      const dia = new Date().toISOString().slice(0, 10);
      fs.appendFileSync(path.join(this.dirRegistro, `${dia}.jsonl`), JSON.stringify({ ts: ahora(), ...entrada }) + '\n', { mode: 0o600 });
    } catch (e) {
      console.warn('[sistema] no se pudo escribir el registro:', e.message);
    }
  }

  /** Ultimas lineas del registro diario, para la vista de auditoria. */
  registro({ dia = new Date().toISOString().slice(0, 10), limite = 300 } = {}) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) throw new Error('dia invalido');
    let lineas = [];
    try { lineas = fs.readFileSync(path.join(this.dirRegistro, `${dia}.jsonl`), 'utf8').trim().split('\n').filter(Boolean); } catch { /* sin registro ese dia */ }
    return lineas.slice(-limite).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
  }

  /** Salida cruda de un turno. */
  salidaCruda(turnoId) {
    const t = this.turno(turnoId);
    if (!t || !t.salida) return null;
    try { return fs.readFileSync(t.salida, 'utf8'); } catch { return ''; }
  }
}

module.exports = { Sistema, LanzadorSystemd, LanzadorDirecto, esLimiteDeCuota, ESFUERZOS_CLAUDE, SCHEMA };

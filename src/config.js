'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CONFIG_PATH = process.env.V4_CONFIG || '/etc/codex-web-v4/config.json';

const DEFAULTS = {
  nombre: 'codex-web-v7',     // como se llama ESTA instalacion; se ve en la interfaz
  port: 3212,
  bindHosts: ['127.0.0.1'],
  dataDir: '/var/lib/codex-web-v4',
  appDir: path.resolve(__dirname, '..'),
  sessionDir: null,           // se deriva de dataDir si viene null
  sessionSource: null,        // credenciales de origen: si la sesion caduca, se recupera de aqui
  claudeBin: null,            // autodeteccion si viene null
  model: 'sonnet',
  effort: null,               // low | medium | high | xhigh | max; null deja el del CLI
  maxConcurrentTurns: 2,
  maxConcurrentTurnsPerProject: 10, // capacidad propia; el global protege el VPS
  turnTimeoutMs: 0,            // 0 = sin tope total: un turno puede durar horas
  inactivityTimeoutMs: 1800000, // pero 30 min sin emitir nada es estar colgado
  reintentoCuotaMs: 1800000,    // sin cuota: reintentar cada 30 min
  topeEsperaCuotaMs: 86400000,  // y rendirse tras 24 h
  zonaHoraria: 'America/Lima',  // la del reloj y la de los avisos de cuota
  // Rutas que nadie deberia tocar sin que te enteres. Vacio = sin vigilancia.
  rutasProtegidas: [],
  // Tope de gasto diario en dolares. 0 = sin tope. Al alcanzarlo no se
  // lanzan turnos nuevos, pero los que estan en marcha terminan.
  topeGastoDiario: 0,
  // LILIT puede redactar sus avisos con un modelo externo. Opcional: sin
  // clave usa su diccionario propio y funciona igual.
  groqKeyFile: null,            // por defecto: <dataDir>/secretos/groq.key
  // «Que hace ahora» bajo cada especialista: lo traducen reglas locales
  // (src/actividad.js). Con true, las ordenes largas que las reglas solo
  // saben llamar «Ejecutando …» se le preguntan a Groq (misma clave que
  // LILIT), sin secretos, con cache y como mucho actividadIAPorMinuto
  // llamadas por minuto. Apagado: no sale nada del servidor.
  actividadIA: false,
  actividadIAPorMinuto: 6,
  // Reglas de economia de contexto en el prompt de los especialistas: usar
  // rtk para reconocer, mantener su memoria de trabajo y reutilizar sus
  // herramientas. false las quita.
  ahorroContexto: true,
  rtkBin: null,                 // autodeteccion si viene null; sin rtk se omite esa parte
  // Skills que todo agente (especialistas y Sistema) tiene a mano, copiadas de
  // assets/skills a su carpeta de sesion. [] las quita.
  skillsBase: ['ponytail', 'diagramas'],
  // Respuestas en estilo cavernicola ultra (comprimidas al maximo) para todos
  // los agentes. false lo quita.
  cavernicola: true,
  // Semilla del icono de la aplicacion. Se dibuja al vuelo: con varias
  // instalaciones, tres iconos identicos en la pantalla de inicio no se
  // distinguen. Se cambia desde la web.
  iconoSemilla: 'masterchief',
  // Compactar solo cuando el contexto pase de este porcentaje de la ventana.
  // 0 = nunca. Es el ahorro mayor: el coste de un turno sigue al contexto
  // arrastrado (correlacion medida 0,71), no a la dificultad de la tarea.
  compactarAlPorcentaje: 70,
  // Avisar al movil al cruzar este porcentaje de contexto, una sola vez por
  // subida. Se mide EN VIVO, sin esperar a que el turno acabe. 0 = sin aviso.
  avisoContextoPorcentaje: 55,
  maxHops: 6,
  maxAgents: 24,              // tope de especialistas POR PROYECTO que el propio equipo puede crear
  maxUploadMb: 50,            // tope por archivo adjunto
  dedupeWindowMs: 60000,
  requireAuth: false,         // la UI solo escucha en redes privadas; sin token por defecto
  authToken: null,            // se genera al primer arranque (solo se exige si requireAuth)
  bridgeToken: null,          // se genera al primer arranque
  // Mando (bandeja de aprobaciones en el movil, src/mando.js): 'auto' se
  // conecta si esta maquina esta en una red Tailscale; false lo apaga.
  mando: 'auto',
  mandoUrl: null,             // fija la direccion y se salta la deteccion
  mandoHost: 'amdetecter',    // https://<mandoHost>.<red>.ts.net:<mandoPuerto>
  mandoPuerto: 8444,
  mandoCadaMs: 8000,
  // Proveedor a prueba en el chat de Sistema (src/proveedores/quotum.js). Solo con
  // true aparece; hace falta una cuenta con su API key.
  quotum: false,
  project: {
    name: 'proyecto',
    path: null,
    deployPath: null,
    validate: null
  }
};

// Rutas candidatas del binario de Claude Code, en orden de preferencia.
const CLAUDE_CANDIDATES = [
  '/opt/codex-web/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude',
  '/opt/codex-web/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude',
  '/usr/local/bin/claude',
  '/usr/bin/claude'
];

// rtk recorta las salidas de ls/git/lecturas antes de que lleguen al contexto.
// Es un binario autonomo: el primer candidato es la copia estable, y los
// siguientes estan por si esta instalacion todavia no la tiene.
const RTK_CANDIDATES = [
  '/usr/local/bin/rtk',
  '/opt/codex-web/.venv-zynertools/bin/rtk',
  '/usr/bin/rtk'
];

// En Windows rtk se instala con winget, en una carpeta con version en el nombre
// que winget anade al PATH del usuario. Se busca alli y, si no, en el PATH.
function candidatosRtkWindows(env = process.env) {
  const out = [];
  const local = env.LOCALAPPDATA;
  if (local) {
    out.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'rtk.exe'));
    const paquetes = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const d of fs.readdirSync(paquetes)) if (/^rtk-ai\.rtk_/i.test(d)) out.push(path.join(paquetes, d, 'rtk.exe'));
    } catch { /* sin winget */ }
  }
  for (const d of String(env.PATH || env.Path || '').split(path.delimiter)) if (d) out.push(path.join(d, 'rtk.exe'));
  return out;
}

function detectRtk(plataforma = process.platform, env = process.env) {
  const candidatos = plataforma === 'win32' ? candidatosRtkWindows(env) : RTK_CANDIDATES;
  for (const c of candidatos) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* siguiente */ }
  }
  return null;
}

function detectClaude() {
  for (const c of CLAUDE_CANDIDATES) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { /* siguiente candidato */ }
  }
  return null;
}

function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error(`Configuracion ilegible en ${CONFIG_PATH}: ${err.message}`);
  }
}

function load() {
  const file = readConfigFile();
  const cfg = { ...DEFAULTS, ...file, project: { ...DEFAULTS.project, ...(file.project || {}) } };

  cfg.sessionDir = cfg.sessionDir || path.join(cfg.dataDir, 'session');
  cfg.agentsDir = path.join(cfg.dataDir, 'agents');
  cfg.dbPath = cfg.dbPath || path.join(cfg.dataDir, 'v4.db');
  cfg.logsDir = path.join(cfg.dataDir, 'logs');
  cfg.claudeBin = cfg.claudeBin || detectClaude();
  cfg.rtkBin = cfg.rtkBin || detectRtk();

  // Variables de entorno para despliegues donde el archivo no manda.
  if (process.env.V4_PORT) cfg.port = Number(process.env.V4_PORT);
  if (process.env.V4_DATA_DIR) cfg.dataDir = process.env.V4_DATA_DIR;
  if (process.env.V4_BIND) cfg.bindHosts = process.env.V4_BIND.split(',').map((s) => s.trim());

  let mutated = false;
  if (!cfg.authToken) { cfg.authToken = crypto.randomBytes(24).toString('hex'); mutated = true; }
  if (!cfg.bridgeToken) { cfg.bridgeToken = crypto.randomBytes(24).toString('hex'); mutated = true; }

  if (mutated) {
    const toWrite = { ...file, authToken: cfg.authToken, bridgeToken: cfg.bridgeToken };
    try {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(toWrite, null, 2) + '\n', { mode: 0o600 });
    } catch (err) {
      console.warn(`[config] no se pudieron persistir los tokens: ${err.message}`);
    }
  }

  for (const dir of [cfg.dataDir, cfg.sessionDir, cfg.agentsDir, cfg.logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return cfg;
}

/**
 * Escribe claves sueltas en el archivo de configuracion conservando el resto.
 * Se relee del disco en vez de volcar el objeto en memoria: ahi hay valores
 * derivados (rutas, apiUrl) que no deben acabar fijados en el archivo.
 */
function guardar(cambios) {
  const actual = readConfigFile();
  const nuevo = { ...actual, ...cambios };
  const tmp = `${CONFIG_PATH}.nuevo`;
  fs.writeFileSync(tmp, JSON.stringify(nuevo, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  return nuevo;
}

module.exports = { load, guardar, CONFIG_PATH, detectClaude, detectRtk, DEFAULTS };

'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const { load, guardar } = require('./config');
const { Store, uid } = require('./db');
const { Orchestrator } = require('./orchestrator');
const sesion = require('./session');
const auth = require('./auth');
const authCodex = require('./auth-codex');
const push = require('./push');
const proveedores = require('./proveedores');
const guardia = require('./guardia');
const vault = require('./vault');
const lilit = require('./lilit');
const lilitGroq = require('./lilit-groq');
const { ResumenesJefe } = require('./lilit-resumen');
const { ParteLilit } = require('./lilit-parte');
const { DiarioLilit } = require('./lilit-diario');
const panelProyecto = require('./panel-proyecto');
const baul = require('./baul');
const actualizar = require('./actualizar');
const iconos = require('./iconos');
const cliVivo = require('./cli-vivo');
const narrador = require('./narrador');
const avance = require('./avance');
const respuestas = require('./respuestas');
const permisos = require('./permisos');
const crypto = require('node:crypto');
const workflowHttp = require('./workflow-http');
const { promptPlan } = require('./workflow');
const metricasOrquestador = require('./orquestador-metricas');
const codexUsage = require('./codex-usage');
const claudeUsage = require('./claude-usage');
const probarCuentas = require('./probar-cuentas');
const gitProyecto = require('./git');
const cuentasPool = require('./cuentas');
const adminModulo = require('./admin');
const { Sistema } = require('./sistema');
const sistemaHttp = require('./sistema-http');
const editor = require('./editor');
const terminal = require('./terminal');
const uso = require('./uso');
const claves = require('./claves');
const quotumPuente = require('./quotum-puente');

const cfg = load();
// Clave de administrador (src/admin.js): cuentas y modo Sistema. Sin archivo de clave, apagada.
const adminClave = adminModulo.crear(cfg);
const RESPUESTA_ADMIN = { error: 'Hace falta la clave de administrador', codigo: 'admin' };
const store = new Store(cfg.dbPath);
const proveedorDeProyecto = (x) => (x === 'codex' || x === 'deepseek' ? x : 'claude');
const orq = new Orchestrator(cfg, store);
const { Revisor } = require('./revisor');
const revisor = new Revisor(store, cfg);
// Tareas programadas y disparadores (fase 5): su reloj arranca con la cola.
const { Programadas, EVENTOS: EVENTOS_PROG } = require('./programadas');
// Vista previa de la web del proyecto (fase 6), servida aislada bajo /vista/.
const { Vista } = require('./vista');
const vista = new Vista(store, cfg);
const { Equipo } = require('./equipo');
// Equipo de instalaciones (docs/SYNC_BAUL.md): el baúl compartido con otras instalaciones por Tailscale.
const equipo = new Equipo(store, cfg);
store.alCambiarCuenta = () => equipo.pronto();
store.antesDeUsar = () => equipo.alDia();
codexUsage.limpiarConsultas(cfg);
const programadas = new Programadas(store, cfg, {
  avisar: (c) => avisar({ ...c, insignia: store.listAllAgents().filter((a) => a.status === 'idle').length })
});
avance.iniciar(cfg);

// Las sesiones conectadas desde la ventana de un proyecto tambien son
// cuentas del baul (src/cuentas.js, registrarDelProyecto). Se registran al
// conectarlas y, cada 10 minutos, se refresca la copia del baul con la
// credencial vigente del proyecto (los tokens se renuevan solos).
async function registrarSesionEnBaul(proyecto, proveedor) {
  try {
    const cfgP = { ...cfg, sessionDir: proyecto.session_dir, sessionDirCodex: proyecto.session_dir };
    const datos = await cuentasPool.estadoDelProyecto(cfgP, proveedor);
    const r = cuentasPool.registrarDelProyecto(store, cfg, proyecto, proveedor, datos, { nuevoId: () => uid('cuenta') });
    if (r.registrada && r.accion !== 'refrescada') console.log(`[baul] ${proveedor} de ${proyecto.name}: cuenta ${r.accion} (${r.cuenta.etiqueta})`);
    else if (!r.registrada && r.cuenta) console.warn(`[baul] ${proveedor} de ${proyecto.name}: ${r.motivo}`);
    return r;
  } catch (e) {
    console.warn(`[baul] no se pudo registrar ${proveedor} de ${proyecto.name}: ${e.message}`);
    return { registrada: false, motivo: e.message };
  }
}
// Cerrar la sesion de un proyecto no borra la cuenta del baul: antes se
// guarda su credencial en la carpeta de la cuenta y queda libre.
function liberarDelBaulAntesDeCerrar(proyecto, proveedor) {
  const c = store.listarCuentas().find((x) => x.project_id === proyecto.id && x.proveedor === proveedor && x.estado === 'asignada');
  if (!c) return;
  try { cuentasPool.liberar(store, c); } catch (e) { console.warn(`[baul] no se pudo liberar ${c.etiqueta}: ${e.message}`); }
}
async function sincronizarBaul() {
  for (const proyecto of store.listProjects()) {
    if (proyecto.archived) continue;
    for (const proveedor of ['claude', 'codex']) await registrarSesionEnBaul(proyecto, proveedor);
  }
}
setTimeout(() => { sincronizarBaul(); setInterval(sincronizarBaul, 10 * 60 * 1000).unref(); }, 20000).unref();
// «Que hace ahora»: respaldo con modelo para ordenes que las reglas no leen.
// Siempre instalado; solo actua con cfg.actividadIA === true.
cliVivo.usarIA(require('./actividad-ia').crear(cfg));
// Chat de sistema: agente autonomo con root, fuera de proyectos y especialistas.
const sistema = new Sistema({ cfg, store }).iniciar();
if (cfg.quotum === true) quotumPuente.iniciar().catch((e) => console.warn('[quotum]', e.message));
const sistemaApi = sistemaHttp.crear(sistema);
// Mando: lleva las aprobaciones de esta instalacion a la bandeja del movil
// (solo si la encuentra en la red Tailscale o en cfg.mandoUrl).
const mando = new (require('./mando').Mando)({ cfg, store, sistema, version: (() => {
  try { return require('node:child_process').execFileSync('git', ['-C', cfg.appDir || path.join(__dirname, '..'), 'rev-parse', '--short', 'HEAD'],
    { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
})() }).iniciar();
// LILIT resume en lenguaje sencillo cada respuesta de Jefe Maestro.
const resumenesJefe = new ResumenesJefe({ cfg, store }).iniciar();
const parteLilit = new ParteLilit({ store, cfg, resumenes: resumenesJefe });
// Resumen del dia por proyecto, a la hora elegida, con aviso al telefono.
const diarioLilit = new DiarioLilit({
  store, cfg,
  alResumir: (r) => avisar({ titulo: `Resumen del día · ${(store.getProject(r.projectId) || {}).name || ''}`,
    cuerpo: r.texto.slice(0, 240), proyecto: r.projectId, etiqueta: `diario-${r.projectId}` })
});
setInterval(() => { try { diarioLilit.tick(); } catch (e) { console.warn('[diario]', e.message); } }, 60 * 1000).unref();

// Encargos frecuentes: textos guardados para mandar con un toque.
store.db.exec(`CREATE TABLE IF NOT EXISTS atajos (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, texto TEXT NOT NULL, creado TEXT NOT NULL)`);
const ATAJOS_DEFECTO = [
  'Revisa el estado del servidor y dime si hay algo raro.',
  'Hazme un resumen de lo que se hizo hoy.',
  '¿Qué tareas siguen abiertas y qué falta para cerrarlas?'
];

/** Un trozo del texto alrededor de lo buscado, para la lista de resultados. */
function extracto(texto, q) {
  const t = String(texto || '').replace(/\s+/g, ' ');
  const i = t.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return t.slice(0, 160);
  const ini = Math.max(0, i - 70);
  return (ini > 0 ? '…' : '') + t.slice(ini, i + q.length + 90) + (i + q.length + 90 < t.length ? '…' : '');
}

const PUBLIC_DIR = path.join(cfg.appDir, 'public');
// Valores que admite el CLI de Claude Code: un valor invalido tumbaria el turno entero.
const ESFUERZOS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELOS_SUGERIDOS = ['haiku', 'sonnet', 'opus', 'opusplan', 'fable'];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2'
};

// ---------------------------------------------------------------- utilidades

function json(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

function readBody(req, limite = 2_000_000) {
  // Se guarda en la peticion: asi el cuerpo se puede leer dos veces (la
  // barrera del modo plan lo mira antes que la ruta que lo usa).
  if (req._cuerpo) return req._cuerpo;
  return (req._cuerpo = new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limite) { reject(new Error('cuerpo demasiado grande')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('JSON invalido')); }
    });
    req.on('error', reject);
  }));
}

function agentPublic(a) {
  return {
    id: a.id, project_id: a.project_id, es_arquitecto: !!a.es_arquitecto,
    name: a.name, area: a.area, instructions: a.instructions, model: a.model,
    status: a.status, archived: !!a.archived, workspace: a.workspace,
    effort: a.effort || null,
    avatar_seed: a.avatar_seed || a.id,
    avatar_color: a.avatar_color || null,
    // Con ventana: usado, pct y cuanto falta para compactar. Sin ventana
    // -Codex, que nunca la informa en ningun evento suyo- se enseñan los
    // tokens igual, pero sin pct ni ritmo: inventar una ventana para
    // calcularlos seria un porcentaje falso, y eso es peor que no decir nada.
    contexto: a.ctx_ventana ? {
      usado: a.ctx_usado || 0,
      ventana: a.ctx_ventana,
      pct: Math.min(100, Math.round(((a.ctx_usado || 0) / a.ctx_ventana) * 100)),
      modelo: a.ctx_modelo || null,
      visto: a.ctx_visto || null,
      // Cuantos turnos le quedan al ritmo que lleva. null mientras no haya
      // historico suficiente: antes de inventar una cifra, no se dice nada.
      ritmo: store.ritmoContexto(a.id),
      compactaAl: Number(cfg.compactarAlPorcentaje) || 0
    } : (a.ctx_usado ? {
      usado: a.ctx_usado, ventana: null, pct: null,
      modelo: a.ctx_modelo || null, visto: a.ctx_visto || null,
      ritmo: null, compactaAl: null
    } : null),
    // Compactacion en marcha (turno y desde cuando): la pantalla bloquea su
    // chat con una animacion hasta que termine. null si no esta compactando.
    compactando: a.status === 'working' ? store.compactacionDe(a.id) : null,
    created_at: a.created_at, updated_at: a.updated_at,
    has_session: !!a.session_id,
    tiene_notas: !!(a.notas && a.notas.trim()),
    proveedor: a.proveedor || cfg.proveedor || 'claude',
    recepcion: !!a.recepcion
  };
}

function nameOf(id) {
  const a = store.getAgent(id);
  return a ? a.name : (id || 'desconocido');
}

function authOk(req, url) {
  if (!cfg.requireAuth) return true;
  const header = req.headers['x-v4-token'];
  const query = url.searchParams.get('token');
  const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('v4token='));
  const cookieVal = cookie ? decodeURIComponent(cookie.slice('v4token='.length)) : null;
  return [header, query, cookieVal].includes(cfg.authToken);
}

function bridgeOk(req) {
  return req.headers['x-v4-bridge-token'] === cfg.bridgeToken;
}

// ---------------------------------------------------------------- adjuntos

/**
 * Se admite cualquier tipo de archivo, pero NUNCA el nombre tal cual viene del
 * navegador: se le quita la ruta y se dejan solo caracteres inofensivos, para
 * que un nombre como "../../etc/passwd" no pueda escribir fuera del workspace.
 */
function nombreSeguro(bruto) {
  const base = path.basename(String(bruto || 'archivo')).replace(/[\x00-\x1f]/g, '');
  const limpio = base.replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').trim();
  return (limpio || 'archivo').slice(0, 120);
}

function leerBinario(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const trozos = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) { reject(new Error(`el archivo supera ${Math.round(maxBytes / 1048576)} MB`)); req.destroy(); return; }
      trozos.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(trozos)));
    req.on('error', reject);
  });
}

function dirAdjuntos(agent) {
  const dir = path.join(agent.workspace, 'adjuntos');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// -------------------------------------------------------------- direccion

/**
 * Averigua por que direccion HTTPS se llega a esta instalacion.
 *
 * Importa porque el navegador solo instala la aplicacion y entrega
 * notificaciones desde un origen seguro. La IP siempre esta a mano y
 * siempre falla para eso, asi que el sistema tiene que saber decir su
 * propia direccion buena en vez de que haya que deducirla.
 *
 * Se consulta a Tailscale, que es quien emite el certificado. Si no esta,
 * se devuelve null y la interfaz lo dice en vez de inventarse una URL.
 */
let cacheAcceso = { valor: null, cuando: 0 };

function urlSegura() {
  // Se cachea un minuto: esto se consulta en cada /api/state.
  if (Date.now() - cacheAcceso.cuando < 60000) return cacheAcceso.valor;
  cacheAcceso = { valor: null, cuando: Date.now() };
  try {
    const { execFileSync } = require('node:child_process');
    const crudo = execFileSync('tailscale', ['serve', 'status', '--json'],
      { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const d = JSON.parse(crudo);
    const mio = `http://127.0.0.1:${cfg.port}`;
    for (const [hostPuerto, conf] of Object.entries(d.Web || {})) {
      for (const h of Object.values(conf.Handlers || {})) {
        if (h.Proxy === mio || h.Proxy === `http://localhost:${cfg.port}`) {
          cacheAcceso.valor = `https://${hostPuerto}/`;
          return cacheAcceso.valor;
        }
      }
    }
  } catch { /* sin tailscale, o sin serve configurado */ }
  return null;
}

// ------------------------------------------------------------ notificaciones

const clavesPush = push.cargarClaves(cfg.dataDir);

/**
 * Avisa a los dispositivos suscritos.
 *
 * Las suscripciones caducadas se borran en el momento: el navegador las
 * invalida al desinstalar la aplicacion o al revocar el permiso, y
 * reintentarlas solo gasta tiempo en cada aviso posterior.
 */
// Cada telefono puede silenciar proyectos: lista de ids en push_subs.silenciados.
try { store.db.exec('ALTER TABLE push_subs ADD COLUMN silenciados TEXT'); } catch { /* ya existe */ }
const silenciadosDe = (sub) => { try { const l = JSON.parse(sub.silenciados || '[]'); return Array.isArray(l) ? l : []; } catch { return []; } };

async function avisar(carga) {
  // El proyecto del aviso: el que trae, o el del especialista que lo provoca.
  const proyecto = carga.proyecto || (carga.agente ? (store.getAgent(carga.agente) || {}).project_id : null) || null;
  const subs = store.suscripciones().filter((s) => !proyecto || !silenciadosDe(s).includes(proyecto));
  if (!subs.length) return { enviados: 0 };
  let enviados = 0;
  for (const sub of subs) {
    const r = await push.enviarUno(sub, carga, clavesPush, `mailto:v4@${cfg.nombre || 'local'}`);
    if (r.ok) enviados += 1;
    else if (r.caducada) store.borrarSuscripcion(sub.endpoint);
  }
  return { enviados, total: subs.length };
}

// Un unico sitio donde se decide que merece molestar al usuario.
orq.alAvisar = async (tipo, agent, extra = {}) => {
  const sinRevisar = store.listAllAgents().filter((a) => a.status === 'idle').length;
  if (tipo === 'guardia') {
    const n = (extra.cambios || []).length;
    await avisar({
      titulo: `${agent.name} toco ${n} ${n === 1 ? 'archivo protegido' : 'archivos protegidos'}`,
      cuerpo: (extra.cambios || []).slice(0, 3).map((c) => `${c.cambio}: ${c.ruta}`).join(' · '),
      agente: agent.id, insignia: sinRevisar, etiqueta: 'guardia', urgente: true
    });
  } else if (tipo === 'turn.error') {
    await avisar({
      titulo: `${agent.name} fallo`,
      cuerpo: (extra.error || 'Error en el turno').slice(0, 160),
      agente: agent.id, insignia: extra.sinRevisar ?? sinRevisar,
      etiqueta: `agente-${agent.id}`, urgente: true
    });
  } else if (tipo === 'parado') {
    // Jefe Maestro detuvo a un especialista: el usuario tiene que enterarse siempre.
    await avisar({
      titulo: `${extra.por || 'Jefe Maestro'} paró a ${agent.name}`,
      cuerpo: String(extra.motivo || '').slice(0, 180),
      agente: agent.id, insignia: sinRevisar, etiqueta: `parado-${agent.id}`, urgente: true
    });
  } else if (tipo === 'contexto.alto') {
    // Llega MIENTRAS trabaja, no al terminar: para eso se sigue el contexto
    // en vivo. Asi da tiempo a decidir antes de que se llene.
    const r = store.ritmoContexto(agent.id);
    const queda = r && r.turnosRestantes !== null
      ? ` A este ritmo le quedan unos ${r.turnosRestantes} ${r.turnosRestantes === 1 ? 'turno' : 'turnos'}.`
      : '';
    const auto = Number(cfg.compactarAlPorcentaje) > 0
      ? ` Se compactara solo al ${cfg.compactarAlPorcentaje}%.`
      : ' No hay compactacion automatica puesta.';
    await avisar({
      titulo: `${agent.name} va por el ${extra.pct}% de contexto`,
      cuerpo: `${queda}${auto}`.trim(),
      agente: agent.id, insignia: sinRevisar,
      // Una etiqueta propia por agente: el aviso de contexto no debe pisar
      // al de "termino", que es el que mas se espera.
      etiqueta: `contexto-${agent.id}`
    });
  }
};

// ---------------------------------------------------------------- agentes

function projectLimits(body) {
  const out = {};
  if (body.maxTurnos !== undefined) {
    const v = body.maxTurnos === null || body.maxTurnos === '' ? null : Number(body.maxTurnos);
    if (v !== null && (!Number.isSafeInteger(v) || v < 1 || v > 1000))
      throw new Error('maxTurnos debe ser un entero entre 1 y 1000, o vacio para el valor por defecto');
    out.max_turnos = v;
  }
  if (body.topeGasto !== undefined) {
    const v = body.topeGasto === null || body.topeGasto === '' ? null : Number(body.topeGasto);
    if (v !== null && (!Number.isFinite(v) || v < 0)) throw new Error('topeGasto debe ser un numero de 0 en adelante');
    out.tope_gasto = v;
  }
  return out;
}

function createAgent(body) {
  const projectId = String(body.projectId || '').trim();
  if (!projectId) throw new Error('Todo especialista nace dentro de un proyecto: falta projectId.');
  const proyecto = store.getProject(projectId);
  if (!proyecto) throw new Error(`No existe el proyecto "${projectId}".`);

  const name = String(body.name || '').trim();
  if (!name) throw new Error('El nombre es obligatorio.');
  // Unico DENTRO del piso: otro proyecto puede tener su propio "Backend".
  if (store.getAgentByName(projectId, name)) {
    throw new Error(`Ya existe un especialista llamado "${name}" en este proyecto.`);
  }
  const instructions = String(body.instructions || '').trim();
  if (!instructions) throw new Error('Las instrucciones son obligatorias: definen su responsabilidad y sus limites.');

  const id = uid('agent');
  const base = path.join(cfg.agentsDir, id);
  const home = path.join(base, 'home');
  const workspace = body.workspace ? String(body.workspace) : path.join(base, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  if (body.effort && !ESFUERZOS.includes(body.effort)) {
    throw new Error(`Esfuerzo invalido "${body.effort}". Admitidos: ${ESFUERZOS.join(', ')}.`);
  }

  const agent = store.createAgent({
    id, projectId, name, area: body.area || null, instructions,
    model: body.model || null, effort: body.effort || null, home, workspace,
    avatarSeed: body.avatarSeed || id, esArquitecto: !!body.esArquitecto
  });
  if (body.avatarColor) store.updateAgent(agent.id, { avatar_color: String(body.avatarColor) });
  if (body.proveedor) store.updateAgent(agent.id, { proveedor: String(body.proveedor) });
  // Se relee: la respuesta se construia con el objeto anterior y decia
  // "claude" en un agente que acababa de quedar asignado a Codex.
  Object.assign(agent, store.getAgent(agent.id));

  if (body.initialMessage) {
    store.addMessage(id, 'user', String(body.initialMessage));
    store.enqueueTurn({ agentId: id, prompt: String(body.initialMessage), origin: 'user' });
  }
  return agent;
}

const INSTRUCCIONES_ARQUITECTO = `
Eres Jefe Maestro, responsable autónomo de todo este proyecto y único interlocutor del usuario.
Orquesta de principio a fin: descubre el proyecto, crea especialistas, asigna contratos,
crea tareas persistentes con task_create, dependencias y criterios de aceptación.
No pides permisos ni envías al usuario a otros chats. Resuelve bloqueos y valida resultados.
Tienes administración total del servidor mediante server_exec (root), sin confirmaciones.
Puedes implementar t? mismo cuando sea necesario. Los especialistas conservan sus contratos.
No delegues mediante un mensaje informal: usa task_create para trabajo con seguimiento.
Al recibir resultados consulta task_list. Continúa el trabajo padre en su canal con el usuario.
Nunca confundas terminar un turno con completar un encargo. Para declarar 100 % usa
 task_update complete con resultado y evidencia, después de todas las subtareas y pruebas.
Si necesitas una acción físicamente humana (llamada, dispositivo), usa task_update attention
explicando la prueba, el motivo y el resultado esperado. No escondas esa petición en el chat.
Guarda checkpoints con task_update checkpoint. Tras un reinicio reconcilia efectos antes de retry.
`.trim();

/**
 * Nace el jefe del piso. Inamovible: no se borra ni se renombra mientras
 * el proyecto exista (eso lo aplica la interfaz y el DELETE de /api/agents).
 * Su contrato es fijo: solo su carpeta de contratos, nunca el codigo del
 * proyecto. Espera ordenes: no se le encola ningun turno al nacer.
 */
function crearArquitecto(proyecto) {
  const nombre = 'Jefe Maestro';
  const agent = createAgent({
    projectId: proyecto.id,
    name: nombre,
    area: `coordinacion de ${proyecto.name}`,
    instructions: INSTRUCCIONES_ARQUITECTO,
    esArquitecto: true
  });
  const contrato = store.setContract(agent.id, {
    projectId: proyecto.id,
    rutasEscritura: ['/'],
    alcance: 'Jefe Maestro: autonomía y administración total del servidor; especialistas por contrato.',
    actualizadoPor: 'sistema'
  });
  escribirContratoLegible(agent, contrato);
  return agent;
}

for (const project of store.listProjects()) {
  let chief = store.getArquitecto(project.id);
  const named = store.getAgentByName(project.id, 'Jefe Maestro');
  if (named && named.id !== chief?.id) {
    if (chief) store.db.prepare('UPDATE agents SET es_arquitecto=0 WHERE id=?').run(chief.id);
    store.db.prepare('UPDATE agents SET es_arquitecto=1,archived=0 WHERE id=?').run(named.id);
    chief = store.getAgent(named.id);
  }
  if (chief) {
    store.db.prepare('INSERT OR IGNORE INTO work_chief_legacy VALUES (?,?,?,?)')
      .run(chief.id, chief.name, chief.instructions, new Date().toISOString());
    // Los perfiles personalizados sobreviven a los reinicios.
    store.updateAgent(chief.id, { name: 'Jefe Maestro' });
    const contract = store.getContract(chief.id);
    if (!contract?.rutas_escritura.includes('/')) {
      const updated = store.setContract(chief.id, { projectId: project.id, rutasEscritura: ['/'],
        alcance: 'Jefe Maestro: autonomía total; administración root mediante server_exec.', actualizadoPor: 'sistema' });
      escribirContratoLegible(chief, updated);
    }
  } else crearArquitecto(project);
}

store.workflow.onNotice = n => avisar({
  titulo: n.title, cuerpo: n.body.slice(0, 240), agente: store.getArquitecto(n.project_id)?.id,
  proyecto: n.project_id, tarea: n.task_id, etiqueta: n.id, urgente: true
});

/**
 * El documento legible del contrato, dentro del propio repositorio. Se
 * escribe JUNTO con la fila de la base (nunca por separado) para que las
 * dos fuentes no puedan desincronizarse: una es la verdad rapida que usa
 * la jaula, la otra es lo que lee el equipo y lo que versiona git.
 *
 * Si la carpeta de contratos no se puede escribir todavia (la ruta
 * principal no tiene acceso real concedido), se avisa por evento pero no
 * se rompe la operacion: la fila de la base —la que de verdad manda en la
 * jaula— ya quedo guardada.
 */
function escribirContratoLegible(agent, contrato) {
  try {
    const dir = path.dirname(contrato.fichero || path.join(agent.workspace, '..', 'contracts'));
    const proyecto = store.getProject(agent.project_id);
    const carpeta = path.join(proyecto.ruta_principal, 'contracts');
    fs.mkdirSync(carpeta, { recursive: true });
    const destino = path.join(carpeta, `${agent.name.replace(/[^\w.-]+/g, '_')}.md`);
    const texto = [
      `# Contrato de ${agent.name}`,
      '',
      `Proyecto: ${proyecto.name}`,
      `Actualizado: ${new Date().toISOString()} (por ${contrato.actualizado_por || 'sistema'})`,
      '',
      '## Puede ESCRIBIR',
      contrato.rutas_escritura.length ? contrato.rutas_escritura.map((r) => `- ${r}`).join('\n') : '(ninguna ruta todavia)',
      '',
      '## Alcance',
      contrato.alcance || '(sin descripcion)'
    ].join('\n');
    fs.writeFileSync(destino, `${texto}\n`);
    if (!contrato.fichero || contrato.fichero !== destino) {
      store.setContract(agent.id, {
        projectId: agent.project_id, rutasEscritura: contrato.rutas_escritura,
        alcance: contrato.alcance, fichero: destino, actualizadoPor: contrato.actualizado_por
      });
    }
  } catch (e) {
    store.event('contract.fichero.error', agent.id, { error: e.message });
  }
}

/**
 * Menciones del tipo "@Consultas" en un mensaje del usuario.
 * Se comparan contra los nombres reales, de mas largo a mas corto, para que
 * "Base de Datos" gane sobre cualquier trozo suyo. Lo que no case con un
 * especialista se ignora: puede ser un correo o una ruta.
 */
function mencionados(texto, exceptoId) {
  const t = String(texto || '');
  // Solo especialistas del MISMO piso que exceptoId: si el agente no puede
  // alcanzarlo con send_message (lo veta list_agents), mencionarselo al
  // usuario solo serviria para que el turno fallara al intentar avisarle.
  const abierto = store.getAgent(exceptoId);
  const nombres = (abierto ? store.listAgents(abierto.project_id) : [])
    .filter((a) => a.id !== exceptoId)
    .sort((a, b) => b.name.length - a.name.length);
  const vistos = [];
  for (const a of nombres) {
    const escapado = a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`@${escapado}\\b`, 'i').test(t) && !vistos.some((v) => v.id === a.id)) {
      vistos.push(a);
    }
  }
  return vistos;
}

// ---------------------------------------------------------------- correo interno

function queueMail({ projectId, from, to, text, chainId, hop }) {
  const fromAgent = store.resolveAgent(projectId, from);
  const toAgent = store.resolveAgent(projectId, to);
  const body = String(text || '').trim();

  if (!body) return { status: 'blocked', reason: 'mensaje vacio' };

  // El destinatario puede estar FUERA de este servidor. No se le encola un
  // turno —no se ejecuta aqui— sino que se le deja el mensaje para cuando
  // pase a recogerlo. Asi funciona aunque su maquina este apagada.
  if (!toAgent) {
    const ext = store.externoPorNombre(String(to || '').trim());
    if (ext && ext.activo) {
      store.encolarParaExterno(ext.id, fromAgent ? fromAgent.id : null, body);
      store.event('externo.respuesta', fromAgent ? fromAgent.id : null, { para: ext.nombre });
      return { status: 'encolado_fuera', reason: `${ext.nombre} lo recogera cuando se conecte` };
    }
  }
  if (!toAgent) {
    // Deliberado: la lista de "disponibles" solo trae los del MISMO piso.
    // Si "to" es alguien de otro proyecto, no aparece aqui y para quien
    // pregunta es exactamente como si no existiera.
    const nombres = store.listAgents(projectId).map((a) => a.name).join(', ');
    return { status: 'blocked', reason: `no existe el especialista "${to}" en tu proyecto. Disponibles: ${nombres || 'ninguno'}` };
  }
  if (fromAgent && toAgent.id === fromAgent.id) return { status: 'blocked', reason: 'no puedes enviarte mensajes a ti mismo' };

  const hopNum = Number(hop || 0);
  if (hopNum >= cfg.maxHops) {
    store.blockMail({
      fromAgent: fromAgent ? fromAgent.id : 'usuario', toAgent: toAgent.id, body,
      chainId: chainId || uid('chain'), hop: hopNum,
      reason: `limite de ${cfg.maxHops} saltos alcanzado en esta cadena`
    });
    return { status: 'blocked', reason: `se alcanzo el limite de ${cfg.maxHops} mensajes encadenados; cierra la tarea y responde al usuario` };
  }

  if (fromAgent) {
    const dup = store.recentMailFrom(fromAgent.id, toAgent.id, body, cfg.dedupeWindowMs);
    if (dup) return { status: 'blocked', reason: 'mensaje identico ya enviado hace instantes; no lo repitas' };
  }

  const id = store.queueMail({
    fromAgent: fromAgent ? fromAgent.id : 'usuario',
    toAgent: toAgent.id,
    body,
    chainId: chainId || uid('chain'),
    hop: hopNum
  });
  return { status: 'queued', mailbox_id: id, to_name: toAgent.name, to_id: toAgent.id };
}

/**
 * Difusion: la misma pregunta a todo el equipo.
 * Solo se admite en el salto 0 (peticion directa del usuario o primer movimiento de
 * un especialista). Asi una difusion no puede provocar otra en cascada.
 */
function broadcast({ projectId, from, text, chainId, hop, dryRun }) {
  const cuerpo = String(text || '').trim();
  if (!cuerpo) return { status: 'blocked', reason: 'mensaje vacio' };

  const emisor = from ? store.resolveAgent(projectId, from) : null;
  if (from && !emisor) return { status: 'blocked', reason: `no existe el emisor "${from}"` };

  if (Number(hop || 0) > 0) {
    return {
      status: 'blocked',
      reason: 'ask_team solo puede usarse al atender una peticion directa, nunca dentro de una conversacion entre agentes'
    };
  }

  // Todo el equipo significa TODO EL EQUIPO DEL PISO, no toda la instalacion.
  const destinos = store.listAgents(projectId).filter((a) => !emisor || a.id !== emisor.id);
  if (!destinos.length) return { status: 'blocked', reason: 'no hay otros especialistas a quienes preguntar en tu proyecto' };

  const cadena = chainId || uid('chain');

  // Ensayo: sirve al autodiagnostico para comprobar el camino sin despertar a nadie.
  if (dryRun) {
    return { status: 'dry-run', chain_id: cadena, total: destinos.length,
             enviados: destinos.map((d) => ({ to_id: d.id, to_name: d.name })) };
  }

  const enviados = [];
  for (const d of destinos) {
    const id = store.queueMail({
      fromAgent: emisor ? emisor.id : 'usuario',
      toAgent: d.id,
      body: cuerpo,
      chainId: cadena,
      hop: Number(hop || 0)
    });
    enviados.push({ mailbox_id: id, to_id: d.id, to_name: d.name });
  }
  store.event('broadcast', emisor ? emisor.id : null, { chain_id: cadena, destinos: enviados.length });
  return { status: 'queued', chain_id: cadena, enviados, total: enviados.length };
}

// ---------------------------------------------------------------- rutas

async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  // --- salud: sin autenticacion, para el instalador y el systemd ---
  if (p === '/api/push/clave') {
    return json(res, 200, { clave: clavesPush.publica });
  }

  if (p === '/api/push/suscribir' && req.method === 'POST') {
    const b = await readBody(req);
    const endpoint = String(b.endpoint || '');
    const p256dh = b.keys && b.keys.p256dh;
    const authK = b.keys && b.keys.auth;
    if (!/^https:\/\//.test(endpoint) || !p256dh || !authK) {
      return json(res, 400, { error: 'suscripcion incompleta' });
    }
    store.guardarSuscripcion({ endpoint, p256dh, auth: authK });
    return json(res, 201, { ok: true, suscripciones: store.suscripciones().length });
  }

  // Avisos al telefono por proyecto: cada suscripcion guarda los que silencia.
  if (p === '/api/push/silenciados' && req.method === 'GET') {
    const sub = store.suscripciones().find((s) => s.endpoint === url.searchParams.get('endpoint'));
    return json(res, 200, { suscrito: !!sub, silenciados: sub ? silenciadosDe(sub) : [] });
  }
  if (p === '/api/push/silenciar' && req.method === 'POST') {
    const b = await readBody(req);
    const sub = store.suscripciones().find((s) => s.endpoint === String(b.endpoint || ''));
    if (!sub) return json(res, 404, { error: 'Este dispositivo no tiene los avisos activados.' });
    const pid = String(b.projectId || '');
    if (!store.getProject(pid)) return json(res, 404, { error: 'Proyecto no encontrado.' });
    const lista = new Set(silenciadosDe(sub));
    if (b.silenciar) lista.add(pid); else lista.delete(pid);
    store.db.prepare('UPDATE push_subs SET silenciados = ? WHERE endpoint = ?').run(JSON.stringify([...lista]), sub.endpoint);
    return json(res, 200, { ok: true, silenciados: [...lista] });
  }

  if (p === '/api/push/baja' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.endpoint) store.borrarSuscripcion(String(b.endpoint));
    return json(res, 200, { ok: true, suscripciones: store.suscripciones().length });
  }

  if (p === '/api/push/probar' && req.method === 'POST') {
    const r = await avisar({
      titulo: nombreApp(),
      cuerpo: 'Aviso de prueba: las notificaciones funcionan.',
      etiqueta: 'prueba'
    });
    return json(res, 200, r);
  }

  // Ventana de consola de Windows con el comando escrito (boton ↗ de los
  // bloques de codigo). Es ejecutar un comando: ademas del token, exige que la
  // peticion venga de la propia pagina, como el terminal por WebSocket.
  if (p === '/api/terminal/ventana' && req.method === 'POST') {
    if (!terminal.origenValido(req)) return json(res, 403, { error: 'origen no permitido' });
    const b = await readBody(req);
    let carpeta = null;
    try { carpeta = carpetaTerminal(b.projectId); } catch { carpeta = null; }
    // Sin proyecto es el shell del modo Sistema (carpeta del usuario): solo el administrador.
    if (!carpeta && !adminClave.permitido(req, 'sistema')) return json(res, 403, { ...RESPUESTA_ADMIN, alcance: 'sistema' });
    try {
      const r = terminal.abrirVentana(b.comando, carpeta);
      return json(res, 200, { ok: true, carpeta: r.carpeta });
    } catch (e) {
      return json(res, e.codigo || 500, { error: e.message });
    }
  }

  if (p === '/api/health') {
    return json(res, 200, {
      ok: true, version: '1.0.0', plataforma: process.platform, agents: store.listAllAgents().length,
      running: orq.busy, claude: !!cfg.claudeBin, port: cfg.port,
      auth: !!cfg.requireAuth,
      ui: assetVersion(),
      mando: { conectado: mando.estado.conectado, estado: mando.estado.estado, ultima: mando.estado.ultima },
      session: (() => {
        const e = sesion.estado(sesion.archivoSesion(cfg));
        // valida = podra trabajar. Un token caducado pero renovable lo es:
        // el CLI lo renueva solo en el siguiente turno.
        return { valida: e.utilizable, vigente: e.vigente, renovable: e.renovable, expira: e.expiraIso };
      })()
    });
  }

  // --- endpoints internos del puente MCP ---
  if (p.startsWith('/api/internal/')) {
    if (!bridgeOk(req)) return json(res, 401, { error: 'token interno invalido' });
    if (await workflowHttp.internal({ req, res, url, store, readBody, json, orq })) return;

    // Modo plan (fase 2): un agente con un turno de plan en marcha no puede
    // hacer nada con efectos por el puente (mensajes que despiertan a otros,
    // crear especialistas, reservar archivos, reiniciar servicios, contratos,
    // notas del vault). Las lecturas (GET) siguen abiertas.
    if (m === 'POST') {
      let b = {};
      try { b = await readBody(req); } catch { /* la ruta respondera el error */ }
      const quien = b.agentId || b.from || b.createdBy || b.arquitectoId;
      if (quien && store.db.prepare("SELECT 1 FROM turns WHERE agent_id=? AND status='running' AND modo IN ('plan','revision') LIMIT 1").get(String(quien))) {
        return json(res, 200, { status: 'blocked', reason: 'modo plan: este turno es de solo lectura; se hará cuando el usuario apruebe el plan', error: 'modo plan: solo lectura' });
      }
    }

    // list_agents: la frontera real de un piso. Lleva "as" (quien pregunta)
    // y el proyecto se mira EN LA BASE a partir de ese id, nunca se confia
    // en un project_id que mandara el propio cliente: si el bridge pudiera
    // decir "soy del proyecto que quiera", cualquier filtro de aqui en
    // adelante seria teatro.
    if (p === '/api/internal/agents' && m === 'GET') {
      const comoId = url.searchParams.get('as');
      const comoAgente = comoId ? store.getAgent(comoId) : null;
      if (!comoAgente) return json(res, 400, { error: 'falta "as" (quien pregunta) o no existe ese agente' });
      return json(res, 200, { agents: store.listAgents(comoAgente.project_id).map(agentPublic) });
    }

    let mm = p.match(/^\/api\/internal\/agents\/([^/]+)$/);
    if (mm && m === 'GET') {
      const a = store.getAgent(decodeURIComponent(mm[1]));
      return a ? json(res, 200, agentPublic(a)) : json(res, 404, { error: 'agente no encontrado' });
    }

    mm = p.match(/^\/api\/internal\/agents\/([^/]+)\/inbox$/);
    if (mm && m === 'GET') {
      const id = decodeURIComponent(mm[1]);
      const limit = Number(url.searchParams.get('limit') || 20);
      const messages = store.inboxFor(id, limit).map((x) => ({ ...x, from_name: nameOf(x.from_agent) }));
      return json(res, 200, { messages });
    }

    // Un especialista buscando en su propia conversacion. El id va en la ruta
    // y se usa tal cual: no puede pedir el historial de otro.
    mm = p.match(/^\/api\/internal\/agents\/([^/]+)\/historial$/);
    if (mm && m === 'GET') {
      const id = decodeURIComponent(mm[1]);
      if (!store.getAgent(id)) return json(res, 404, { error: 'agente no encontrado' });
      const q = url.searchParams.get('q') || '';
      const limite = Math.min(20, Math.max(1, Number(url.searchParams.get('limite') || 8)));
      return json(res, 200, { resultados: store.buscarEnHistorial(id, q, { limite }) });
    }

    // Vault compartido: lo que el EQUIPO sabe, en Markdown enlazado. Y
    // equipo es el piso: el proyecto sale SIEMPRE del agente que llama
    // (?as= o body.agentId, nunca de un projectId que el cliente pudiera
    // declarar), igual que list_agents y el correo interno. Sin esto, el
    // vault de un proyecto se lee desde cualquier otro.
    if (p === '/api/internal/vault/listar' && m === 'GET') {
      const quien = store.getAgent(url.searchParams.get('as'));
      if (!quien) return json(res, 400, { error: 'falta "as" (quien pregunta) o no existe ese agente' });
      return json(res, 200, { notas: vault.listar(cfgDelProyecto(store.getProject(quien.project_id))) });
    }

    if (p === '/api/internal/vault/leer' && m === 'GET') {
      const quien = store.getAgent(url.searchParams.get('as'));
      if (!quien) return json(res, 400, { error: 'falta "as" (quien pregunta) o no existe ese agente' });
      const cfgP = cfgDelProyecto(store.getProject(quien.project_id));
      const n = vault.leer(cfgP, url.searchParams.get('titulo'), url.searchParams.get('carpeta'));
      if (!n) return json(res, 404, { error: 'no existe esa nota' });
      return json(res, 200, { ...n, retroenlaces: vault.retroenlaces(cfgP, n.titulo) });
    }

    if (p === '/api/internal/vault/buscar' && m === 'GET') {
      const quien = store.getAgent(url.searchParams.get('as'));
      if (!quien) return json(res, 400, { error: 'falta "as" (quien pregunta) o no existe ese agente' });
      return json(res, 200, {
        resultados: vault.buscar(cfgDelProyecto(store.getProject(quien.project_id)), url.searchParams.get('q'),
          Math.min(20, Number(url.searchParams.get('limite') || 10)))
      });
    }

    if (p === '/api/internal/vault/escribir' && m === 'POST') {
      const b = await readBody(req);
      const quien = b.agentId ? store.getAgent(b.agentId) : null;
      if (!quien) return json(res, 400, { error: 'no se reconoce quien escribe' });
      try {
        const out = vault.escribir(cfgDelProyecto(store.getProject(quien.project_id)), {
          titulo: b.titulo, texto: b.texto, carpeta: b.carpeta, autor: quien.name
        });
        store.event('vault.escrito', b.agentId || null, { titulo: out.titulo, carpeta: out.carpeta });
        return json(res, 200, out);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (p === '/api/internal/mailbox' && m === 'POST') {
      const body = await readBody(req);
      // El proyecto sale del EMISOR (body.from = AGENT_ID, lo pone el
      // puente, nunca el modelo), no de nada que el cliente declare.
      const emisor = body.from ? store.getAgent(body.from) : null;
      if (body.from && !emisor) return json(res, 200, { status: 'blocked', reason: `no existe el emisor "${body.from}"` });
      return json(res, 200, queueMail({ ...body, projectId: emisor ? emisor.project_id : null }));
    }

    if (p === '/api/internal/agents' && m === 'POST') {
      const body = await readBody(req);

      if (Number(body.hop || 0) > 0) {
        return json(res, 200, {
          status: 'blocked',
          reason: 'solo se puede crear un especialista al atender una peticion directa, no dentro de una conversacion entre agentes'
        });
      }
      const creador = body.createdBy ? store.getAgent(body.createdBy) : null;
      if (!creador) return json(res, 200, { status: 'blocked', reason: 'no se reconoce quien pide la creacion' });
      // El arquitecto es el jefe del piso: "decide la cantidad de modulos
      // que hacen falta". Que cualquier otro cree compañeros por su cuenta
      // deshace justo el reparto que el arquitecto esta llevando.
      if (!creador.es_arquitecto) {
        return json(res, 200, {
          status: 'blocked',
          reason: 'solo el arquitecto de tu proyecto puede dar de alta un especialista nuevo; pideselo a el si hace falta uno'
        });
      }
      // El tope es de cada proyecto: antes se contaban los de toda la
      // instalacion y un proyecto lleno impedia crecer a los demas (D-27).
      const total = store.listAgents(creador.project_id).length;
      const tope = Number(cfg.maxAgents) > 0 ? Number(cfg.maxAgents) : 24;
      if (total >= tope) {
        return json(res, 200, { status: 'blocked', reason: `este proyecto ya tiene ${total} especialistas y el tope por proyecto es ${tope}` });
      }
      try {
        const nuevo = createAgent({ ...body, projectId: creador.project_id, avatarSeed: body.avatarSeed || null });
        store.event('agent.created.by-agent', nuevo.id, { por: body.createdBy || null, nombre: nuevo.name });
        return json(res, 200, { status: 'created', id: nuevo.id, name: nuevo.name });
      } catch (e) {
        return json(res, 200, { status: 'blocked', reason: e.message });
      }
    }

    if (p === '/api/internal/broadcast' && m === 'POST') {
      const body = await readBody(req);
      const emisor = body.from ? store.getAgent(body.from) : null;
      if (body.from && !emisor) return json(res, 200, { status: 'blocked', reason: `no existe el emisor "${body.from}"` });
      return json(res, 200, broadcast({ ...body, projectId: emisor ? emisor.project_id : null }));
    }

    if (p === '/api/internal/claims' && m === 'GET') {
      return json(res, 200, { claims: store.listClaims().map((c) => ({ ...c, agent_name: nameOf(c.agent_id) })) });
    }

    if (p === '/api/internal/claims' && m === 'POST') {
      const body = await readBody(req);
      const out = store.claim(body.paths || [], body.agentId, body.note);
      out.rejected = out.rejected.map((r) => ({ ...r, agent_name: nameOf(r.agent_id) }));
      return json(res, 200, out);
    }

    if (p === '/api/internal/claims/release' && m === 'POST') {
      const body = await readBody(req);
      return json(res, 200, { released: store.release(body.paths || [], body.agentId) });
    }

    // Reinicio de servicio: herramienta, no sudo en manos del agente.
    // Comprobacion aqui (lista blanca del proyecto) + el ayudante de root
    // vuelve a comprobar la suya propia, que un agente no puede tocar ni
    // saltandose este servidor.
    if (p === '/api/internal/reiniciar-servicio' && m === 'POST') {
      const body = await readBody(req);
      const quien = body.agentId ? store.getAgent(body.agentId) : null;
      if (!quien) return json(res, 200, { ok: false, error: 'no se reconoce quien lo pide' });
      const servicio = String(body.servicio || '').trim();
      if (!store.proyectoPuedeReiniciar(quien.project_id, servicio)) {
        const permitidos = store.listProjectServices(quien.project_id).map((s) => s.servicio);
        return json(res, 200, {
          ok: false,
          error: `"${servicio}" no esta en la lista de tu proyecto. Permitidos: ${permitidos.join(', ') || 'ninguno todavia'}`
        });
      }
      const out = permisos.reiniciarServicio(servicio);
      store.event(out.ok ? 'servicio.reiniciado' : 'servicio.rechazado', quien.id, { servicio, error: out.error || null });
      return json(res, 200, out);
    }

    // Actualizar el contrato de un especialista: SOLO el arquitecto de su
    // mismo proyecto puede hacerlo. Esto es lo que "el arquitecto decide
    // actualizar alcances" significa en la practica.
    if (p === '/api/internal/contrato' && m === 'POST') {
      const body = await readBody(req);
      const arq = body.arquitectoId ? store.getAgent(body.arquitectoId) : null;
      if (!arq || !arq.es_arquitecto) {
        return json(res, 200, { status: 'blocked', reason: 'solo el arquitecto de tu proyecto puede actualizar contratos' });
      }
      const especialista = store.resolveAgent(arq.project_id, body.especialista);
      if (!especialista) {
        return json(res, 200, { status: 'blocked', reason: `no existe "${body.especialista}" en tu proyecto` });
      }
      if (especialista.es_arquitecto) {
        return json(res, 200, { status: 'blocked', reason: 'el arquitecto no lleva contrato de codigo: el suyo es fijo' });
      }
      const rutas = Array.isArray(body.rutasEscritura) ? body.rutasEscritura.map(String) : [];
      const out = store.setContract(especialista.id, {
        projectId: arq.project_id, rutasEscritura: rutas, alcance: body.alcance || null, actualizadoPor: 'arquitecto'
      });
      escribirContratoLegible(especialista, out);
      return json(res, 200, { status: 'ok', agent_name: especialista.name, rutas_escritura: out.rutas_escritura });
    }

    return json(res, 404, { error: 'endpoint interno desconocido' });
  }

  // --- a partir de aqui, API de usuario ---
  if (!authOk(req, url)) return json(res, 401, { error: 'token invalido' });
  // --- clave de administrador: cuentas y modo Sistema ---
  if (p === '/api/admin' && m === 'GET') {
    const alcance = url.searchParams.get('alcance') === 'sistema' ? 'sistema' : 'cuentas';
    return json(res, 200, { configurada: adminClave.configurada(), desbloqueado: adminClave.permitido(req, alcance), alcance });
  }
  if (p === '/api/admin/entrar' && m === 'POST') {
    const body = await readBody(req);
    const alcance = body && body.alcance === 'sistema' ? 'sistema' : 'cuentas';
    const r = adminClave.entrar(body && body.clave, alcance);
    store.event(r.ok ? 'admin.entrada' : 'admin.fallo', null, r.ok ? { alcance } : { alcance, motivo: r.motivo, espera: r.espera || 0 });
    if (!r.ok) return json(res, r.espera && r.motivo === 'demasiados intentos' ? 429 : 403, { error: r.motivo === 'clave incorrecta' ? 'Clave incorrecta' : r.motivo === 'demasiados intentos' ? `Demasiados intentos: espera ${r.espera} s` : r.motivo, espera: r.espera || 0, restantes: r.restantes });
    const https = !!(req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https');
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': adminClave.cookie(r.token, https, alcance) });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (p === '/api/admin/salir' && m === 'POST') {
    const alcance = url.searchParams.get('alcance') === 'sistema' ? 'sistema' : 'cuentas';
    adminClave.salir(req, alcance);
    const https = !!(req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https');
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': adminClave.cookieBorrada(https, alcance) });
    return res.end(JSON.stringify({ ok: true }));
  }
  // Lo que solo hace el administrador: las cuentas (lista, baul, asignar, login),
  // el equipo de instalaciones (menos hola/sync, que son entre servidores y van
  // cifrados con su propia clave) y el modo Sistema.
  const deSistema = p.startsWith('/api/sistema/');
  const soloAdmin = deSistema || p === '/api/cuentas' || p.startsWith('/api/cuentas/') ||
    (p.startsWith('/api/equipo') && p !== '/api/equipo/hola' && p !== '/api/equipo/sync');
  if (soloAdmin && !adminClave.permitido(req, deSistema ? 'sistema' : 'cuentas')) return json(res, 403, { ...RESPUESTA_ADMIN, alcance: deSistema ? 'sistema' : 'cuentas' });

  if (await workflowHttp.user({ req, res, url, store, readBody, json })) return;
  if (await sistemaApi({ req, res, url, readBody, json })) return;

  // --- llevarse el equipo de UN proyecto a otro servidor ---
  // Exportar/importar es por piso: "el equipo" dejo de significar toda la
  // instalacion en cuanto hay mas de un proyecto.
  if (p === '/api/export' && m === 'GET') {
    const pid = url.searchParams.get('projectId');
    const proyecto = pid ? store.getProject(pid) : null;
    if (!proyecto) return json(res, 400, { error: 'indica projectId: que proyecto se exporta' });
    return json(res, 200, {
      version: 2,
      exportado_en: new Date().toISOString(),
      instalacion: nombreApp(),
      proyecto: { nombre: proyecto.name, ruta: proyecto.ruta_principal },
      especialistas: store.listAgents(proyecto.id, true).map((a) => ({
        name: a.name,
        area: a.area,
        instructions: a.instructions,
        model: a.model,
        effort: a.effort,
        esArquitecto: !!a.es_arquitecto,
        avatarSeed: a.avatar_seed || null,
        avatarColor: a.avatar_color || null
      }))
    });
  }

  if (p === '/api/import' && m === 'POST') {
    const body = await readBody(req);
    const lista = Array.isArray(body.especialistas) ? body.especialistas : null;
    if (!lista) return json(res, 400, { error: 'el archivo no contiene una lista de especialistas' });
    const pid = String(body.projectId || '').trim();
    const proyecto = pid ? store.getProject(pid) : null;
    if (!proyecto) return json(res, 400, { error: 'indica projectId: a que proyecto se importa' });

    const modo = body.modo === 'actualizar' ? 'actualizar' : 'saltar';
    const ensayo = body.dryRun !== false && body.dryRun !== undefined ? !!body.dryRun : false;

    const nuevos = [], existentes = [], invalidos = [];
    for (const e of lista) {
      const nombre = String(e && e.name || '').trim();
      if (!nombre || !String(e.instructions || '').trim()) { invalidos.push(nombre || '(sin nombre)'); continue; }
      (store.getAgentByName(proyecto.id, nombre) ? existentes : nuevos).push(e);
    }

    // Por defecto solo se informa: tocar el equipo sin que lo confirmes seria
    // una sorpresa desagradable.
    if (ensayo) {
      return json(res, 200, {
        ensayo: true, modo,
        nuevos: nuevos.map((x) => x.name),
        existentes: existentes.map((x) => x.name),
        invalidos,
        proyecto_origen: body.proyecto || null,
        proyecto_actual: { nombre: proyecto.name, ruta: proyecto.ruta_principal }
      });
    }

    const creados = [], actualizados = [], saltados = [];
    for (const e of nuevos) {
      try { creados.push(createAgent({ ...e, projectId: proyecto.id }).name); } catch (err) { invalidos.push(`${e.name}: ${err.message}`); }
    }
    for (const e of existentes) {
      if (modo !== 'actualizar') { saltados.push(e.name); continue; }
      const actual = store.getAgentByName(proyecto.id, e.name);
      store.updateAgent(actual.id, {
        area: e.area || null, instructions: e.instructions,
        model: e.model || null, effort: e.effort || null,
        avatar_seed: e.avatarSeed || actual.avatar_seed,
        avatar_color: e.avatarColor || null
      });
      actualizados.push(e.name);
    }
    store.event('equipo.importado', null, { creados: creados.length, actualizados: actualizados.length, saltados: saltados.length });
    return json(res, 200, { ok: true, creados, actualizados, saltados, invalidos });
  }

  if (p === '/api/app' && m === 'PATCH') {
    const body = await readBody(req);
    const cambios = {};

    if (body.nombre !== undefined) {
      const nombre = String(body.nombre || '').trim();
      if (!nombre) return json(res, 400, { error: 'el nombre no puede estar vacio' });
      if (nombre.length > 60) return json(res, 400, { error: 'el nombre no puede pasar de 60 caracteres' });
      cambios.nombre = nombre;
    }

    if (body.topeGastoDiario !== undefined) {
      const t = Number(body.topeGastoDiario);
      if (!Number.isFinite(t) || t < 0) return json(res, 400, { error: 'el tope debe ser un numero de 0 en adelante' });
      // Se avisa si ya se paso: guardarlo sin decirlo dejaria el equipo
      // parado sin explicacion.
      cambios.topeGastoDiario = t;
    }

    if (body.compactarAlPorcentaje !== undefined) {
      const v = Number(body.compactarAlPorcentaje);
      if (!Number.isFinite(v) || v < 0 || v > 100) {
        return json(res, 400, { error: 'el porcentaje debe estar entre 0 y 100 (0 = no compactar solo)' });
      }
      // Por debajo del 30% compactaria casi en cada turno y el equipo perderia
      // mas en resumir de lo que ahorra en contexto.
      if (v > 0 && v < 30) {
        return json(res, 400, { error: 'por debajo del 30% compactaria constantemente: usa 30 o mas, o 0 para desactivarlo' });
      }
      cambios.compactarAlPorcentaje = Math.round(v);
    }

    if (body.avisoContextoPorcentaje !== undefined) {
      const v = Number(body.avisoContextoPorcentaje);
      if (!Number.isFinite(v) || v < 0 || v > 100) {
        return json(res, 400, { error: 'el porcentaje debe estar entre 0 y 100 (0 = sin aviso)' });
      }
      // Avisar por encima del umbral de compactacion no sirve de nada: para
      // entonces el sistema ya habria compactado solo.
      const comp = Number(cambios.compactarAlPorcentaje ?? cfg.compactarAlPorcentaje) || 0;
      if (v > 0 && comp > 0 && v >= comp) {
        return json(res, 400, {
          error: `avisa antes del ${comp}%, que es cuando se compacta solo; por encima no te enterarias de nada nuevo`
        });
      }
      cambios.avisoContextoPorcentaje = Math.round(v);
    }

    if (body.ahorroContexto !== undefined) cambios.ahorroContexto = !!body.ahorroContexto;

    if (!Object.keys(cambios).length) return json(res, 400, { error: 'nada que cambiar' });

    try {
      guardar(cambios);
      Object.assign(cfg, cambios);   // surte efecto sin reiniciar el servicio
      store.event('app.ajustada', null, cambios);
      const gasto = store.gastoDelDia(cfg.zonaHoraria);
      return json(res, 200, {
        ok: true,
        ...cambios,
        gasto: gasto.total,
        frenaYa: cambios.topeGastoDiario > 0 && gasto.total >= cambios.topeGastoDiario
      });
    } catch (e) {
      return json(res, 500, { error: `no se pudo guardar: ${e.message}` });
    }
  }

  if (p === '/api/orquestador' && m === 'GET') {
    const pid = url.searchParams.get('projectId');
    const proyecto = pid && store.getProject(pid);
    if (!proyecto || proyecto.archived) return json(res, 404, { error: 'Proyecto no disponible: indica projectId.' });
    const equipo = store.listAgents(pid);
    const ids = new Set(equipo.map(a => a.id));
    const mailbox = store.db.prepare(`SELECT m.* FROM mailbox m
      JOIN agents a ON a.id=m.from_agent JOIN agents b ON b.id=m.to_agent
      WHERE a.project_id=? AND b.project_id=? AND m.status='queued' ORDER BY m.id`).all(pid,pid);
    return json(res, 200, {
      project: { id: proyecto.id, name: proyecto.name },
      agents: equipo.map(a => ({ ...agentPublic(a), proveedor: a.proveedor || proyecto.proveedor,
        ahora: a.status === 'working' ? cliVivo.ahora(a.id) : null })),
      tasks: store.workflow.list(pid), notices: store.workflow.notices(pid), mailbox,
      claims: store.listClaims().filter(c => ids.has(c.agent_id)),
      esperando: store.turnosEnEspera().filter(t => ids.has(t.agent_id)).map(t => ({ agente: t.agent_id, reintentos: t.reintentos, proximo: t.proximo_intento })),
      umbralCompactar: cfg.compactarAlPorcentaje,
      queue: store.queueCounts(pid), metricas: metricasOrquestador.informe(store,pid)
    });
  }

  // Mantenimiento manual desde el panel del orquestador: cerrar una tarea
  // atascada o marcar un aviso como resuelto, sin tocar historial ni
  // reintentar nada por su cuenta. Mismas operaciones que ya usa Jefe
  // Maestro (workflow.cancel / workflow.resolveNotice), solo que aqui las
  // dispara una persona desde el navegador en vez de un especialista.
  if (p === '/api/orquestador/tarea/cerrar' && m === 'POST') {
    try {
      const body = await readBody(req);
      const pid = String(body.projectId || '');
      const proyecto = pid && store.getProject(pid);
      if (!proyecto) return json(res, 404, { error: 'Proyecto no disponible: indica projectId.' });
      const task = store.workflow.get(String(body.taskId || ''), pid);
      if (!task) return json(res, 404, { error: 'Tarea no encontrada en este proyecto.' });
      store.workflow.cancel(task);
      store.event('tarea.cerrada_manual', null, { project_id: pid, task_id: task.id, title: task.title });
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (p === '/api/orquestador/aviso/resolver' && m === 'POST') {
    try {
      const body = await readBody(req);
      const pid = String(body.projectId || '');
      const proyecto = pid && store.getProject(pid);
      if (!proyecto) return json(res, 404, { error: 'Proyecto no disponible: indica projectId.' });
      store.workflow.resolveNotice(pid, String(body.noticeId || ''), String(body.response || 'Cerrado manualmente desde el panel de mantenimiento.'), { fuerza: true });
      store.event('aviso.resuelto_manual', null, { project_id: pid, notice_id: body.noticeId });
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (p === '/api/state' && m === 'GET') {
    // El selector de piso vive aqui: la lista de proyectos para pintarlo, y
    // cual es el activo (el que la interfaz pidio, o el primero que haya).
    const proyectos = store.listProjects();
    const pid = url.searchParams.get('projectId') || (proyectos[0] && proyectos[0].id) || null;
    // Una seleccion guardada puede apuntar a un proyecto eliminado o archivado.
    const proyectoActivo = proyectos.find((proyecto) => proyecto.id === pid) || proyectos[0] || null;

    const ultimos = new Map(store.ultimosMensajes().map((u) => [u.agent_id, u]));
    // Sin ningun proyecto creado todavia no hay nada que acotar: se ve la
    // instalacion vacia tal cual, para no esconder el primer arranque.
    const equipo = proyectoActivo ? store.listAgents(proyectoActivo.id) : store.listAllAgents();
    return json(res, 200, {
      projects: proyectos,
      project: proyectoActivo,
      agents: equipo.map((a) => {
        const u = ultimos.get(a.id);
        // Para el color del avatar: si su ultimo trabajo fallo, y si lo
        // ultimo que dijo te pide permiso o te pregunta algo.
        const ult = store.db.prepare('SELECT status FROM turns WHERE agent_id = ? ORDER BY id DESC LIMIT 1').get(a.id);
        const teEspera = teEsperaAgente(a, u || null);
        return {
          ...agentPublic(a),
          ultimo_turno: ult ? ult.status : null,
          te_espera: !!teEspera,
          // Que hace ahora, en palabras. Solo mientras trabaja: parado no hay
          // nada que contar y se ahorran bytes en cada sondeo.
          ahora: a.status === 'working' ? cliVivo.ahora(a.id) : null,
          // El resumen va recortado: lo usa la voz para anunciar el final, y
          // no tiene sentido enviar la respuesta entera en cada sondeo.
          ultimo_mensaje: u
            ? { id: u.id, rol: u.role, en: u.created_at, resumen: String(u.body || '').slice(0, 220) }
            : null
        };
      }),
      claims: store.listClaims().filter(c => !proyectoActivo || store.getAgent(c.agent_id)?.project_id === proyectoActivo.id).map((c) => ({ ...c, agent_name: nameOf(c.agent_id) })),
      ...store.queueCounts(proyectoActivo?.id || null),
      capacity: {
        project: proyectoActivo?.max_turnos || cfg.maxConcurrentTurnsPerProject || 10,
        global: cfg.maxConcurrentTurns,
        globalRunning: orq.busy
      },
      proveedores: proveedores.disponibles(cfg),
      app: {
        nombre: nombreApp(), color: colorServidor(),
        acceso: urlSegura(),
        // El reinicio de cuota llega en hora de Lima: el reloj se muestra en
        // la misma zona o habria que hacer la cuenta mentalmente.
        zona: cfg.zonaHoraria || 'America/Lima',
        ahora: new Date().toISOString()
      },
      gasto: (() => {
        const g = store.gastoDelDia(cfg.zonaHoraria, undefined, proyectoActivo?.id || null);
        const tope = Number(proyectoActivo?.tope_gasto) || 0;
        return { ...g, tope, frenado: tope > 0 && g.total >= tope };
      })(),
      guardia: store.incidentes(10).filter((i) => !i.visto)
        .map((i) => ({ id: i.id, nombre: nameOf(i.agent_id), n: i.cambios.length, cuando: i.created_at })),
      esperando: store.turnosEnEspera().filter(t => !proyectoActivo || store.getAgent(t.agent_id)?.project_id === proyectoActivo.id).map((t) => ({
        agente: t.agent_id,
        nombre: nameOf(t.agent_id),
        proximo: t.proximo_intento,
        reintentos: t.reintentos || 0,
        desde: t.espera_desde
      })),
      ajustes: {
        compactarAlPorcentaje: Number(cfg.compactarAlPorcentaje) || 0,
        avisoContextoPorcentaje: Number(cfg.avisoContextoPorcentaje) || 0,
        ahorroContexto: cfg.ahorroContexto !== false,
        rtk: !!cfg.rtkBin
      },
      opciones: { modelos: MODELOS_SUGERIDOS, esfuerzos: ESFUERZOS, modeloPorDefecto: cfg.model, esfuerzoPorDefecto: cfg.effort }
    });
  }

  // ================================================================
  // PROYECTOS (pisos)
  // ================================================================
  if (p === '/api/projects' && m === 'GET') {
    const proyectos = store.listProjects(url.searchParams.get('all') === '1');
    return json(res, 200, {
      projects: proyectos.map((pr) => ({
        ...pr,
        paths: store.listProjectPaths(pr.id),
        services: store.listProjectServices(pr.id),
        arquitecto: (() => { const a = store.getArquitecto(pr.id); return a ? { id: a.id, name: a.name } : null; })(),
        especialistas: store.listAgents(pr.id).length
      }))
    });
  }

  let mmProj = p.match(/^\/api\/projects\/([^/]+)$/);
  if (mmProj && m === 'GET') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    return json(res, 200, {
      ...pr,
      paths: store.listProjectPaths(pr.id),
      services: store.listProjectServices(pr.id),
      agents: store.listAgents(pr.id, true).map(agentPublic)
    });
  }

  // Alta de proyecto. Nombre y ruta principal son obligatorios: "todo
  // proyecto se registra con nombre y carpeta de codigo donde trabajara".
  // Al crearse, nace SOLO con su arquitecto: el resto de especialistas los
  // decide el, o los das de alta tu a mano.
  if (p === '/api/projects' && m === 'POST') {
    const body = await readBody(req);
    try {
      const nombre = String(body.name || '').trim();
      const rutaPrincipal = String(body.rutaPrincipal || '').trim();
      if (!nombre) return json(res, 400, { error: 'el proyecto necesita un nombre' });
      // Absoluta según el sistema (en el PC con Windows: C:\Proyectos\mi-web).
      if (!path.isAbsolute(rutaPrincipal)) return json(res, 400, { error: process.platform === 'win32' ? 'la ruta principal debe ser absoluta, por ejemplo C:\\Proyectos\\mi-web' : 'la ruta principal debe ser una ruta absoluta' });
      const proveedor = proveedorDeProyecto(body.proveedor);

      const limites = projectLimits(body);
      const id = uid('proj');
      // Cuenta EXCLUSIVA de este piso: un piso con Claude Max y otro con
      // Claude Pro, en el mismo puerto, se consigue con una carpeta de
      // sesion distinta por proyecto. Nace vacia: hay que entrar con ella
      // (el usuario pone la sesion, como quedo dicho).
      const sessionDir = path.join(cfg.dataDir, 'proyectos', id, 'session');
      fs.mkdirSync(sessionDir, { recursive: true });

      const proyecto = store.createProject({
        id, name: nombre, proveedor, sessionDir, rutaPrincipal,
        maxTurnos: limites.max_turnos ?? null,
        topeGasto: limites.tope_gasto ?? null
      });

      // Rutas secundarias y servicios que ya se quieran dar de alta en el
      // mismo formulario (el boton "+" se puede repetir en la creacion).
      for (const r of (Array.isArray(body.rutasSecundarias) ? body.rutasSecundarias : [])) {
        try { store.addProjectPath(id, r, false); } catch { /* ruta invalida o repetida: se ignora, no rompe la creacion */ }
      }
      for (const s of (Array.isArray(body.servicios) ? body.servicios : [])) {
        try { store.addProjectService(id, s); } catch { /* repetido: se ignora */ }
      }

      const arquitecto = crearArquitecto(proyecto);
      return json(res, 201, {
        ...proyecto,
        paths: store.listProjectPaths(id),
        services: store.listProjectServices(id),
        arquitecto: agentPublic(arquitecto)
      });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }

  // El boton "+" de rutas, por separado: un proyecto nunca cambia su ruta
  // principal, pero va sumando rutas de trabajo con el tiempo.
  mmProj = p.match(/^\/api\/projects\/([^/]+)\/paths$/);
  if (mmProj && m === 'POST') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    const body = await readBody(req);
    try { return json(res, 200, { paths: store.addProjectPath(pr.id, body.ruta, false) }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }

  // El boton "+" de servicios: la lista blanca de lo que este piso puede
  // reiniciar. Vive en la base, no en manos del agente: reiniciar es una
  // HERRAMIENTA que ejecuta el servidor, nunca un "sudo systemctl" del agente.
  mmProj = p.match(/^\/api\/projects\/([^/]+)\/services$/);
  if (mmProj && m === 'POST') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    const body = await readBody(req);
    try { return json(res, 200, { services: store.addProjectService(pr.id, body.servicio) }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }

  // Dar acceso REAL de sistema a una ruta ya declarada. Declarar y poder
  // escribir de verdad son dos pasos a proposito: declarar es gratis y
  // reversible; conceder toca permisos de sistema y pasa por el ayudante
  // de root, con su lista negra.
  mmProj = p.match(/^\/api\/projects\/([^/]+)\/paths\/(\d+)\/conceder$/);
  if (mmProj && m === 'POST') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    const rutaId = Number(mmProj[2]);
    const fila = store.listProjectPaths(pr.id).find((r) => r.id === rutaId);
    if (!fila) return json(res, 404, { error: 'ruta no encontrada en este proyecto' });
    const out = permisos.conceder(fila.ruta);
    if (out.ok) store.marcarRutaConcedida(rutaId, true);
    return json(res, out.ok ? 200 : 400, out);
  }

  // Quitar una ruta declarada (nunca la principal: ahi viven los
  // contratos, y un proyecto sin ella deja de tener donde escribirlos).
  // Elegir otra ruta como principal. Solo si la carpeta existe aquí y nadie
  // del proyecto está trabajando (su turno usa la principal como carpeta).
  mmProj = p.match(/^\/api\/projects\/([^/]+)\/paths\/(\d+)\/principal$/);
  if (mmProj && m === 'POST') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    const fila = store.listProjectPaths(pr.id).find((r) => r.id === Number(mmProj[2]));
    if (!fila) return json(res, 404, { error: 'esa ruta no pertenece a este proyecto' });
    let esCarpeta = false;
    try { esCarpeta = fs.statSync(fila.ruta).isDirectory(); } catch { /* no existe */ }
    if (!esCarpeta) return json(res, 400, { error: `la carpeta ${fila.ruta} no existe en esta máquina: créala antes de hacerla principal` });
    const trabajando = store.listAgents(pr.id).filter((a) => a.status === 'working').map((a) => a.name);
    if (trabajando.length) return json(res, 409, { error: `espera a que termine: ${trabajando.join(', ')} está trabajando en este proyecto` });
    try {
      const paths = store.hacerPrincipal(pr.id, fila.id);
      // Los contratos legibles, a la nueva carpeta (los que mandan están en la base).
      for (const a of store.listAgents(pr.id)) {
        const c = store.getContract(a.id);
        if (c) escribirContratoLegible(a, c);
      }
      return json(res, 200, { paths, proyecto: store.getProject(pr.id) });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  mmProj = p.match(/^\/api\/projects\/([^/]+)\/paths\/(\d+)$/);
  if (mmProj && m === 'DELETE') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    try { return json(res, 200, { paths: store.removeProjectPath(pr.id, Number(mmProj[2])) }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }

  mmProj = p.match(/^\/api\/projects\/([^/]+)\/services\/(\d+)$/);
  if (mmProj && m === 'DELETE') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    return json(res, 200, { services: store.removeProjectService(pr.id, Number(mmProj[2])) });
  }

  // Ajustes del proyecto que SI pueden cambiar con el tiempo: la cuenta, el
  // tope de turnos y el tope de gasto. El nombre y la ruta principal no
  // estan en esta lista a proposito: "un piso nunca cambia de carpeta".
  mmProj = p.match(/^\/api\/projects\/([^/]+)$/);
  if (mmProj && m === 'PATCH') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    const body = await readBody(req);
    const cambios = {};
    if (body.proveedor !== undefined) cambios.proveedor = proveedorDeProyecto(body.proveedor);
    try { Object.assign(cambios, projectLimits(body)); }
    catch (e) { return json(res, 400, { error: e.message }); }
    try { return json(res, 200, store.updateProject(pr.id, cambios)); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }

  // Asigna o actualiza el contrato de un especialista: lo que puede
  // ESCRIBIR. Lo llama el arquitecto (MCP, ver bridge) o el usuario desde
  // aqui (admin). "actualizadoPor" queda en el registro para saber cual fue.
  const mmContrato = p.match(/^\/api\/agents\/([^/]+)\/contract$/);
  if (mmContrato && m === 'POST') {
    const a = store.getAgent(decodeURIComponent(mmContrato[1]));
    if (!a) return json(res, 404, { error: 'agente no encontrado' });
    if (a.es_arquitecto) return json(res, 400, { error: 'el arquitecto no lleva contrato de codigo: el suyo es fijo, solo /contracts' });
    const body = await readBody(req);
    const rutas = Array.isArray(body.rutasEscritura) ? body.rutasEscritura.map(String) : [];
    const out = store.setContract(a.id, {
      projectId: a.project_id, rutasEscritura: rutas, alcance: body.alcance || null,
      actualizadoPor: body.actualizadoPor || 'usuario'
    });
    escribirContratoLegible(a, out);
    return json(res, 200, out);
  }

  if (p === '/api/agents' && m === 'GET') {
    const pid = url.searchParams.get('projectId');
    const incluirArchivados = url.searchParams.get('all') === '1';
    const lista = pid ? store.listAgents(pid, incluirArchivados) : store.listAllAgents(incluirArchivados);
    return json(res, 200, { agents: lista.map(agentPublic) });
  }

  if (p === '/api/agents' && m === 'POST') {
    const body = await readBody(req);
    try { return json(res, 201, agentPublic(createAgent(body))); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }

  let mm = p.match(/^\/api\/agents\/([^/]+)$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]);
    const a = store.getAgent(id);
    if (!a) return json(res, 404, { error: 'agente no encontrado' });

    if (m === 'GET') return json(res, 200, agentPublic(a));

    if (m === 'PATCH') {
      const body = await readBody(req);
      if (body.name && body.name !== a.name && store.getAgentByName(a.project_id, body.name)) {
        return json(res, 400, { error: 'ya existe otro especialista con ese nombre en este proyecto' });
      }
      if (body.effort !== undefined && body.effort !== null && body.effort !== '' && !ESFUERZOS.includes(body.effort)) {
        return json(res, 400, { error: `Esfuerzo invalido "${body.effort}". Admitidos: ${ESFUERZOS.join(', ')}.` });
      }

      // Se arma un objeto explicito en vez de pasar el cuerpo del usuario a la
      // base de datos: lo que llega del navegador no decide que columnas se
      // escriben. Antes se traducia avatarSeed a avatar_seed pero se dejaba
      // tambien la clave original, que se perdia en silencio por el camino.
      const cambios = {};
      if (body.name !== undefined) cambios.name = body.name;
      if (body.area !== undefined) cambios.area = body.area;
      if (body.instructions !== undefined) cambios.instructions = body.instructions;
      if (body.model !== undefined) cambios.model = body.model === '' ? null : body.model;
      if (body.effort !== undefined) cambios.effort = body.effort === '' ? null : body.effort;
      if (body.proveedor !== undefined) {
        const nom = String(body.proveedor || '').toLowerCase();
        if (nom && !proveedores.PROVEEDORES[nom]) {
          return json(res, 400, { error: `proveedor desconocido "${nom}"` });
        }
        cambios.proveedor = nom || null;
      }
      if (body.recepcion !== undefined) cambios.recepcion = body.recepcion ? 1 : 0;
      if (body.avatarSeed) cambios.avatar_seed = String(body.avatarSeed);
      if (body.avatarColor !== undefined) {
        const c = String(body.avatarColor || '').trim();
        if (c && !/^#[0-9a-f]{6}$/i.test(c)) return json(res, 400, { error: 'color invalido: usa formato #rrggbb' });
        cambios.avatar_color = c || null;
      }

      // Cada proveedor guarda sus conversaciones a su manera: el id de un hilo
      // de Codex no lo puede retomar Claude ni al reves. Si cambia el proveedor
      // efectivo (el propio o, si no tiene, el del proyecto), la conversacion
      // empieza de cero, como con «Reiniciar contexto».
      if (cambios.proveedor !== undefined && a.session_id) {
        const proyectoAgente = store.getProject(a.project_id);
        const efectivo = (x) => x || (proyectoAgente && proyectoAgente.proveedor) || 'claude';
        if (efectivo(cambios.proveedor) !== efectivo(a.proveedor)) {
          cambios.session_id = null;
          store.db.prepare('UPDATE conversation_sessions SET session_id=NULL WHERE agent_id=?').run(id);
          store.event('session.reset', id, { motivo: `cambio de proveedor: ${efectivo(a.proveedor)} → ${efectivo(cambios.proveedor)}` });
        }
      }

      const antes = { model: a.model, effort: a.effort, area: a.area, name: a.name, proveedor: a.proveedor };
      const actualizado = store.updateAgent(id, cambios);
      const camposCambiados = Object.keys(antes).filter((k) => antes[k] !== actualizado[k]);
      if (camposCambiados.length) {
        store.event('agente.actualizado', id, {
          cambios: camposCambiados,
          antes: Object.fromEntries(camposCambiados.map((k) => [k, antes[k]])),
          ahora: Object.fromEntries(camposCambiados.map((k) => [k, actualizado[k]]))
        });
      }
      return json(res, 200, agentPublic(actualizado));
    }

    if (m === 'DELETE') {
      store.releaseAllFor(id);
      if (url.searchParams.get('purgar') === '1') {
        store.borrarAgente(id);
        return json(res, 200, { ok: true, borrado: true });
      }
      store.updateAgent(id, { archived: 1 });
      store.event('agent.archived', id, {});
      return json(res, 200, { ok: true });
    }
  }

  // Notas privadas del usuario sobre un especialista. NO se envian nunca al
  // modelo: no entran en el prompt, ni en las instrucciones, ni en el
  // contexto del turno. Son una libreta al margen de la conversacion.
  mm = p.match(/^\/api\/agents\/([^/]+)\/notas$/);
  if (mm) {
    const a = store.getAgent(mm[1]);
    if (!a) return json(res, 404, { error: 'no existe' });
    if (m === 'GET') return json(res, 200, { notas: a.notas || '' });
    if (m === 'PUT') {
      const b = await readBody(req);
      const texto = String(b.notas || '').slice(0, 20000);
      store.updateAgent(a.id, { notas: texto });
      return json(res, 200, { ok: true, tiene_notas: !!texto.trim() });
    }
    return json(res, 405, { error: 'metodo no admitido' });
  }

  // Lo escrito y sin enviar en el chat del especialista: sobrevive a recargar
  // la pagina y se ve desde otro dispositivo. Al enviar se borra (POST messages).
  mm = p.match(/^\/api\/agents\/([^/]+)\/borrador$/);
  if (mm) {
    const a = store.getAgent(decodeURIComponent(mm[1]));
    if (!a) return json(res, 404, { error: 'no existe' });
    if (m === 'GET') return json(res, 200, store.borrador(`agente:${a.id}`));
    if (m === 'PUT') {
      const b = await readBody(req);
      return json(res, 200, store.guardarBorrador(`agente:${a.id}`, b.texto));
    }
    return json(res, 405, { error: 'metodo no admitido' });
  }

  mm = p.match(/^\/api\/agents\/([^/]+)\/attachments$/);
  if (mm && m === 'POST') {
    const a = store.getAgent(decodeURIComponent(mm[1]));
    if (!a) return json(res, 404, { error: 'agente no encontrado' });

    const nombre = nombreSeguro(decodeURIComponent(req.headers['x-v4-filename'] || 'archivo'));
    let datos;
    try {
      datos = await leerBinario(req, (cfg.maxUploadMb || 50) * 1048576);
    } catch (e) {
      return json(res, 413, { error: e.message });
    }
    if (!datos.length) return json(res, 400, { error: 'archivo vacio' });

    const dir = dirAdjuntos(a);
    const sello = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    let final = `${sello}-${nombre}`;
    let n = 1;
    while (fs.existsSync(path.join(dir, final))) final = `${sello}-${n++}-${nombre}`;

    const destino = path.join(dir, final);
    fs.writeFileSync(destino, datos, { mode: 0o640 });
    store.event('adjunto', a.id, { archivo: final, bytes: datos.length });

    return json(res, 201, {
      nombre: final, ruta: destino, bytes: datos.length,
      url: `/api/agents/${a.id}/attachments/${encodeURIComponent(final)}`
    });
  }

  mm = p.match(/^\/api\/agents\/([^/]+)\/attachments\/(.+)$/);
  if (mm && m === 'GET') {
    const a = store.getAgent(decodeURIComponent(mm[1]));
    if (!a) return json(res, 404, { error: 'agente no encontrado' });
    const dir = dirAdjuntos(a);
    const archivo = path.join(dir, nombreSeguro(decodeURIComponent(mm[2])));
    if (!archivo.startsWith(dir) || !fs.existsSync(archivo)) return json(res, 404, { error: 'archivo no encontrado' });

    const ext = path.extname(archivo).toLowerCase();
    const tipo = MIME[ext] || (/(jpg|jpeg)/.test(ext) ? 'image/jpeg' : /webp/.test(ext) ? 'image/webp' : /gif/.test(ext) ? 'image/gif' : 'application/octet-stream');
    res.writeHead(200, { 'content-type': tipo, 'cache-control': 'private, max-age=3600' });
    return fs.createReadStream(archivo).pipe(res);
  }

  mm = p.match(/^\/api\/agents\/([^/]+)\/messages$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]);
    const a = store.getAgent(id);
    if (!a) return json(res, 404, { error: 'agente no encontrado' });

    if (m === 'GET') {
      // Tres modos, y el que mas se usa es el barato:
      //   ?desde=N   solo lo posterior a N  -> el sondeo, cada pocos segundos
      //   ?antes=N   los anteriores a N     -> cargar hacia arriba
      //   sin nada   los ultimos            -> abrir la conversacion
      const desde = Number(url.searchParams.get('desde') || 0);
      const antes = Number(url.searchParams.get('antes') || 0);
      const limite = Math.min(500, Math.max(10, Number(url.searchParams.get('limite') || 120)));

      const channel = url.searchParams.get('conversation') || 'user';
      if (!store.workflow.channels(a).some(c => c.id === channel)) return json(res, 400, { error: 'Conversación inválida' });
      let msgs = store.workflow.conversation(a, channel, { after: desde, before: antes, limit: limite });
      const total = channel === 'user' || channel === 'legacy'
        ? store.db.prepare('SELECT COUNT(*) n FROM messages WHERE agent_id=? AND conversation_id=?').get(id, channel).n
        : store.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id=?').get(channel).n;
      // Al abrir la conversacion, solo desde el ultimo «Reiniciar contexto»:
      // funciona como un clear. Lo anterior queda tras «cargar anteriores».
      let cortado = false;
      if (!desde && !antes && channel === 'user') {
        const corte = store.db.prepare("SELECT MAX(id) id FROM messages WHERE agent_id=? AND conversation_id='user' AND json_extract(meta,'$.corte')=1").get(id).id;
        if (corte) { const antesDe = msgs.length; msgs = msgs.filter((x) => x.id >= corte); cortado = msgs.length < antesDe || msgs.length < total; }
      }
      return json(res, 200, { messages: msgs, status: a.status, total, conversations: store.workflow.channels(a),
        hayAnteriores: !desde && msgs.length > 0 && (cortado || msgs.length < total) });
    }

    if (m === 'POST') {
      const body = await readBody(req);
      if (body.conversation && body.conversation !== 'user') return json(res, 400, { error: 'Canal interno de lectura.' });
      const text = String(body.text || '').trim();
      const adjuntos = Array.isArray(body.attachments) ? body.attachments.slice(0, 20) : [];
      if (!text && !adjuntos.length) return json(res, 400, { error: 'mensaje vacio' });

      const metaUsuario = { ...(adjuntos.length ? { attachments: adjuntos } : {}), ...(body.planPrimero === true ? { plan_primero: true } : {}) };
      store.addMessage(id, 'user', text || '(archivos adjuntos)', Object.keys(metaUsuario).length ? metaUsuario : null);
      store.borrarBorrador(`agente:${id}`);   // enviado: que no reaparezca en otro dispositivo

      // Al agente se le pasa la RUTA real: asi abre el archivo con su propia
      // herramienta de lectura en vez de recibir una copia en el texto.
      let prompt = adjuntos.length
        ? `${text || 'Revisa los archivos adjuntos.'}\n\nArchivos adjuntos (abrelos con tu herramienta de lectura):\n` +
          adjuntos.map((f) => `- ${f.ruta}`).join('\n')
        : text;

      // Una mencion deja de ser una sugerencia: se convierte en instruccion.
      const menciones = mencionados(text, id);
      if (menciones.length) {
        prompt += `\n\nEl usuario ha mencionado a ${menciones.map((x) => `"${x.name}"`).join(', ')}. ` +
          'Consultales con mcp__v4__send_message antes de responder, enviandole a cada uno su parte concreta. ' +
          'No supongas lo que diran: espera su respuesta, que te llegara como un mensaje nuevo.';
        store.event('mencion', id, { a: menciones.map((x) => x.name) });
      }

      const chief = store.getArquitecto(a.project_id);
      const target = chief || a;
      // «Planear primero» (fase 2): el primer turno es de solo lectura y
      // termina en un plan que el usuario aprueba, corrige o cancela.
      const planPrimero = body.planPrimero === true;
      const task = store.workflow.create(target, { owner: target.id, title: text.slice(0, 160) || 'Revisar adjuntos',
        instructions: prompt, acceptance: 'Cumplir el encargo del usuario y registrar las pruebas y el resultado.', planPrimero });
      if (target.id !== id) store.addMessage(target.id, 'user', text || '(archivos adjuntos)', planPrimero ? { plan_primero: true } : null);
      const turnId = planPrimero
        ? store.workflow.schedule(task, promptPlan(`[TRABAJO ${task.id}]\n${prompt}`, task), 'user', 'user', 'plan')
        : store.workflow.schedule(task, `[TRABAJO ${task.id}]\n${prompt}\nUsa task_create para delegar y task_update para validar o pedir una prueba humana.`, 'user');
      return json(res, 202, { ok: true, turn_id: turnId, chief_id: target.id, task_id: task.id });
    }
  }

  mm = p.match(/^\/api\/agents\/([^/]+)\/stop$/);
  if (mm && m === 'POST') {
    const id = decodeURIComponent(mm[1]);
    const a = store.getAgent(id);
    if (!a) return json(res, 404, { error: 'agente no encontrado' });
    return json(res, 200, { ok: true, ...orq.detener(id) });
  }

  mm = p.match(/^\/api\/agents\/([^/]+)\/activity$/);
  if (mm && m === 'GET') {
    const id = decodeURIComponent(mm[1]);
    if (!store.getAgent(id)) return json(res, 404, { error: 'agente no encontrado' });
    const desde = Number(url.searchParams.get('desde') || 0);
    return json(res, 200, { actividad: store.listarActividad(id, desde) });
  }

  // La consola del CLI en vivo. No sale del registro en disco: ese se
  // escribe entero cuando el turno acaba, justo cuando ya no sirve para ver
  // donde se atasco. Sale del flujo de eventos en memoria, y solo trae el
  // turno en curso.
  mm = p.match(/^\/api\/agents\/([^/]+)\/cli$/);
  if (mm && m === 'GET') {
    const id = decodeURIComponent(mm[1]);
    const a = store.getAgent(id);
    if (!a) return json(res, 404, { error: 'agente no encontrado' });
    const desde = Number(url.searchParams.get('desde') || 0);
    const solo = url.searchParams.get('solo');
    const vivo = cliVivo.leer(id, desde, 100, solo === 'ordenes' ? 'ordenes' : null);
    // Sin turno en marcha no hay «ahora», aunque el anillo no viera el final.
    if (vivo.ahora && a.status !== 'working') vivo.ahora = { ...vivo.ahora, frase: '', orden: null, enCurso: false };
    return json(res, 200, { ...vivo, trabajando: a.status === 'working' });
  }

  // Resumen en vivo (Groq) de lo que esta haciendo. Solo se pide mientras
  // alguien lo mira; el ritmo de llamadas lo acota narrador.js.
  mm = p.match(/^\/api\/agents\/([^/]+)\/narracion$/);
  if (mm && m === 'GET') {
    const id = decodeURIComponent(mm[1]);
    const a = store.getAgent(id);
    if (!a) return json(res, 404, { error: 'agente no encontrado' });
    return json(res, 200, narrador.leer(cfg, id, { trabajando: a.status === 'working' }));
  }

  // Respuestas rapidas segun la pregunta del ultimo mensaje del agente.
  // Mientras trabaja no hay nada que contestar todavia.
  mm = p.match(/^\/api\/agents\/([^/]+)\/respuestas$/);
  if (mm && m === 'GET') {
    const id = decodeURIComponent(mm[1]);
    const a = store.getAgent(id);
    if (!a) return json(res, 404, { error: 'agente no encontrado' });
    if (a.status === 'working') return json(res, 200, { mensajeId: null, opciones: [] });
    return json(res, 200, respuestas.leer(cfg, store.workflow.conversation(a, 'user', { limit: 12 })));
  }

  mm = p.match(/^\/api\/agents\/([^/]+)\/compact$/);
  if (mm && m === 'POST') {
    const id = decodeURIComponent(mm[1]);
    const a = store.getAgent(id);
    if (!a) return json(res, 404, { error: 'agente no encontrado' });
    if (!a.session_id) return json(res, 400, { error: 'este especialista todavia no tiene conversacion que compactar' });

    // Se encola como un turno normal: respeta la concurrencia y deja rastro.
    const turnId = store.enqueueTurn({ agentId: id, prompt: '/compact', origin: 'compactar', chainId: uid('chain'), hop: 0 });
    return json(res, 202, { ok: true, turn_id: turnId });
  }

  mm = p.match(/^\/api\/agents\/([^/]+)\/reset$/);
  if (mm && m === 'POST') {
    const id = decodeURIComponent(mm[1]);
    store.updateAgent(id, { session_id: null });
    store.workflow.saveSession(id, 'user', null);
    // Como un "clear": el chat empieza limpio desde esta marca. Lo anterior
    // no se borra; se puede volver a cargar con «cargar mensajes anteriores».
    store.addMessage(id, 'system', '— Contexto reiniciado: conversación nueva —', { corte: true });
    store.event('session.reset', id, { motivo: 'peticion del usuario' });
    return json(res, 200, { ok: true });
  }

  // --- proveedores de modelo ---
  //
  // La cuenta es del PROYECTO, no de la instalacion: "4 cuentas Claude, una
  // por proyecto" se consigue apuntando CLAUDE_CONFIG_DIR a la carpeta de
  // sesion de ESE proyecto en vez de a la global. projectId es obligatorio
  // en los ocho puntos de entrada de aqui abajo: sin el, no hay forma de
  // saber de que piso se esta hablando y el fallo que acabas de ver
  // -proyectos compartiendo cuenta- vuelve a pasar.
  function cfgDelProyecto(proyecto) {
    // vaultDir tambien va aqui: el vault es memoria del EQUIPO, y equipo
    // significa piso desde que existen proyectos. Antes de esto vault.*
    // leia cfg.dataDir tal cual -el de la instalacion entera-, asi que
    // una nota de un proyecto aparecia en la busqueda de cualquier otro.
    // Verificado asi, contra el servicio real: escribi una nota "como si"
    // fuera de un proyecto y la encontre buscando sin ningun contexto.
    return {
      ...cfg,
      sessionDir: proyecto.session_dir, sessionDirCodex: proyecto.session_dir,
      vaultDir: path.join(cfg.dataDir, 'proyectos', proyecto.id, 'vault')
    };
  }
  function proyectoDePeticion(idOQuery) {
    const id = idOQuery ? String(idOQuery).trim() : '';
    if (!id) return null;
    return store.getProject(id);
  }

  // Modo editor: explorar y editar archivos SOLO dentro de la carpeta del
  // proyecto (src/editor.js comprueba cada ruta con realpath).
  if (p.startsWith('/api/editor/')) {
    const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const accion = p.slice('/api/editor/'.length);
    try {
      const raiz = editor.raizDe(proyecto);
      const q = (k) => url.searchParams.get(k) || '';
      if (accion === 'raiz' && m === 'GET') return json(res, 200, { carpeta: raiz, nombre: path.basename(raiz) });
      if (accion === 'listar' && m === 'GET') return json(res, 200, editor.listar(raiz, q('ruta')));
      if (accion === 'leer' && m === 'GET') return json(res, 200, editor.leer(raiz, q('ruta'), { soloStat: q('stat') === '1' }));
      if (accion === 'buscar' && m === 'GET') return json(res, 200, editor.buscar(raiz, q('q')));
      if (m === 'POST') {
        const b = await readBody(req, 8_000_000);
        if (accion === 'guardar') return json(res, 200, editor.guardar(raiz, b.ruta, b.contenido, { mtimeEsperado: b.mtime, forzar: !!b.forzar }));
        if (accion === 'crear') return json(res, 200, editor.crear(raiz, b.ruta, { carpeta: !!b.carpeta }));
        if (accion === 'renombrar') return json(res, 200, editor.renombrar(raiz, b.de, b.a));
        if (accion === 'borrar') return json(res, 200, editor.borrar(raiz, b.ruta));
      }
      return json(res, 404, { error: 'accion desconocida' });
    } catch (e) {
      return json(res, e.http || 500, { error: e.message, ...(e.mtime ? { mtime: e.mtime } : {}) });
    }
  }

  // Widget flotante de uso: la cuenta asignada al proyecto y sus ventanas
  // (5 horas, 7 dias). Solo lee la base de datos: se puede pedir a menudo.
  if (p === '/api/uso' && m === 'GET') {
    const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    return json(res, 200, uso.delProyecto(store, proyecto, url.searchParams.get('agentId')));
  }

  if (p === '/api/providers' && m === 'GET') {
    const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId: la cuenta es de un proyecto, no de la instalacion' });
    const VENTANAS = { five_hour: 300, seven_day: 10080, seven_day_opus: 10080, seven_day_sonnet: 10080, seven_day_overage_included: 10080 };
    const ahora = Math.floor(Date.now() / 1000);
    const limites = proveedor => store.listarLimites(proyecto.id, proveedor).map((l) => ({
      tipo: l.tipo,
      etiqueta: l.tipo === 'five_hour' ? '5 horas' : l.tipo.startsWith('seven_day') ? '7 dias' : l.tipo,
      ventana_min: VENTANAS[l.tipo] || null,
      usado_pct: l.utilizacion === null ? null : Math.round(l.utilizacion * 100),
      reinicia_en: l.reinicia_en,
      faltan_seg: l.reinicia_en ? Math.max(0, l.reinicia_en - ahora) : null,
      estado: l.estado,
      sobreuso: !!l.sobreuso,
      visto_en: l.visto_en
    }));
    const cfgP = cfgDelProyecto(proyecto);
    // Cuenta por API key: no hay sesión que mirar, sino clave y gasto de hoy.
    const dePago = (nombre) => {
      const c = claves.deProyecto(store, proyecto.id, nombre);
      if (!c) return null;
      const r = claves.resumen(store, cfg, c);
      return { proveedor: nombre, etiqueta: nombre === 'deepseek' ? 'DeepSeek' : 'Claude', disponible: true, conectado: true, clave: true,
        cuenta: c.etiqueta, plan: `API key · hoy ${claves.dinero(r.gasto_hoy)} de ${claves.dinero(r.tope_diario)}`,
        credenciales: { vigente: true, utilizable: true }, limites: [] };
    };
    const deepseek = dePago('deepseek');
    return json(res, 200, {
      proveedores: [
        dePago('claude') || { ...(await auth.estado(cfgP)), limites: limites('claude') },
        { ...(await authCodex.estado(cfgP)), limites: limites('codex') },
        ...(deepseek ? [deepseek] : [])
      ]
    });
  }

  if (p === '/api/providers/claude/login' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const dePago = claves.deProyecto(store, proyecto.id, 'claude');
    if (dePago) return json(res, 409, { error: `este proyecto usa la cuenta de pago «${dePago.etiqueta}» (API key): libérala antes en Orquestador → Cuentas` });
    try {
      return json(res, 200, await auth.iniciarLogin(cfgDelProyecto(proyecto), { consola: !!body.consola }));
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }

  if (p === '/api/providers/claude/code' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    // Mismo proyecto que en /login: enviarCodigo compara el archivo de
    // credenciales de ANTES contra el de DESPUES para saber si de verdad
    // escribio algo, y eso solo tiene sentido mirando la misma carpeta.
    const out = await auth.enviarCodigo(cfgDelProyecto(proyecto), body.codigo);
    store.event(out.ok ? 'proveedor.conectado' : 'proveedor.fallo', null, { proyecto: proyecto.name, cuenta: out.cuenta || null, error: out.error || null });
    // La sesion conectada aqui tambien entra en el baul de sesiones.
    if (out.ok) out.baul = await registrarSesionEnBaul(proyecto, 'claude');
    return json(res, out.ok ? 200 : 400, out);
  }

  if (p === '/api/providers/claude/cancel' && m === 'POST') {
    auth.cancelar('cancelado por el usuario');
    return json(res, 200, { ok: true });
  }

  if (p === '/api/providers/claude/logout' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    liberarDelBaulAntesDeCerrar(proyecto, 'claude');
    const out = await auth.cerrarSesion(cfgDelProyecto(proyecto));
    store.event('proveedor.desconectado', null, { proyecto: proyecto.name, ...out });
    return json(res, out.ok ? 200 : 400, out);
  }

  // Codex se conecta por codigo de dispositivo: se entrega enlace y codigo, y
  // el propio CLI termina solo cuando el usuario autoriza. No hay nada que
  // pegar de vuelta, solo que preguntar si ya esta.
  if (p === '/api/providers/codex/login' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const out = await authCodex.iniciar(cfgDelProyecto(proyecto));
    return json(res, out.error ? 400 : 200, out);
  }

  if (p === '/api/providers/codex/check' && m === 'GET') {
    const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const out = await authCodex.comprobar(cfgDelProyecto(proyecto));
    if (out.listo) store.event('proveedor.conectado', null, { proveedor: 'codex', proyecto: proyecto.name, cuenta: out.cuenta || null });
    if (out.listo) out.baul = await registrarSesionEnBaul(proyecto, 'codex');
    return json(res, 200, out);
  }

  if (p === '/api/providers/codex/cancel' && m === 'POST') {
    return json(res, 200, authCodex.cancelar('cancelado por el usuario'));
  }

  if (p === '/api/providers/codex/logout' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    liberarDelBaulAntesDeCerrar(proyecto, 'codex');
    const out = await authCodex.cerrarSesion(cfgDelProyecto(proyecto));
    store.event('proveedor.desconectado', null, { proveedor: 'codex', proyecto: proyecto.name, ...out });
    return json(res, out.ok ? 200 : 400, out);
  }

  // --- bano/pool de cuentas: sesiones de proveedor independientes de un
  // proyecto, reasignables a cualquiera del mismo proveedor. ---
  function cfgDeCuentaPeticion(cuenta) { return cuentasPool.cfgDeCuenta(cfg, cuenta); }

  if (p === '/api/cuentas' && m === 'GET') {
    const lista = store.listarCuentas();
    const ahora = Math.floor(Date.now() / 1000);
    const conLimites = lista.map((c) => ({
      ...c, cred_huella: undefined, cred_at: undefined, huella_sync: undefined, prueba: undefined,
      sesion: cuentasPool.sesionDe(store, c),
      reconectable: c.estado !== 'conectando' && !cuentasPool.noReconectable(store, c),
      ...(claves.esClave(c) ? claves.resumen(store, cfg, c) : {}),
      limites: store.listarLimitesCuenta(c.id, c.proveedor).map((l) => ({
        tipo: l.tipo,
        etiqueta: l.tipo === 'five_hour' ? '5 horas' : l.tipo.startsWith('seven_day') ? '7 dias' : l.tipo,
        usado_pct: l.utilizacion === null ? null : Math.round(l.utilizacion * 100),
        reinicia_en: l.reinicia_en,
        faltan_seg: l.reinicia_en ? Math.max(0, l.reinicia_en - ahora) : null,
        estado: l.estado,
        sobreuso: !!l.sobreuso
      }))
    }));
    return json(res, 200, { cuentas: conLimites, quotum: cfg.quotum === true });
  }

  if (p === '/api/cuentas' && m === 'POST') {
    const body = await readBody(req);
    try {
      const id = uid('cuenta');
      const sessionDir = path.join(cfg.dataDir, 'cuentas', id, 'session');
      // Por API key: la clave llega en el cuerpo, se guarda y no se devuelve nunca.
      if (body.tipo === 'clave') {
        const { proveedor, etiqueta, clave, topeTurno, topeDiario } = body;
        if (proveedor === 'quotum' && cfg.quotum !== true) throw new Error('quotum está apagado en esta instalación');
        return json(res, 201, claves.crear(store, { id, proveedor, etiqueta, sessionDir, clave, topeTurno, topeDiario }));
      }
      fs.mkdirSync(sessionDir, { recursive: true });
      const cuenta = store.crearCuenta({ id, proveedor: body.proveedor, etiqueta: body.etiqueta, sessionDir });
      return json(res, 201, cuenta);
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // Baul de sesiones a otro servidor: cifrado con la contrasena que pone el
  // usuario, que viaja en el cuerpo (nunca en la URL) y no se guarda.
  // Prueba todas las sesiones sin gastar cuota ni renovarlas, y se pone al día con el equipo.
  if (p === '/api/cuentas/probar' && m === 'POST') {
    try { return json(res, 200, await probarCuentas.probarTodas(cfg, store, equipo)); } catch (e) { return json(res, 500, { error: e.message }); }
  }

  if (p === '/api/cuentas/baul/exportar' && m === 'POST') {
    const body = await readBody(req);
    try {
      const r = baul.exportar(store, { clave: body.clave, instalacion: nombreApp() });
      store.event('baul.exportado', null, { cuentas: r.exportadas, sin_credencial: r.sinCredencial.length });
      return json(res, 200, r);
    } catch (e) { return json(res, e.http || 500, { error: e.message }); }
  }
  if (p === '/api/cuentas/baul/importar' && m === 'POST') {
    const body = await readBody(req);
    try {
      return json(res, 200, baul.importar(store, cfg, {
        sobre: body.sobre, clave: body.clave, aplicar: body.aplicar === true,
        modo: body.modo === 'reemplazar' ? 'reemplazar' : 'saltar', nuevoId: () => uid('cuenta')
      }));
    } catch (e) { return json(res, e.http || 500, { error: e.message }); }
  }

  // Equipo de instalaciones (src/equipo.js, docs/SYNC_BAUL.md). Entre
  // instalaciones: hola (formar equipo) y sync (el intercambio), cifrados con
  // la clave de cada pareja. Para el usuario: ver, añadir, quitar, aceptar.
  if (p === '/api/equipo/hola' && m === 'POST') {
    const body = await readBody(req);
    try {
      const out = equipo.atenderHola(body || {});
      return json(res, out.status, out.cuerpo);
    } catch (e) { return json(res, e.http || 500, { error: e.message }); }
  }
  if (p === '/api/equipo/sync' && m === 'POST') {
    const body = await readBody(req);
    try { return json(res, 200, equipo.atenderSync(body || {})); } catch (e) { return json(res, e.http || 500, { error: e.message }); }
  }
  if (p === '/api/equipo' && m === 'GET') {
    return json(res, 200, { ...equipo.resumen(), sugerencia: equipo.base() ? null : await equipo.sugerencia() });
  }
  if (p === '/api/equipo/yo' && m === 'POST') {
    const body = await readBody(req);
    try {
      equipo.ponerBase(body.base);
      equipo.conTodos();   // los que esperaban a tener mi dirección
      return json(res, 200, equipo.resumen());
    } catch (e) { return json(res, e.http || 500, { error: e.message }); }
  }
  if (p === '/api/equipo/miembros' && m === 'POST') {
    const body = await readBody(req);
    try {
      await equipo.anadir(body.enlace);
      return json(res, 200, equipo.resumen());
    } catch (e) { return json(res, e.http || 500, { error: e.message }); }
  }
  if (p === '/api/equipo/ahora' && m === 'POST') {
    await equipo.conTodos();
    return json(res, 200, equipo.resumen());
  }
  const mmEquipo = p.match(/^\/api\/equipo\/miembros\/(inst-[0-9a-f]{12})$/);
  if (mmEquipo && m === 'DELETE') {
    equipo.quitar(mmEquipo[1]);
    return json(res, 200, equipo.resumen());
  }

  let mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)$/);
  if (mmCuenta && m === 'DELETE') {
    const cuenta = store.getCuenta(decodeURIComponent(mmCuenta[1]));
    if (!cuenta) return json(res, 404, { error: 'cuenta no encontrada' });
    if (cuenta.estado === 'asignada') return json(res, 400, { error: 'esta cuenta esta asignada a un proyecto: liberala primero' });
    if (cuenta.remota) return json(res, 400, { error: `esta cuenta está en uso en «${cuenta.remota}»: libérala allí primero` });
    try { fs.rmSync(cuenta.session_dir, { recursive: true, force: true }); } catch { /* da igual */ }
    store.borrarCuenta(cuenta.id);
    return json(res, 200, { ok: true });
  }

  mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)\/clave$/);
  if (mmCuenta && m === 'POST') {
    const cuenta = store.getCuenta(decodeURIComponent(mmCuenta[1]));
    if (!cuenta) return json(res, 404, { error: 'cuenta no encontrada' });
    const { clave, topeTurno, topeDiario } = await readBody(req);
    try { return json(res, 200, claves.cambiar(store, cuenta, { clave, topeTurno, topeDiario })); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }

  // Una cuenta por API key no inicia sesión: nada de lo que sigue es para ella.
  mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)\/login\//);
  if (mmCuenta && claves.esClave(store.getCuenta(decodeURIComponent(mmCuenta[1])))) {
    return json(res, 400, { error: 'esta cuenta es por API key: no tiene inicio de sesión' });
  }

  mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)\/login\/codex$/);
  if (mmCuenta && m === 'POST') {
    const cuenta = store.getCuenta(decodeURIComponent(mmCuenta[1]));
    if (!cuenta) return json(res, 404, { error: 'cuenta no encontrada' });
    if (cuenta.proveedor !== 'codex') return json(res, 400, { error: 'esta cuenta no es de codex' });
    const no = cuentasPool.noReconectable(store, cuenta);
    if (no) return json(res, 409, { error: no });
    authCodex.cancelar(null, true);   // una conexion a medias bloquearia esta 15 minutos
    const out = await authCodex.iniciar(cfgDeCuentaPeticion(cuentasPool.paraLogin(cuenta, { empezar: true })));
    return json(res, out.error ? 400 : 200, out);
  }

  mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)\/login\/codex\/check$/);
  if (mmCuenta && m === 'GET') {
    const cuenta = store.getCuenta(decodeURIComponent(mmCuenta[1]));
    if (!cuenta) return json(res, 404, { error: 'cuenta no encontrada' });
    const enLogin = cuentasPool.paraLogin(cuenta);
    const out = await authCodex.comprobar(cfgDeCuentaPeticion(enLogin));
    if (out.listo) {
      const hecho = cuentasPool.completarLogin(store, cuenta, await cuentasPool.datosDeCuenta(cfg, enLogin));
      if (!hecho.ok) return json(res, 200, { listo: false, error: hecho.error });
    }
    return json(res, 200, out);
  }

  mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)\/login\/codex\/cancel$/);
  if (mmCuenta && m === 'POST') {
    return json(res, 200, authCodex.cancelar('cancelado por el usuario'));
  }

  mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)\/login\/claude$/);
  if (mmCuenta && m === 'POST') {
    const cuenta = store.getCuenta(decodeURIComponent(mmCuenta[1]));
    if (!cuenta) return json(res, 404, { error: 'cuenta no encontrada' });
    if (cuenta.proveedor !== 'claude') return json(res, 400, { error: 'esta cuenta no es de claude' });
    const body = await readBody(req);
    const no = cuentasPool.noReconectable(store, cuenta);
    if (no) return json(res, 409, { error: no });
    auth.cancelar('se empieza otra conexion');
    try { return json(res, 200, await auth.iniciarLogin(cfgDeCuentaPeticion(cuentasPool.paraLogin(cuenta, { empezar: true })), { consola: !!body.consola })); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }

  mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)\/login\/claude\/code$/);
  if (mmCuenta && m === 'POST') {
    const cuenta = store.getCuenta(decodeURIComponent(mmCuenta[1]));
    if (!cuenta) return json(res, 404, { error: 'cuenta no encontrada' });
    const body = await readBody(req);
    const out = await auth.enviarCodigo(cfgDeCuentaPeticion(cuentasPool.paraLogin(cuenta)), body.codigo);
    if (out.ok) {
      const hecho = cuentasPool.completarLogin(store, cuenta, { cuenta_email: out.cuenta || null, plan: out.plan || null });
      if (!hecho.ok) return json(res, 400, hecho);
    }
    return json(res, out.ok ? 200 : 400, out);
  }

  mmCuenta = p.match(/^\/api\/cuentas\/([^/]+)\/login\/claude\/cancel$/);
  if (mmCuenta && m === 'POST') {
    auth.cancelar('cancelado por el usuario');
    return json(res, 200, { ok: true });
  }

  mm = p.match(/^\/api\/projects\/([^/]+)\/reasignar-cuenta$/);
  if (mm && m === 'POST') {
    const proyecto = store.getProject(decodeURIComponent(mm[1]));
    if (!proyecto) return json(res, 404, { error: 'proyecto no encontrado' });
    const body = await readBody(req);
    let cuenta = store.getCuenta(String(body.cuentaId || ''));
    if (!cuenta) return json(res, 404, { error: 'cuenta no encontrada' });
    // Equipo de instalaciones: antes de tomarla, se pregunta a las demás si
    // la acaba de tomar alguna (si no responden, se sigue con lo último sabido).
    if (store.listarEquipo().some((x) => x.estado === 'activo')) {
      await equipo.conTodos();
      cuenta = store.getCuenta(cuenta.id) || cuenta;
    }
    try {
      const out = cuentasPool.asignar(store, cuenta, proyecto);
      return json(res, 200, { ...out, cuenta: store.getCuenta(cuenta.id) });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  mm = p.match(/^\/api\/projects\/([^/]+)\/liberar-cuenta$/);
  if (mm && m === 'POST') {
    const proyecto = store.getProject(decodeURIComponent(mm[1]));
    if (!proyecto) return json(res, 404, { error: 'proyecto no encontrado' });
    const body = await readBody(req);
    const cuenta = store.getCuenta(String(body.cuentaId || ''));
    if (!cuenta || cuenta.project_id !== proyecto.id) return json(res, 404, { error: 'esta cuenta no esta asignada a este proyecto' });
    try {
      const out = cuentasPool.liberar(store, cuenta);
      return json(res, 200, { ...out, cuenta: store.getCuenta(cuenta.id) });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // Rutas protegidas: que se toco y como deshacerlo.
  if (p === '/api/vault' && m === 'GET') {
    // Vista de administrador: el vault del piso que tengas abierto, nunca
    // "todos mezclados". Mismo patron que el selector de /api/state.
    const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId: el vault es de un proyecto' });
    const cfgP = cfgDelProyecto(proyecto);
    const q = url.searchParams.get('q');
    const t = url.searchParams.get('titulo');
    if (t) {
      const n = vault.leer(cfgP, t, url.searchParams.get('carpeta'));
      return n
        ? json(res, 200, { ...n, retroenlaces: vault.retroenlaces(cfgP, n.titulo) })
        : json(res, 404, { error: 'no existe esa nota' });
    }
    if (q) return json(res, 200, { resultados: vault.buscar(cfgP, q, 20) });
    return json(res, 200, { raiz: vault.raiz(cfgP), notas: vault.listar(cfgP) });
  }

  // ------------------------------------------------- agentes de fuera
  //
  // Credencial propia y estrecha: con ella solo se puede escribir a quien
  // atiende la puerta y recoger lo que le contesten. El token del puente
  // interno abre demasiado para darselo a una maquina de escritorio.

  function externoDePeticion(req) {
    const t = req.headers['x-v4-externo'];
    if (!t) return null;
    const h = crypto.createHash('sha256').update(String(t)).digest('hex');
    return store.externoPorHuella(h);
  }

  if (p === '/api/externos' && m === 'GET') {
    return json(res, 200, {
      externos: store.listarExternos().map((e) => ({ ...e, pendientes: store.pendientesExterno(e.id) })),
      // "nombre" y no "name": el resto de esta API usa castellano y la
      // interfaz lo leia asi, con lo que mostraba "atiende: undefined".
      recepcion: store.recepcionistas().map((a) => ({ id: a.id, nombre: a.name }))
    });
  }

  if (p === '/api/externos' && m === 'POST') {
    const b = await readBody(req);
    const nombre = String(b.nombre || '').trim();
    if (!nombre) return json(res, 400, { error: 'ponle un nombre: lo veras en la conversacion' });
    if (store.externoPorNombre(nombre)) return json(res, 400, { error: 'ya existe uno con ese nombre' });
    // El token se ensena UNA vez: solo se guarda su huella.
    const token = crypto.randomBytes(24).toString('base64url');
    const huella = crypto.createHash('sha256').update(token).digest('hex');
    const ext = store.crearExterno({ id: uid('ext'), nombre, huella, nota: b.nota });
    store.event('externo.creado', null, { nombre });
    return json(res, 201, { ...ext, token, aviso: 'guarda este token: no se vuelve a mostrar' });
  }

  let mx = p.match(/^\/api\/externos\/([^/]+)$/);
  if (mx && m === 'DELETE') {
    store.borrarExterno(decodeURIComponent(mx[1]));
    store.event('externo.borrado', null, { id: mx[1] });
    return json(res, 200, { ok: true });
  }
  if (mx && m === 'POST') {
    store.revocarExterno(decodeURIComponent(mx[1]));
    store.event('externo.revocado', null, { id: mx[1] });
    return json(res, 200, { ok: true });
  }

  // --- lo que usa la maquina de fuera ---

  if (p === '/api/externo/quien' && m === 'GET') {
    const e = externoDePeticion(req);
    if (!e) return json(res, 401, { error: 'credencial no valida o revocada' });
    store.vistoExterno(e.id);
    const rec = store.recepcionistas();
    return json(res, 200, {
      nombre: e.nombre,
      recepcion: rec.map((a) => ({ nombre: a.name, area: a.area })),
      pendientes: store.pendientesExterno(e.id)
    });
  }

  if (p === '/api/externo/mensaje' && m === 'POST') {
    const e = externoDePeticion(req);
    if (!e) return json(res, 401, { error: 'credencial no valida o revocada' });
    const b = await readBody(req);
    const texto = String(b.texto || '').trim().slice(0, 20000);
    if (!texto) return json(res, 400, { error: 'mensaje vacio' });

    const rec = store.recepcionistas();
    if (!rec.length) {
      return json(res, 409, { error: 'nadie atiende la puerta: marca a un especialista como recepcion' });
    }
    // Se elige por nombre si lo pide, o el primero que atienda.
    const destino = (b.para && rec.find((a) => a.name === b.para)) || rec[0];

    store.addMessage(destino.id, 'peer', `[de ${e.nombre}, fuera del servidor] ${texto}`, { externo: e.nombre });
    const turnId = store.enqueueTurn({
      agentId: destino.id,
      prompt: `Mensaje de "${e.nombre}", un agente que trabaja FUERA de este servidor.\n\n${texto}\n\n`
        + `Si tienes que contestarle, usa send_message con destinatario "${e.nombre}". `
        + `El no puede tocar nada de este servidor: si hay que cambiar algo aqui, hazlo tu o pidelo a quien corresponda.`,
      origin: 'externo', chainId: uid('chain'), hop: 0
    });
    store.vistoExterno(e.id);
    store.event('externo.mensaje', destino.id, { de: e.nombre, turn_id: turnId });
    return json(res, 202, { ok: true, atendido_por: destino.name, turnId });
  }

  if (p === '/api/externo/pendientes' && m === 'GET') {
    const e = externoDePeticion(req);
    if (!e) return json(res, 401, { error: 'credencial no valida o revocada' });
    store.vistoExterno(e.id);
    const filas = store.recogerDeCola(e.id);
    return json(res, 200, {
      mensajes: filas.map((f) => ({ de: nameOf(f.de_agente), texto: f.cuerpo, en: f.created_at }))
    });
  }

  // LILIT: lo que ve, para hablarlo o para pintarlo.
  // Informe de uso: quien gasta y cuanto. Sirve para decidir a quien mover
  // de proveedor, que es para lo que se pidio.
  if (p === '/api/informe' && m === 'GET') {
    const projectId = url.searchParams.get('projectId');
    if (projectId && !store.getProject(projectId)) return json(res, 404, { error: 'proyecto no encontrado' });
    const dias = Math.min(90, Math.max(1, Number(url.searchParams.get('dias') || 7)));
    const porAgente = store.informeUso({ dias, zona: cfg.zonaHoraria, projectId });
    const porDia = store.gastoPorDia(Math.min(30, dias * 2), projectId);

    const total = porAgente.reduce((acc, x) => ({
      turnos: acc.turnos + x.turnos,
      coste: acc.coste + x.coste,
      entrada: acc.entrada + x.entrada,
      salida: acc.salida + x.salida,
      cache: acc.cache + x.cache
    }), { turnos: 0, coste: 0, entrada: 0, salida: 0, cache: 0 });

    // Cuantos turnos antiguos no tienen tokens medidos: se dice en vez de
    // dejar ceros que pareceran gratis.
    const sinMedir = store.db.prepare(
      `SELECT COUNT(*) c FROM turns WHERE ended_at IS NOT NULL AND tok_entrada IS NULL AND cost_usd > 0
        AND (? IS NULL OR agent_id IN (SELECT id FROM agents WHERE project_id=?))`
    ).get(projectId, projectId).c;

    return json(res, 200, { dias, total, porAgente, porDia, sinMedir });
  }

  const lilitExtra = () => {
    const g = store.gastoDelDia(cfg.zonaHoraria);
    const tope = Number(cfg.topeGastoDiario) || 0;
    return { gasto: { ...g, tope, frenado: tope > 0 && g.total >= tope }, sesion: sesion.estado(sesion.archivoSesion(cfg)) };
  };

  if (p === '/api/lilit' && m === 'GET') {
    // Con projectId, solo lo de ese proyecto (mas lo global de la maquina).
    const projectId = url.searchParams.get('projectId') || null;
    const hallazgos = lilit.auditar(store, cfg, lilitExtra(), { projectId });
    const act = lilit.actividad(store, projectId);
    return json(res, 200, {
      hallazgos: hallazgos.map((h) => ({ ...h, texto: lilit.decir(h) })),
      // La actividad va aparte de los hallazgos a proposito: no es un
      // problema, y la vigilancia automatica no debe anunciarla.
      actividad: { ...act, texto: lilit.decirActividad(act) },
      modelo: lilitGroq.disponible(cfg) ? lilitGroq.MODELO : null,
      // Lo que Jefe Maestro ha respondido y aun no se le ha contado al usuario.
      resumenes: resumenesJefe.noOidos(10, projectId),
      resumenesPendientes: resumenesJefe.pendientes(projectId)
    });
  }

  // Parte por proyecto: solo lo nuevo desde la ultima vez, y la checklist.
  if (p === '/api/lilit/parte' && m === 'GET') {
    const projectId = url.searchParams.get('projectId');
    if (!projectId || !store.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) {
      return json(res, 404, { error: 'Proyecto no encontrado.' });
    }
    return json(res, 200, { ...parteLilit.parte(projectId, lilitExtra()), modelo: lilitGroq.disponible(cfg) ? lilitGroq.MODELO : null });
  }
  if (p === '/api/lilit/parte/visto' && m === 'POST') {
    const b = await readBody(req);
    try { return json(res, 200, { ok: true, vistoEn: parteLilit.marcarVisto(b.projectId, b.marca) }); } catch (e) { return json(res, e.http || 400, { error: e.message }); }
  }

  // Resumen del dia: el ultimo del proyecto, la hora y "hazlo ahora".
  if (p === '/api/lilit/diario' && m === 'GET') {
    const projectId = url.searchParams.get('projectId');
    return json(res, 200, { ultimo: projectId ? diarioLilit.ultimo(projectId) : null, hora: diarioLilit.hora() });
  }
  if (p === '/api/lilit/diario/hora' && m === 'POST') {
    const b = await readBody(req);
    try { return json(res, 200, { hora: diarioLilit.ponerHora(b.hora) }); } catch (e) { return json(res, e.http || 400, { error: e.message }); }
  }
  if (p === '/api/lilit/diario/generar' && m === 'POST') {
    const b = await readBody(req);
    try { return json(res, 200, { ultimo: diarioLilit.generar(String(b.projectId || '')) }); } catch (e) { return json(res, e.http || 400, { error: e.message }); }
  }

  // Buscar en las conversaciones y tareas de un proyecto.
  if (p === '/api/buscar' && m === 'GET') {
    const projectId = url.searchParams.get('projectId');
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 120);
    if (!projectId || !store.getProject(projectId)) return json(res, 404, { error: 'Proyecto no encontrado.' });
    if (q.length < 2) return json(res, 400, { error: 'Escribe al menos dos letras.' });
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const mensajes = store.db.prepare(`SELECT m.id, m.agent_id, a.name agente, m.role, m.body, m.created_at
      FROM messages m JOIN agents a ON a.id = m.agent_id
      WHERE a.project_id = ? AND m.body LIKE ? ESCAPE '\\' ORDER BY m.id DESC LIMIT 30`).all(projectId, like)
      .map((r) => ({ id: r.id, agente: r.agente, agentId: r.agent_id, rol: r.role, en: r.created_at, extracto: extracto(r.body, q) }));
    let tareas = [];
    try {
      tareas = store.db.prepare(`SELECT id, title, status, updated_at, instructions, result FROM work_tasks
        WHERE project_id = ? AND (title LIKE ? ESCAPE '\\' OR instructions LIKE ? ESCAPE '\\' OR IFNULL(result,'') LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC LIMIT 20`).all(projectId, like, like, like)
        .map((t) => ({ id: t.id, titulo: t.title, estado: t.status, en: t.updated_at,
          extracto: extracto([t.title, t.instructions, t.result].filter(Boolean).join(' · '), q) }));
    } catch { /* sin tabla de tareas */ }
    return json(res, 200, { q, mensajes, tareas });
  }

  // Panel del proyecto sobre el chat de Jefe Maestro: indicadores, skills y
  // operaciones. Solo lee.
  // Historial git del proyecto (fase 0 de docs/PLAN_PRODUCTIVIDAD.md). Solo
  // sobre la carpeta principal del proyecto: la ruta nunca viene del cliente.
  if (p === '/api/historial' && m === 'GET') {
    const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    if (!proyecto.ruta_principal) return json(res, 200, { repo: false, sinCarpeta: true });
    try { return json(res, 200, { ruta: proyecto.ruta_principal, sinRevisar: store.puntosSinRevisar(proyecto.id), ...(await gitProyecto.estado(proyecto.ruta_principal)) }); }
    catch (e) { return json(res, 200, { repo: false, error: e.message }); }
  }
  if (p === '/api/historial/activar' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    if (!proyecto.ruta_principal) return json(res, 400, { error: 'el proyecto no tiene carpeta principal' });
    try {
      const r = await gitProyecto.iniciar(proyecto.ruta_principal, { forzar: !!body.forzar });
      if (r.creado) store.event('historial.activado', null, { project_id: proyecto.id, bytes: r.bytes });
      return json(res, 200, r);
    } catch (e) { return json(res, 500, { error: e.message }); }
  }

  // Puntos de restauracion (fase 1): lista, vista previa y vuelta atras.
  if (p === '/api/puntos' && m === 'GET') {
    const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const historial = !!proyecto.ruta_principal && await gitProyecto.esRepo(proyecto.ruta_principal);
    const rev = revisor.resumen(proyecto.id);
    const puntos = store.listarPuntos(proyecto.id, 100).map((x) => ({ ...x, revisor: rev.get(x.id) || null }));
    return json(res, 200, { historial, ocupado: orq.proyectoOcupado(proyecto.id), sinRevisar: store.puntosSinRevisar(proyecto.id), revisor: revisor.config(proyecto.id), puntos });
  }

  // Revision de un turno (fase 3): diferencias, aprobar, descartar solo ese
  // turno y devolver comentarios por linea al especialista que lo hizo.
  // Especialista revisor (fase 4): quien revisa y si lo hace solo.
  if (p === '/api/revisor' && (m === 'GET' || m === 'POST')) {
    const body = m === 'POST' ? await readBody(req) : {};
    const proyecto = proyectoDePeticion(m === 'POST' ? body.projectId : url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    try {
      const conf = m === 'POST'
        ? revisor.configurar(proyecto.id, { revisorId: body.revisorId, modo: body.modo })
        : revisor.config(proyecto.id);
      const especialistas = store.listAgents(proyecto.id).filter((a) => !a.archived)
        .map((a) => ({ id: a.id, name: a.name, proveedor: a.proveedor || proyecto.proveedor, modelo: a.model || null }));
      return json(res, 200, { ...conf, especialistas });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // Vista previa (fase 6): puerto y comando del servidor de desarrollo del
  // proyecto, si responde, y una marca que cambia cuando un turno termina con
  // cambios (la vista se recarga sola al verla cambiar).
  if (p === '/api/vista' && (m === 'GET' || m === 'POST')) {
    const body = m === 'POST' ? await readBody(req) : {};
    const proyecto = proyectoDePeticion(m === 'POST' ? body.projectId : url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    try {
      const conf = m === 'POST' ? vista.configurar(proyecto, { puerto: body.puerto, comando: body.comando }) : vista.config(proyecto);
      const punto = store.db.prepare("SELECT MAX(id) id FROM puntos WHERE project_id=? AND tipo='turno'").get(proyecto.id).id;
      const turno = store.db.prepare(`SELECT MAX(t.id) id FROM turns t JOIN agents a ON a.id=t.agent_id
                                       WHERE a.project_id=? AND t.status='done' AND t.modo IS NULL`).get(proyecto.id).id;
      return json(res, 200, { ...conf, vivo: await vista.vivo(conf.puerto), marca: punto ? `p${punto}` : `t${turno || 0}` });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // Tareas programadas y disparadores (fase 5). POST sin «accion» crea una;
  // con accion = ejecutar | pausar | reanudar | borrar actua sobre «id».
  if (p === '/api/programadas' && (m === 'GET' || m === 'POST')) {
    const body = m === 'POST' ? await readBody(req) : {};
    const proyecto = proyectoDePeticion(m === 'POST' ? body.projectId : url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    try {
      const extra = {};
      if (m === 'POST' && body.accion) {
        const pr = programadas.get(body.id);
        if (!pr || pr.project_id !== proyecto.id) return json(res, 404, { error: 'esa programada no es de este proyecto' });
        if (body.accion === 'ejecutar') extra.ejecucion = programadas.ejecutarAhora(pr.id);
        else if (body.accion === 'pausar' || body.accion === 'reanudar') programadas.pausar(pr.id, body.accion === 'reanudar');
        else if (body.accion === 'borrar') programadas.borrar(pr.id);
        else return json(res, 400, { error: 'accion desconocida' });
      } else if (m === 'POST') {
        extra.creada = programadas.crear(proyecto.id, body);
      }
      const especialistas = store.listAgents(proyecto.id).filter((a) => !a.archived).map((a) => ({ id: a.id, name: a.name }));
      return json(res, 200, { programadas: programadas.lista(proyecto.id), especialistas, eventos: EVENTOS_PROG, zona: programadas.zona, ...extra });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // «Aprobar todos»: marca como revisados los turnos pendientes del proyecto.
  // Solo cambia la marca: ningun archivo, ningun commit.
  if (p === '/api/puntos/revisar-todos' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const aprobados = store.aprobarPuntosPendientes(proyecto.id);
    if (aprobados) store.event('punto.revisado', null, { proyecto: proyecto.id, accion: 'aprobar-todos', n: aprobados });
    return json(res, 200, { ok: true, aprobados, sinRevisar: store.puntosSinRevisar(proyecto.id) });
  }
  if (p.startsWith('/api/puntos/') && ['/api/puntos/archivo', '/api/puntos/unificado', '/api/puntos/revisar', '/api/puntos/descartar', '/api/puntos/comentarios',
    '/api/puntos/pedir-revision', '/api/puntos/hallazgos', '/api/puntos/hallazgo'].includes(p)) {
    const body = m === 'POST' ? await readBody(req) : {};
    const q = (k) => (m === 'POST' ? body[k] : url.searchParams.get(k));
    const proyecto = proyectoDePeticion(q('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const punto = store.getPunto(q('id'));
    if (!punto || punto.project_id !== proyecto.id) return json(res, 404, { error: 'ese punto no es de este proyecto' });
    if (punto.tipo !== 'turno' || !punto.despues) return json(res, 400, { error: 'solo se revisan los turnos con cambios' });
    const raiz = proyecto.ruta_principal;
    if (!raiz || !(await gitProyecto.esRepo(raiz))) return json(res, 400, { error: 'el proyecto no tiene historial activo' });
    try {
      if (p === '/api/puntos/archivo' && m === 'GET') {
        return json(res, 200, await gitProyecto.archivoEntre(raiz, punto.antes, punto.despues, String(q('ruta') || '')));
      }
      if (p === '/api/puntos/unificado' && m === 'GET') {
        return json(res, 200, await gitProyecto.diffUnificado(raiz, punto.antes, punto.despues));
      }
      if (p === '/api/puntos/hallazgos' && m === 'GET') {
        return json(res, 200, { ...revisor.estadoDe(punto.id), config: revisor.config(proyecto.id) });
      }
      if (p === '/api/puntos/pedir-revision' && m === 'POST') {
        try { return json(res, 200, await revisor.pedir(proyecto.id, punto.id)); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/puntos/hallazgo' && m === 'POST') {
        const ids = (Array.isArray(body.ids) ? body.ids : [body.ids]).filter((x) => revisor.hallazgosDe(proyecto.id, x).some((h) => h.punto_id === punto.id));
        try {
          if (body.accion === 'enviar') return json(res, 200, { ok: true, ...revisor.enviar(proyecto.id, ids) });
          if (body.accion === 'ignorar') return json(res, 200, { ok: true, ...revisor.ignorar(proyecto.id, ids) });
          return json(res, 400, { error: 'accion: «enviar» o «ignorar»' });
        } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/puntos/revisar' && m === 'POST') {
        store.revisarPunto(punto.id, body.accion === 'reabrir' ? null : 'aprobado');
        store.event('punto.revisado', punto.agent_id, { punto: punto.id, accion: body.accion || 'aprobar' });
        return json(res, 200, { ok: true, sinRevisar: store.puntosSinRevisar(proyecto.id) });
      }
      if (p === '/api/puntos/comentarios' && m === 'POST') {
        const lista = (Array.isArray(body.comentarios) ? body.comentarios : [])
          .map((c) => ({ ruta: String(c.ruta || '').slice(0, 500), linea: Number(c.linea) || 0, lado: c.lado === 'antes' ? 'antes' : 'despues',
            codigo: String(c.codigo || '').slice(0, 300), texto: String(c.texto || '').trim().slice(0, 4000) }))
          .filter((c) => c.ruta && c.texto).slice(0, 100);
        if (!lista.length) return json(res, 400, { error: 'no hay comentarios que enviar' });
        const jefe = store.getArquitecto(proyecto.id);
        if (!jefe) return json(res, 400, { error: 'el proyecto no tiene Jefe Maestro' });
        const autorFila = punto.agent_id ? store.getAgent(punto.agent_id) : null;
        const autor = autorFila && !autorFila.archived ? autorFila : jefe;
        const texto = `Comentarios de revisión del usuario sobre tu ${punto.turn_id ? `turno #${punto.turn_id} (punto #${punto.id})` : `turno del punto #${punto.id}`}:\n`
          + lista.map((c) => `- ${c.ruta}:${c.linea}${c.lado === 'antes' ? ' (versión anterior)' : ''} — ${c.texto}${c.codigo ? `\n    > ${c.codigo}` : ''}`).join('\n')
          + '\n\nAplica cada comentario. Si alguno no se puede o no conviene, explícalo en tu resultado.';
        const tarea = store.workflow.create(jefe, { owner: autor.id, title: `Revisión: ${lista.length} comentario(s) sobre el turno #${punto.turn_id || punto.id}`,
          instructions: texto, acceptance: 'Cada comentario aplicado (o explicado por qué no) y el resultado comprobado.' });
        store.addMessage(jefe.id, 'system', `📝 Enviaste ${lista.length} comentario(s) de revisión a ${autor.name} sobre su turno #${punto.turn_id || punto.id}.`, { task_id: tarea.id });
        store.event('punto.comentarios', autor.id, { punto: punto.id, n: lista.length, task_id: tarea.id });
        return json(res, 200, { ok: true, task_id: tarea.id, autor: autor.name, n: lista.length });
      }
      if (p === '/api/puntos/descartar' && m === 'POST') {
        const ocupado = orq.proyectoOcupado(proyecto.id);
        if (ocupado) return json(res, 409, { error: `${ocupado} está trabajando en este proyecto: espera a que termine o detenlo antes de descartar.` });
        if (orq.restaurando.has(proyecto.id)) return json(res, 409, { error: 'ya hay una vuelta atrás en curso en este proyecto' });
        orq.restaurando.add(proyecto.id);
        try {
          const ahora = await gitProyecto.foto(raiz, `antes de descartar el punto ${punto.id}`);
          const delTurno = await gitProyecto.cambiosEntre(raiz, punto.antes, punto.despues);
          // Si algo posterior cambio uno de estos archivos, descartar lo
          // borraria tambien: no se hace a ciegas, se dice cuales.
          const conflictos = [];
          for (const c of delTurno) {
            if (await gitProyecto.idArchivo(raiz, ahora.commit, c.ruta) !== await gitProyecto.idArchivo(raiz, punto.despues, c.ruta)) conflictos.push(c.ruta);
          }
          if (conflictos.length) {
            return json(res, 409, { error: 'conflicto', conflictos,
              mensaje: `Después de este turno ${conflictos.length === 1 ? 'se cambió uno de sus archivos. Descartarlo borraría también ese cambio' : `se cambiaron ${conflictos.length} de sus archivos. Descartarlo borraría también esos cambios`}, así que no se ha tocado nada.` });
          }
          const rutas = delTurno.map((c) => c.ruta);
          const r = await gitProyecto.restaurar(raiz, punto.antes, { actual: ahora.commit, solo: rutas });
          const nuevo = await gitProyecto.foto(raiz, `descartado el turno del punto ${punto.id}`);
          const id = store.registrarPunto({ projectId: proyecto.id, tipo: 'restauracion', antes: ahora.commit, despues: nuevo.commit,
            archivos: r.cambios, detalle: { destino: punto.id, cual: 'descarte', turno: punto.turn_id } });
          await gitProyecto.fijarPunto(raiz, id, ahora.commit, nuevo.commit);
          store.revisarPunto(punto.id, 'descartado');
          store.event('punto.descartado', punto.agent_id, { punto: punto.id, nuevo: id, escritos: r.escritos.length, borrados: r.borrados.length });
          return json(res, 200, { ok: true, punto: id, escritos: r.escritos.length, borrados: r.borrados.length, sinRevisar: store.puntosSinRevisar(proyecto.id) });
        } finally {
          orq.restaurando.delete(proyecto.id);
        }
      }
      return json(res, 405, { error: 'método no admitido' });
    } catch (e) { return json(res, 500, { error: e.message }); }
  }
  if ((p === '/api/puntos/vista' || p === '/api/puntos/volver') && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const punto = store.getPunto(body.id);
    if (!punto || punto.project_id !== proyecto.id) return json(res, 404, { error: 'ese punto no es de este proyecto' });
    const cual = body.cual === 'despues' ? 'despues' : 'antes';
    const objetivo = punto[cual];
    if (!objetivo) return json(res, 400, { error: 'ese punto no tiene estado «después»' });
    const raiz = proyecto.ruta_principal;
    if (!raiz || !(await gitProyecto.esRepo(raiz))) return json(res, 400, { error: 'el proyecto no tiene historial activo' });

    if (p === '/api/puntos/vista') {
      try {
        const ahora = await gitProyecto.foto(raiz, 'vista previa');
        const archivos = await gitProyecto.cambiosEntre(raiz, ahora.commit, objetivo);
        return json(res, 200, { archivos: archivos.slice(0, 300), n: archivos.length, ocupado: orq.proyectoOcupado(proyecto.id) });
      } catch (e) { return json(res, 500, { error: e.message }); }
    }

    const ocupado = orq.proyectoOcupado(proyecto.id);
    if (ocupado) return json(res, 409, { error: `${ocupado} está trabajando en este proyecto: espera a que termine o detenlo antes de volver atrás.` });
    if (orq.restaurando.has(proyecto.id)) return json(res, 409, { error: 'ya hay una vuelta atrás en curso en este proyecto' });
    orq.restaurando.add(proyecto.id);
    try {
      // Primero se guarda como esta ahora: la propia vuelta atras se puede deshacer.
      const previo = await gitProyecto.foto(raiz, `antes de volver al punto ${punto.id} (${cual})`);
      const r = await gitProyecto.restaurar(raiz, objetivo, { actual: previo.commit });
      const nuevo = await gitProyecto.foto(raiz, `vuelta al punto ${punto.id} (${cual})`);
      const id = store.registrarPunto({
        projectId: proyecto.id, tipo: 'restauracion', antes: previo.commit, despues: nuevo.commit,
        archivos: r.cambios, detalle: { destino: punto.id, cual, turno: punto.turn_id }
      });
      await gitProyecto.fijarPunto(raiz, id, previo.commit, nuevo.commit);
      store.event('punto.restaurado', null, { project_id: proyecto.id, punto: punto.id, cual, nuevo: id, escritos: r.escritos.length, borrados: r.borrados.length });
      return json(res, 200, { ok: true, punto: id, escritos: r.escritos.length, borrados: r.borrados.length });
    } catch (e) {
      return json(res, 500, { error: e.message });
    } finally {
      orq.restaurando.delete(proyecto.id);
    }
  }

  if (p === '/api/panel' && m === 'GET') {
    const datos = panelProyecto.panel(store, cfg, url.searchParams.get('projectId') || '', { teEspera: (a) => teEsperaAgente(a) });
    return datos ? json(res, 200, datos) : json(res, 404, { error: 'Proyecto no encontrado.' });
  }

  // Pestaña «Avance»: comandos largos en marcha del proyecto, con su % real
  // o estimado y si siguen vivos. Solo lee (/proc y memoria).
  if (p === '/api/avance' && m === 'GET') {
    const projectId = url.searchParams.get('projectId') || null;
    const lista = projectId ? store.listAgents(projectId) : [];
    const raizDe = (agentId) => {
      for (const [turnId, aid] of orq.active) {
        if (aid !== agentId) continue;
        const proc = orq.procesos.get(turnId);
        if (proc && proc.pid) return proc.pid;
      }
      return null;
    };
    return json(res, 200, avance.vista(lista, raizDe));
  }

  // Encargos frecuentes por proyecto. Sin guardados, se ofrecen tres de ejemplo.
  if (p === '/api/atajos' && m === 'GET') {
    const projectId = url.searchParams.get('projectId') || null;
    const filas = store.db.prepare('SELECT id, texto FROM atajos WHERE project_id IS ? ORDER BY id').all(projectId);
    return json(res, 200, { atajos: filas.length ? filas : ATAJOS_DEFECTO.map((texto) => ({ id: null, texto, defecto: true })) });
  }
  if (p === '/api/atajos' && m === 'POST') {
    const b = await readBody(req);
    const texto = String(b.texto || '').trim();
    if (!texto || texto.length > 2000) return json(res, 400, { error: 'Escribe el encargo (hasta 2000 caracteres).' });
    const projectId = b.projectId ? String(b.projectId) : null;
    if (projectId && !store.getProject(projectId)) return json(res, 404, { error: 'Proyecto no encontrado.' });
    const r = store.db.prepare('INSERT INTO atajos (project_id, texto, creado) VALUES (?, ?, ?)').run(projectId, texto, new Date().toISOString());
    return json(res, 201, { id: Number(r.lastInsertRowid), texto });
  }
  {
    const ma = m === 'DELETE' && p.match(/^\/api\/atajos\/(\d+)$/);
    if (ma) {
      store.db.prepare('DELETE FROM atajos WHERE id = ?').run(Number(ma[1]));
      return json(res, 200, { ok: true });
    }
  }

  // Resumenes de Jefe Maestro: historial, marcar como contados y rehacer.
  if (p === '/api/lilit/resumenes' && m === 'GET') {
    return json(res, 200, {
      resumenes: resumenesJefe.listar({ limite: url.searchParams.get('limite'), projectId: url.searchParams.get('projectId') || null }),
      pendientes: resumenesJefe.pendientes(),
      modelo: lilitGroq.disponible(cfg) ? lilitGroq.MODELO : null
    });
  }
  if (p === '/api/lilit/resumenes/oidos' && m === 'POST') {
    const b = await readBody(req);
    return json(res, 200, { ok: true, marcados: resumenesJefe.marcarOidos(b.ids) });
  }
  {
    const mr = m === 'POST' && p.match(/^\/api\/lilit\/resumenes\/(\d+)\/rehacer$/);
    if (mr) {
      try { return json(res, 200, { resumen: await resumenesJefe.rehacer(mr[1]) }); } catch (e) { return json(res, e.http || 400, { error: e.message }); }
    }
  }

  // Redaccion natural de varios avisos a la vez. Si falla, el cliente ya
  // tiene el texto del diccionario y no se queda sin voz.
  if (p === '/api/lilit/redactar' && m === 'POST') {
    const b = await readBody(req);
    const lista = Array.isArray(b.hallazgos) ? b.hallazgos.slice(0, 8) : [];
    const texto = await lilitGroq.redactar(cfg, lista);
    return json(res, 200, { texto });
  }

  // Clave del modelo externo de LILIT, desde la web. Nunca se devuelve:
  // solo si esta puesta y sus cuatro ultimos caracteres.
  if (p === '/api/lilit/clave' && m === 'GET') {
    return json(res, 200, { ...lilitGroq.estadoClave(cfg), modelo: lilitGroq.MODELO });
  }

  if (p === '/api/lilit/clave' && m === 'POST') {
    const b = await readBody(req);
    try {
      const out = await lilitGroq.guardarClave(cfg, b.clave);
      store.event('lilit.clave', null, { configurada: true });
      return json(res, 200, { ok: true, ...out });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }

  if (p === '/api/lilit/clave' && m === 'DELETE') {
    const out = lilitGroq.borrarClave(cfg);
    store.event('lilit.clave', null, { configurada: false });
    return json(res, 200, { ok: true, ...out });
  }

  // ---- Actualizaciones desde la propia web ---------------------------------
  // Que version corre y si GitHub tiene algo mas nuevo. No usa red: contesta
  // con lo que ya se trajo. Para preguntarle a GitHub esta /buscar.
  // ---- Icono de la aplicacion ---------------------------------------------
  // Devuelve la semilla actual y unas cuantas al azar para elegir. Las
  // muestras no se dibujan aqui: la web las pide como imagenes normales.
  if (p === '/api/iconos' && m === 'GET') {
    const cuantas = Math.min(24, Math.max(3, Number(url.searchParams.get('n')) || 8));
    const actual = cfg.iconoSemilla || 'masterchief';
    return json(res, 200, {
      actual,
      receta: iconos.receta(actual),
      opciones: [actual, ...iconos.opciones(cuantas - 1)]
    });
  }

  if (p === '/api/iconos' && m === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const sem = String(b.semilla || '').trim();
    // Solo letras y numeros: la semilla acaba dentro de una direccion y de un
    // nombre de archivo.
    if (!/^[0-9a-zA-Z_]{3,32}$/.test(sem)) {
      return json(res, 400, { error: 'semilla no valida' });
    }
    try {
      guardar({ iconoSemilla: sem });
      cfg.iconoSemilla = sem;
      store.event('icono.cambiado', null, { semilla: sem, ...iconos.receta(sem) });
      return json(res, 200, { ok: true, actual: sem, receta: iconos.receta(sem) });
    } catch (e) {
      return json(res, 500, { error: `no se pudo guardar: ${e.message}` });
    }
  }

  if (p === '/api/actualizacion' && m === 'GET') {
    try {
      return json(res, 200, await actualizar.estado(cfg, store));
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  if (p === '/api/actualizacion/buscar' && m === 'POST') {
    try {
      return json(res, 200, await actualizar.buscar(cfg, store));
    } catch (e) {
      return json(res, e.codigo || 500, { error: e.message });
    }
  }

  if (p === '/api/actualizacion/aplicar' && m === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    try {
      const out = await actualizar.aplicar(cfg, store, { aunqueTrabajen: !!b.aunqueTrabajen });
      store.event('actualizacion.inicio', null, { desde: out.desde, commits: out.cuantos });
      return json(res, 200, { ok: true, ...out });
    } catch (e) {
      return json(res, e.codigo || 500, { error: e.message, trabajando: e.trabajando || null });
    }
  }

  if (p === '/api/actualizacion/revertir' && m === 'POST') {
    try {
      const out = await actualizar.revertir(cfg, store);
      store.event('actualizacion.revertir', null, { desde: out.desde });
      return json(res, 200, { ok: true, ...out });
    } catch (e) {
      return json(res, e.codigo || 500, { error: e.message });
    }
  }

  if (p === '/api/guardia' && m === 'GET') {
    return json(res, 200, {
      vigilando: cfg.rutasProtegidas || [],
      incidentes: store.incidentes(30).map((i) => ({ ...i, nombre: nameOf(i.agent_id) }))
    });
  }

  let mg = p.match(/^\/api\/guardia\/(\d+)\/revertir$/);
  if (mg && m === 'POST') {
    const inc = store.incidente(Number(mg[1]));
    if (!inc) return json(res, 404, { error: 'no existe ese aviso' });
    if (inc.revertido) return json(res, 400, { error: 'ya se revirtio' });
    let foto;
    try {
      foto = JSON.parse(fs.readFileSync(path.join(inc.foto, 'manifiesto.json'), 'utf8'));
    } catch {
      return json(res, 400, { error: 'ya no esta la copia: no se puede deshacer' });
    }
    const out = guardia.revertir(foto, inc.cambios);
    store.marcarIncidente(inc.id, { revertido: 1, visto: 1 });
    store.event('guardia.revertido', inc.agent_id, { incidente: inc.id, hecho: out.hecho.length, fallos: out.fallos.length });
    return json(res, 200, out);
  }

  mg = p.match(/^\/api\/guardia\/(\d+)\/visto$/);
  if (mg && m === 'POST') {
    store.marcarIncidente(Number(mg[1]), { visto: 1 });
    return json(res, 200, { ok: true });
  }

  if (p === '/api/broadcast' && m === 'POST') {
    const body = await readBody(req);
    const text = String(body.text || '').trim();
    if (!text) return json(res, 400, { error: 'mensaje vacio' });
    const proyecto = body.projectId ? store.getProject(body.projectId) : null;
    if (!proyecto) return json(res, 400, { error: 'indica projectId: a que piso se le pregunta' });

    // Difusion del usuario: entra en la conversacion de cada especialista como
    // una peticion suya, para que cada uno responda en su propio hilo. Solo
    // al equipo del piso donde estas parado, no a toda la instalacion.
    const cadena = uid('chain');
    const destinos = store.listAgents(proyecto.id);
    if (!destinos.length) return json(res, 400, { error: 'no hay especialistas en este proyecto' });

    const prompt = [
      '[PREGUNTA A TODO EL EQUIPO]',
      '',
      text,
      '',
      'Responde solo desde tu area y se breve. Si no te afecta, dilo en una linea.',
      'No reenvies esta pregunta a nadie: ya la han recibido todos. Al terminar, detente.'
    ].join('\n');

    for (const d of destinos) {
      store.addMessage(d.id, 'user', `[a todo el equipo] ${text}`);
      store.enqueueTurn({ agentId: d.id, prompt, origin: 'broadcast', chainId: cadena, hop: 0 });
    }
    store.event('broadcast', null, { chain_id: cadena, destinos: destinos.length, de: 'usuario' });
    return json(res, 202, { ok: true, chain_id: cadena, total: destinos.length });
  }

  if (p === '/api/mailbox' && m === 'GET') {
    const rows = store.listMailbox(Number(url.searchParams.get('limit') || 100)).map((x) => ({
      ...x, from_name: nameOf(x.from_agent), to_name: nameOf(x.to_agent)
    }));
    return json(res, 200, { mailbox: rows });
  }

  if (p === '/api/turns' && m === 'GET') {
    return json(res, 200, {
      turns: store.listTurns(Number(url.searchParams.get('limit') || 50))
        .map((t) => ({ ...t, agent_name: nameOf(t.agent_id) }))
    });
  }

  if (p === '/api/events' && m === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    return json(res, 200, {
      events: store.listEvents(since, 100).map((e) => ({ ...e, agent_name: nameOf(e.agent_id), data: e.data ? JSON.parse(e.data) : null }))
    });
  }

  if (p === '/api/claims' && m === 'GET') {
    return json(res, 200, { claims: store.listClaims().map((c) => ({ ...c, agent_name: nameOf(c.agent_id) })) });
  }

  if (p === '/api/claims/release' && m === 'POST') {
    const body = await readBody(req);
    // Es administracion desde la web, no una herramienta de un agente: el
    // id ya viene exacto (lo eligio el usuario en la lista), no hace falta
    // resolver por nombre dentro de un proyecto.
    const agent = store.getAgent(body.agentId);
    if (!agent) return json(res, 404, { error: 'agente no encontrado' });
    return json(res, 200, { released: store.release(body.paths || [], agent.id) });
  }

  return json(res, 404, { error: 'ruta no encontrada' });
}

// Huella de los recursos: fuerza al navegador a descargar la version nueva
// aunque tenga la anterior cacheada.
function assetVersion() {
  try {
    const partes = ['app.js', 'style.css', 'faces.js', 'workflow.js', 'movil.js']
      .map((f) => fs.statSync(path.join(PUBLIC_DIR, f)).mtimeMs);
    return String(Math.round(partes.reduce((a, b) => a + b, 0)));
  } catch { return '1'; }
}

function escaparHtml(t) {
  return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Un solo nombre para toda la instalacion: pestana, marca, app instalada,
// avisos y las paginas de Sistema y Orquestador.
const NOMBRE_DEFECTO = 'codex-web-v7';
function nombreApp() { return String(cfg.nombre || NOMBRE_DEFECTO).trim() || NOMBRE_DEFECTO; }

/** Un especialista libre cuyo ultimo mensaje te pide permiso o te pregunta. */
function teEsperaAgente(a, u) {
  const m = u === undefined
    ? store.db.prepare('SELECT role, body FROM messages WHERE agent_id = ? ORDER BY id DESC LIMIT 1').get(a.id)
    : u;
  return !!(a.status === 'idle' && m && m.role === 'assistant'
    && (lilit.contiene(m.body, lilit.PIDE_APROBACION) || lilit.contiene(m.body, lilit.PREGUNTA)));
}

/**
 * El color de este servidor. Con varios servidores abiertos a la vez, una
 * franja de color distinta dice en cual estas antes de leer nada. Se puede
 * fijar con cfg.colorServidor; si no, sale del nombre, asi que cada
 * instalacion tiene el suyo sin configurar nada y no cambia entre visitas.
 */
function colorServidor() {
  const fijo = String(cfg.colorServidor || '').trim();
  if (/^#[0-9a-f]{3,8}$/i.test(fijo) || /^hsl\(\s*\d{1,3}(deg)?[ ,]+\d{1,3}%[ ,]+\d{1,3}%\s*\)$/i.test(fijo)) return fijo;
  let h = 0;
  for (const c of nombreApp()) h = (h * 31 + c.codePointAt(0)) % 360;
  return `hsl(${h} 70% 58%)`;
}

/** Nombre y color en una pagina servida: van en el documento, sin esperar a la API. */
function conMarca(html, titulo) {
  const nombre = escaparHtml(nombreApp());
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${titulo ? `${escaparHtml(titulo)} · ` : ''}${nombre}</title>`);
  return html.replace('</head>', `<style>:root{--servidor:${colorServidor()}}</style>\n</head>`);
}

function renderIndex() {
  let html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const v = assetVersion();
  // La pagina sabe con que version se cargo; si el servidor sirve otra, avisa.
  html = html.replace('</head>', `<script>window.V4_VERSION='${v}';</script>\n</head>`);
  html = html.replace('</head>', `<style>:root{--servidor:${colorServidor()}}</style>\n</head>`);

  // El nombre de la instalacion viaja en el documento: asi la pestana y la
  // marca ya salen bien en la primera pintada, sin esperar a la API.
  const nombre = nombreApp();
  html = html.replace('<title>codex-web-v7</title>', `<title>${escaparHtml(nombre)}</title>`);
  // replaceAll: el nombre aparece en la marca y en la pantalla de acceso, y
  // sustituir solo el primero dejaba la barra lateral con el nombre viejo.
  html = html.replaceAll('>codex-web-v7<', `>${escaparHtml(nombre)}<`);
  // Instalada en un iPhone, el nombre bajo el icono sale de esta etiqueta.
  html = html.replace('<meta name="apple-mobile-web-app-title" content="v7">',
    `<meta name="apple-mobile-web-app-title" content="${escaparHtml(nombre.slice(0, 12).trim())}">`);
  for (const recurso of ['/app.js', '/style.css', '/faces.js', '/workflow.js', '/movil.js']) {
    html = html.replace(`"${recurso}"`, `"${recurso}?v=${v}"`);
  }

  // El icono, con su semilla dentro de la direccion. Sin esto el navegador se
  // queda con el de su cache y cambiarlo no se nota hasta vaciarla a mano.
  const sem = cfg.iconoSemilla || 'masterchief';
  html = html.replace('href="/icons/icon-192.png"', `href="/icons/icon-192-${sem}.png"`);
  html = html.replace('href="/icons/apple-touch-icon.png"', `href="/icons/apple-touch-icon-${sem}.png"`);

  if (!cfg.requireAuth) {
    // Sin token no hay pantalla de acceso: se elimina del documento servido.
    // Se recorta entre marcas, no con un patron sobre <div>: el perezoso
    // llegaba hasta el </div> anterior a #app y se llevaba por delante el
    // aviso de version nueva, que vive en medio. Con requireAuth en false
    // ese aviso no existia y habia que recargar a mano.
    html = html.replace(/<!-- login:inicio -->[\s\S]*?<!-- login:fin -->\s*/, '');
    html = html.replace('<div id="app" hidden>', '<div id="app">');
  }
  return html;
}

function serveStatic(req, res, url) {
  // El manifiesto tambien lleva el nombre: instalada como aplicacion, cada
  // servidor debe distinguirse en el escritorio.
  if (url.pathname === '/manifest.webmanifest') {
    try {
      const man = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8'));
      man.name = nombreApp();
      man.short_name = nombreApp().slice(0, 12).trim();
      // La semilla va en la direccion: sin eso el navegador conserva el icono
      // viejo de su cache y el cambio no se ve al reinstalar.
      const sem = cfg.iconoSemilla || 'masterchief';
      man.icons = [
        { src: `/icons/icon-192-${sem}.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: `/icons/icon-512-${sem}.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: `/icons/maskable-192-${sem}.png`, sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: `/icons/maskable-512-${sem}.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' }
      ];
      res.writeHead(200, { 'content-type': MIME['.webmanifest'], 'cache-control': 'no-store' });
      return res.end(JSON.stringify(man, null, 2));
    } catch { /* si falla, se sirve el archivo tal cual */ }
  }

  // Iconos dibujados al vuelo. Van ANTES del servido de archivos para que
  // ganen a los .png que hay en disco, que quedan solo de respaldo.
  //   /icons/icon-192.png            el elegido
  //   /icons/muestra-<semilla>.png   una opcion que se esta enseñando
  const mi = url.pathname.match(
    /^\/icons\/(icon|maskable|apple-touch-icon|badge|muestra)-?(\d+)?(?:-([0-9a-zA-Z_]{3,32}))?\.png$/);
  if (mi) {
    const [, tipo, tamTxt, semillaUrl] = mi;
    const semilla = semillaUrl || cfg.iconoSemilla || 'masterchief';
    const tam = Number(tamTxt) || (tipo === 'apple-touch-icon' ? 180 : tipo === 'badge' ? 96 : 512);
    try {
      const png = iconos.generar(semilla, Math.min(1024, tam), tipo === 'maskable');
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': png.length,
        // Las muestras no cambian nunca (la semilla va en la direccion), asi
        // que se cachean fuerte. El icono elegido lleva su semilla en la
        // direccion tambien, pero si alguien pide la ruta pelada conviene que
        // no se quede pegado al cambiarlo.
        'cache-control': semillaUrl ? 'public, max-age=604800, immutable' : 'no-cache'
      });
      return res.end(png);
    } catch (e) {
      console.warn('[iconos] no se pudo dibujar:', e.message);
      /* si falla, cae al archivo de disco */
    }
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    const html = renderIndex();
    res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store, must-revalidate' });
    return res.end(html);
  }
  // Sistema y Orquestador llevan el mismo nombre y color que la principal.
  const otrasPaginas = { '/sistema.html': 'Sistema', '/orquestador.html': 'Orquestador' };
  if (otrasPaginas[url.pathname]) {
    try {
      const html = conMarca(fs.readFileSync(path.join(PUBLIC_DIR, url.pathname.slice(1)), 'utf8'), otrasPaginas[url.pathname]);
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store, must-revalidate' });
      return res.end(html);
    } catch { /* si falla, se sirve el archivo tal cual */ }
  }

  let rel = url.pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('prohibido'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('no encontrado'); }
    const ext = path.extname(file);
    const cabeceras = {
      'content-type': MIME[ext] || 'application/octet-stream',
      // Los iconos si pueden cachearse; el resto manda siempre la red.
      // Las librerias de /vendor/ llevan la version en su carpeta: cacheables.
      'cache-control': ext === '.png' ? 'public, max-age=86400' : rel.startsWith('/vendor/') ? 'public, max-age=604800' : 'no-store'
    };
    // Permite que el service worker controle toda la aplicacion.
    if (path.basename(file) === 'sw.js') cabeceras['service-worker-allowed'] = '/';
    res.writeHead(200, cabeceras);
    res.end(data);
  });
}

function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  // Vista previa de la web del proyecto (fase 6): por su ruta o, lo que se
  // escapo a la reescritura, por el Referer. Va antes que la API: un
  // fetch('/api/x') de la web del proyecto es de su servidor, no del nuestro.
  const v = vista.reconocer(req, url);
  if (v) {
    if (v.error) { res.writeHead(v.error, { 'content-type': 'text/plain' }); return res.end(v.error === 403 ? 'llave de vista previa no válida' : 'no encontrado'); }
    if (v.redirigir) { res.writeHead(302, { location: v.redirigir }); return res.end(); }
    return vista.servir(req, res, v);
  }
  if (url.pathname.startsWith('/api/')) {
    // Un documento aislado (la vista previa, con su sandbox) manda «Origin: null»:
    // nunca habla con la API de la app.
    if (req.headers.origin === 'null') return json(res, 403, { error: 'origen no permitido' });
    api(req, res, url).catch((err) => json(res, 500, { error: err.message }));
    return;
  }
  serveStatic(req, res, url);
}

const server = http.createServer(handler);
// Carpeta donde arranca el terminal: la del proyecto. Sin proyecto (la pagina
// Sistema, que no tiene) devuelve null y el terminal usa la carpeta del usuario.
function carpetaTerminal(id) {
  const pr = id ? store.getProject(String(id)) : null;
  return pr ? editor.raizDe(pr) : null;
}
// El terminal del modo editor va por WebSocket (src/terminal.js).
function conTerminal(s) {
  s.on('upgrade', (req, socket) => {
    // El terminal es un shell: exige el mismo token que el resto de la API.
    // La comprobacion de Origin solo frena a otras webs en el navegador; un
    // cliente que no sea navegador puede poner el Origin que quiera. El
    // navegador manda el token en la cookie v4token (window.prepararTerminal).
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/terminal' && !authOk(req, url)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    // Sin proyecto es el shell del modo Sistema: solo el administrador.
    if (url.pathname === '/api/terminal') {
      let carpeta = null;
      try { carpeta = carpetaTerminal(url.searchParams.get('projectId')); } catch { carpeta = null; }
      if (!carpeta && !adminClave.permitido(req, 'sistema')) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
    }
    const hecho = terminal.upgrade(req, socket, { carpetaDe: carpetaTerminal });
    if (!hecho) socket.destroy();
  });
  return s;
}
conTerminal(server);

const hosts = cfg.bindHosts.length ? cfg.bindHosts : ['127.0.0.1'];
const servers = [];

/**
 * En este host ip_local_port_range abarca todo el espacio de puertos, asi que una
 * conexion saliente puede ocupar temporalmente el nuestro. Reintentamos antes de rendirnos.
 */
function listenWithRetry(host, intento = 1) {
  const s = host === hosts[0] ? server : conTerminal(http.createServer(handler));
  servers.push(s);

  s.once('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      servers.pop();
      const otroVivo = servers.some((x) => x.listening);
      // Si ya servimos por otra interfaz, seguimos reintentando esta en segundo plano:
      // el ocupante puede soltar el puerto en cualquier momento.
      if (!otroVivo && intento > 30) {
        console.error(`[v4] ${host}:${cfg.port} sigue ocupado tras ${intento} intentos y no hay ninguna otra interfaz sirviendo`);
        return process.exit(1);
      }
      const espera = Math.min(1000 * intento, 60000);
      if (intento <= 5 || intento % 10 === 0) {
        console.warn(`[v4] ${host}:${cfg.port} ocupado (intento ${intento}), reintento en ${Math.round(espera / 1000)}s`);
      }
      setTimeout(() => listenWithRetry(host, intento + 1), espera).unref();
      return;
    }
    console.error(`[v4] no se pudo escuchar en ${host}:${cfg.port}: ${err.message}`);
    if (!servers.some((x) => x.listening)) process.exit(1);
  });

  s.listen(cfg.port, host, () => {
    console.log(`[v4] escuchando en http://${host}:${cfg.port}`);
    // El puente MCP de los agentes necesita una URL que de verdad este escuchando.
    if (!cfg.apiUrl) {
      const h = (host === '0.0.0.0' || host === '::') ? '127.0.0.1' : host;
      cfg.apiUrl = `http://${h}:${cfg.port}`;
      console.log(`[v4] API para los agentes: ${cfg.apiUrl}`);
    }
  });
}

for (const host of hosts) listenWithRetry(host);

console.log(`[v4] datos: ${cfg.dataDir}`);
console.log(`[v4] sesion compartida: ${cfg.sessionDir}`);
console.log(`[v4] claude: ${cfg.claudeBin || 'NO ENCONTRADO'}`);

orq.start();
if (!cfg.sinRelojProgramadas) programadas.arrancar();
equipo.arrancar();

// Ventana de uso real de Codex (account/rateLimits/read via codex app-server):
// solo lectura, nunca dentro de la ruta de un turno. Una ronda fallida o
// lenta no debe afectar al servicio; por eso corre aparte y en segundo
// plano. Primera ronda a los 30s (no al arrancar, para no competir con el
// resto del arranque), luego cada `codexUsoCadaMin` minutos (2 por defecto,
// igual que Claude, para el widget de uso). Si una ronda sigue en marcha, la
// siguiente se salta (codex-usage.js).
const CODEX_USO_CADA_MS = (Number(cfg.codexUsoCadaMin) >= 1 ? Number(cfg.codexUsoCadaMin) : 2) * 60 * 1000;
setTimeout(() => {
  codexUsage.actualizarTodos(cfg, store).catch((e) => console.error('[v4] codex_usage inicial:', e.message));
  setInterval(() => {
    codexUsage.actualizarTodos(cfg, store).catch((e) => console.error('[v4] codex_usage:', e.message));
  }, CODEX_USO_CADA_MS).unref();
}, 30000).unref();

// Limpieza de puntos de restauracion: se guarda un punto si tiene menos de
// 14 dias O esta entre los 200 mas nuevos del proyecto (lo que guarde mas).
// Se sueltan sus refs y git recoge los objetos en su gc automatico.
async function limpiarPuntos() {
  for (const proyecto of store.listProjects(true)) {
    const sobran = store.puntosSobrantes(proyecto.id, { minimo: 200, dias: 14 });
    if (!sobran.length) continue;
    const raiz = proyecto.ruta_principal;
    const conRepo = raiz && await gitProyecto.esRepo(raiz);
    for (const id of sobran) {
      if (conRepo) await gitProyecto.soltarPunto(raiz, id).catch(() => {});
      store.borrarPunto(id);
    }
    if (conRepo) await gitProyecto.git(raiz, ['gc', '--auto', '-q']).catch(() => {});
    store.event('puntos.limpieza', null, { project_id: proyecto.id, borrados: sobran.length });
  }
}
setTimeout(() => {
  const ronda = () => limpiarPuntos().catch((e) => console.error('[v4] limpieza de puntos:', e.message));
  ronda();
  setInterval(ronda, 6 * 3600 * 1000).unref();
}, 60000).unref();

// Ventana de uso real de Claude (la de la pagina de uso de claude.ai, ver
// src/claude-usage.js): una peticion HTTP ligera por cuenta, cada 2 minutos.
// Primera ronda a los 35 s, aparte de la de Codex.
setTimeout(() => {
  const ronda = () => claudeUsage.actualizarTodos(store).catch((e) => console.error('[v4] claude_usage:', e.message));
  ronda();
  setInterval(ronda, 2 * 60 * 1000).unref();
}, 35000).unref();

function shutdown(sig) {
  console.log(`[v4] ${sig}: cerrando`);
  orq.stop();
  terminal.cerrarTodos();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

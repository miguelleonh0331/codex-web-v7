'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { execFile } = require('node:child_process');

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
const deepseek = require('./deepseek');
const actualizar = require('./actualizar');
const iconos = require('./iconos');
const cliVivo = require('./cli-vivo');
const permisos = require('./permisos');
const crypto = require('node:crypto');
const workflowHttp = require('./workflow-http');
const { NavegadorProyectos } = require('./navegador');

const cfg = load();
const store = new Store(cfg.dbPath);
const orq = new Orchestrator(cfg, store);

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
  '.ico': 'image/x-icon'
};

// ---------------------------------------------------------------- utilidades

function json(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 2_000_000) { reject(new Error('cuerpo demasiado grande')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('JSON invalido')); }
    });
    req.on('error', reject);
  });
}

// Estado de git del proyecto: solo lectura (status/log/remote), nunca
// escribe ni hace fetch/push. Pensado para avisar "te falta subir esto" o
// "tienes cambios sin commitear", no para operar el repositorio.
function gitEjecutar(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 4000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).trim()));
      resolve(stdout.trim());
    });
  });
}

async function obtenerEstadoGit(ruta) {
  try { await gitEjecutar(ruta, ['rev-parse', '--is-inside-work-tree']); }
  catch { return { esGit: false }; }

  const [statusB, logUno, remotos] = await Promise.all([
    gitEjecutar(ruta, ['status', '--porcelain=v1', '-b']).catch(() => ''),
    gitEjecutar(ruta, ['log', '-1', '--format=%h%x09%s%x09%cr']).catch(() => ''),
    gitEjecutar(ruta, ['remote', '-v']).catch(() => '')
  ]);

  const lineas = statusB.split('\n');
  const cabecera = lineas[0] || '';
  // Cabecera tipica de "status -b": "## main...origin/main [ahead 2, behind 1]",
  // o solo "## main" si no hay remoto configurado para la rama.
  const rama = (cabecera.match(/^## ([^.\s]+)/) || [])[1] || null;
  const ahead = Number((cabecera.match(/ahead (\d+)/) || [])[1] || 0);
  const behind = Number((cabecera.match(/behind (\d+)/) || [])[1] || 0);
  const archivos = lineas.slice(1).filter(Boolean);
  const sinSeguimiento = archivos.filter((l) => l.startsWith('??')).length;

  const [hash, mensaje, relativo] = logUno.split('\t');

  return {
    esGit: true,
    rama,
    tieneRemoto: remotos.trim().length > 0,
    ahead, behind,
    archivosSucios: archivos.length,
    sinSeguimiento,
    modificados: archivos.length - sinSeguimiento,
    ultimoCommit: hash ? { hash, mensaje, relativo } : null
  };
}

// Navegador headless compartido para las capturas internas: se lanza una
// sola vez (abrir Chromium tarda 1-2s) y se reutiliza mientras siga vivo.
let navegadorCompartido = null;
let navegadorLanzando = null;
const navegadorProyectos = new NavegadorProyectos(obtenerNavegador);
async function obtenerNavegador() {
  if (navegadorCompartido && navegadorCompartido.isConnected()) return navegadorCompartido;
  if (!navegadorLanzando) navegadorLanzando = (async () => {
    const { chromium } = require('playwright-core');
    navegadorCompartido = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    navegadorCompartido.on('disconnected', () => { navegadorCompartido = null; });
    return navegadorCompartido;
  })();
  try { return await navegadorLanzando; } finally { navegadorLanzando = null; }
}

async function capturarPagina(urlDestino) {
  const browser = await obtenerNavegador();
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  try {
    await page.goto(urlDestino, { waitUntil: 'networkidle', timeout: 10000 });
    return await page.screenshot({ type: 'png' });
  } finally {
    await page.close();
  }
}

// Resuelve una ruta (absoluta, o relativa a ruta_principal) y comprueba que
// caiga DENTRO de alguna ruta ya registrada del proyecto (realpath, para que
// un symlink o un "../.." no sirvan para escapar). Lanza si no existe o se
// sale de los limites; nunca escribe, solo valida y devuelve el realpath.
// La usan /vista y la captura de pantalla interna; /archivos tiene su propia
// version historica y no se toco para no arriesgar lo que ya funciona.
function rutaDentroDelProyecto(pr, candidata) {
  const raices = store.listProjectPaths(pr.id).map((r) => fs.realpathSync(r.ruta));
  const pedida = path.isAbsolute(candidata) ? candidata : path.join(pr.ruta_principal, candidata);
  const real = fs.realpathSync(pedida);
  if (!raices.some((r) => real === r || real.startsWith(r + path.sep))) {
    throw new Error('fuera de las rutas registradas de este proyecto');
  }
  return real;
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
async function avisar(carga) {
  const subs = store.suscripciones();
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
    store.updateAgent(chief.id, { name: 'Jefe Maestro', instructions: INSTRUCCIONES_ARQUITECTO });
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
  proyecto: n.project_id, tarea: n.task_id, etiqueta: n.id, urgente: n.kind !== 'completed'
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

  if (p === '/api/push/baja' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.endpoint) store.borrarSuscripcion(String(b.endpoint));
    return json(res, 200, { ok: true, suscripciones: store.suscripciones().length });
  }

  if (p === '/api/push/probar' && req.method === 'POST') {
    const r = await avisar({
      titulo: cfg.nombre || 'codex-web-v4',
      cuerpo: 'Aviso de prueba: las notificaciones funcionan.',
      etiqueta: 'prueba'
    });
    return json(res, 200, r);
  }

  if (p === '/api/health') {
    return json(res, 200, {
      ok: true, version: '1.0.0', agents: store.listAllAgents().length,
      running: orq.busy, claude: !!cfg.claudeBin, port: cfg.port,
      auth: !!cfg.requireAuth,
      ui: assetVersion(),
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
    if (await workflowHttp.internal({ req, res, url, store, readBody, json })) return;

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
      const total = store.listAllAgents().length;
      if (total >= cfg.maxAgents) {
        return json(res, 200, { status: 'blocked', reason: `ya hay ${total} especialistas y el tope configurado es ${cfg.maxAgents}` });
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

    // Captura real de una pagina del proyecto para que el propio agente la
    // "vea": navega el archivo por file:// (sin pasar por la red ni por el
    // login del usuario) con un Chromium headless, y devuelve la imagen en
    // base64. El MCP la reenvia como contenido de imagen, no como archivo:
    // no queda ningun temporal en disco en ningun punto de este camino.
    if (p === '/api/internal/captura' && m === 'GET') {
      const agentId = url.searchParams.get('agentId');
      const agente = agentId ? store.getAgent(agentId) : null;
      if (!agente) return json(res, 400, { error: 'falta agentId o no existe ese agente' });
      const pr = store.getProject(agente.project_id);
      if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
      try {
        const real = rutaDentroDelProyecto(pr, url.searchParams.get('ruta') || 'index.html');
        const st = fs.statSync(real);
        if (st.isDirectory()) return json(res, 400, { error: 'es un directorio, indica un archivo (ej. index.html)' });
        const buf = await capturarPagina('file://' + real);
        return json(res, 200, { ok: true, ruta: real, imagenBase64: buf.toString('base64'), mimeType: 'image/png' });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (p === '/api/internal/navegador' && (m === 'GET' || m === 'POST')) {
      const agente = store.getAgent(url.searchParams.get('agentId') || '');
      if (!agente?.es_arquitecto) return json(res, 403, { error: 'solo Jefe Maestro puede usar el navegador compartido' });
      try {
        if (m === 'POST') await navegadorProyectos.actuar(agente.project_id, await readBody(req));
        return json(res, 200, await navegadorProyectos.ver(agente.project_id));
      } catch (e) { return json(res, 400, { error: e.message }); }
    }

    return json(res, 404, { error: 'endpoint interno desconocido' });
  }

  // --- a partir de aqui, API de usuario ---
  if (!authOk(req, url)) return json(res, 401, { error: 'token invalido' });
  if (await workflowHttp.user({ req, res, url, store, readBody, json })) return;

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
      instalacion: cfg.nombre || 'codex-web-v7',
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
        return {
          ...agentPublic(a),
          // El resumen va recortado: lo usa la voz para anunciar el final, y
          // no tiene sentido enviar la respuesta entera en cada sondeo.
          ultimo_mensaje: u
            ? { id: u.id, rol: u.role, en: u.created_at, resumen: String(u.body || '').slice(0, 220) }
            : null
        };
      }),
      claims: store.listClaims().map((c) => ({ ...c, agent_name: nameOf(c.agent_id) })),
      running: orq.busy,
      pending: store.nextPendingTurns(100).length,
      proveedores: proveedores.disponibles(cfg),
      app: {
        nombre: cfg.nombre || 'codex-web-v4',
        acceso: urlSegura(),
        // El reinicio de cuota llega en hora de Lima: el reloj se muestra en
        // la misma zona o habria que hacer la cuenta mentalmente.
        zona: cfg.zonaHoraria || 'America/Lima',
        ahora: new Date().toISOString()
      },
      gasto: (() => {
        const g = store.gastoDelDia(cfg.zonaHoraria);
        const tope = Number(cfg.topeGastoDiario) || 0;
        return { ...g, tope, frenado: tope > 0 && g.total >= tope };
      })(),
      guardia: store.incidentes(10).filter((i) => !i.visto)
        .map((i) => ({ id: i.id, nombre: nameOf(i.agent_id), n: i.cambios.length, cuando: i.created_at })),
      esperando: store.turnosEnEspera().map((t) => ({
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
      if (!rutaPrincipal.startsWith('/')) return json(res, 400, { error: 'la ruta principal debe ser una ruta absoluta' });
      const proveedor = body.proveedor === 'codex' ? 'codex' : 'claude';

      const id = uid('proj');
      // Cuenta EXCLUSIVA de este piso: un piso con Claude Max y otro con
      // Claude Pro, en el mismo puerto, se consigue con una carpeta de
      // sesion distinta por proyecto. Nace vacia: hay que entrar con ella
      // (el usuario pone la sesion, como quedo dicho).
      const sessionDir = path.join(cfg.dataDir, 'proyectos', id, 'session');
      fs.mkdirSync(sessionDir, { recursive: true });

      const proyecto = store.createProject({
        id, name: nombre, proveedor, sessionDir, rutaPrincipal,
        maxTurnos: body.maxTurnos ? Number(body.maxTurnos) : null,
        topeGasto: body.topeGasto ? Number(body.topeGasto) : null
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

  // Navegador de archivos del proyecto. Lectura siempre; escritura (PUT, mas
  // abajo) solo sobre un archivo de texto ya existente, para pegar una clave
  // o un valor sin SSH. No crea archivos nuevos ni toca binarios ni carpetas:
  // para eso siguen estando los especialistas y su contrato.
  //
  // El limite de seguridad es el mismo que ya protege al resto del sistema:
  // las rutas de project_paths, resueltas con realpath (asi un symlink no
  // sirve para escapar de ellas) y comparadas por prefijo exacto de
  // directorio, nunca por texto suelto (que "/srv/proyectos/x" no abra
  // tambien "/srv/proyectos/x-otro").
  mmProj = p.match(/^\/api\/projects\/([^/]+)\/archivos$/);
  if (mmProj && m === 'GET') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    try {
      const raices = store.listProjectPaths(pr.id).map((r) => fs.realpathSync(r.ruta));
      const pedida = String(url.searchParams.get('ruta') || raices[0] || '').trim();
      if (!pedida.startsWith('/')) return json(res, 400, { error: 'ruta invalida' });
      let real;
      try { real = fs.realpathSync(pedida); }
      catch { return json(res, 404, { error: 'no existe' }); }
      const dentro = raices.some((r) => real === r || real.startsWith(r + path.sep));
      if (!dentro) return json(res, 403, { error: 'fuera de las rutas registradas de este proyecto' });

      const st = fs.statSync(real);
      if (st.isDirectory()) {
        const entradas = fs.readdirSync(real, { withFileTypes: true })
          .map((e) => {
            let tamano = null;
            try { tamano = e.isFile() ? fs.statSync(path.join(real, e.name)).size : null; } catch { /* permiso o enlace roto */ }
            return { nombre: e.name, tipo: e.isDirectory() ? 'directorio' : e.isSymbolicLink() ? 'enlace' : 'archivo', tamano };
          })
          .sort((x, y) => (x.tipo === y.tipo ? x.nombre.localeCompare(y.nombre) : x.tipo === 'directorio' ? -1 : 1));
        return json(res, 200, { tipo: 'directorio', ruta: real, raiz: raices.find((r) => real === r || real.startsWith(r + path.sep)), entradas });
      }

      // Archivo: hasta 200 KB y solo si parece texto. Pasado eso, se dice la
      // razon en vez de mandar contenido truncado sin avisar.
      const TOPE = 200 * 1024;
      if (st.size > TOPE) {
        return json(res, 200, { tipo: 'archivo', ruta: real, tamano: st.size, contenido: null, motivo: `Archivo de ${Math.round(st.size / 1024)} KB: por encima del límite de 200 KB para vista previa.` });
      }
      const buf = fs.readFileSync(real);
      const binario = buf.subarray(0, 8000).includes(0);
      if (binario) return json(res, 200, { tipo: 'archivo', ruta: real, tamano: st.size, contenido: null, motivo: 'Archivo binario: sin vista previa de texto.' });
      return json(res, 200, { tipo: 'archivo', ruta: real, tamano: st.size, contenido: buf.toString('utf8') });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }

  // Escritura del navegador de archivos: solo un archivo de texto que YA
  // existe, dentro de una ruta registrada (misma validacion por realpath que
  // la lectura, arriba). No crea archivos, no toca directorios, y tiene un
  // tope de tamano para que esto siga siendo "pegar una clave", no una
  // subida de archivos disfrazada.
  if (mmProj && m === 'PUT') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    try {
      const raices = store.listProjectPaths(pr.id).map((r) => fs.realpathSync(r.ruta));
      const body = await readBody(req);
      const pedida = String(body.ruta || '').trim();
      if (!pedida.startsWith('/')) return json(res, 400, { error: 'ruta invalida' });
      let real;
      try { real = fs.realpathSync(pedida); }
      catch { return json(res, 404, { error: 'no existe (edita un archivo ya existente; crear uno nuevo no esta soportado desde aqui)' }); }
      const dentro = raices.some((r) => real === r || real.startsWith(r + path.sep));
      if (!dentro) return json(res, 403, { error: 'fuera de las rutas registradas de este proyecto' });

      const st = fs.statSync(real);
      if (!st.isFile()) return json(res, 400, { error: 'no es un archivo' });
      if (typeof body.contenido !== 'string') return json(res, 400, { error: 'contenido invalido' });
      const TOPE = 256 * 1024;
      const bytes = Buffer.byteLength(body.contenido, 'utf8');
      if (bytes > TOPE) return json(res, 400, { error: `Maximo ${Math.round(TOPE / 1024)} KB por edicion.` });

      fs.writeFileSync(real, body.contenido, 'utf8');
      return json(res, 200, { ok: true, ruta: real, tamano: bytes });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }

  // Estado de git de la ruta principal del proyecto: rama, si hay commits sin
  // subir o cambios sin confirmar, y el ultimo commit. Solo lectura.
  mmProj = p.match(/^\/api\/projects\/([^/]+)\/git$/);
  if (mmProj && m === 'GET') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    try {
      const raices = store.listProjectPaths(pr.id).map((r) => fs.realpathSync(r.ruta));
      const principal = fs.realpathSync(pr.ruta_principal);
      if (!raices.some((r) => principal === r || principal.startsWith(r + path.sep))) {
        return json(res, 403, { error: 'ruta principal fuera de las rutas registradas' });
      }
      return json(res, 200, await obtenerEstadoGit(principal));
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }

  mmProj = p.match(/^\/api\/projects\/([^/]+)\/navegador$/);
  if (mmProj && (m === 'GET' || m === 'POST')) {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    if (m === 'POST' && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
      return json(res, 403, { error: 'el navegador se controla desde el panel del proyecto' });
    }
    try {
      return json(res, 200, m === 'POST'
        ? await navegadorProyectos.actuar(pr.id, await readBody(req))
        : await navegadorProyectos.ver(pr.id));
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // Vista web en vivo: sirve un archivo del proyecto como lo haria un
  // servidor estatico normal (Content-Type correcto, rutas relativas
  // funcionan solas) para poder verlo en un <iframe>. Solo lectura, mismo
  // candado de siempre (realpath + ruta registrada). No genera ni guarda
  // nada: lee el archivo del disco en cada peticion.
  mmProj = p.match(/^\/api\/projects\/([^/]+)\/vista\/(.*)$/);
  if (mmProj && m === 'GET') {
    const pr = store.getProject(decodeURIComponent(mmProj[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    try {
      const real = rutaDentroDelProyecto(pr, decodeURIComponent(mmProj[2] || '') || 'index.html');
      const st = fs.statSync(real);
      if (st.isDirectory()) return json(res, 400, { error: 'es un directorio, indica un archivo (ej. index.html)' });
      const tipo = MIME[path.extname(real).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': tipo, 'cache-control': 'no-store' });
      return fs.createReadStream(real).pipe(res);
    } catch (e) {
      return json(res, 404, { error: 'no existe o esta fuera de las rutas del proyecto: ' + e.message });
    }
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
    if (body.proveedor !== undefined) cambios.proveedor = body.proveedor === 'codex' ? 'codex' : 'claude';
    if (body.maxTurnos !== undefined) cambios.max_turnos = body.maxTurnos === null || body.maxTurnos === '' ? null : Number(body.maxTurnos);
    if (body.topeGasto !== undefined) cambios.tope_gasto = body.topeGasto === null || body.topeGasto === '' ? null : Number(body.topeGasto);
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

      const antes = { model: a.model, effort: a.effort, area: a.area, name: a.name };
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
      const msgs = store.workflow.conversation(a, channel, { after: desde, before: antes, limit: limite });
      const total = channel === 'user' || channel === 'legacy'
        ? store.db.prepare('SELECT COUNT(*) n FROM messages WHERE agent_id=? AND conversation_id=?').get(id, channel).n
        : store.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id=?').get(channel).n;
      return json(res, 200, { messages: msgs, status: a.status, total, conversations: store.workflow.channels(a),
        hayAnteriores: !desde && msgs.length > 0 && msgs.length < total });
    }

    if (m === 'POST') {
      const body = await readBody(req);
      if (body.conversation && body.conversation !== 'user') return json(res, 400, { error: 'Canal interno de lectura.' });
      const text = String(body.text || '').trim();
      const adjuntos = Array.isArray(body.attachments) ? body.attachments.slice(0, 20) : [];
      if (!text && !adjuntos.length) return json(res, 400, { error: 'mensaje vacio' });

      store.addMessage(id, 'user', text || '(archivos adjuntos)', adjuntos.length ? { attachments: adjuntos } : null);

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
      const task = store.workflow.create(target, { owner: target.id, title: text.slice(0, 160) || 'Revisar adjuntos',
        instructions: prompt, acceptance: 'Cumplir el encargo del usuario y registrar las pruebas y el resultado.' });
      if (target.id !== id) store.addMessage(target.id, 'user', text || '(archivos adjuntos)');
      const turnId = store.workflow.schedule(task, `[TRABAJO ${task.id}]\n${prompt}\nUsa task_create para delegar y task_update para validar o pedir una prueba humana.`, 'user');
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

  // Boton de emergencia: para a todos los especialistas del proyecto excepto
  // a Jefe Maestro, para que el usuario pueda hablarle directo mientras el
  // resto se detiene de verdad (mismo kill real que /agents/:id/stop, uno
  // por uno). No toca al arquitecto: el debe seguir vivo para responder.
  mm = p.match(/^\/api\/projects\/([^/]+)\/pausar$/);
  if (mm && m === 'POST') {
    const pr = store.getProject(decodeURIComponent(mm[1]));
    if (!pr) return json(res, 404, { error: 'proyecto no encontrado' });
    const jefe = store.getArquitecto(pr.id);
    return json(res, 200, { ok: true, ...orq.detenerProyecto(pr.id, jefe ? jefe.id : null) });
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
    return json(res, 200, {
      ...cliVivo.leer(id, desde, 100, solo === 'ordenes' ? 'ordenes' : null),
      trabajando: a.status === 'working'
    });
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

  if (p === '/api/providers' && m === 'GET') {
    const VENTANAS = { five_hour: 300, seven_day: 10080, seven_day_opus: 10080, seven_day_sonnet: 10080, seven_day_overage_included: 10080 };
    const ahora = Math.floor(Date.now() / 1000);
    const limites = store.listarLimites().map((l) => ({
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
    const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
    if (!proyecto) return json(res, 400, { error: 'indica projectId: la cuenta es de un proyecto, no de la instalacion' });
    const cfgP = cfgDelProyecto(proyecto);
    return json(res, 200, {
      proveedores: [
        { ...(await auth.estado(cfgP)), limites },
        await authCodex.estado(cfgP)
      ]
    });
  }

  if (p === '/api/providers/claude/login' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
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
    return json(res, 200, out);
  }

  if (p === '/api/providers/codex/cancel' && m === 'POST') {
    return json(res, 200, authCodex.cancelar('cancelado por el usuario'));
  }

  if (p === '/api/providers/codex/logout' && m === 'POST') {
    const body = await readBody(req);
    const proyecto = proyectoDePeticion(body.projectId);
    if (!proyecto) return json(res, 400, { error: 'indica projectId' });
    const out = await authCodex.cerrarSesion(cfgDelProyecto(proyecto));
    store.event('proveedor.desconectado', null, { proveedor: 'codex', proyecto: proyecto.name, ...out });
    return json(res, out.ok ? 200 : 400, out);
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
    const dias = Math.min(90, Math.max(1, Number(url.searchParams.get('dias') || 7)));
    const porAgente = store.informeUso({ dias, zona: cfg.zonaHoraria });
    const porDia = store.gastoPorDia(Math.min(30, dias * 2));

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
      "SELECT COUNT(*) c FROM turns WHERE ended_at IS NOT NULL AND tok_entrada IS NULL AND cost_usd > 0"
    ).get().c;

    return json(res, 200, { dias, total, porAgente, porDia, sinMedir });
  }

  if (p === '/api/lilit' && m === 'GET') {
    const gasto = (() => {
      const g = store.gastoDelDia(cfg.zonaHoraria);
      const tope = Number(cfg.topeGastoDiario) || 0;
      return { ...g, tope, frenado: tope > 0 && g.total >= tope };
    })();
    const ses = sesion.estado(sesion.archivoSesion(cfg));
    const hallazgos = lilit.auditar(store, cfg, { gasto, sesion: ses });
    const act = lilit.actividad(store);
    return json(res, 200, {
      hallazgos: hallazgos.map((h) => ({ ...h, texto: lilit.decir(h) })),
      // La actividad va aparte de los hallazgos a proposito: no es un
      // problema, y la vigilancia automatica no debe anunciarla.
      actividad: { ...act, texto: lilit.decirActividad(act) },
      modelo: lilitGroq.disponible(cfg) ? lilitGroq.MODELO : null
    });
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

  // Clave de DeepSeek, desde la web. Mismo trato que la de LILIT: se guarda
  // en su fichero con permisos 600 y nunca se devuelve entera.
  if (p === '/api/deepseek/clave' && m === 'GET') {
    return json(res, 200, { ...deepseek.estadoClave(cfg), base: deepseek.base(cfg) });
  }

  if (p === '/api/deepseek/clave' && m === 'POST') {
    const b = await readBody(req);
    try {
      const out = await deepseek.guardarClave(cfg, b.clave);
      store.event('deepseek.clave', null, { configurada: true });
      return json(res, 200, { ok: true, ...out });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }

  if (p === '/api/deepseek/clave' && m === 'DELETE') {
    const out = deepseek.borrarClave(cfg);
    store.event('deepseek.clave', null, { configurada: false });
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
    const partes = ['app.js', 'style.css', 'faces.js', 'workflow.js']
      .map((f) => fs.statSync(path.join(PUBLIC_DIR, f)).mtimeMs);
    return String(Math.round(partes.reduce((a, b) => a + b, 0)));
  } catch { return '1'; }
}

function escaparHtml(t) {
  return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderIndex() {
  let html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const v = assetVersion();
  // La pagina sabe con que version se cargo; si el servidor sirve otra, avisa.
  html = html.replace('</head>', `<script>window.V4_VERSION='${v}';</script>\n</head>`);

  // El nombre de la instalacion viaja en el documento: asi la pestana y la
  // marca ya salen bien en la primera pintada, sin esperar a la API.
  const nombre = cfg.nombre || 'codex-web-v4';
  html = html.replace('<title>codex-web-v4 · especialistas</title>', `<title>${escaparHtml(nombre)}</title>`);
  // replaceAll: el nombre aparece en la marca y en la pantalla de acceso, y
  // sustituir solo el primero dejaba la barra lateral con el nombre viejo.
  html = html.replaceAll('>codex-web-v4<', `>${escaparHtml(nombre)}<`);
  // Instalada en un iPhone, el nombre bajo el icono sale de esta etiqueta.
  html = html.replace('<meta name="apple-mobile-web-app-title" content="v4">',
    `<meta name="apple-mobile-web-app-title" content="${escaparHtml(nombre.slice(0, 12).trim())}">`);
  for (const recurso of ['/app.js', '/style.css', '/faces.js', '/workflow.js']) {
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
      man.name = cfg.nombre || man.name;
      man.short_name = (cfg.nombre || man.short_name).slice(0, 12).trim();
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

  let rel = url.pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('prohibido'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('no encontrado'); }
    const ext = path.extname(file);
    const cabeceras = {
      'content-type': MIME[ext] || 'application/octet-stream',
      // Los iconos si pueden cachearse; el resto manda siempre la red.
      'cache-control': ext === '.png' ? 'public, max-age=86400' : 'no-store'
    };
    // Permite que el service worker controle toda la aplicacion.
    if (path.basename(file) === 'sw.js') cabeceras['service-worker-allowed'] = '/';
    res.writeHead(200, cabeceras);
    res.end(data);
  });
}

function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch((err) => json(res, 500, { error: err.message }));
    return;
  }
  serveStatic(req, res, url);
}

const server = http.createServer(handler);

const hosts = cfg.bindHosts.length ? cfg.bindHosts : ['127.0.0.1'];
const servers = [];

/**
 * En este host ip_local_port_range abarca todo el espacio de puertos, asi que una
 * conexion saliente puede ocupar temporalmente el nuestro. Reintentamos antes de rendirnos.
 */
function listenWithRetry(host, intento = 1) {
  const s = host === hosts[0] ? server : http.createServer(handler);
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

function shutdown(sig) {
  console.log(`[v4] ${sig}: cerrando`);
  orq.stop();
  navegadorProyectos.cerrarTodo().catch(() => {});
  if (navegadorCompartido) navegadorCompartido.close().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

'use strict';
/**
 * Cuentas por API key: Claude y DeepSeek de pago por uso.
 *
 * Son cuentas del baul con `tipo = 'clave'`. La clave se guarda en la carpeta
 * de la cuenta (clave.json) y no sale de ella: ni a la API, ni al proyecto, ni
 * al chat, ni al exportar el baul, ni al equipo. El CLI la lee con un
 * «apiKeyHelper» (leer-clave.js): asi tampoco esta en el entorno de los
 * comandos que ejecuta el agente.
 *
 * Dos limites, siempre puestos: por turno y por dia. Antes de lanzar se aparta
 * el maximo del turno en `gasto_claves`; al terminar se cambia por lo real. Si
 * el servicio muere a medias, queda apuntado el maximo: el error, a favor del
 * usuario. Son estimaciones: la factura buena es la del proveedor.
 */
const fs = require('node:fs');
const path = require('node:path');
const deepseek = require('./proveedores/deepseek');

const PROVEEDORES = ['claude', 'deepseek'];
const MINIMO = 0.01;          // con menos que esto no merece la pena lanzar
const TOPE_MAX = 1000;
const LECTOR = path.join(__dirname, 'leer-clave.js');

// ------------------------------------------------------------- la clave

const esClave = (cuenta) => !!cuenta && cuenta.tipo === 'clave';
const archivo = (cuenta) => path.join(cuenta.session_dir, 'clave.json');
const tiene = (cuenta) => fs.existsSync(archivo(cuenta));

function validarClave(clave) {
  const c = String(clave || '').trim();
  if (!c) throw new Error('escribe la clave');
  // Sin repetir nunca lo escrito en el mensaje.
  if (!/^[\x21-\x7e]{16,512}$/.test(c)) throw new Error('eso no parece una API key: cópiala entera, sin espacios');
  return c;
}

function validarTope(valor, nombre) {
  const n = Number(String(valor ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0.05 || n > TOPE_MAX) throw new Error(`el límite ${nombre} debe estar entre 0,05 y ${TOPE_MAX} $`);
  return n;
}

function validarTopes({ topeTurno, topeDiario }) {
  const t = { tope_turno: validarTope(topeTurno, 'por turno'), tope_diario: validarTope(topeDiario, 'por día') };
  if (t.tope_turno > t.tope_diario) throw new Error('el límite por turno no puede ser mayor que el límite por día');
  return t;
}

function guardar(cuenta, clave) {
  const c = validarClave(clave);
  fs.mkdirSync(cuenta.session_dir, { recursive: true, mode: 0o700 });
  const tmp = archivo(cuenta) + '.nuevo';
  fs.writeFileSync(tmp, JSON.stringify({ clave: c }), { mode: 0o600 });
  fs.renameSync(tmp, archivo(cuenta));
}

function crear(store, { id, proveedor, etiqueta, sessionDir, clave, topeTurno, topeDiario }) {
  if (!PROVEEDORES.includes(proveedor)) throw new Error('las cuentas por API key son de Claude o de DeepSeek');
  if (!String(etiqueta || '').trim()) throw new Error('la cuenta necesita una etiqueta');
  // Todo se comprueba antes de crear nada: un dato mal puesto no deja una cuenta a medias.
  validarClave(clave);
  const topes = validarTopes({ topeTurno, topeDiario });
  guardar({ session_dir: sessionDir }, clave);
  store.crearCuenta({ id, proveedor, etiqueta, sessionDir, tipo: 'clave' });
  return store.updateCuenta(id, { estado: 'libre', plan: 'API key', ...topes });
}

/** Cambia la clave, los limites o las dos cosas. */
function cambiar(store, cuenta, { clave, topeTurno, topeDiario }) {
  if (!esClave(cuenta)) throw new Error('esta cuenta no es por API key');
  const topes = topeTurno === undefined && topeDiario === undefined ? {} : validarTopes({
    topeTurno: topeTurno ?? cuenta.tope_turno, topeDiario: topeDiario ?? cuenta.tope_diario
  });
  if (clave) {
    guardar(cuenta, clave);
    store.event('cuenta.clave_cambiada', null, { cuenta_id: cuenta.id, etiqueta: cuenta.etiqueta });
  }
  return store.updateCuenta(cuenta.id, topes);
}

/** La cuenta por API key que usa un proyecto para ese proveedor, o null. */
function deProyecto(store, projectId, proveedor) {
  if (!projectId) return null;
  return store.listarCuentas().find((c) => esClave(c) && c.project_id === projectId && c.proveedor === proveedor && c.estado === 'asignada') || null;
}

// --------------------------------------------------------------- precios

// USD por millon de tokens: [entrada, lectura de cache, salida]. DeepSeek a
// 2026-12-25, en hora punta y fuera de ella.
const DEEPSEEK = {
  flash: { valle: [0.15, 0.003, 0.60], punta: [0.30, 0.006, 1.20] },
  pro: { valle: [0.66, 0.022, 1.98], punta: [1.32, 0.044, 3.96] }
};
// Claude: solo para medir un turno que se corta sin resultado; si lo hay, manda el del CLI.
const CLAUDE = [[/haiku/i, [0.10, 0.01, 0.50]], [/opus/i, [4, 0.20, 20]], [/fable/i, [8, 0.20, 40]], [/./, [2, 0.10, 10]]];

/** 01–04 y 06–10 UTC de lunes a viernes. Los festivos chinos se cuentan como punta: nunca de menos. */
function esPunta(fecha) {
  const d = fecha.getUTCDay();
  const h = fecha.getUTCHours();
  return d >= 1 && d <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

function tarifa(proveedor, modelo, fechas) {
  if (proveedor !== 'deepseek') return CLAUDE.find(([re]) => re.test(modelo || ''))[1];
  const t = /pro|opus/i.test(modelo || '') ? DEEPSEEK.pro : DEEPSEEK.flash;
  return fechas.some(esPunta) ? t.punta : t.valle;
}

const usd = (t, u) => (u.entrada * t[0] + u.cache * t[1] + u.salida * t[2]) / 1e6;

/** Va sumando lo que cuesta un turno mientras corre, para poder cortarlo. */
function medidor(proveedor, inicio = new Date()) {
  const mensajes = new Map();
  return {
    anotar(ev) {
      const m = ev && ev.type === 'assistant' && ev.message;
      if (!m) return;
      // Un mensaje llega en varios eventos con el mismo id y el mismo uso.
      const x = mensajes.get(m.id) || { modelo: m.model, letras: 0, entrada: 0, cache: 0 };
      const u = m.usage || {};
      x.entrada = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      x.cache = u.cache_read_input_tokens || 0;
      // En vivo el CLI no dice los tokens de salida: se calculan por el texto.
      for (const c of Array.isArray(m.content) ? m.content : []) {
        x.letras += String(c.text || c.thinking || (c.input ? JSON.stringify(c.input) : '')).length;
      }
      mensajes.set(m.id, x);
    },
    usd() {
      let total = 0;
      for (const x of mensajes.values()) {
        total += usd(tarifa(proveedor, x.modelo, [inicio, new Date()]), { entrada: x.entrada, cache: x.cache, salida: x.letras / 3 });
      }
      return total;
    }
  };
}

// Al continuar una conversacion, el CLI informa del total de TODA ella (desde
// la 2.1.277), no del turno. Se guarda el ultimo total de cada una y se resta.

function totalDe(out) {
  if (!out || (typeof out.cost !== 'number' && !out.modelUsage)) return null;
  const modelos = {};
  for (const [m, u] of Object.entries(out.modelUsage || {})) {
    modelos[m] = { entrada: (u.inputTokens || 0) + (u.cacheCreationInputTokens || 0), cache: u.cacheReadInputTokens || 0, salida: u.outputTokens || 0 };
  }
  return { usd: Number(out.cost) || 0, modelos };
}

/** Apunta el total de una conversacion. Tambien con suscripcion: luego puede seguir con una clave. */
function apuntarSesion(store, out) {
  const total = totalDe(out);
  if (!total || !out.sessionId) return;
  store.db.prepare(`INSERT INTO sesion_consumo (sesion, datos, updated_at) VALUES (?,?,?)
    ON CONFLICT(sesion) DO UPDATE SET datos=excluded.datos, updated_at=excluded.updated_at`)
    .run(out.sessionId, JSON.stringify(total), new Date().toISOString());
}

function sesionPrevia(store, sesion) {
  const f = sesion && store.db.prepare('SELECT datos FROM sesion_consumo WHERE sesion=?').get(sesion);
  return f ? JSON.parse(f.datos) : null;
}

/** Lo que costo SOLO este turno. Nunca menos de lo que se vio pasar en vivo. */
function costeDelTurno(proveedor, out, previo, medido, inicio) {
  const total = totalDe(out);
  if (!total) return medido;
  if (proveedor !== 'deepseek') {
    // Un total menor que el anterior es que el CLI empezo de cero: ya es solo este turno.
    return Math.max(medido, previo && total.usd >= previo.usd ? total.usd - previo.usd : total.usd);
  }
  let suma = 0;
  for (const [m, u] of Object.entries(total.modelos)) {
    const a = previo && previo.modelos[m];
    const resta = a && ['entrada', 'cache', 'salida'].every((k) => u[k] >= a[k]);
    suma += usd(tarifa('deepseek', m, [inicio, new Date()]), resta
      ? { entrada: u.entrada - a.entrada, cache: u.cache - a.cache, salida: u.salida - a.salida } : u);
  }
  return Math.max(medido, suma);
}

// --------------------------------------------------------------- limites

const dinero = (n) => `${(Math.round(n * 100) / 100).toFixed(2).replace('.', ',')} $`;

/** Gastado hoy (con lo apartado por turnos en marcha) y cuanto de eso sigue apartado. */
function gastoHoy(store, cfg, cuentaId) {
  const { desde } = store.gastoDelDia(cfg.zonaHoraria);
  const f = store.db.prepare(`SELECT COALESCE(SUM(usd),0) usd, COALESCE(SUM(CASE WHEN abierto=1 THEN usd ELSE 0 END),0) apartado
    FROM gasto_claves WHERE cuenta_id=? AND created_at>=?`).get(cuentaId, desde);
  return { usd: f.usd, apartado: f.apartado };
}

/** Hoy ya no cabe otro turno, pero cabria al terminar los que estan en marcha: conviene esperar. */
function debeEsperar(store, cfg, cuenta) {
  const g = gastoHoy(store, cfg, cuenta.id);
  return cuenta.tope_diario - g.usd < MINIMO && cuenta.tope_diario - (g.usd - g.apartado) >= MINIMO;
}

/**
 * Abre un turno de pago: comprueba los limites y aparta su maximo.
 * Lanza un error con el motivo, ya escrito para el usuario, si no se puede.
 */
function abrir(store, cfg, cuenta, { origen, sesion = null }) {
  if (!tiene(cuenta)) throw new Error(`La cuenta «${cuenta.etiqueta}» no tiene su clave guardada. Escríbela en Orquestador → Cuentas → «Cambiar clave o límites».`);
  const g = gastoHoy(store, cfg, cuenta.id);
  const queda = cuenta.tope_diario - g.usd;
  if (queda < MINIMO) {
    throw new Error(`La cuenta de pago «${cuenta.etiqueta}» llegó a su límite de hoy (${dinero(cuenta.tope_diario)}). `
      + 'No se lanzó nada. Mañana vuelve a funcionar, o sube el límite en Orquestador → Cuentas.');
  }
  const presupuesto = Math.min(cuenta.tope_turno, queda);
  const ahora = new Date().toISOString();
  store.db.prepare('INSERT INTO gasto_claves (cuenta_id, origen, usd, abierto, created_at) VALUES (?,?,?,1,?)').run(cuenta.id, origen, presupuesto, ahora);
  return armar(cuenta, { origen, presupuesto, inicio: new Date(ahora), previo: sesionPrevia(store, sesion) });
}

/** Un turno de Sistema que sobrevivio a un reinicio del servicio: se sigue midiendo. */
function retomar(store, origen, sesion) {
  const f = store.db.prepare('SELECT * FROM gasto_claves WHERE origen=? AND abierto=1 ORDER BY id DESC').get(origen);
  const cuenta = f && store.getCuenta(f.cuenta_id);
  return cuenta ? armar(cuenta, { origen, presupuesto: f.usd, inicio: new Date(f.created_at), previo: sesionPrevia(store, sesion) }) : null;
}

function armar(cuenta, { origen, presupuesto, inicio, previo }) {
  const m = medidor(cuenta.proveedor, inicio);
  return {
    origen, proveedor: cuenta.proveedor, etiqueta: cuenta.etiqueta, archivo: archivo(cuenta), presupuesto, inicio, previo,
    medido: () => m.usd(),
    /** true cuando el turno ya gasto su maximo y hay que cortarlo. */
    anotar(ev) { m.anotar(ev); return m.usd() >= presupuesto; }
  };
}

/** Cambia lo apartado por lo que costo de verdad, y lo devuelve. */
function cerrar(store, pago, out) {
  const coste = costeDelTurno(pago.proveedor, out, pago.previo, pago.medido(), pago.inicio);
  store.db.prepare('UPDATE gasto_claves SET usd=?, abierto=0 WHERE origen=? AND abierto=1').run(coste, pago.origen);
  return coste;
}

/** Turnos de especialistas que un reinicio dejo a medias: se quedan con el maximo apuntado. */
function cerrarHuerfanos(store) {
  store.db.prepare("UPDATE gasto_claves SET abierto=0 WHERE abierto=1 AND origen LIKE 'turno:%'").run();
}

// --------------------------------------------------------------- lanzar

const AJENAS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

/** Deja el plan de un turno listo para esta cuenta: de donde sale la clave, a donde va y su maximo. */
function aplicar(plan, pago) {
  for (const k of AJENAS) delete plan.env[k];
  if (pago.proveedor === 'deepseek') Object.assign(plan.env, deepseek.entorno());
  else if (process.env.V4_CLAUDE_URL) plan.env.ANTHROPIC_BASE_URL = process.env.V4_CLAUDE_URL;   // pruebas
  const orden = [process.execPath, LECTOR, pago.archivo].map((s) => `"${s.replace(/\\/g, '/')}"`).join(' ');
  plan.args.push('--settings', JSON.stringify({ apiKeyHelper: orden }));
  // Con DeepSeek el CLI no sabe los precios y cortaria mucho antes: ahi corta MADRE.
  if (pago.proveedor === 'claude') plan.args.push('--max-budget-usd', String(Math.max(MINIMO, Math.round(pago.presupuesto * 1e4) / 1e4)));
}

const avisoTope = (pago) => `Se cortó el turno: llegó a su límite de gasto (${dinero(pago.presupuesto)}) en la cuenta de pago «${pago.etiqueta}». `
  + 'Lo hecho hasta ahí se conserva: escribe «continúa» para seguir, o sube el límite en Orquestador → Cuentas.';

/** Los errores de la clave, en claro. null si el error es otro. */
function explicar(error, pago) {
  const e = String(error || '');
  const lugar = 'en Orquestador → Cuentas → «Cambiar clave o límites»';
  if (/maximum budget|max_budget/i.test(e)) return avisoTope(pago);
  if (/invalid.{0,12}api.?key|authentication|unauthorized|\b401\b/i.test(e)) {
    return `La clave de la cuenta de pago «${pago.etiqueta}» no vale: está mal copiada, caducada o anulada. Pon una nueva ${lugar}.\nDetalle técnico: ${e}`;
  }
  if (/credit balance|insufficient.{0,3}balance|\b402\b/i.test(e)) {
    return `La cuenta de pago «${pago.etiqueta}» no tiene saldo en ${pago.proveedor === 'deepseek' ? 'DeepSeek' : 'Anthropic'}. Recárgala en su web y vuelve a enviar el mensaje.\nDetalle técnico: ${e}`;
  }
  return null;
}

/** Quita la clave de un texto antes de guardarlo o enseñarlo (el agente puede llegar a leerla). */
function tapador(pago) {
  let clave = null;
  try { clave = JSON.parse(fs.readFileSync(pago.archivo, 'utf8')).clave; } catch { /* sin clave no hay nada que tapar */ }
  return (texto) => (clave && texto.includes(clave) ? texto.split(clave).join('[clave oculta]') : texto);
}

/** Lo que se puede enseñar de una cuenta por clave. */
const resumen = (store, cfg, cuenta) => ({ gasto_hoy: gastoHoy(store, cfg, cuenta.id).usd, tope_turno: cuenta.tope_turno, tope_diario: cuenta.tope_diario });

module.exports = { PROVEEDORES, esClave, tiene, archivo, crear, cambiar, deProyecto, gastoHoy, debeEsperar, abrir, retomar, cerrar, cerrarHuerfanos,
  apuntarSesion, costeDelTurno, medidor, esPunta, tarifa, aplicar, avisoTope, explicar, tapador, resumen, dinero };

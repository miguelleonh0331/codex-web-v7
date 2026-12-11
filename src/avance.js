'use strict';
/**
 * Pestaña «Avance»: que comandos largos estan en marcha (descargas,
 * compilaciones, copias, instalaciones, pruebas), cuanto llevan, cuanto
 * suelen tardar y si siguen vivos. Para decidir de un vistazo si esperar o
 * intervenir.
 *
 * De donde sale cada dato:
 *   - Que comando y desde cuando: los eventos del CLI (tool_use de Claude,
 *     item.started de Codex) segun llegan.
 *   - Cuanto suele tardar: lo que tardaron los comandos del mismo tipo en
 *     este proyecto (se guarda en <dataDir>/avance-duraciones.json).
 *   - Si sigue vivo y el % real cuando lo hay: medir-procesos.js (/proc).
 *
 * El % solo es REAL cuando se ve un archivo recorriendose (copias,
 * empaquetados). Por tiempo es una ESTIMACION y la interfaz lo dice.
 */
const fs = require('node:fs');
const path = require('node:path');
const medir = require('./medir-procesos');

const HISTORIAL = 10;           // duraciones guardadas por firma
const RECIENTES = 8;            // terminados que se siguen mostrando
const ATASCO_MS = 120000;       // sin CPU ni disco tanto tiempo = parece atascado
const LENTO = 1.5;              // por encima de 1,5 veces lo habitual = lento
const MIN_DURACION_MS = 3000;   // lo que tarda menos no ensena nada
const CPU_ACTIVO = 0.02;        // segundos de CPU por segundo que cuentan como actividad
const IO_ACTIVO = 4096;         // bytes por segundo

// ------------------------------------------------------------ clasificar

const TIPOS = [
  ['instalacion', /\b(npm|pnpm|yarn|bun)\s+(install|i|ci|add)\b|\bpip3?\s+install\b|\buv\s+(pip\s+install|sync)\b|\b(apt|apt-get|dnf|yum|apk)\s+(-y\s+)?(install|upgrade|update)\b|\b(composer|bundle)\s+install\b|\bcargo\s+install\b/],
  ['compilacion', /\b(make|cmake|ninja|gcc|g\+\+|clang|tsc|webpack|esbuild|rollup|mvn|gradle|gradlew)\b|\bcargo\s+(build|b|check)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b|\b(vite|next|nuxt|astro)\s+build\b|\bgo\s+build\b|\bdotnet\s+(build|publish)\b|\b(docker|podman)\s+(build|compose\s+build)\b/],
  ['pruebas', /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\bpytest\b|\bcargo\s+test\b|\bnode\s+--test\b|\b(jest|vitest|mocha|phpunit|playwright)\b|\bgo\s+test\b/],
  ['descarga', /\b(curl|wget|aria2c)\b|\bgit\s+(clone|fetch|pull)\b|\b(docker|podman)\s+pull\b|\bpip3?\s+download\b|\bhuggingface-cli\s+download\b|\bollama\s+pull\b/],
  ['copia', /(^|[;&|(]\s*|\s)(cp|rsync|scp|tar|zip|unzip|7z|dd|mv|gzip|gunzip|xz|zstd)\s|\b(pg_dump|mysqldump|pg_restore)\b|\.backup\b/]
];

function tipoDe(orden) {
  const o = String(orden || '');
  for (const [tipo, re] of TIPOS) if (re.test(o)) return tipo;
  return 'otro';
}

/**
 * Firma para comparar con veces anteriores: el tipo y las dos primeras
 * palabras del comando principal (sin cd, sudo, timeout ni variables), y en
 * las descargas la direccion, que es lo que decide cuanto tarda.
 */
function firmaDe(orden, tipo = tipoDe(orden)) {
  const tramos = String(orden || '').split(/&&|;|\|\|/).map((s) => s.trim()).filter(Boolean);
  const principal = tramos.find((t) => tipoDe(t) === tipo) || tramos[tramos.length - 1] || '';
  const palabras = principal
    .replace(/^(\s*(sudo|-n|nice|nohup|time|timeout\s+\S+|env|[A-Z_][A-Z0-9_]*=\S+)\s+)+/g, '')
    .split(/\s+/).filter((w) => w && !w.startsWith('-'));
  let firma = `${tipo}:${palabras.slice(0, 2).join(' ')}`;
  if (tipo === 'descarga') {
    const url = principal.match(/https?:\/\/[^\s'"]+/);
    if (url) firma += ` ${url[0].replace(/[?#].*$/, '')}`;
  }
  return firma.slice(0, 200);
}

// ------------------------------------------------------------ historial

let historial = null;    // "proyecto|firma" -> [ms...]
let archivoHist = null;
let guardarPendiente = null;

function cargar(cfg) {
  const f = path.join(cfg.dataDir, 'avance-duraciones.json');
  if (historial && archivoHist === f) return;
  archivoHist = f;
  try { historial = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { historial = {}; }
}

function guardar() {
  if (guardarPendiente || !archivoHist) return;
  guardarPendiente = setTimeout(() => {
    guardarPendiente = null;
    try {
      fs.mkdirSync(path.dirname(archivoHist), { recursive: true });
      fs.writeFileSync(`${archivoHist}.nuevo`, JSON.stringify(historial));
      fs.renameSync(`${archivoHist}.nuevo`, archivoHist);
    } catch { /* se reintenta con la siguiente duracion */ }
  }, 2000);
  if (guardarPendiente.unref) guardarPendiente.unref();
}

function tipico(proyecto, firma) {
  const l = historial && historial[`${proyecto || ''}|${firma}`];
  if (!l || l.length < 1) return null;
  const o = [...l].sort((a, b) => a - b);
  return o[Math.floor(o.length / 2)];
}

function apuntarDuracion(proyecto, firma, ms) {
  const k = `${proyecto || ''}|${firma}`;
  const l = (historial[k] = historial[k] || []);
  l.push(Math.round(ms));
  if (l.length > HISTORIAL) l.splice(0, l.length - HISTORIAL);
  // Techo: no mas de 2000 firmas; se tiran las primeras que entraron.
  const claves = Object.keys(historial);
  if (claves.length > 2000) for (const c of claves.slice(0, claves.length - 2000)) delete historial[c];
  guardar();
}

// ------------------------------------------------------------ seguimiento

/** agentId -> { turno, proyecto, enCurso: Map(id -> cmd), recientes: [] } */
const agentes = new Map();
let cfgActual = null;

function estadoAgente(agentId) {
  let a = agentes.get(agentId);
  if (!a) { a = { turno: null, proyecto: null, enCurso: new Map(), recientes: [] }; agentes.set(agentId, a); }
  return a;
}

function iniciar(cfg) { cfgActual = cfg; cargar(cfg); }

function empezarTurno(agentId, turnId, proyecto) {
  const a = estadoAgente(agentId);
  terminarTodos(agentId, null);
  a.turno = turnId;
  a.proyecto = proyecto || null;
}

function empezarComando(agentId, id, orden, ahora = Date.now()) {
  const a = estadoAgente(agentId);
  const tipo = tipoDe(orden);
  a.enCurso.set(String(id), { id: String(id), orden: String(orden || ''), tipo, firma: firmaDe(orden, tipo),
    inicio: ahora, previa: null, activo: ahora });
}

function terminarComando(agentId, id, ok, ahora = Date.now()) {
  const a = agentes.get(agentId);
  if (!a) return;
  const c = a.enCurso.get(String(id));
  if (!c) return;
  a.enCurso.delete(String(id));
  const ms = ahora - c.inicio;
  if (ms < MIN_DURACION_MS) return;
  const habitual = tipico(a.proyecto, c.firma);
  if (ok !== false && historial) apuntarDuracion(a.proyecto, c.firma, ms);
  a.recientes.unshift({ orden: c.orden, tipo: c.tipo, ms, ok: ok !== false, habitual, fin: ahora });
  a.recientes.splice(RECIENTES);
}

/** Fin del turno: lo que siguiera abierto se da por terminado (sin aprender de ello). */
function terminarTodos(agentId, ok, ahora = Date.now()) {
  const a = agentes.get(agentId);
  if (!a) return;
  for (const id of [...a.enCurso.keys()]) {
    const c = a.enCurso.get(id);
    a.enCurso.delete(id);
    if (ahora - c.inicio >= MIN_DURACION_MS) {
      a.recientes.unshift({ orden: c.orden, tipo: c.tipo, ms: ahora - c.inicio, ok: ok === true, cortado: true, fin: ahora });
    }
  }
  a.recientes.splice(RECIENTES);
}

/** Eventos del CLI, tal como llegan (Claude stream-json y Codex --json). */
function anotar(agentId, ev, ahora = Date.now()) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    for (const b of ev.message.content) {
      if (b.type === 'tool_use' && b.id && /^(Bash|bash|shell|BashOutput)$/.test(b.name || '') && b.input && b.input.command) {
        empezarComando(agentId, b.id, b.input.command, ahora);
      }
    }
  } else if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
    for (const b of ev.message.content) {
      if (b.type === 'tool_result' && b.tool_use_id) terminarComando(agentId, b.tool_use_id, !b.is_error, ahora);
    }
  } else if ((ev.type === 'item.started' || ev.type === 'item.completed') && ev.item && ev.item.type === 'command_execution') {
    const it = ev.item;
    const id = it.id || it.command;
    if (ev.type === 'item.started') empezarComando(agentId, id, it.command, ahora);
    else terminarComando(agentId, id, it.exit_code == null ? true : it.exit_code === 0, ahora);
  } else if (ev.type === 'result' || ev.type === 'turn.completed' || ev.type === 'turn.failed') {
    terminarTodos(agentId, ev.type === 'turn.completed' || (ev.type === 'result' && !ev.is_error), ahora);
  }
}

// ------------------------------------------------------------ que mostrar

/**
 * El estado de un comando en curso. `muestra` viene de medir-procesos (o
 * null si no se puede medir); `c.previa` guarda la anterior para sacar
 * ritmos.
 */
function evaluar(c, muestra, habitual, ahora = Date.now()) {
  const lleva = ahora - c.inicio;
  const out = { lleva, habitual };
  let pctReal = null;

  if (muestra) {
    out.medido = true;
    out.procesos = muestra.procesos;
    out.nombres = muestra.nombres;
    out.memoria = muestra.rss;
    const p = c.previa;
    if (p && ahora > p.t) {
      const dt = (ahora - p.t) / 1000;
      const cpu = Math.max(0, (muestra.ticks - p.ticks) / medir.HZ / dt);
      const io = muestra.io && p.io ? Math.max(0, (muestra.io.lee + muestra.io.escribe - p.io.lee - p.io.escribe) / dt) : null;
      const crece = muestra.escritura && p.escritura && muestra.escritura.ruta === p.escritura.ruta
        ? Math.max(0, (muestra.escritura.tam - p.escritura.tam) / dt) : null;
      out.cpu = Math.round(cpu * 100);
      out.io = io == null ? null : Math.round(io);
      out.velocidad = crece;
      if (cpu >= CPU_ACTIVO || (io != null && io >= IO_ACTIVO) || (crece != null && crece > 0) || muestra.procesos !== p.procesos) c.activo = ahora;
    } else {
      c.activo = c.activo || ahora;
    }
    c.previa = { t: ahora, ticks: muestra.ticks, io: muestra.io, escritura: muestra.escritura, procesos: muestra.procesos };
    if (muestra.lectura) {
      pctReal = Math.min(100, (muestra.lectura.pos / muestra.lectura.tam) * 100);
      out.archivo = { nombre: muestra.lectura.nombre, pos: muestra.lectura.pos, tam: muestra.lectura.tam, modo: 'lee' };
    } else if (muestra.escritura && muestra.escritura.tam > 0) {
      out.archivo = { nombre: muestra.escritura.nombre, tam: muestra.escritura.tam, modo: 'escribe' };
    }
    out.sinActividad = ahora - c.activo;
  }

  if (pctReal != null) {
    out.pct = Math.round(pctReal);
    out.pctTipo = 'real';
    if (pctReal >= 1 && pctReal < 100) out.faltan = Math.round(lleva * (100 - pctReal) / pctReal);
  } else if (habitual) {
    out.pct = Math.min(95, Math.round((lleva / habitual) * 100));
    out.pctTipo = 'estimado';
    out.faltan = Math.max(0, habitual - lleva);
  }

  if (out.medido && out.sinActividad >= ATASCO_MS) out.estado = 'atascado';
  else if (habitual && lleva > habitual * LENTO) out.estado = 'lento';
  else out.estado = 'avanzando';
  return out;
}

/**
 * Lo que la pestaña muestra para una lista de especialistas.
 * `raizDe(agentId)` da el pid del CLI de su turno en marcha (o null).
 */
function vista(agentesLista, raizDe, ahora = Date.now()) {
  if (cfgActual) cargar(cfgActual);
  const comandos = [];
  const recientes = [];
  for (const ag of agentesLista) {
    const a = agentes.get(ag.id);
    if (!a) continue;
    const raiz = raizDe ? raizDe(ag.id) : null;
    for (const c of a.enCurso.values()) {
      const habitual = tipico(a.proyecto, c.firma);
      const m = raiz ? medir.muestra(raiz, c.inicio, ahora) : null;
      comandos.push({ agentId: ag.id, agente: ag.name, id: c.id, orden: c.orden.slice(0, 600), tipo: c.tipo,
        inicio: c.inicio, ...evaluar(c, m, habitual, ahora) });
    }
    for (const r of a.recientes) recientes.push({ agentId: ag.id, agente: ag.name, ...r, orden: r.orden.slice(0, 300) });
  }
  comandos.sort((x, y) => x.inicio - y.inicio);
  recientes.sort((x, y) => y.fin - x.fin);
  return { comandos, recientes: recientes.slice(0, RECIENTES), medicion: medir.disponible() ? 'procesos' : 'tiempo',
    umbrales: { atascoMs: ATASCO_MS, lento: LENTO } };
}

function _reiniciar() { agentes.clear(); historial = {}; archivoHist = null; cfgActual = null; }

module.exports = { iniciar, empezarTurno, anotar, terminarTodos, vista, evaluar, tipoDe, firmaDe,
  empezarComando, terminarComando, _reiniciar, ATASCO_MS };

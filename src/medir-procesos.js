'use strict';
/**
 * Medir por fuera lo que hace un comando mientras corre (Linux, /proc).
 *
 * Los CLI (Claude, Codex) solo entregan la salida de un comando cuando
 * termina: el "45 %" que pinta curl se queda dentro. Lo que si se ve desde
 * fuera, sin tocar nada:
 *   - CPU que gasta el arbol de procesos del comando,
 *   - bytes que lee y escribe (/proc/<pid>/io, si es del mismo usuario),
 *   - los archivos que tiene abiertos y por donde va en cada uno
 *     (/proc/<pid>/fdinfo: "pos"), que da un % REAL al leer un archivo
 *     grande (copias, empaquetados) y el tamano que va creciendo al escribir
 *     (descargas).
 *
 * Todo es lectura y todo puede fallar (otro usuario, proceso que acaba
 * justo, Windows): en ese caso se devuelve null y la pestaña se queda con la
 * estimacion por tiempo.
 */
const fs = require('node:fs');
const path = require('node:path');

const HZ = 100;                  // ticks por segundo de /proc/<pid>/stat
const ARCHIVO_MIN = 1024 * 1024; // por debajo, un archivo no merece barra
const RUTAS_IGNORADAS = /^\/(dev|proc|sys|run)\/|^\/tmp\/claude-|\.(so(\.\d+)*|pyc|node)$|\/node_modules\/|\/\.git\/objects\/pack\/.*\.idx$/;

function disponible() {
  return process.platform === 'linux' && fs.existsSync('/proc/self/stat');
}

/** Campos de /proc/<pid>/stat; el nombre va entre parentesis y puede tener espacios. */
function leerStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fin = s.lastIndexOf(')');
    const f = s.slice(fin + 2).split(' ');
    // f[0] = estado (campo 3); campo N esta en f[N-3]
    return { pid: Number(pid), nombre: s.slice(s.indexOf('(') + 1, fin), ppid: Number(f[1]),
      ticks: Number(f[11]) + Number(f[12]), inicio: Number(f[19]), rss: Number(f[21]) * 4096 };
  } catch { return null; }
}

function todos() {
  let pids;
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch { return []; }
  return pids.map(leerStat).filter(Boolean);
}

/** Segundos desde el arranque del sistema, en ticks, para comparar con "inicio". */
function ticksDesdeArranque() {
  try { return Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * HZ; } catch { return null; }
}

/**
 * Los procesos del comando: hijos directos del CLI nacidos despues de que
 * el comando empezara (los servidores MCP y demas nacieron antes y quedan
 * fuera), con todos sus descendientes.
 */
function arbolDelComando(raiz, desdeMs, ahoraMs = Date.now()) {
  const lista = todos();
  const hijos = new Map();
  for (const p of lista) {
    if (!hijos.has(p.ppid)) hijos.set(p.ppid, []);
    hijos.get(p.ppid).push(p);
  }
  const arranque = ticksDesdeArranque();
  // Tick (desde el arranque) que corresponde a cuando empezo el comando,
  // con 2 s de margen por si el evento llego algo despues que el proceso.
  const limite = arranque == null ? null : arranque - ((ahoraMs - desdeMs) / 1000 + 2) * HZ;
  const directos = (hijos.get(raiz) || []).filter((p) => limite == null || p.inicio >= limite);
  const out = [];
  const pila = [...directos];
  while (pila.length) {
    const p = pila.pop();
    out.push(p);
    pila.push(...(hijos.get(p.pid) || []));
  }
  return out;
}

function leerIo(pid) {
  try {
    const o = {};
    for (const l of fs.readFileSync(`/proc/${pid}/io`, 'utf8').split('\n')) {
      const [k, v] = l.split(':');
      if (v) o[k.trim()] = Number(v);
    }
    return o;
  } catch { return null; }
}

/** Archivos regulares abiertos: ruta, tamano, posicion y si se escribe. */
function archivosAbiertos(pid) {
  let fds;
  try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { return []; }
  const out = [];
  for (const fd of fds) {
    let ruta;
    try { ruta = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
    if (!ruta.startsWith('/') || RUTAS_IGNORADAS.test(ruta)) continue;
    let st;
    try { st = fs.statSync(ruta); } catch { continue; }
    if (!st.isFile()) continue;
    let pos = 0;
    let escribe = false;
    try {
      const info = fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8');
      pos = Number((info.match(/^pos:\s*(\d+)/m) || [])[1] || 0);
      const flags = parseInt((info.match(/^flags:\s*([0-7]+)/m) || [])[1] || '0', 8);
      escribe = (flags & 3) !== 0;    // O_WRONLY | O_RDWR
    } catch { /* sin fdinfo */ }
    out.push({ ruta, tam: st.size, pos, escribe });
  }
  return out;
}

/**
 * Una muestra del comando: CPU acumulada, bytes de E/S, memoria y el
 * archivo que mejor dice por donde va.
 */
function muestra(raiz, desdeMs, ahoraMs = Date.now()) {
  if (!raiz || !disponible()) return null;
  const procs = arbolDelComando(raiz, desdeMs, ahoraMs);
  if (!procs.length) return { procesos: 0, ticks: 0, io: null, rss: 0, lectura: null, escritura: null, nombres: [] };
  let ticks = 0; let rss = 0; let io = null;
  const archivos = [];
  for (const p of procs) {
    ticks += p.ticks;
    rss += p.rss;
    const i = leerIo(p.pid);
    if (i) {
      io = io || { lee: 0, escribe: 0 };
      io.lee += i.rchar || 0;
      io.escribe += i.wchar || 0;
    }
    archivos.push(...archivosAbiertos(p.pid));
  }
  // Lectura: el archivo grande que se esta recorriendo (pos/tam = % real).
  const lectura = archivos.filter((a) => !a.escribe && a.tam >= ARCHIVO_MIN && a.pos > 0)
    .sort((a, b) => b.tam - a.tam)[0] || null;
  // Escritura: el archivo que mas ha crecido (descargas, empaquetados).
  const escritura = archivos.filter((a) => a.escribe).sort((a, b) => b.tam - a.tam)[0] || null;
  return {
    procesos: procs.length, ticks, io, rss,
    lectura: lectura && { ruta: lectura.ruta, nombre: path.basename(lectura.ruta), pos: lectura.pos, tam: lectura.tam },
    escritura: escritura && { ruta: escritura.ruta, nombre: path.basename(escritura.ruta), tam: escritura.tam },
    nombres: [...new Set(procs.map((p) => p.nombre))].slice(0, 6)
  };
}

module.exports = { disponible, muestra, arbolDelComando, archivosAbiertos, HZ };

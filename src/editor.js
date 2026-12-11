'use strict';
/**
 * Modo editor: explorar y editar los archivos del proyecto desde la web.
 *
 * Todo queda DENTRO de la carpeta del proyecto (ruta_principal): cada ruta
 * se resuelve con realpath y se rechaza si sale de ella, tambien a traves de
 * enlaces simbolicos. (El terminal es aparte y es libre: decision del
 * usuario, ver terminal.js.)
 *
 * Los especialistas trabajan en la misma carpeta, asi que guardar comprueba
 * que el archivo no cambio desde que se abrio (mtime); si cambio, devuelve
 * conflicto y es el usuario quien decide.
 */
const fs = require('node:fs');
const path = require('node:path');

const MAX_LEER = 5 * 1024 * 1024;       // mas grande no se abre en el editor
const MAX_LISTA = 3000;                 // entradas por carpeta
const BUSCAR_MAX_ARCHIVOS = 20000;
const BUSCAR_MAX_RESULTADOS = 300;
const BUSCAR_MAX_TAM = 1024 * 1024;
const SALTAR = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'vendor', '__pycache__', '.venv', 'venv', 'target']);

const fallo = (msg, http = 400) => Object.assign(new Error(msg), { http });

function raizDe(proyecto) {
  if (!proyecto || !proyecto.ruta_principal) throw fallo('Este proyecto no tiene carpeta de trabajo.');
  let r;
  try { r = fs.realpathSync(proyecto.ruta_principal); } catch { throw fallo(`La carpeta del proyecto no existe: ${proyecto.ruta_principal}`, 404); }
  return r;
}

function dentro(raiz, abs) {
  return abs === raiz || abs.startsWith(raiz.endsWith(path.sep) ? raiz : raiz + path.sep);
}

/**
 * Ruta absoluta segura para `rel` (relativa a la raiz). Si existe, se mira
 * su realpath; si no (archivo nuevo), el de su carpeta.
 */
function seguro(raiz, rel, { debeExistir = true } = {}) {
  const limpio = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const abs = path.resolve(raiz, limpio);
  if (!dentro(raiz, abs)) throw fallo('Esa ruta queda fuera del proyecto.', 403);
  let real;
  try { real = fs.realpathSync(abs); } catch {
    if (debeExistir) throw fallo('No existe.', 404);
    let padre;
    try { padre = fs.realpathSync(path.dirname(abs)); } catch { throw fallo('La carpeta no existe.', 404); }
    if (!dentro(raiz, padre)) throw fallo('Esa ruta queda fuera del proyecto.', 403);
    return path.join(padre, path.basename(abs));
  }
  if (!dentro(raiz, real)) throw fallo('Esa ruta queda fuera del proyecto (enlace simbólico).', 403);
  return real;
}

const relDe = (raiz, abs) => path.relative(raiz, abs).split(path.sep).join('/');

function listar(raiz, rel = '') {
  const dir = seguro(raiz, rel);
  if (!fs.statSync(dir).isDirectory()) throw fallo('No es una carpeta.');
  const nombres = fs.readdirSync(dir);
  const out = [];
  for (const n of nombres.slice(0, MAX_LISTA)) {
    const abs = path.join(dir, n);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }       // enlace roto
    let lnk = false;
    try { lnk = fs.lstatSync(abs).isSymbolicLink(); } catch { /* da igual */ }
    out.push({ nombre: n, ruta: relDe(raiz, abs), dir: st.isDirectory(), tam: st.size, mtime: st.mtimeMs, enlace: lnk });
  }
  out.sort((a, b) => (a.dir === b.dir ? a.nombre.localeCompare(b.nombre, 'es', { sensitivity: 'base' }) : a.dir ? -1 : 1));
  return { ruta: relDe(raiz, dir), entradas: out, recortado: nombres.length > MAX_LISTA };
}

function esBinario(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

function leer(raiz, rel, { soloStat = false } = {}) {
  const abs = seguro(raiz, rel);
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw fallo('Es una carpeta.');
  const base = { ruta: relDe(raiz, abs), tam: st.size, mtime: st.mtimeMs };
  if (soloStat) return base;
  if (st.size > MAX_LEER) return { ...base, grande: true };
  const buf = fs.readFileSync(abs);
  if (esBinario(buf)) return { ...base, binario: true };
  return { ...base, contenido: buf.toString('utf8') };
}

function guardar(raiz, rel, contenido, { mtimeEsperado = null, forzar = false } = {}) {
  if (typeof contenido !== 'string') throw fallo('Falta el contenido.');
  const abs = seguro(raiz, rel, { debeExistir: false });
  let modo = 0o644;
  if (fs.existsSync(abs)) {
    const st = fs.statSync(abs);
    if (st.isDirectory()) throw fallo('Es una carpeta.');
    if (!forzar && mtimeEsperado != null && Math.abs(st.mtimeMs - Number(mtimeEsperado)) > 1) {
      throw Object.assign(fallo('El archivo cambió desde que lo abriste (quizá un especialista).', 409), { mtime: st.mtimeMs });
    }
    modo = st.mode & 0o7777;
  }
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.guardando-${process.pid}`);
  fs.writeFileSync(tmp, contenido, { mode: modo });
  fs.renameSync(tmp, abs);
  const st = fs.statSync(abs);
  return { ruta: relDe(raiz, abs), tam: st.size, mtime: st.mtimeMs };
}

function crear(raiz, rel, { carpeta = false } = {}) {
  const abs = seguro(raiz, rel, { debeExistir: false });
  if (fs.existsSync(abs)) throw fallo('Ya existe.', 409);
  if (carpeta) fs.mkdirSync(abs);
  else fs.writeFileSync(abs, '', { flag: 'wx' });
  return { ruta: relDe(raiz, abs) };
}

function renombrar(raiz, de, a) {
  const origen = seguro(raiz, de);
  if (origen === raiz) throw fallo('No se puede renombrar la carpeta del proyecto.');
  const destino = seguro(raiz, a, { debeExistir: false });
  if (fs.existsSync(destino)) throw fallo('Ya existe algo con ese nombre.', 409);
  fs.renameSync(origen, destino);
  return { ruta: relDe(raiz, destino) };
}

function borrar(raiz, rel) {
  const abs = seguro(raiz, rel);
  if (abs === raiz) throw fallo('No se puede borrar la carpeta del proyecto.');
  fs.rmSync(abs, { recursive: true, force: false });
  return { ok: true };
}

/** Buscar texto en el proyecto (sin distinguir mayusculas). */
function buscar(raiz, q) {
  const texto = String(q || '').trim();
  if (texto.length < 2) throw fallo('Escribe al menos 2 caracteres.');
  const aguja = texto.toLowerCase();
  const resultados = [];
  let vistos = 0;
  const pila = [raiz];
  while (pila.length && resultados.length < BUSCAR_MAX_RESULTADOS && vistos < BUSCAR_MAX_ARCHIVOS) {
    const dir = pila.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SALTAR.has(e.name)) pila.push(abs); continue; }
      if (!e.isFile()) continue;
      vistos += 1;
      let buf;
      try {
        if (fs.statSync(abs).size > BUSCAR_MAX_TAM) continue;
        buf = fs.readFileSync(abs);
      } catch { continue; }
      if (esBinario(buf)) continue;
      const lineas = buf.toString('utf8').split('\n');
      for (let i = 0; i < lineas.length && resultados.length < BUSCAR_MAX_RESULTADOS; i += 1) {
        if (lineas[i].toLowerCase().includes(aguja)) {
          resultados.push({ ruta: relDe(raiz, abs), linea: i + 1, texto: lineas[i].trim().slice(0, 200) });
        }
      }
    }
  }
  return { resultados, recortado: resultados.length >= BUSCAR_MAX_RESULTADOS || vistos >= BUSCAR_MAX_ARCHIVOS };
}

module.exports = { raizDe, seguro, listar, leer, guardar, crear, renombrar, borrar, buscar };

'use strict';
/**
 * Git de los proyectos, ejecutado SIEMPRE por el servidor (nunca por un
 * especialista: .git queda fuera de su contrato y la jaula se lo deja de
 * solo lectura).
 *
 * Reglas:
 * - execFile con argumentos en lista: ni una ruta ni un mensaje pueden
 *   inyectar comandos. Tiempo limite en cada llamada.
 * - Un proyecto que YA era repositorio no se toca: ni su rama, ni su indice,
 *   ni su configuracion. Activar el historial solo crea repositorios nuevos.
 * - Los commits de la app llevan un autor propio, no el del usuario.
 * - safe.directory por llamada: el servicio puede no ser el dueño de la
 *   carpeta y git se negaria ("dubious ownership").
 *
 * Fase 0 de docs/PLAN_PRODUCTIVIDAD.md (historial) y fase 1 (puntos de
 * restauracion: foto, cambiosEntre, restaurar).
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const AUTOR = { nombre: 'codex-web-v7', email: 'app@codex-web-v7.local' };
const TIMEOUT_MS = 60000;
const LIMITE_AVISO = 1024 * 1024 * 1024;   // 1 GB fuera de lo ignorado: se avisa antes

const GITIGNORE = [
  '# Creado por codex-web-v7 al activar el historial. Editalo a tu gusto.',
  'node_modules/',
  '.env',
  '.env.*',
  '*.log',
  'dist/',
  'build/',
  'adjuntos/',
  '.DS_Store',
  ''
].join('\n');

// Lo que la medida de tamaño no recorre: lo ignora el .gitignore de arriba
// o no es del proyecto. Una aproximacion: basta para avisar de lo enorme.
const NO_MEDIR = new Set(['.git', 'node_modules', 'dist', 'build', 'adjuntos']);

function git(dir, args, { env = {}, timeout = TIMEOUT_MS, entrada = null, binario = false } = {}) {
  return new Promise((resolve, reject) => {
    const hijo = execFile('git', ['-c', `safe.directory=${dir}`, '-C', dir, ...args], {
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      encoding: binario ? 'buffer' : 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env }
    }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(String(stderr || err.message || '').trim().split('\n').slice(-3).join(' ') || 'git fallo');
        e.code = err.code;
        return reject(e);
      }
      resolve(stdout);
    });
    if (entrada !== null) hijo.stdin.end(entrada);
  });
}

const entornoAutor = () => ({
  GIT_AUTHOR_NAME: AUTOR.nombre, GIT_AUTHOR_EMAIL: AUTOR.email,
  GIT_COMMITTER_NAME: AUTOR.nombre, GIT_COMMITTER_EMAIL: AUTOR.email
});

/** La carpeta tiene que ser absoluta, existir y ser una carpeta. Devuelve su ruta real. */
function carpetaValida(dir) {
  if (!dir || typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('la carpeta del proyecto debe ser una ruta absoluta');
  let real;
  try { real = fs.realpathSync(dir); } catch { throw new Error(`no existe la carpeta ${dir}`); }
  if (!fs.statSync(real).isDirectory()) throw new Error(`${dir} no es una carpeta`);
  return real;
}

const mismaRuta = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/**
 * Estado del historial de una carpeta:
 *   { repo:false }                                  sin git
 *   { repo:false, dentroDe:'/ruta' }                dentro de otro repositorio
 *   { repo:true, rama, cambios, ultimo:{hash,fecha,mensaje}|null, propio }
 * `propio` = lo creo la app (su primer commit es del autor de la app).
 */
async function estado(dir) {
  const real = carpetaValida(dir);
  let raiz;
  try { raiz = (await git(real, ['rev-parse', '--show-toplevel'])).trim(); } catch { return { repo: false }; }
  if (!mismaRuta(raiz, real)) return { repo: false, dentroDe: raiz };
  const rama = (await git(real, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD\n')).trim();
  const cambios = (await git(real, ['status', '--porcelain', '--untracked-files=all'])).split('\n').filter(Boolean).length;
  let ultimo = null;
  let propio = false;
  try {
    const [hash, fecha, ...msg] = (await git(real, ['log', '-1', '--format=%h%x00%cI%x00%s'])).trim().split('\0');
    ultimo = { hash, fecha, mensaje: msg.join(' ') };
    // El primer commit (el que no tiene padre) dice quien creo el repositorio.
    const raiz1 = (await git(real, ['rev-list', '--max-parents=0', 'HEAD'])).trim().split('\n')[0];
    propio = !!raiz1 && (await git(real, ['log', '-1', '--format=%ae', raiz1])).trim() === AUTOR.email;
  } catch { /* repositorio sin commits todavia */ }
  return { repo: true, rama, cambios, ultimo, propio };
}

/** Tamaño aproximado de lo que entraria en el historial (sin .git ni carpetas ignoradas). */
function medir(dir, tope = Infinity) {
  let total = 0;
  const pila = [dir];
  while (pila.length) {
    const d = pila.pop();
    let entradas;
    try { entradas = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entradas) {
      if (NO_MEDIR.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) pila.push(p);
      else if (e.isFile()) {
        try { total += fs.statSync(p).size; } catch { /* desaparecio */ }
        if (total > tope) return total;
      }
    }
  }
  return total;
}

/**
 * Activa el historial: git init, .gitignore si falta y primer commit.
 * Si ya es repositorio (o esta dentro de otro) no hace nada y lo dice.
 * Por encima de `limite` bytes pide `forzar`.
 */
async function iniciar(dir, { forzar = false, limite = LIMITE_AVISO } = {}) {
  const real = carpetaValida(dir);
  const antes = await estado(real);
  if (antes.repo) return { creado: false, motivo: 'ya era un repositorio: no se toca', estado: antes };
  if (antes.dentroDe) return { creado: false, motivo: `esta dentro de otro repositorio (${antes.dentroDe}): no se crea uno anidado`, estado: antes };

  const bytes = medir(real, forzar ? Infinity : limite);
  if (!forzar && bytes > limite) {
    return { creado: false, grande: true, bytes, motivo: `la carpeta ocupa más de ${Math.round(limite / 1048576)} MB sin contar lo ignorado` };
  }

  await git(real, ['init', '-q']);
  // La rama se llama main aunque el git del servidor use otro nombre por defecto.
  await git(real, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const gi = path.join(real, '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, GITIGNORE);
  await git(real, ['add', '-A']);
  await git(real, ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'Historial activado por codex-web-v7'], { env: entornoAutor() });
  return { creado: true, bytes, estado: await estado(real) };
}


// ------------------------------------------------------------------
// Puntos de restauracion (fase 1 de docs/PLAN_PRODUCTIVIDAD.md).
//
// Una foto es un commit suelto con el estado de los archivos del proyecto
// (lo que no ignora el .gitignore). Se hace con un indice TEMPORAL
// (GIT_INDEX_FILE): ni la rama, ni el indice, ni el historial normal del
// usuario cambian. Queda colgada de refs/codex-web/puntos/<id>-antes|despues
// para que git no la borre; nada mas la ve salvo `git log --all`.
// ------------------------------------------------------------------

/** ¿Es `dir` la raiz de un repositorio? (mas ligero que estado()) */
async function esRepo(dir) {
  let real;
  try { real = carpetaValida(dir); } catch { return false; }
  try { return mismaRuta((await git(real, ['rev-parse', '--show-toplevel'])).trim(), real); } catch { return false; }
}

/** Ejecuta fn con un indice temporal (copia del real, para reutilizar su cache). */
async function conIndiceTemporal(real, fn) {
  const gitDir = (await git(real, ['rev-parse', '--absolute-git-dir'])).trim();
  const tmp = path.join(gitDir, `codex-web-indice-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    const idx = path.join(gitDir, 'index');
    if (fs.existsSync(idx)) fs.copyFileSync(idx, tmp);
    return await fn({ GIT_INDEX_FILE: tmp });
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(`${tmp}.lock`, { force: true });
  }
}

/** Foto del estado actual de los archivos: { commit, tree }. No toca rama ni indice. */
async function foto(dir, mensaje = 'punto de restauracion') {
  const real = carpetaValida(dir);
  return conIndiceTemporal(real, async (env) => {
    // autocrlf=false: la foto guarda los bytes tal cual y la vuelta atras los
    // devuelve tal cual (con autocrlf=true, en Windows, un LF volvia como CRLF).
    await git(real, ['-c', 'core.autocrlf=false', 'add', '-A'], { env });
    const tree = (await git(real, ['write-tree'], { env })).trim();
    let padre = null;
    try { padre = (await git(real, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).trim(); } catch { /* sin commits */ }
    const args = ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', mensaje];
    if (padre) args.push('-p', padre);
    const commit = (await git(real, args, { env: entornoAutor() })).trim();
    return { commit, tree };
  });
}

const REF = (id, cual) => `refs/codex-web/puntos/${Number(id)}-${cual}`;

/** Cuelga los commits de un punto de sus refs, para que sobrevivan a git gc. */
async function fijarPunto(dir, id, antes, despues) {
  const real = carpetaValida(dir);
  if (antes) await git(real, ['update-ref', REF(id, 'antes'), antes]);
  if (despues) await git(real, ['update-ref', REF(id, 'despues'), despues]);
}

/** Suelta las refs de un punto (limpieza). Los objetos los recoge git gc. */
async function soltarPunto(dir, id) {
  const real = carpetaValida(dir);
  for (const cual of ['antes', 'despues']) {
    await git(real, ['update-ref', '-d', REF(id, cual)]).catch(() => {});
  }
}

/** Archivos que cambian de `a` a `b`: [{ estado: 'A'|'M'|'D'|'T', ruta }]. */
async function cambiosEntre(dir, a, b) {
  const real = carpetaValida(dir);
  const salida = await git(real, ['diff-tree', '-r', '--no-renames', '--name-status', '-z', a, b]);
  const partes = salida.split('\0').filter((x) => x !== '');
  const out = [];
  for (let i = 0; i + 1 < partes.length; i += 2) out.push({ estado: partes[i][0], ruta: partes[i + 1] });
  return out;
}

/** Ruta absoluta de un archivo del proyecto, sin salirse de el. */
function dentro(real, ruta) {
  const p = path.resolve(real, ruta);
  const rel = path.relative(real, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`ruta fuera del proyecto: ${ruta}`);
  return p;
}

/** Borra las carpetas que se quedaron vacias, subiendo hasta la raiz (sin incluirla). */
function limpiarVacias(real, desde) {
  let d = desde;
  while (d && d.length > real.length && d.startsWith(real)) {
    try { if (fs.readdirSync(d).length) break; fs.rmdirSync(d); } catch { break; }
    d = path.dirname(d);
  }
}

/**
 * Deja los archivos del proyecto exactamente como en el commit `objetivo`:
 * reescribe los que cambiaron y borra los que no existian entonces. Lo
 * ignorado (.env, node_modules…) no se toca nunca. Rama e indice, tampoco.
 * `actual` = foto del estado de ahora (si ya se tiene).
 */
async function restaurar(dir, objetivo, { actual = null, solo = null } = {}) {
  const real = carpetaValida(dir);
  const ahora = actual || (await foto(real, 'estado antes de volver atras')).commit;
  // `solo`: lista de rutas. Se devuelven a `objetivo` solo esas, y el resto
  // del proyecto se queda como esta (descartar un turno, fase 3).
  const limite = solo ? new Set(solo) : null;
  const cambios = (await cambiosEntre(real, ahora, objetivo)).filter((c) => !limite || limite.has(c.ruta));
  const borrar = cambios.filter((c) => c.estado === 'D').map((c) => c.ruta);
  const escribir = cambios.filter((c) => c.estado !== 'D').map((c) => c.ruta);
  for (const r of borrar) {
    const p = dentro(real, r);
    fs.rmSync(p, { force: true });
    limpiarVacias(real, path.dirname(p));
  }
  if (escribir.length) {
    escribir.forEach((r) => dentro(real, r));   // ninguna ruta puede salirse
    await conIndiceTemporal(real, async (env) => {
      await git(real, ['read-tree', objetivo], { env });
      await git(real, ['-c', 'core.autocrlf=false', 'checkout-index', '-f', '-z', '--stdin'], { env, entrada: escribir.join('\0') });
    });
  }
  return { escritos: escribir, borrados: borrar, cambios };
}

// ------------------------------------------------------------------
// Revision de un turno (fase 3): el contenido de un archivo en un punto y
// sus diferencias, sin tocar nada del proyecto.
// ------------------------------------------------------------------

const TOPE_REVISION = 2 * 1024 * 1024;   // por lado: mas grande no se pinta

/** Identificador del contenido de `ruta` en `commit`, o null si no existe ahi. */
async function idArchivo(dir, commit, ruta) {
  const real = carpetaValida(dir);
  try { return (await git(real, ['rev-parse', '-q', '--verify', `${commit}:${ruta}`])).trim() || null; } catch { return null; }
}

/** Contenido de `ruta` en `commit`: { existe, bytes, binario, grande, texto }. */
async function leerEn(dir, commit, ruta) {
  const real = carpetaValida(dir);
  dentro(real, ruta);
  const id = await idArchivo(real, commit, ruta);
  if (!id) return { existe: false, bytes: 0, binario: false, grande: false, texto: null };
  const bytes = Number((await git(real, ['cat-file', '-s', id])).trim()) || 0;
  if (bytes > TOPE_REVISION) return { existe: true, bytes, binario: false, grande: true, texto: null };
  const buf = await git(real, ['cat-file', 'blob', id], { binario: true });
  // Igual que git: un byte 0 en los primeros 8000 lo hace binario.
  const binario = buf.subarray(0, 8000).includes(0);
  return { existe: true, bytes, binario, grande: false, texto: binario ? null : buf.toString('utf8') };
}

/** Las dos versiones de un archivo entre `a` y `b`, para el editor de diferencias. */
async function archivoEntre(dir, a, b, ruta) {
  const [antes, despues] = await Promise.all([leerEn(dir, a, ruta), leerEn(dir, b, ruta)]);
  return { ruta, antes, despues, binario: antes.binario || despues.binario, grande: antes.grande || despues.grande };
}

/** Diferencias en formato unificado (la vista del movil). Recortadas a `tope` caracteres. */
async function diffUnificado(dir, a, b, { tope = 400000 } = {}) {
  const real = carpetaValida(dir);
  const out = await git(real, ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', '--no-renames', '-U3', a, b]);
  return out.length > tope ? { texto: out.slice(0, tope), recortado: true } : { texto: out, recortado: false };
}

module.exports = {
  git, estado, iniciar, medir, carpetaValida, AUTOR, GITIGNORE,
  esRepo, foto, fijarPunto, soltarPunto, cambiosEntre, restaurar,
  idArchivo, leerEn, archivoEntre, diffUnificado, TOPE_REVISION
};

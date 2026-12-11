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
 * Fase 0 de docs/PLAN_PRODUCTIVIDAD.md. Los puntos de restauracion, las
 * diferencias y la vuelta atras llegan en la fase 1.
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

function git(dir, args, { env = {}, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', `safe.directory=${dir}`, '-C', dir, ...args], {
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env }
    }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error((stderr || err.message || '').trim().split('\n').slice(-3).join(' ') || 'git fallo');
        e.code = err.code;
        return reject(e);
      }
      resolve(stdout);
    });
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

module.exports = { git, estado, iniciar, medir, carpetaValida, AUTOR, GITIGNORE };

'use strict';
/**
 * Permisos en disco de las rutas de un contrato.
 *
 * La jaula (jaula.js) abre a escritura exactamente las rutas del contrato de
 * un especialista, pero el kernel sigue comprobando los permisos del usuario
 * del servicio. Jefe Maestro trabaja como root (server_exec), y lo que crea
 * -un proyecto importado, sus carpetas- queda de root: el especialista recibe
 * EACCES justo en lo que su contrato le da. Caso real: /opt/at-clientes,
 * creado entero como root:root, con los especialistas sin poder crear nada.
 *
 * Al empezar el turno de un especialista, lo que dentro de sus rutas de
 * contrato sea de root y el servicio NO pueda escribir pasa a ser del usuario
 * del servicio, con el mismo helper root que usa Jefe Maestro. No se toca lo de
 * otros usuarios (www-data), ni rutas del sistema, ni lo de root que ya se
 * puede escribir por ACL o permisos: en soundhound esa carpeta la comparten dos
 * MADRE por ACL y cambiar su dueño no hacia falta.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const HELPER = '/usr/local/sbin/codex-v7-chief-shell';
// Nunca se cambia el dueño en estas carpetas ni dentro de ellas.
const SISTEMA = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/boot', '/dev', '/proc',
  '/sys', '/run', '/root', '/snap', '/var/lib', '/var/log', '/var/cache', '/var/spool', '/var/backups', '/var/mail'];
// Ni estas mismas (si en lo que cuelga de ellas: /opt/mi-proyecto sí).
const RAICES = ['/', '/opt', '/home', '/srv', '/var', '/var/www', '/tmp', '/mnt', '/media'];
const VIGENCIA_MS = 10 * 60 * 1000;   // una ruta revisada sin root no se vuelve a mirar en 10 min
const revisadas = new Map();

function prohibida(ruta) {
  const r = path.posix.normalize(ruta).replace(/\/+$/, '') || '/';
  if (!path.posix.isAbsolute(r) || RAICES.includes(r)) return true;
  return SISTEMA.some((s) => r === s || r.startsWith(s + '/'));
}

// Lo mira el propio servicio: -writable cuenta grupos y ACL.
const buscar = (ruta) => [ruta, '-xdev', '-uid', '0', '!', '-type', 'l', '!', '-writable', '-print', '-quit'];

// Como root: de lo que es de root, solo lo que ese usuario no puede escribir.
// Una carpeta a la que no puede entrar cuenta, con todo lo que tiene dentro.
function ordenReparar(ruta, uid, gid) {
  const prueba = 'for f; do [ -L "$f" ] || [ -w "$f" ] || printf "%s\\0" "$f"; done';
  return `set -o pipefail; find ${comillas(ruta)} -xdev -uid 0 -print0 | `
    + `xargs -0 -r setpriv --reuid=${uid} --regid=${gid} --init-groups sh -c '${prueba}' sh | `
    + `xargs -0 -r chown -h ${uid}:${gid}`;
}

const comillas = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Revisa y, si hace falta, repara. Devuelve una linea por ruta tocada o con
 * problema (para el registro del turno); [] si no habia nada que hacer.
 * `opciones` existe para las pruebas.
 */
function reparar(rutas, { uid = process.getuid && process.getuid(), gid = process.getgid && process.getgid(),
  helper = HELPER, ejecutar = execFileSync, ahora = Date.now(), plataforma = process.platform,
  realpath = fs.realpathSync, existe = fs.existsSync } = {}) {
  if (plataforma !== 'linux') return [];
  if (uid === 0 || uid == null) return [];                       // el servicio ya es root: nada que reparar
  const lineas = [];
  for (const original of rutas || []) {
    let ruta;
    try { ruta = realpath(original); } catch { continue; }        // aun no existe: la creara su dueño
    if (prohibida(original) || prohibida(ruta)) { lineas.push(`${original}: ruta del sistema, no se cambia su dueño`); continue; }
    const visto = revisadas.get(ruta);
    if (visto && ahora - visto < VIGENCIA_MS) continue;
    let deRoot = '';
    try {
      deRoot = String(ejecutar('find', buscar(ruta), { timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] })).trim();
    } catch (e) { deRoot = e.stdout ? String(e.stdout).trim() : ''; }
    if (!deRoot) { revisadas.set(ruta, ahora); continue; }
    if (!existe(helper)) {
      lineas.push(`${ruta}: hay archivos de root y no se pueden escribir; falta ${helper} para repararlo (pídeselo a Jefe Maestro)`);
      continue;
    }
    try {
      ejecutar('sudo', ['-n', helper, ordenReparar(ruta, uid, gid)], { timeout: 60000, stdio: 'ignore' });
      revisadas.set(ruta, ahora);
      lineas.push(`${ruta}: lo que era de root y no se podía escribir pasa al usuario del servicio (${uid}:${gid})`);
    } catch (e) {
      lineas.push(`${ruta}: no se pudo cambiar el dueño (${String(e.message).split('\n')[0]})`);
    }
  }
  return lineas;
}

module.exports = { reparar, prohibida, buscar, ordenReparar, _revisadas: revisadas };

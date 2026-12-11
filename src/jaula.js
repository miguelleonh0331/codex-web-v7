'use strict';
// La jaula: el contrato de un especialista, aplicado de verdad.
//
// No es una instruccion en el prompt. Es un espacio de montaje NUEVO para
// cada turno, por encima del que ya tiene el servicio: toda la raiz se
// vuelve a montar de solo lectura, y SOLO las rutas del contrato de ESE
// agente se devuelven a lectura-escritura. Si Asterisk no tiene en su
// contrato el fichero que usa IVR, su turno no puede escribirlo aunque lo
// intente: no es que se le prohiba, es que no existe un camino para
// hacerlo. "Permission denied" lo dice el kernel, no una norma de estilo.
//
// Verificado contra el servicio real (no en teoria) con un turno de
// prueba: escritura en el contrato -> entra; fuera del contrato, en la
// MISMA carpeta del proyecto -> "Read-only file system"; lectura fuera del
// contrato -> sigue funcionando (modelo A: lee todo, escribe lo tuyo).
//
// Por que unshare y no systemd (ProtectSystem=strict con ReadWritePaths):
// esa lista es ESTATICA, fija al arrancar el servicio. Con proyectos que
// se dan de alta en caliente, una lista blanca fija no sirve sin reiniciar
// el servicio -y sus turnos en marcha- en cada "+". unshare crea el
// espacio de montaje en el momento de CADA turno, con las rutas de ESE
// contrato, sin tocar nada de lo que ya esta corriendo.
//
// Requiere espacios de nombres de usuario sin privilegios, ya probados en
// este servidor (ver unshare --user --map-root-user). Si no estuvieran
// disponibles, encerrar() devuelve null y quien llama decide si sigue sin
// jaula (avisando) o se niega a lanzar el turno; nunca miente diciendo que
// protegio algo que no protegio.
//
// Por que hay un SEGUNDO espacio de nombres anidado al final: montar exige
// aparecer como root dentro del primero (--map-root-user). Pero el propio
// CLI de Claude se niega a correr con permisos saltados si ve uid 0 -con
// razon, en general-, y es justo lo que necesita este sistema para no
// pedir confirmacion interactiva en cada paso. Descubierto asi, contra el
// servicio real, con las dos cuentas ya conectadas: "--dangerously-skip-
// permissions cannot be used with root/sudo privileges".
//
// La salida, tambien probada contra el servicio real antes de confiarla:
// un SEGUNDO unshare --user, anidado dentro del primero, que mapea la
// identidad actual (0 en el namespace de fuera) de vuelta al uid y gid
// REALES del servicio. Los montajes ya estan hechos -eso no hace falta
// repetirlo- y las comprobaciones de permiso del kernel, al escribir en
// ellos, resuelven la cadena de mapeos hasta el uid de verdad: un fichero
// escrito desde aqui queda, en el disco real, como propiedad de
// codex-web-v7, no de root. Verificado leyendo el fichero y su dueño
// DESPUES de que el proceso terminara, no fiandose de lo que el mismo dijera.

const { execFileSync } = require('node:child_process');

let soportado = null;
/**
 * Se comprueba una vez por arranque del servicio, no en cada turno.
 * Prueba la cadena ENTERA (namespace externo + anidado), no solo el
 * primero: con solo el primero disponible() diria que si y el turno
 * fallaria igual en el segundo paso, en caliente.
 */
function disponible() {
  if (soportado !== null) return soportado;
  try {
    const uid = process.getuid();
    const gid = process.getgid();
    execFileSync('unshare', ['--user', '--map-root-user', '--mount', '--', 'bash', '-c',
      `unshare --user --map-user=${uid} --map-group=${gid} -- true`], { timeout: 5000 });
    soportado = true;
  } catch {
    soportado = false;
  }
  return soportado;
}

function escapado(r) { return `'${r.replace(/'/g, `'\\''`)}'`; }

/**
 * Envuelve un comando para que corra dentro de su jaula.
 *
 * @param {string[]} rutasEscritura Rutas absolutas que el turno puede
 *   escribir. Vacio = puede leer todo el sistema visible mas abajo, pero
 *   no escribir nada en ningun sitio (ni siquiera lo suyo: sin contrato,
 *   sin escritura, tal como dice el prompt).
 * @param {string} bin Binario real a ejecutar.
 * @param {string[]} args Argumentos para ese binario.
 * @param {{tmpDir?: string}} [opciones] tmpDir: una carpeta REAL, ya creada
 *   y propiedad del servicio, que se monta sobre /tmp dentro de la jaula.
 *
 *   Hace falta siempre, no es opcional de verdad: tanto el CLI de Claude
 *   como el de Codex crean su propio /tmp/claude-N o similar para
 *   bloqueos y ficheros de trabajo, y SIN esto fallan con "EROFS:
 *   read-only file system" antes de hacer nada util. Se descubrio asi,
 *   contra el servicio real, con las dos cuentas ya conectadas: el guion
 *   de pruebas usaba un binario de mentira que nunca tocaba /tmp.
 *
 *   Es un /tmp PROPIO del turno, no el compartido de todo el sistema: dos
 *   agentes no deben poder leer los ficheros temporales el uno del otro.
 * @returns {{bin: string, args: string[]}} listo para child_process.spawn.
 */
function encerrar(rutasEscritura, bin, args, { tmpDir, soloLectura = [] } = {}) {
  const rutas = (rutasEscritura || []).filter((r) => typeof r === 'string' && r.startsWith('/'));

  // El guion dentro de bash concatena los pasos; si alguno falla, el turno
  // se corta ahi (set -e) en vez de seguir creyendo que esta protegido
  // cuando ya no lo esta.
  const pasos = [
    'mount --make-rprivate /',
    'mount -o remount,bind,ro /'
  ];
  // Modo plan: las carpetas del proyecto se vuelven a montar de solo lectura
  // una a una. Remontar «/» no alcanza a una carpeta que viva en OTRO
  // montaje (un disco aparte en /srv, por ejemplo): esa seguiria escribible.
  // Se conservan sus opciones (nosuid, nodev...): sin ellas el kernel niega
  // el remontado dentro del espacio de nombres. Si falla, el turno no sale.
  for (const r of (soloLectura || []).filter((x) => typeof x === 'string' && x.startsWith('/'))) {
    const q = escapado(r);
    pasos.push(`if [ -e ${q} ]; then mount --bind ${q} ${q}; o=$(findmnt -n -o VFS-OPTIONS -T ${q} | tr ',' '\\n' | grep -vxE 'rw|ro' | paste -sd, -); mount -o "remount,bind,ro\${o:+,$o}" ${q}; fi`);
  }
  for (const r of rutas) {
    // Escapado para shell: una ruta con comillas o espacios no debe poder
    // inyectar un paso de mas en esta cadena.
    const q = escapado(r);
    pasos.push(`mount --bind ${q} ${q}`);
    pasos.push(`mount -o remount,bind,rw ${q}`);
  }
  if (tmpDir) {
    // /tmp es un DESTINO fijo, no "la propia ruta que ya es": se monta la
    // carpeta privada del turno EN /tmp, no en su propia ubicacion.
    const q = escapado(tmpDir);
    pasos.push(`mount --bind ${q} /tmp`);
    pasos.push(`mount -o remount,bind,rw /tmp`);
  }
  // Montajes ya hechos: toca devolver la identidad real antes de que el
  // CLI vea quien lo ejecuta. "$0" y "$@" llegan intactos al anidado y de
  // ahi al binario real: exec no pierde los argumentos en ningun salto.
  const uid = process.getuid();
  const gid = process.getgid();
  pasos.push(`exec unshare --user --map-user=${uid} --map-group=${gid} -- "$0" "$@"`);

  return {
    bin: 'unshare',
    args: ['--user', '--map-root-user', '--mount', '--', 'bash', '-euo', 'pipefail', '-c',
      pasos.join('\n'), bin, ...args]
  };
}

module.exports = { disponible, encerrar };

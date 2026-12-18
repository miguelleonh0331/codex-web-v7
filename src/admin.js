'use strict';
/* Clave de administrador.
 *
 * El token de la API deja entrar a la aplicacion; esta clave es otra capa para
 * lo que solo debe hacer el administrador: administrar las cuentas (baul,
 * asignarlas, equipo de instalaciones) y usar el modo Sistema (agente con
 * acceso total y su consola).
 *
 * - La clave NO esta en el codigo ni en la configuracion: solo un hash
 *   (scrypt con sal) en <dataDir>/secretos/admin.json, que se escribe con
 *   `node src/admin-clave.js` en cada instalacion. Sin ese archivo la
 *   proteccion esta apagada y todo funciona como antes.
 * - Al acertarla se abre una sesion de administrador: una cookie HttpOnly con
 *   un valor al azar que solo vive en la memoria del servidor. Hay DOS
 *   alcances, cada uno con su propia sesion: «cuentas» (cookie `v4admin`, 1 h
 *   sin uso) y «sistema» (cookie `v4sistema`, 30 min sin uso; la pagina Sistema
 *   la descarta y vuelve a pedir la clave cada vez que se abre). Haber entrado
 *   en uno no abre el otro. Caducan tambien al reiniciar el servidor.
 * - Los intentos fallidos se frenan: tras cinco seguidos, espera creciente.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ALCANCES = { cuentas: { cookie: 'v4admin', inactividadMs: 60 * 60 * 1000 }, sistema: { cookie: 'v4sistema', inactividadMs: 30 * 60 * 1000 } };
const COOKIE = ALCANCES.cuentas.cookie;
const alcanceDe = (a) => (ALCANCES[a] ? a : 'cuentas');
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function crear(cfg, opts = {}) {
  const archivo = path.join(cfg.dataDir, 'secretos', 'admin.json');
  const ahora = opts.ahora || Date.now;
  const plazo = (alcance) => (opts.inactividadMs || ALCANCES[alcance].inactividadMs);
  const sesiones = { cuentas: new Map(), sistema: new Map() };   // alcance -> token -> ultimo uso
  const limpiarTodo = () => { sesiones.cuentas.clear(); sesiones.sistema.clear(); };
  let fallos = 0, bloqueadoHasta = 0;

  function leer() {
    try {
      const d = JSON.parse(fs.readFileSync(archivo, 'utf8'));
      if (d && d.sal && d.hash) return d;
    } catch { /* sin archivo o ilegible: sin clave */ }
    return null;
  }
  const configurada = () => !!leer();

  function derivar(clave, sal) {
    return crypto.scryptSync(String(clave), sal, 32, SCRYPT);
  }

  function fijarClave(clave) {
    clave = String(clave || '');
    if (clave.length < 8) throw Object.assign(new Error('la clave de administrador debe tener al menos 8 caracteres'), { http: 400 });
    const sal = crypto.randomBytes(16);
    const datos = { v: 1, algoritmo: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, sal: sal.toString('base64'), hash: derivar(clave, sal).toString('base64'), creada: new Date(ahora()).toISOString() };
    fs.mkdirSync(path.dirname(archivo), { recursive: true });
    fs.writeFileSync(archivo, JSON.stringify(datos, null, 2), { mode: 0o600 });
    limpiarTodo();   // cambiar la clave cierra todas las sesiones abiertas
  }

  function quitarClave() {
    try { fs.unlinkSync(archivo); } catch { /* ya no estaba */ }
    limpiarTodo();
  }

  function comprobar(clave) {
    const d = leer();
    if (!d) return false;
    const esperado = Buffer.from(d.hash, 'base64');
    const dado = derivar(clave, Buffer.from(d.sal, 'base64'));
    return esperado.length === dado.length && crypto.timingSafeEqual(esperado, dado);
  }

  /** Intenta entrar. Devuelve { ok, token } o { ok:false, espera, motivo }. */
  function entrar(clave, alcance) {
    alcance = alcanceDe(alcance);
    if (!configurada()) return { ok: false, motivo: 'no hay clave de administrador configurada' };
    const t = ahora();
    if (t < bloqueadoHasta) return { ok: false, motivo: 'demasiados intentos', espera: Math.ceil((bloqueadoHasta - t) / 1000) };
    if (!comprobar(clave)) {
      fallos += 1;
      if (fallos >= 5) bloqueadoHasta = t + Math.min(15 * 60_000, 30_000 * 2 ** (fallos - 5));
      return { ok: false, motivo: 'clave incorrecta', restantes: Math.max(0, 5 - fallos), espera: bloqueadoHasta > t ? Math.ceil((bloqueadoHasta - t) / 1000) : 0 };
    }
    fallos = 0; bloqueadoHasta = 0;
    const token = crypto.randomBytes(32).toString('hex');
    sesiones[alcance].set(token, t);
    return { ok: true, token, alcance };
  }

  const tokenDe = (req, alcance) => {
    const nombre = ALCANCES[alcance].cookie;
    const c = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(`${nombre}=`));
    return c ? c.slice(nombre.length + 1) : null;
  };

  /** ¿La peticion trae una sesion de administrador viva? Renueva su plazo. */
  function sesionValida(req, alcance) {
    alcance = alcanceDe(alcance);
    const tk = tokenDe(req, alcance);
    const mapa = sesiones[alcance];
    if (!tk || !mapa.has(tk)) return false;
    const t = ahora();
    if (t - mapa.get(tk) > plazo(alcance)) { mapa.delete(tk); return false; }
    mapa.set(tk, t);
    return true;
  }

  /** ¿Puede esta peticion hacer cosas de administrador? Sin clave configurada, si. */
  const permitido = (req, alcance) => !configurada() || sesionValida(req, alcance);

  function salir(req, alcance) { alcance = alcanceDe(alcance); const tk = tokenDe(req, alcance); if (tk) sesiones[alcance].delete(tk); }

  const cookie = (token, https, alcance) => { alcance = alcanceDe(alcance); return `${ALCANCES[alcance].cookie}=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(plazo(alcance) / 1000)}${https ? '; Secure' : ''}`; };
  const cookieBorrada = (https, alcance) => `${ALCANCES[alcanceDe(alcance)].cookie}=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${https ? '; Secure' : ''}`;

  return { configurada, fijarClave, quitarClave, entrar, salir, sesionValida, permitido, cookie, cookieBorrada, archivo };
}

module.exports = { crear, COOKIE, ALCANCES };

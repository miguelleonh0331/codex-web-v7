'use strict';
/**
 * Bano/pool de sesiones de proveedor, independiente de los proyectos.
 *
 * Una cuenta vive en su PROPIA carpeta real (nunca dentro de un proyecto).
 * Conectarla reusa exactamente el mismo flujo OAuth que ya existia para
 * conectar un proyecto (auth.js para Claude, auth-codex.js para Codex):
 * solo cambia a que carpeta apunta sessionDir/sessionDirCodex.
 *
 * Asignar una cuenta a un proyecto NO mueve la carpeta ni usa symlinks
 * (el session_dir de un proyecto ya es compartido por ambos proveedores a
 * la vez, asi que no se puede sustituir entero por una sola cuenta). En
 * cambio copia el archivo de credencial de ESE proveedor, el mismo que
 * escribiria un login manual dentro del proyecto. Liberar hace el camino
 * inverso primero, para no perder un token renovado mientras estaba en uso.
 */
const fs = require('node:fs');
const path = require('node:path');

const auth = require('./auth');
const authCodex = require('./auth-codex');
const claves = require('./claves');

/** Mismo archivo que usan auth.js (Claude) y auth-codex.js (Codex) para leer/guardar la sesion. */
function archivoCredencial(proveedor, dir) {
  return proveedor === 'codex' ? path.join(dir, 'auth.json') : path.join(dir, '.credentials.json');
}

function cfgDeCuenta(cfg, cuenta) {
  return { ...cfg, sessionDir: cuenta.session_dir, sessionDirCodex: cuenta.session_dir };
}

function copiarCredencial(proveedor, origenDir, destinoDir) {
  const origen = archivoCredencial(proveedor, origenDir);
  if (!fs.existsSync(origen)) return { ok: false, motivo: `no hay credencial en ${origen}` };
  fs.mkdirSync(destinoDir, { recursive: true });
  const destino = archivoCredencial(proveedor, destinoDir);
  const tmp = destino + '.nuevo';
  fs.copyFileSync(origen, tmp);
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, destino);
  return { ok: true };
}

/** Datos minimos (email, plan) segun el estado que ya saben dar auth.js/auth-codex.js. */
async function datosDeCuenta(cfg, cuenta) {
  const cfgC = cfgDeCuenta(cfg, cuenta);
  const est = cuenta.proveedor === 'codex' ? await authCodex.estado(cfgC) : await auth.estado(cfgC);
  return {
    conectado: !!est.conectado,
    cuenta_email: est.cuenta || null,
    plan: est.plan || null
  };
}

/**
 * Asigna una cuenta libre a un proyecto del MISMO proveedor. Si el proyecto
 * ya tenia otra cuenta del pool asignada para ese proveedor, la libera
 * primero (con sync-back) para que no quede huerfana.
 */
function asignar(store, cuenta, proyecto) {
  if (cuenta.estado === 'conectando') throw new Error('esta cuenta todavia no termino de conectarse.');
  if (cuenta.estado === 'asignada' && cuenta.project_id === proyecto.id) {
    return { ok: true, sinCambios: true };
  }
  if (cuenta.estado === 'asignada') throw new Error('esta cuenta ya esta asignada a otro proyecto; liberala primero.');
  if (cuenta.remota) throw new Error(`esta cuenta está en uso en «${cuenta.remota}»: libérala allí primero (baúl sincronizado).`);

  // Si el proyecto ya tenia una cuenta del pool para este proveedor, se libera
  // sola (sync-back incluido) antes de instalar la nueva.
  const anterior = store.listarCuentas().find(
    (c) => c.project_id === proyecto.id && c.proveedor === cuenta.proveedor && c.estado === 'asignada'
  );
  if (anterior) liberar(store, anterior);

  // Por API key: la clave no se copia al proyecto, se lee de la cuenta al lanzar.
  if (claves.esClave(cuenta)) {
    if (!claves.tiene(cuenta)) throw new Error(`«${cuenta.etiqueta}» no tiene su clave guardada.`);
    // La sesion que habia vuelve entera al baul: si quedara aqui otra copia, las
    // dos se renovarian por su lado y una dejaria de valer.
    if (anterior && !claves.esClave(anterior)) fs.rmSync(archivoCredencial(cuenta.proveedor, proyecto.session_dir), { force: true });
    store.updateCuenta(cuenta.id, { estado: 'asignada', project_id: proyecto.id });
    store.event('cuenta.asignada', null, { cuenta_id: cuenta.id, etiqueta: cuenta.etiqueta, project_id: proyecto.id });
    return { ok: true, cuentaAnteriorId: anterior ? anterior.id : null };
  }

  const r = copiarCredencial(cuenta.proveedor, cuenta.session_dir, proyecto.session_dir);
  if (!r.ok) throw new Error(`no se pudo instalar la credencial de "${cuenta.etiqueta}": ${r.motivo}`);

  store.updateCuenta(cuenta.id, { estado: 'asignada', project_id: proyecto.id });
  store.event('cuenta.asignada', null, { cuenta_id: cuenta.id, etiqueta: cuenta.etiqueta, project_id: proyecto.id });
  return { ok: true, cuentaAnteriorId: anterior ? anterior.id : null };
}

/** Guarda de vuelta la credencial actual del proyecto en la carpeta propia de la cuenta, y la libera. */
function liberar(store, cuenta) {
  if (cuenta.estado !== 'asignada' || !cuenta.project_id) {
    store.updateCuenta(cuenta.id, { estado: 'libre', project_id: null });
    return { ok: true };
  }
  const proyecto = store.getProject(cuenta.project_id);
  if (proyecto && !claves.esClave(cuenta)) {
    // Mejor esfuerzo: si el proyecto ya no existe o no hay credencial que
    // recuperar, igual se libera la cuenta en vez de dejarla atascada.
    copiarCredencial(cuenta.proveedor, proyecto.session_dir, cuenta.session_dir);
  }
  store.updateCuenta(cuenta.id, { estado: 'libre', project_id: null });
  store.event('cuenta.liberada', null, { cuenta_id: cuenta.id, etiqueta: cuenta.etiqueta, project_id_anterior: cuenta.project_id });
  return { ok: true };
}

/**
 * Una sesion conectada desde la ventana de un proyecto ("Proveedor de
 * modelo") tambien es una cuenta del baul: se registra asignada a ese
 * proyecto y con copia de su credencial en una carpeta propia, para poder
 * liberarla, reasignarla, exportarla y ver su consumo como las demas.
 *
 *  - Si el proyecto ya tiene una cuenta del baul de ese proveedor con el
 *    mismo correo, solo se refresca su copia y sus datos.
 *  - Si tiene otra con OTRO correo (se conecto una cuenta distinta en el
 *    proyecto), esa se libera SIN copiar de vuelta: su carpeta conserva su
 *    propia credencial, y la del proyecto ya es de la cuenta nueva.
 *  - Si existe en el baul una cuenta libre con ese correo, se enlaza a ella.
 *    Si esta asignada a otro proyecto, no se toca (no se duplica).
 *  - Si no, se crea.
 *
 * `datos` = { conectado, cuenta (email), plan } del estado del proyecto.
 */
function registrarDelProyecto(store, cfg, proyecto, proveedor, datos, { nuevoId }) {
  if (!datos || !datos.conectado) return { registrada: false, motivo: 'sin sesion conectada' };
  if (!fs.existsSync(archivoCredencial(proveedor, proyecto.session_dir))) return { registrada: false, motivo: 'sin archivo de credencial' };
  const email = datos.cuenta ? String(datos.cuenta).trim() : null;
  const mismo = (c) => !!email && !!c.cuenta_email && c.cuenta_email.toLowerCase() === email.toLowerCase();
  const todas = store.listarCuentas().filter((c) => c.proveedor === proveedor);
  const extra = { cuenta_email: email, plan: datos.plan || null };

  const asignada = todas.find((c) => c.project_id === proyecto.id && c.estado === 'asignada');
  if (claves.esClave(asignada)) return { registrada: false, motivo: 'el proyecto usa una cuenta por API key' };
  if (asignada) {
    if (mismo(asignada) || !asignada.cuenta_email) {
      copiarCredencial(proveedor, proyecto.session_dir, asignada.session_dir);
      store.updateCuenta(asignada.id, extra);
      return { registrada: true, cuenta: store.getCuenta(asignada.id), accion: 'refrescada' };
    }
    store.updateCuenta(asignada.id, { estado: 'libre', project_id: null });
    store.event('cuenta.liberada', null, { cuenta_id: asignada.id, etiqueta: asignada.etiqueta, project_id_anterior: proyecto.id, motivo: 'otra cuenta conectada en el proyecto' });
  }

  const gemela = todas.find((c) => c.id !== (asignada && asignada.id) && mismo(c));
  if (gemela) {
    if (gemela.estado === 'asignada' && gemela.project_id !== proyecto.id) {
      return { registrada: false, motivo: `la cuenta ${email} ya esta en el baul asignada a otro proyecto`, cuenta: gemela };
    }
    copiarCredencial(proveedor, proyecto.session_dir, gemela.session_dir);
    store.updateCuenta(gemela.id, { ...extra, estado: 'asignada', project_id: proyecto.id });
    store.event('cuenta.asignada', null, { cuenta_id: gemela.id, etiqueta: gemela.etiqueta, project_id: proyecto.id, desde: 'ventana del proyecto' });
    return { registrada: true, cuenta: store.getCuenta(gemela.id), accion: 'enlazada' };
  }

  const id = nuevoId();
  const sessionDir = path.join(cfg.dataDir, 'cuentas', id, 'session');
  fs.mkdirSync(sessionDir, { recursive: true });
  const etiqueta = email || `${proveedor === 'codex' ? 'codex' : 'claude'} de ${proyecto.name}`;
  store.crearCuenta({ id, proveedor, etiqueta, sessionDir });
  const r = copiarCredencial(proveedor, proyecto.session_dir, sessionDir);
  if (!r.ok) {
    store.borrarCuenta(id);
    return { registrada: false, motivo: r.motivo };
  }
  store.updateCuenta(id, { ...extra, estado: 'asignada', project_id: proyecto.id });
  store.event('cuenta.registrada', null, { cuenta_id: id, etiqueta, project_id: proyecto.id, desde: 'ventana del proyecto' });
  return { registrada: true, cuenta: store.getCuenta(id), accion: 'creada' };
}

/** Estado de la sesion de un proveedor en la carpeta de un proyecto. */
async function estadoDelProyecto(cfgP, proveedor) {
  const est = proveedor === 'codex' ? await authCodex.estado(cfgP) : await auth.estado(cfgP);
  return { conectado: !!est.conectado, cuenta: est.cuenta || null, plan: est.plan || null };
}

// ------------------------------------------------------------ reconectar
//
// Volver a iniciar sesion en una cuenta que ya existe. Se hace en una carpeta
// limpia y solo al terminar bien se copia encima de la vieja: si se cancela no
// se pierde nada, y el CLI no ve (ni puede revocar) la credencial anterior, que
// otra instalacion puede estar usando ya renovada.

const dirReconexion = (cuenta) => `${cuenta.session_dir}-nueva`;

/** La cuenta tal como la debe ver el login: con su carpeta, o la limpia si es una reconexion. */
function paraLogin(cuenta, { empezar = false } = {}) {
  if (cuenta.estado === 'conectando') return cuenta;
  const dir = dirReconexion(cuenta);
  if (empezar) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(dir, { recursive: true });
  return { ...cuenta, session_dir: dir };
}

/** Motivo por el que no se puede reconectar aqui, o null. */
function noReconectable(store, cuenta) {
  if (claves.esClave(cuenta)) return 'esta cuenta es por API key: no tiene inicio de sesión, cámbiale la clave';
  return cuenta.remota && store.listarEquipo().some((x) => x.estado === 'activo')
    ? `esta cuenta está en uso en «${cuenta.remota}»: reconéctala allí` : null;
}

/** El login termino bien: la cuenta nueva queda libre; la reconectada conserva su sitio. */
function completarLogin(store, cuenta, { cuenta_email: email = null, plan = null } = {}) {
  if (cuenta.estado === 'conectando') {
    store.updateCuenta(cuenta.id, { estado: 'libre', cuenta_email: email, plan });
    store.event('cuenta.conectada', null, { cuenta_id: cuenta.id, etiqueta: cuenta.etiqueta, email });
    return { ok: true };
  }
  const nueva = dirReconexion(cuenta);
  const limpiar = () => { try { fs.rmSync(nueva, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* se limpia al empezar otra */ } };
  if (email && cuenta.cuenta_email && email.toLowerCase() !== cuenta.cuenta_email.toLowerCase()) {
    limpiar();
    return { ok: false, error: `entraste con ${email}, pero esta cuenta es ${cuenta.cuenta_email}. No se cambió nada: vuelve a intentarlo con la cuenta correcta` };
  }
  const r = copiarCredencial(cuenta.proveedor, nueva, cuenta.session_dir);
  if (!r.ok) return { ok: false, error: r.motivo };
  const proyecto = cuenta.estado === 'asignada' && cuenta.project_id ? store.getProject(cuenta.project_id) : null;
  if (proyecto) copiarCredencial(cuenta.proveedor, nueva, proyecto.session_dir);
  limpiar();
  store.updateCuenta(cuenta.id, { cuenta_email: email || cuenta.cuenta_email, plan: plan || cuenta.plan, remota: null });
  store.event('cuenta.reconectada', null, { cuenta_id: cuenta.id, etiqueta: cuenta.etiqueta, project_id: proyecto ? proyecto.id : null });
  return { ok: true };
}

/** Lo que se puede saber de una sesion sin gastarla: null si parece al dia. */
function avisoSesion(store, cuenta, ahora = Date.now()) {
  if (claves.esClave(cuenta)) return claves.tiene(cuenta) ? null : 'falta la clave';
  if (cuenta.estado === 'conectando') return null;
  const proyecto = cuenta.estado === 'asignada' && cuenta.project_id ? store.getProject(cuenta.project_id) : null;
  let d;
  try { d = JSON.parse(fs.readFileSync(archivoCredencial(cuenta.proveedor, proyecto ? proyecto.session_dir : cuenta.session_dir), 'utf8')); } catch { return 'sin sesión'; }
  if (cuenta.proveedor === 'claude') return d.claudeAiOauth && !d.claudeAiOauth.refreshToken ? 'sesión caducada' : null;
  try {
    const { exp } = JSON.parse(Buffer.from(d.tokens.access_token.split('.')[1], 'base64url').toString('utf8'));
    return exp * 1000 < ahora ? 'sin renovar: puede haber caducado' : null;
  } catch { return null; }
}

const SESION_CADUCADA = /sesion de claude caducada|refresh token (was already used|has expired|was revoked)|token could not be refreshed|log out and sign in again|not logged in|please run \/login|oauth (session|token)[^.]*(expired|revoked|invalid)/i;

/** El CLI lo dice en ingles y sin decir de que cuenta. Devuelve null si el error es otro. */
function explicarSesion(error, etiqueta) {
  if (!SESION_CADUCADA.test(String(error || ''))) return null;
  // La primera linea es la que reconocen app.js y sistema.js para poner el boton.
  return `Hay que volver a iniciar sesión en la cuenta${etiqueta ? ` «${etiqueta}»` : ' de este chat'}.\n`
    + 'Qué pasó: su sesión caducó, o la renovó otra instalación que usa la misma cuenta.\n'
    + 'Qué hacer: en Orquestador → Cuentas pulsa «↻ Reconectar», entra con esa misma cuenta y vuelve a enviar el mensaje.\n'
    + `Detalle técnico: ${error}`;
}

module.exports = { paraLogin, noReconectable, completarLogin, avisoSesion, explicarSesion, cfgDeCuenta, datosDeCuenta, asignar, liberar, archivoCredencial, registrarDelProyecto, estadoDelProyecto };

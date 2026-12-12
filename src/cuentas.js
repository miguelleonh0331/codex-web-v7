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
  if (proyecto) {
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

module.exports = { cfgDeCuenta, datosDeCuenta, asignar, liberar, archivoCredencial, registrarDelProyecto, estadoDelProyecto };

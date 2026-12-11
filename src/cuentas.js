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

/** Escribe una credencial recibida (importar un backup): tmp + chmod 0600 + rename, como copiarCredencial. */
function escribirCredencial(nombre, destinoDir, contenido) {
  fs.mkdirSync(destinoDir, { recursive: true });
  const destino = path.join(destinoDir, path.basename(nombre));
  const tmp = destino + '.nuevo';
  fs.writeFileSync(tmp, contenido, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, destino);
}

/**
 * Carpeta con la credencial MAS RECIENTE de la cuenta: si esta asignada, la
 * del proyecto (alli se renueva el token mientras trabaja; mismo criterio
 * que liberar); si no, la carpeta propia de la cuenta.
 */
function dirCredencialVigente(store, cuenta) {
  if (cuenta.estado === 'asignada' && cuenta.project_id) {
    const proyecto = store.getProject(cuenta.project_id);
    if (proyecto && fs.existsSync(archivoCredencial(cuenta.proveedor, proyecto.session_dir))) {
      return { dir: proyecto.session_dir, origen: 'proyecto' };
    }
  }
  return { dir: cuenta.session_dir, origen: 'baul' };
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

module.exports = { cfgDeCuenta, datosDeCuenta, asignar, liberar, archivoCredencial, escribirCredencial, dirCredencialVigente };

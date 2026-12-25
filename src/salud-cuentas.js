'use strict';
/**
 * Que se sabe de la sesion de cada cuenta del baul: funciona, caducada o sin
 * comprobar. Sin gastar cuota y SIN RENOVAR nunca nada.
 *
 * Por que importa no renovar: el permiso de renovacion es de un solo uso. Si
 * dos instalaciones tienen copia de la misma sesion y las dos la renuevan, una
 * se queda fuera. Solo la renueva el CLI al trabajar, en la instalacion que
 * tiene la cuenta en uso (src/equipo.js).
 *
 * Lo que se sabe se guarda con la huella de la credencial (`cuentas.prueba`):
 * si la credencial cambia, lo de la anterior ya no vale. Aqui no se guarda ni
 * se devuelve ninguna credencial.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const huella = (txt) => crypto.createHash('sha256').update(String(txt)).digest('hex');

/** Mismo archivo que usan auth.js (Claude) y auth-codex.js (Codex) para leer/guardar la sesion. */
function archivoCredencial(proveedor, dir) {
  return proveedor === 'codex' ? path.join(dir, 'auth.json') : path.join(dir, '.credentials.json');
}

/**
 * La credencial al dia de una cuenta. Si esta asignada, la buena es la del
 * proyecto (alli se renueva al trabajar); si no, la de su propia carpeta.
 */
function vigente(store, cuenta) {
  const proyecto = cuenta.estado === 'asignada' && cuenta.project_id ? store.getProject(cuenta.project_id) : null;
  for (const dir of [proyecto && proyecto.session_dir, cuenta.session_dir]) {
    if (!dir) continue;
    try {
      const txt = fs.readFileSync(archivoCredencial(cuenta.proveedor, dir), 'utf8');
      JSON.parse(txt);
      return { dir, txt };
    } catch { /* siguiente */ }
  }
  return null;
}

/** Hasta cuando vale su permiso temporal, y si ya no tiene forma de renovarse. */
function leer(proveedor, txt, ahora = Date.now()) {
  let vence = null;
  let renovable = true;
  try {
    const d = JSON.parse(txt);
    if (proveedor === 'codex') {
      if (d.tokens) {
        renovable = !!d.tokens.refresh_token;
        vence = JSON.parse(Buffer.from(d.tokens.access_token.split('.')[1], 'base64url').toString('utf8')).exp * 1000;
      }
    } else if (d.claudeAiOauth) {
      renovable = !!d.claudeAiOauth.refreshToken;
      vence = Number(d.claudeAiOauth.expiresAt);
    }
  } catch { /* formato desconocido: no se sabe */ }
  if (!Number.isFinite(vence)) vence = null;
  return { vence, muerta: !renovable && (vence || 0) < ahora };
}

/** ¿`a` se renovo despues que `b`? null si no se puede saber. */
function masNueva(proveedor, a, b) {
  const x = leer(proveedor, a).vence;
  const y = leer(proveedor, b).vence;
  return x === null || y === null || x === y ? null : x > y;
}

const leerPrueba = (cuenta) => { try { return JSON.parse(cuenta.prueba) || null; } catch { return null; } };

/** { estado: 'funciona' | 'caducada' | 'sin_comprobar', texto, at }, o null si no aplica. */
function deCuenta(store, cuenta, ahora = Date.now()) {
  if (cuenta.estado === 'conectando' || cuenta.tipo === 'clave') return null;
  const v = vigente(store, cuenta);
  const proyecto = cuenta.estado === 'asignada' && cuenta.project_id ? store.getProject(cuenta.project_id) : null;
  if (!v || (proyecto && v.dir !== proyecto.session_dir)) return { estado: 'caducada', texto: 'sin sesión', at: null };
  const { vence, muerta } = leer(cuenta.proveedor, v.txt, ahora);
  // «De aquí»: la misma cuenta puede seguir funcionando en otra instalación.
  if (muerta) return { estado: 'caducada', texto: 'la copia de aquí caducó', at: null };
  const p = leerPrueba(cuenta);
  const suya = p && p.huella === huella(v.txt) ? p : null;
  if (suya && suya.estado === 'caducada') return { estado: 'caducada', texto: 'la copia de aquí caducó', at: suya.at };
  if (vence !== null && vence < ahora) return { estado: 'sin_comprobar', texto: 'su permiso temporal venció: se renueva, y se sabe si vale, al usarla', at: null };
  if (suya) return { estado: 'funciona', texto: 'funciona', at: suya.at };
  return { estado: 'sin_comprobar', texto: 'todavía no se ha probado', at: null };
}

/** Anota lo que se vio de la credencial que la cuenta tiene ahora. */
function apuntar(store, cuentaId, estado) {
  const cuenta = store.getCuenta(cuentaId);
  if (!cuenta || cuenta.tipo === 'clave') return;
  const v = vigente(store, cuenta);
  if (!v) return;
  const antes = leerPrueba(cuenta);
  const nueva = { huella: huella(v.txt), estado, at: new Date().toISOString() };
  store.marcarSyncCuenta(cuenta.id, { prueba: JSON.stringify(nueva) });
  if (antes && antes.estado === estado && antes.huella === nueva.huella) return;
  store.event('cuenta.prueba', null, { cuenta_id: cuenta.id, etiqueta: cuenta.etiqueta, estado });
  // Caducada aqui: si otra instalacion del equipo tiene la buena, que llegue ya.
  if (estado === 'caducada') store.cuentaCambiada();
}

module.exports = { huella, archivoCredencial, vigente, leer, masNueva, leerPrueba, deCuenta, apuntar };

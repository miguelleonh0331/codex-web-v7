'use strict';
const { execFileSync } = require('node:child_process');

// Da acceso REAL de sistema a una ruta ya declarada en un proyecto.
//
// Declarar una ruta (el boton "+") y poder escribirla de verdad son dos
// pasos a proposito: declarar es gratis y reversible dentro de la base.
// Conceder toca permisos de sistema, y por eso pasa SIEMPRE por el
// ayudante de root (ver /usr/local/sbin/codex-v7-conceder-acceso), que
// lleva su propia lista negra y no confia en nada de lo que diga este
// archivo: si un agente llamara a sudo el solo, se topa con la misma pared.
const AYUDANTE = '/usr/local/sbin/codex-v7-conceder-acceso';

function conceder(ruta) {
  try {
    const salida = execFileSync('sudo', ['-n', AYUDANTE, ruta], { encoding: 'utf8', timeout: 15000 });
    return { ok: true, mensaje: salida.trim() };
  } catch (e) {
    // El ayudante escribe el motivo del rechazo en stderr: es lo que de
    // verdad explica por que, no un "Permission denied" generico.
    const detalle = (e.stderr || e.stdout || e.message || '').toString().trim();
    return { ok: false, error: detalle || 'el ayudante de permisos rechazo la peticion' };
  }
}

const AYUDANTE_SERVICIO = '/usr/local/sbin/codex-v7-reiniciar-servicio';

function reiniciarServicio(servicio) {
  try {
    const salida = execFileSync('sudo', ['-n', AYUDANTE_SERVICIO, servicio], { encoding: 'utf8', timeout: 30000 });
    return { ok: true, mensaje: salida.trim() };
  } catch (e) {
    const detalle = (e.stderr || e.stdout || e.message || '').toString().trim();
    return { ok: false, error: detalle || 'el ayudante de servicios rechazo la peticion' };
  }
}

module.exports = { conceder, reiniciarServicio, AYUDANTE, AYUDANTE_SERVICIO };

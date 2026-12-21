'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const pc = require('../src/permisos-contrato');

const base = (over = {}) => ({
  plataforma: 'linux', uid: 997, gid: 987, helper: '/h', ahora: 1000,
  realpath: (r) => r, existe: () => true, ...over
});

test('prohibida: rutas del sistema y raíces, nunca; carpetas de proyecto, sí', () => {
  for (const r of ['/', '/opt', '/opt/', '/etc', '/etc/apache2', '/usr/local/bin', '/var/lib/x', '/root/a', '/home', '/var/www', 'relativa/x'])
    assert.equal(pc.prohibida(r), true, r);
  for (const r of ['/opt/at-clientes/frontend', '/srv/web', '/home/miguel/p', '/var/www/sitio', '/opt/projects/x/public'])
    assert.equal(pc.prohibida(r), false, r);
});

test('reparar: lo que es de root dentro del contrato pasa al usuario del servicio, solo con el helper', () => {
  pc._revisadas.clear();
  const llamadas = [];
  const ejecutar = (bin, args) => {
    llamadas.push([bin, ...args]);
    if (bin === 'find') return args[0] === '/opt/at-clientes/seo' ? '/opt/at-clientes/seo/x.md\n' : '';
    return '';
  };
  const l = pc.reparar(['/opt/at-clientes/seo', '/opt/at-clientes/frontend', '/etc/nginx', '/no/existe'],
    base({ ejecutar, realpath: (r) => { if (r === '/no/existe') throw new Error('ENOENT'); return r; } }));
  assert.equal(l.length, 2);
  assert.match(l[0], /\/opt\/at-clientes\/seo: lo que era de root y no se podía escribir pasa al usuario del servicio \(997:987\)/);
  assert.match(l[1], /\/etc\/nginx: ruta del sistema/);
  const sudo = llamadas.filter((c) => c[0] === 'sudo');
  assert.equal(sudo.length, 1);
  assert.deepEqual(sudo[0].slice(0, 3), ['sudo', '-n', '/h']);
  assert.equal(sudo[0][3], pc.ordenReparar('/opt/at-clientes/seo', 997, 987));
  assert.match(sudo[0][3], /find '\/opt\/at-clientes\/seo' -xdev -uid 0 -print0 .*setpriv --reuid=997 --regid=987 .*\[ -w "\$f" \].*chown -h 997:987$/);
  // Solo cuenta lo que el servicio no puede escribir (con ACL ya puede).
  const f = llamadas.find((c) => c[0] === 'find');
  assert.match(f.join(' '), /-uid 0 ! -type l ! -writable -print -quit$/);
  // Revisadas: en los 10 minutos siguientes no se vuelven a mirar.
  llamadas.length = 0;
  assert.deepEqual(pc.reparar(['/opt/at-clientes/seo', '/opt/at-clientes/frontend'], base({ ejecutar, ahora: 2000 })), []);
  assert.equal(llamadas.length, 0);
});

test('Chat de sistema sin la regla sudo de --system-chat: dice qué falta en vez del error crudo', async () => {
  const { LanzadorSystemd } = require('../src/sistema');
  const l = new LanzadorSystemd();
  l._exec = async () => ({ ok: false, codigo: 1, stderr: 'sudo: a password is required\n', stdout: '' });
  await assert.rejects(l.lanzar({ unidad: 'u', bin: '/b', args: [], env: {}, cwd: '/', salida: '/o', errores: '/e' }),
    /no está activado en este servidor.*--system-chat/);
  l._exec = async () => ({ ok: false, codigo: 1, stderr: 'Unit u.service already exists.', stdout: '' });
  await assert.rejects(l.lanzar({ unidad: 'u', bin: '/b', args: [], env: {}, cwd: '/', salida: '/o', errores: '/e' }),
    /systemd-run fallo \(1\): Unit u.service already exists/);
});

test('reparar: sin helper avisa; como root o fuera de Linux no hace nada', () => {
  pc._revisadas.clear();
  const ejecutar = (bin) => (bin === 'find' ? '/opt/p/a\n' : '');
  const l = pc.reparar(['/opt/p'], base({ ejecutar, existe: () => false }));
  assert.match(l[0], /falta \/h/);
  assert.deepEqual(pc.reparar(['/opt/p'], base({ ejecutar, uid: 0 })), []);
  assert.deepEqual(pc.reparar(['/opt/p'], base({ ejecutar, plataforma: 'win32' })), []);
});

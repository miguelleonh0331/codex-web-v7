'use strict';
/**
 * Backup/migracion de una sesion del baul: cifrado con frase (AES-256-GCM +
 * scrypt), validaciones del archivo y, por HTTP, exportar una cuenta
 * asignada (credencial del proyecto, no la copia del baul) e importarla como
 * cuenta nueva.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const backup = require('../src/cuentas-backup');

const FRASE = 'caballo bateria grapa correcta';
const CRED_CLAUDE = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-SECRETO', refreshToken: 'sk-ant-ort-SECRETO', expiresAt: Date.now() + 3600e3 } });
const CRED_CODEX = JSON.stringify({ tokens: { id_token: 'a.b.c', access_token: 'SECRETO-CODEX', refresh_token: 'r' }, last_refresh: '2026-12-01' });

function exportarClaude(meta = { etiqueta: 'max-01', cuenta_email: 'a@b.c', plan: 'max' }) {
  return backup.exportar({ proveedor: 'claude', archivos: { '.credentials.json': CRED_CLAUDE }, meta }, FRASE);
}

test('Ida y vuelta: exportar y luego importar devuelve la misma credencial y los metadatos', async () => {
  const salida = await exportarClaude();
  assert.equal(salida.formato, 'codex-web-baul-sesion');
  assert.equal(salida.version, 1);
  assert.equal(salida.proveedor, 'claude');
  assert.equal(salida.etiqueta, 'max-01');
  assert.equal(salida.cifrado.alg, 'aes-256-gcm');
  assert.equal(salida.cifrado.kdf, 'scrypt');
  assert.ok(salida.cifrado.N && salida.cifrado.r && salida.cifrado.p && salida.cifrado.salt && salida.cifrado.iv && salida.cifrado.tag);
  const texto = JSON.stringify(salida);
  assert.ok(!texto.includes('SECRETO'), 'el token no aparece en claro');

  const r = await backup.importar(texto, FRASE);
  assert.equal(r.proveedor, 'claude');
  assert.equal(r.etiqueta, 'max-01');
  assert.equal(r.cuenta_email, 'a@b.c');
  assert.equal(r.plan, 'max');
  assert.deepEqual(r.archivos, { '.credentials.json': CRED_CLAUDE });

  // Codex, y como objeto en vez de texto.
  const cx = await backup.exportar({ proveedor: 'codex', archivos: { 'auth.json': CRED_CODEX }, meta: { etiqueta: 'gpt-02' } }, FRASE);
  const rc = await backup.importar(cx, FRASE);
  assert.deepEqual(rc.archivos, { 'auth.json': CRED_CODEX });
  assert.equal(rc.cuenta_email, null);

  // Salt e IV aleatorios: dos exportaciones iguales no se parecen.
  const otra = await exportarClaude();
  assert.notEqual(otra.cifrado.salt, salida.cifrado.salt);
  assert.notEqual(otra.datos, salida.datos);
});

test('Frase incorrecta: error genérico, sin pistas', async () => {
  const salida = await exportarClaude();
  await assert.rejects(backup.importar(salida, 'otra frase cualquiera'), { message: backup.ERROR_DESCIFRAR });
});

test('Archivo manipulado: falla el tag (datos, tag, iv o metadatos en claro)', async () => {
  const salida = await exportarClaude();
  const copia = () => JSON.parse(JSON.stringify(salida));

  const a = copia();
  const datos = Buffer.from(a.datos, 'base64'); datos[0] ^= 1; a.datos = datos.toString('base64');
  await assert.rejects(backup.importar(a, FRASE), { message: backup.ERROR_DESCIFRAR });

  const b = copia();
  const tag = Buffer.from(b.cifrado.tag, 'base64'); tag[3] ^= 0x80; b.cifrado.tag = tag.toString('base64');
  await assert.rejects(backup.importar(b, FRASE), { message: backup.ERROR_DESCIFRAR });

  // Los metadatos visibles van autenticados: cambiar la etiqueta o el email rompe el archivo.
  const c = copia(); c.etiqueta = 'otra';
  await assert.rejects(backup.importar(c, FRASE), { message: backup.ERROR_DESCIFRAR });
  const d = copia(); d.cuenta_email = 'atacante@x.y';
  await assert.rejects(backup.importar(d, FRASE), { message: backup.ERROR_DESCIFRAR });
});

test('Formato, versión y proveedor inválidos se rechazan antes de descifrar', async () => {
  const salida = await exportarClaude();
  await assert.rejects(backup.importar('{no es json', FRASE), /no es un JSON valido/);
  await assert.rejects(backup.importar({ ...salida, formato: 'otro' }, FRASE), /no es un backup de sesion/);
  await assert.rejects(backup.importar({ ...salida, version: 2 }, FRASE), /version de backup no admitida/);
  await assert.rejects(backup.importar({ ...salida, proveedor: 'gemini' }, FRASE), /proveedor debe ser codex o claude/);
  await assert.rejects(backup.importar({ ...salida, cifrado: { ...salida.cifrado, alg: 'aes-128-cbc' } }, FRASE), /cifrado no admitido/);
  // Un archivo que pida GB de memoria a scrypt no llega a ejecutarse.
  await assert.rejects(backup.importar({ ...salida, cifrado: { ...salida.cifrado, N: 2 ** 24 } }, FRASE), /parametros de cifrado no admitidos/);
  // Proveedor cambiado a otro valido: el AAD lo delata.
  await assert.rejects(backup.importar({ ...salida, proveedor: 'codex' }, FRASE), { message: backup.ERROR_DESCIFRAR });
  // Al exportar: nombres de archivo ajenos al proveedor (p. ej. rutas) no se aceptan.
  await assert.rejects(backup.exportar({ proveedor: 'claude', archivos: { '../../etc/passwd': '{}' }, meta: { etiqueta: 'x' } }, FRASE), /archivo no permitido/);
  await assert.rejects(backup.exportar({ proveedor: 'codex', archivos: { 'auth.json': 'no json' }, meta: { etiqueta: 'x' } }, FRASE), /no es un JSON valido/);
});

test('Frase corta: ni exporta ni importa', async () => {
  await assert.rejects(backup.exportar({ proveedor: 'claude', archivos: { '.credentials.json': CRED_CLAUDE }, meta: { etiqueta: 'x' } }, 'corta'), /al menos 12/);
  const salida = await exportarClaude();
  await assert.rejects(backup.importar(salida, 'tambiencorta'.slice(0, 11)), /al menos 12/);
  await assert.rejects(backup.importar(salida, undefined), /al menos 12/);
});

test('Tamaño excesivo: se rechaza el archivo grande y la credencial enorme', async () => {
  const salida = await exportarClaude();
  const grande = { ...salida, relleno: 'x'.repeat(backup.MAX_BYTES) };
  await assert.rejects(backup.importar(grande, FRASE), /demasiado grande/);
  await assert.rejects(backup.importar(JSON.stringify(grande), FRASE), /demasiado grande/);
  const enorme = JSON.stringify({ claudeAiOauth: { accessToken: 'y'.repeat(backup.MAX_BYTES) } });
  await assert.rejects(backup.exportar({ proveedor: 'claude', archivos: { '.credentials.json': enorme }, meta: { etiqueta: 'x' } }, FRASE), /demasiado grande/);
});

test('Nombre de descarga limpio', () => {
  assert.equal(backup.nombreDescarga('codex', 'gpt-02 trabajo/ñandú', new Date('2026-12-11T10:00:00Z')), 'sesion-codex-gpt-02-trabajo-nandu-2026-12-11.json');
  assert.equal(backup.nombreDescarga('claude', '"; rm -rf', new Date('2026-12-11T10:00:00Z')), 'sesion-claude-rm-rf-2026-12-11.json');
});

test('HTTP: exportar una cuenta asignada usa la credencial del proyecto e importar crea una cuenta nueva', async (t) => {
  const { Store } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baul-backup-'));
  const sock = net.createServer();
  await new Promise((r) => sock.listen(0, '127.0.0.1', r));
  const port = sock.address().port;
  await new Promise((r) => sock.close(r));
  const app = path.resolve(__dirname, '..');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ appDir: app, dataDir: dir, port, bindHosts: ['127.0.0.1'], claudeBin: '/no-provider',
    requireAuth: true, authToken: 'test-auth', bridgeToken: 'test-bridge', rtkBin: null }));
  let log = '';
  let db;
  const child = spawn(process.execPath, [path.join(app, 'src/server.js')], { env: { ...process.env, V4_CONFIG: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (x) => { log += x; });
  child.stderr.on('data', (x) => { log += x; });
  t.after(async () => {
    if (child.exitCode === null) { const fin = new Promise((r) => child.once('close', r)); child.kill('SIGTERM'); await fin; }
    db?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, body, { token = 'test-auth' } = {}) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-v4-token': token }, body: body ? JSON.stringify(body) : undefined });
    const textoR = await r.text();
    let data; try { data = JSON.parse(textoR); } catch { data = textoR; }
    return { status: r.status, data, cabeceras: r.headers };
  };
  let listo = false;
  for (let i = 0; i < 100 && !listo; i++) {
    try { listo = (await fetch(`${base}/api/health`)).ok; } catch { /* arrancando */ }
    if (!listo) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(listo, log);

  const creada = await api('/api/cuentas', { proveedor: 'claude', etiqueta: 'max-01' });
  assert.equal(creada.status, 201);
  const cuenta = creada.data;

  // Sin credencial todavia: no hay nada que exportar.
  const vacia = await api(`/api/cuentas/${cuenta.id}/exportar`, { frase: FRASE });
  assert.equal(vacia.status, 400);
  assert.match(vacia.data.error, /no tiene credencial/);

  // Copia vieja en el baul, la renovada en el proyecto al que esta asignada.
  fs.writeFileSync(path.join(cuenta.session_dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'VIEJO' } }));
  const sesionProyecto = path.join(dir, 'proy', 'session');
  fs.mkdirSync(sesionProyecto, { recursive: true });
  fs.writeFileSync(path.join(sesionProyecto, '.credentials.json'), CRED_CLAUDE);
  db = new Store(path.join(dir, 'v4.db'));
  const ts = new Date().toISOString();
  db.db.prepare(`INSERT INTO projects (id, name, session_dir, ruta_principal, created_at, updated_at) VALUES ('p1', 'Tienda', ?, ?, ?, ?)`)
    .run(sesionProyecto, path.join(dir, 'proy'), ts, ts);
  db.updateCuenta(cuenta.id, { estado: 'asignada', project_id: 'p1', cuenta_email: 'a@b.c', plan: 'max' });

  // Autenticacion: la misma que el resto de /api/cuentas.
  assert.equal((await api(`/api/cuentas/${cuenta.id}/exportar`, { frase: FRASE }, { token: 'malo' })).status, 401);
  assert.equal((await api('/api/cuentas/importar', { archivo: {}, frase: FRASE }, { token: 'malo' })).status, 401);
  // Frase corta.
  assert.equal((await api(`/api/cuentas/${cuenta.id}/exportar`, { frase: 'corta' })).status, 400);

  const exp = await api(`/api/cuentas/${cuenta.id}/exportar`, { frase: FRASE });
  assert.equal(exp.status, 200);
  assert.match(exp.cabeceras.get('content-disposition'), /^attachment; filename="sesion-claude-max-01-\d{4}-\d{2}-\d{2}\.json"$/);
  assert.equal(exp.data.cuenta_email, 'a@b.c');
  const descifrado = await backup.importar(exp.data, FRASE);
  assert.equal(descifrado.archivos['.credentials.json'], CRED_CLAUDE, 'la del proyecto, no la copia vieja del baul');

  // Importar: frase mala, luego bien. Cuenta nueva, carpeta propia, 0600 y sin pisar la original.
  const mala = await api('/api/cuentas/importar', { archivo: exp.data, frase: 'esta frase no es' });
  assert.equal(mala.status, 400);
  assert.equal(mala.data.error, backup.ERROR_DESCIFRAR);
  const imp = await api('/api/cuentas/importar', { archivo: exp.data, frase: FRASE });
  assert.equal(imp.status, 201, JSON.stringify(imp.data));
  assert.notEqual(imp.data.cuenta.id, cuenta.id);
  assert.equal(imp.data.cuenta.etiqueta, 'max-01 (importada)');
  assert.equal(imp.data.cuenta.proveedor, 'claude');
  // Sin binario de Claude no puede comprobarse: queda para reconectar y se dice.
  assert.equal(imp.data.conectada, false);
  assert.equal(imp.data.cuenta.estado, 'conectando');
  assert.match(imp.data.aviso, /reconectala/);
  const escrita = path.join(imp.data.cuenta.session_dir, '.credentials.json');
  assert.equal(fs.readFileSync(escrita, 'utf8'), CRED_CLAUDE);
  assert.ok(!fs.existsSync(escrita + '.nuevo'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(escrita).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(cuenta.session_dir, '.credentials.json'), 'utf8'), JSON.stringify({ claudeAiOauth: { accessToken: 'VIEJO' } }));
  assert.equal(db.getCuenta(cuenta.id).estado, 'asignada');

  // Cuerpo demasiado grande: 413 sin leerlo.
  const grande = await api('/api/cuentas/importar', { archivo: { relleno: 'x'.repeat(backup.MAX_BYTES + 10000) }, frase: FRASE });
  assert.equal(grande.status, 413);

  // Los eventos no llevan tokens ni la frase.
  const eventos = JSON.stringify(db.db.prepare("SELECT * FROM events WHERE kind LIKE 'cuenta.%'").all());
  assert.match(eventos, /cuenta\.exportada/);
  assert.match(eventos, /cuenta\.importada/);
  assert.ok(!eventos.includes('SECRETO') && !eventos.includes(FRASE));
  assert.ok(!log.includes('SECRETO') && !log.includes(FRASE));
});

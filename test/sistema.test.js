'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { Store } = require('../src/db');
const { Sistema, LanzadorSystemd, LanzadorDirecto, esLimiteDeCuota } = require('../src/sistema');
const sistemaHttp = require('../src/sistema-http');

const FAKE = path.join(__dirname, 'fake-sistema-cli.js');
// Carpeta de trabajo del chat de sistema: la raiz del disco.
const RAIZ = process.platform === 'win32' ? `${process.env.SystemDrive || 'C:'}\\` : '/';
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

async function esperar(cond, ms = 15000, que = 'condicion') {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    const v = await cond();
    if (v) return v;
    await pausa(40);
  }
  throw new Error('tiempo agotado esperando ' + que);
}

function entorno(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sistema-'));
  const cfg = {
    dataDir: dir, sessionDir: path.join(dir, 'session'), sessionDirCodex: path.join(dir, 'session-codex'),
    zonaHoraria: 'America/Lima', claudeBin: '/no-existe', codexBin: '/no-existe',
    // Sin navegador salvo en su prueba: el equipo de pruebas puede tener Chrome.
    navegador: false
  };
  const store = new Store(path.join(dir, 'v4.db'));
  const cred = (proveedor, d, datos) => {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, proveedor === 'codex' ? 'auth.json' : '.credentials.json'), JSON.stringify(datos));
  };
  const cuentaPool = (id, proveedor, datos) => {
    const d = path.join(dir, 'cuentas', id);
    store.crearCuenta({ id, proveedor, etiqueta: 'Cuenta ' + id, sessionDir: d });
    store.updateCuenta(id, { estado: 'libre' });
    cred(proveedor, d, { cuenta: id, ...datos });
    return d;
  };
  const sistemas = [];
  const nuevo = () => {
    const s = new Sistema({
      cfg, store, lanzador: new LanzadorDirecto(), intervaloMs: 40,
      binarios: { claude: { bin: process.execPath, pre: [FAKE] }, codex: { bin: process.execPath, pre: [FAKE] } }
    }).iniciar();
    sistemas.push(s);
    return s;
  };
  t.after(async () => {
    for (const s of sistemas) s.parar();
    await pausa(100);
    store.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cfg, store, cred, cuentaPool, nuevo };
}

const terminado = (s, chatId) => () => {
  const t = s.turnos(chatId)[0];
  return t && t.estado !== 'en_curso' && !s.turnoActivo(chatId) ? t : null;
};

test('Claude: registra comandos y herramientas, guarda sesion, coste y respuesta', async (t) => {
  const e = entorno(t);
  e.cred('claude', e.cfg.sessionDir, { cuenta: 'inst', modo: 'ok' });
  const s = e.nuevo();
  const chat = s.crearChat({ titulo: 'prueba', proveedor: 'claude', modelo: 'opus', esfuerzo: 'xhigh' });
  assert.equal(chat.cuenta_id, 'instalacion');
  await s.enviar(chat.id, 'quien eres?');
  const turno = await esperar(terminado(s, chat.id), 15000, 'turno claude');
  assert.equal(turno.estado, 'ok', turno.error);
  assert.equal(turno.coste_usd, 0.0123);
  assert.equal(turno.tokens_entrada, 10);
  assert.equal(s.getChat(chat.id).sesion_claude, 'ses-inst');

  const acciones = s.acciones(chat.id);
  const cmd = acciones.find((a) => a.tipo === 'comando');
  assert.equal(cmd.entrada, 'sudo whoami');
  assert.equal(cmd.salida, 'root');
  assert.ok(cmd.fin);
  const lectura = acciones.find((a) => a.herramienta === 'Read');
  assert.equal(lectura.salida, 'servidor');
  assert.ok(acciones.some((a) => a.tipo === 'texto' && /comprobar/.test(a.entrada)));
  const msgs = s.mensajes(chat.id);
  assert.deepEqual(msgs.map((m) => m.rol), ['usuario', 'agente']);
  assert.equal(msgs[1].texto, 'Listo: soy root.');

  // Argumentos: modelo, esfuerzo, sin permisos, prompt de sistema.
  const a1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'claude', 'args-1.json'), 'utf8')).args;
  assert.ok(a1.includes('bypassPermissions'));
  assert.equal(a1[a1.indexOf('--model') + 1], 'opus');
  assert.equal(a1[a1.indexOf('--effort') + 1], 'xhigh');
  assert.match(a1[a1.indexOf('--append-system-prompt') + 1], /sudo/);
  assert.ok(!a1.includes('--resume'));

  // Segundo mensaje: reanuda la sesion.
  await s.enviar(chat.id, 'y ahora?');
  await esperar(() => s.turnos(chat.id).length === 2 && terminado(s, chat.id)(), 15000, 'segundo turno');
  const a2 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'claude', 'args-2.json'), 'utf8')).args;
  assert.equal(a2[a2.indexOf('--resume') + 1], 'ses-inst');

  // Limite de uso guardado para la cuenta de la instalacion.
  assert.equal(e.store.listarLimites()[0].utilizacion, 0.42);

  // Registro diario con inicio, acciones y fin.
  const reg = s.registro();
  for (const tipo of ['chat.creado', 'turno.inicio', 'accion.inicio', 'accion.fin', 'turno.fin', 'mensaje']) {
    assert.ok(reg.some((r) => r.tipo === tipo), 'falta en el registro: ' + tipo);
  }
  assert.match(s.salidaCruda(turno.id), /"type":"result"/);
});

test('Codex: esfuerzo por -c, comandos con codigo de salida y reanudacion del hilo', async (t) => {
  const e = entorno(t);
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok' });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'codex', modelo: 'gpt-6.1-sol', esfuerzo: 'high' });
  await s.enviar(chat.id, 'revisa el disco');
  const turno = await esperar(terminado(s, chat.id), 15000, 'turno codex');
  assert.equal(turno.estado, 'ok', turno.error);
  assert.equal(turno.tokens_entrada, 15);
  assert.equal(s.getChat(chat.id).sesion_codex, 'th-cx');
  const cmds = s.acciones(chat.id).filter((a) => a.tipo === 'comando');
  assert.equal(cmds.length, 2);
  assert.equal(cmds[0].codigo, 0);
  assert.equal(cmds[0].es_error, 0);
  assert.equal(cmds[1].codigo, 1);
  assert.equal(cmds[1].es_error, 1);
  assert.equal(s.mensajes(chat.id).at(-1).texto, 'Listo desde codex.');
  const a1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'codex', 'args-1.json'), 'utf8')).args;
  assert.equal(a1[0], 'exec');
  assert.ok(a1.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.equal(a1[a1.indexOf('-C') + 1], RAIZ);
  assert.equal(a1[a1.indexOf('-c') + 1], 'model_reasoning_effort="high"');
  assert.match(a1.at(-1), /administrador autonomo/);

  await s.enviar(chat.id, 'sigue');
  await esperar(() => s.turnos(chat.id).length === 2 && terminado(s, chat.id)(), 15000, 'segundo turno codex');
  const a2 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'codex', 'args-2.json'), 'utf8')).args;
  assert.deepEqual(a2.slice(0, 3), ['exec', 'resume', 'th-cx']);
  // «exec resume» no admite -C (codex-cli 0.174 lo rechaza): la carpeta va por cwd.
  assert.ok(!a2.includes('-C'), 'resume no debe llevar -C');
  assert.equal(a2.at(-1), 'sigue');
});

test('Adjuntos: se guardan en el chat, van en el prompt y las imagenes a Codex con --image', async (t) => {
  const e = entorno(t);
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok' });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'codex' });
  const img = s.guardarAdjunto(chat.id, 'captura.png', Buffer.from('png'));
  const txt = s.guardarAdjunto(chat.id, 'notas.txt', Buffer.from('hola'));
  assert.ok(img.esImagen && !txt.esImagen);
  assert.equal(path.dirname(img.ruta), path.join(e.dir, 'sistema', 'chats', chat.id, 'adjuntos'));
  // Un nombre que no es de este chat, o con ruta, no se acepta.
  assert.equal(s.rutaAdjunto(chat.id, '../v4.db'), null);
  assert.equal(s.rutaAdjunto(chat.id, 'no-existe.png'), null);
  assert.throws(() => s.guardarAdjunto(chat.id, 'vacio.txt', Buffer.alloc(0)), /vacio/);

  await s.enviar(chat.id, 'mira esto', [img.nombre, txt.nombre, '../v4.db']);
  await esperar(terminado(s, chat.id), 15000, 'turno con adjuntos');
  const visible = s.mensajes(chat.id)[0].texto;
  assert.match(visible, /^mira esto\n\n📎 /);
  assert.ok(visible.includes(img.nombre) && visible.includes(txt.nombre) && !visible.includes('v4.db'));
  const a1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'codex', 'args-1.json'), 'utf8')).args;
  assert.ok(a1.includes(`--image=${img.ruta}`), 'la imagen va con --image');
  assert.ok(!a1.some((x) => x.startsWith('--image=') && x.endsWith('.txt')));
  assert.ok(a1.at(-1).includes(`- ${img.ruta}`) && a1.at(-1).includes(`- ${txt.ruta}`));

  // Solo adjuntos, sin texto, tambien se envia.
  await s.enviar(chat.id, '', [img.nombre]);
  await esperar(() => s.turnos(chat.id).length === 2 && terminado(s, chat.id)(), 15000, 'turno solo adjunto');
  const a2 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'codex', 'args-2.json'), 'utf8')).args;
  assert.ok(a2.includes(`--image=${img.ruta}`) && !a2.includes('-C'));
  await assert.rejects(s.enviar(chat.id, '', []), /vacio/);
});

test('Navegador: con Chrome, el turno lleva su servidor MCP (Codex por -c, Claude por --mcp-config)', async (t) => {
  const e = entorno(t);
  Object.assign(e.cfg, { navegador: true, navegadorBin: process.execPath, appDir: path.resolve(__dirname, '..') });
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok' });
  e.cred('claude', e.cfg.sessionDir, { cuenta: 'inst', modo: 'ok' });
  const s = e.nuevo();
  assert.equal(s.opciones().navegador, true);
  const perfil = path.join(e.dir, 'navegador', 'perfil');

  const cx = s.crearChat({ proveedor: 'codex', esfuerzo: 'high' });
  await s.enviar(cx.id, 'abre mi correo');
  await esperar(terminado(s, cx.id), 15000, 'turno codex con navegador');
  const a1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', cx.id, 'codex', 'args-1.json'), 'utf8')).args;
  const val = (k) => { const x = a1.find((v) => v.startsWith(`mcp_servers.navegador.${k}=`)); return x && x.slice(x.indexOf('=') + 1); };
  assert.equal(JSON.parse(val('command')), process.execPath);
  assert.match(val('args'), /mcp-navegador\.js/);
  assert.equal(JSON.parse(val('env.V4_NAVEGADOR_PERFIL')), perfil);
  assert.ok(a1.includes('model_reasoning_effort="high"'));
  assert.match(a1.at(-1), /navegador_ver/);
  assert.match(a1.at(-1), /abre mi correo$/);

  const cl = s.crearChat({ proveedor: 'claude' });
  await s.enviar(cl.id, 'mira la web');
  await esperar(terminado(s, cl.id), 15000, 'turno claude con navegador');
  const b1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', cl.id, 'claude', 'args-1.json'), 'utf8')).args;
  const conf = JSON.parse(fs.readFileSync(b1[b1.indexOf('--mcp-config') + 1], 'utf8'));
  assert.equal(conf.mcpServers.navegador.env.V4_NAVEGADOR_PERFIL, perfil);
  assert.match(b1[b1.indexOf('--append-system-prompt') + 1], /navegador_\*/);

  // Sin navegador (desactivado) no hay MCP ni mencion en el prompt.
  e.cfg.navegador = false;
  assert.equal(s.opciones().navegador, false);
  await assert.rejects(s.abrirNavegador(), /No hay navegador/);
});

test('Sin cuota: cambia sola a la siguiente cuenta y conserva el hilo', async (t) => {
  const e = entorno(t);
  e.cuentaPool('a', 'claude', { modo: 'sin_cuota' });
  e.cuentaPool('b', 'claude', { modo: 'ok' });
  const s = e.nuevo();
  const ids = s.cuentas('claude').map((c) => c.id);
  assert.deepEqual(ids, ['pool:a', 'pool:b']);
  const chat = s.crearChat({ proveedor: 'claude', cuentaId: 'pool:a' });
  await s.enviar(chat.id, 'haz algo');
  await esperar(() => s.turnos(chat.id).length === 2 && terminado(s, chat.id)(), 20000, 'reintento con otra cuenta');
  const [segundo, primero] = s.turnos(chat.id);
  assert.equal(primero.estado, 'sin_cuota');
  assert.equal(primero.cuenta_id, 'pool:a');
  assert.equal(segundo.estado, 'ok');
  assert.equal(segundo.cuenta_id, 'pool:b');
  assert.equal(segundo.intento, 2);
  assert.equal(s.getChat(chat.id).cuenta_id, 'pool:b');
  assert.ok(s.mensajes(chat.id).some((m) => m.rol === 'sistema' && /Continuo con "Cuenta b"/.test(m.texto)));
  // El reintento reanuda el hilo que dejo la cuenta agotada.
  const a2 = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'claude', 'args-2.json'), 'utf8')).args;
  assert.equal(a2[a2.indexOf('--resume') + 1], 'ses-a');
  assert.ok(s.cuentas('claude').find((c) => c.id === 'pool:a').agotada_hasta);
  assert.equal(e.store.listarLimitesCuenta('a', 'claude')[0].estado, 'rejected');
});

test('Sin cuota y sin cambio automatico: avisa y no reintenta', async (t) => {
  const e = entorno(t);
  e.cuentaPool('a', 'claude', { modo: 'sin_cuota' });
  e.cuentaPool('b', 'claude', { modo: 'ok' });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'claude', cuentaId: 'pool:a', autoCuenta: false });
  await s.enviar(chat.id, 'haz algo');
  const turno = await esperar(terminado(s, chat.id), 15000, 'turno sin cuota');
  await pausa(300);
  assert.equal(turno.estado, 'sin_cuota');
  assert.equal(s.turnos(chat.id).length, 1);
  assert.ok(s.mensajes(chat.id).some((m) => /desactivado/.test(m.texto)));
});

test('Borrar un chat: se va lo suyo y solo lo suyo; trabajando no se puede', async (t) => {
  const e = entorno(t);
  e.cuentaPool('c1', 'claude', { cuenta: 'c1', modo: 'lento', espera: 60000 });
  e.cred('claude', e.cfg.sessionDir, { cuenta: 'inst', modo: 'ok' });
  const s = e.nuevo();
  const a = s.crearChat({ titulo: 'a', proveedor: 'claude' });
  const b = s.crearChat({ titulo: 'b', proveedor: 'claude' });
  for (const c of [a, b]) {
    const { nombre } = s.guardarAdjunto(c.id, 'nota.txt', Buffer.from('hola'));
    await s.enviar(c.id, 'hola', [nombre]);
    await esperar(terminado(s, c.id), 15000, 'turno');
    e.store.guardarBorrador(`sistema:${c.id}`, 'a medias');
  }
  e.store.db.prepare("INSERT INTO gasto_claves (cuenta_id, origen, usd, abierto, created_at) VALUES ('k', ?, 0.5, 0, '2026-01-01')").run(`sistema:${s.turnos(a.id)[0].id}`);
  const cuantas = (id) => ['mensajes', 'turnos', 'acciones'].map((x) => e.store.db.prepare(`SELECT COUNT(*) n FROM sistema_${x} WHERE chat_id=?`).get(id).n);
  const deB = cuantas(b.id);
  const carpeta = (id) => path.join(e.dir, 'sistema', 'chats', id);
  s.borrarChat(a.id);
  assert.equal(s.getChat(a.id), null);
  assert.deepEqual(cuantas(a.id), [0, 0, 0]);
  assert.ok(!fs.existsSync(carpeta(a.id)));
  assert.equal(e.store.borrador(`sistema:${a.id}`).texto, '');
  assert.equal(e.store.db.prepare('SELECT SUM(usd) s FROM gasto_claves').get().s, 0.5, 'borrar no reinicia el gasto del dia');
  assert.ok(s.registro({ limite: 200 }).some((x) => x.tipo === 'chat.borrado' && x.titulo === 'a'));
  assert.deepEqual(cuantas(b.id), deB);
  assert.ok(fs.existsSync(carpeta(b.id)));
  assert.equal(e.store.borrador(`sistema:${b.id}`).texto, 'a medias');

  const c = s.crearChat({ titulo: 'c', proveedor: 'claude', cuentaId: 'pool:c1' });
  await s.enviar(c.id, 'tarda');
  assert.throws(() => s.borrarChat(c.id), /detenlo antes/);
  assert.ok(fs.existsSync(carpeta(c.id)));
  await s.detener(c.id);
  // En Windows el proceso recien cortado puede tardar en soltar sus archivos.
  await esperar(() => { try { return s.borrarChat(c.id); } catch (x) { if (x.http === 409) return null; throw x; } }, 5000, 'borrar tras detener');
  assert.equal(s.getChat(c.id), null);
});

test('Credencial: se copia al chat y la renovada vuelve a su cuenta', async (t) => {
  const e = entorno(t);
  const dirA = e.cuentaPool('a', 'claude', { modo: 'ok', renovar: true });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'claude', cuentaId: 'pool:a' });
  await s.enviar(chat.id, 'hola');
  await esperar(terminado(s, chat.id), 15000, 'turno');
  const enCuenta = JSON.parse(fs.readFileSync(path.join(dirA, '.credentials.json'), 'utf8'));
  assert.equal(enCuenta.renovado, true);
  assert.ok(s.registro().some((r) => r.tipo === 'credencial.devuelta'));
});

test('Detener corta el turno y lo deja registrado', async (t) => {
  const e = entorno(t);
  e.cred('claude', e.cfg.sessionDir, { cuenta: 'inst', modo: 'lento', espera: 30000 });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'claude' });
  await s.enviar(chat.id, 'tarda');
  await assert.rejects(s.enviar(chat.id, 'otro'), /ya esta trabajando/);
  await pausa(300);
  const r = await s.detener(chat.id);
  assert.equal(r.turno.estado, 'detenido');
  assert.equal(s.turnoActivo(chat.id), null);
  assert.ok(s.mensajes(chat.id).some((m) => /detenido/.test(m.texto)));
});

test('Borrador: enviar un mensaje borra el borrador de ese chat, no el de otro', async (t) => {
  const e = entorno(t);
  e.cred('claude', e.cfg.sessionDir, { cuenta: 'inst', modo: 'ok' });
  const s = e.nuevo();
  const a = s.crearChat({ proveedor: 'claude' });
  const b = s.crearChat({ proveedor: 'claude' });
  e.store.guardarBorrador(`sistema:${a.id}`, 'hola');
  e.store.guardarBorrador(`sistema:${b.id}`, 'otro');
  await s.enviar(a.id, 'hola');
  assert.equal(e.store.borrador(`sistema:${a.id}`).texto, '');
  assert.equal(e.store.borrador(`sistema:${b.id}`).texto, 'otro');
  await esperar(terminado(s, a.id), 15000, 'turno');
});

test('Habitos: Codex los lee de su AGENTS.md en cada turno; Claude, en su prompt; ponytail en los dos', async (t) => {
  const e = entorno(t);
  e.cfg.skillsBase = ['ponytail'];
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok' });
  e.cred('claude', e.cfg.sessionDir, { cuenta: 'inst', modo: 'ok' });
  const s = e.nuevo();
  const cx = s.crearChat({ proveedor: 'codex' });
  await s.enviar(cx.id, 'hola');
  await esperar(terminado(s, cx.id), 15000, 'turno codex');
  const dirCx = path.join(e.dir, 'sistema', 'chats', cx.id, 'codex');
  const agents = fs.readFileSync(path.join(dirCx, 'AGENTS.md'), 'utf8');
  assert.match(agents, /D\. BUSCA CON rg\./);
  assert.match(agents, /cavernicola ultra/);
  assert.ok(fs.existsSync(path.join(dirCx, 'skills', 'ponytail', 'SKILL.md')));
  const a1 = JSON.parse(fs.readFileSync(path.join(dirCx, 'args-1.json'), 'utf8')).args;
  assert.doesNotMatch(a1.at(-1), /HABITOS DE TRABAJO/, 'a Codex no se le repiten en el mensaje');

  const cl = s.crearChat({ proveedor: 'claude' });
  await s.enviar(cl.id, 'hola');
  await esperar(terminado(s, cl.id), 15000, 'turno claude');
  const dirCl = path.join(e.dir, 'sistema', 'chats', cl.id, 'claude');
  const a = JSON.parse(fs.readFileSync(path.join(dirCl, 'args-1.json'), 'utf8')).args;
  const prompt = a[a.indexOf('--append-system-prompt') + 1];
  assert.match(prompt, /administrador autonomo/);
  assert.match(prompt, /HABITOS DE TRABAJO[\s\S]*D\. BUSCA CON TUS HERRAMIENTAS[\s\S]*cavernicola ultra/);
  assert.ok(fs.existsSync(path.join(dirCl, 'skills', 'ponytail', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(dirCl, 'AGENTS.md')));
});

// ------------------------------------------------------------- compactar

const leerLog = (e, chatId) => {
  try {
    return fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chatId, 'codex', 'app-server.log'), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l));
  } catch { return []; }
};

test('Compactar con Claude: /compact sobre su sesion, sin navegador, y aviso de sistema', async (t) => {
  const e = entorno(t);
  e.cred('claude', e.cfg.sessionDir, { cuenta: 'inst', modo: 'ok' });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'claude' });
  await s.enviar(chat.id, 'hola');
  await esperar(terminado(s, chat.id), 15000, 'primer turno');
  const mensajesAntes = s.mensajes(chat.id).length;

  const r = await s.compactar(chat.id);
  assert.equal(r.turno.tipo, 'compactar');
  assert.equal(r.turno.prompt, '/compact');
  await assert.rejects(s.enviar(chat.id, 'otro'), /ya esta trabajando/, 'mientras compacta no admite mensajes');
  const turno = await esperar(() => s.turnos(chat.id).length === 2 && terminado(s, chat.id)(), 15000, 'compactacion claude');
  assert.equal(turno.estado, 'ok', turno.error);

  const a = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'claude', 'args-2.json'), 'utf8')).args;
  assert.equal(a[a.indexOf('-p') + 1], '/compact');
  assert.equal(a[a.indexOf('--resume') + 1], 'ses-inst');
  assert.ok(!a.includes('--mcp-config'), 'compactar no lleva navegador');
  const nuevos = s.mensajes(chat.id).slice(mensajesAntes);
  assert.ok(nuevos.every((m) => m.rol === 'sistema'), 'compactar no deja una respuesta del agente');
  assert.match(nuevos.at(-1).texto, /^Conversación compactada/);
  assert.equal(s.getChat(chat.id).sesion_claude, 'ses-inst', 'sigue en el mismo hilo');
});

test('Compactar con Codex: app-server con thread/resume y thread/compact/start del hilo del chat', async (t) => {
  const e = entorno(t);
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok' });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'codex', modelo: 'gpt-6.2-sol' });
  await s.enviar(chat.id, 'revisa');
  await esperar(terminado(s, chat.id), 15000, 'primer turno codex');

  const r = await s.compactar(chat.id);
  assert.equal(r.turno.estado, 'en_curso');
  assert.equal(s.turnoActivo(chat.id).tipo, 'compactar', 'cuenta como trabajando: la pagina pone la capa');
  const turno = await esperar(() => s.turnos(chat.id).length === 2 && terminado(s, chat.id)(), 15000, 'compactacion codex');
  assert.equal(turno.estado, 'ok', turno.error);
  assert.equal(turno.tipo, 'compactar');

  const log = leerLog(e, chat.id);
  assert.deepEqual(log.filter((m) => m.method).map((m) => m.method), ['initialize', 'initialized', 'thread/resume', 'thread/compact/start']);
  const resume = log.find((m) => m.method === 'thread/resume');
  assert.equal(resume.params.threadId, 'th-cx');
  assert.equal(resume.params.model, 'gpt-6.2-sol');
  assert.equal(log.find((m) => m.method === 'thread/compact/start').params.threadId, 'th-cx');
  const a = JSON.parse(fs.readFileSync(path.join(e.dir, 'sistema', 'chats', chat.id, 'codex', 'args-2.json'), 'utf8'));
  assert.deepEqual(a.args, ['app-server']);
  assert.equal(a.cuenta, 'cx', 'con la credencial de la cuenta del chat');
  assert.match(s.mensajes(chat.id).at(-1).texto, /^Conversación compactada/);
  assert.equal(s.getChat(chat.id).sesion_codex, 'th-cx', 'sigue en el mismo hilo');
  assert.equal(s.compactaciones.size, 0, 'el app-server no queda vivo');
});

test('Compactar con Codex: si falla, lo dice y conserva el hilo', async (t) => {
  const e = entorno(t);
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok' });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'codex' });
  await s.enviar(chat.id, 'revisa');
  await esperar(terminado(s, chat.id), 15000, 'primer turno codex');

  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'compact_falla' });
  await s.compactar(chat.id);
  const turno = await esperar(() => s.turnos(chat.id).length === 2 && terminado(s, chat.id)(), 15000, 'compactacion fallida');
  assert.equal(turno.estado, 'error');
  assert.match(turno.error, /contexto ilegible/);
  assert.match(s.mensajes(chat.id).at(-1).texto, /^No se pudo compactar: contexto ilegible/);
  assert.equal(s.getChat(chat.id).sesion_codex, 'th-cx');

  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'hilo_perdido' });
  await s.compactar(chat.id);
  const t3 = await esperar(() => s.turnos(chat.id).length === 3 && terminado(s, chat.id)(), 15000, 'hilo perdido');
  assert.equal(t3.estado, 'error');
  assert.match(t3.error, /thread not found/);
});

test('Compactar: sin conversacion o con trabajo en marcha se rechaza; Detener corta la de Codex', async (t) => {
  const e = entorno(t);
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok' });
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'codex' });
  await assert.rejects(s.compactar(chat.id), (err) => err.http === 409 && /todavia no tiene conversacion/.test(err.message));
  await assert.rejects(s.compactar('sis-no-existe'), (err) => err.http === 404);
  await s.enviar(chat.id, 'revisa');
  await esperar(terminado(s, chat.id), 15000, 'primer turno codex');

  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok', esperaCompactar: 30000 });
  await s.compactar(chat.id);
  await assert.rejects(s.compactar(chat.id), (err) => err.http === 409 && /trabajando/.test(err.message));
  await esperar(() => leerLog(e, chat.id).some((m) => m.method === 'thread/compact/start'), 15000, 'compactacion en marcha');
  const r = await s.detener(chat.id);
  assert.equal(r.turno.estado, 'detenido');
  assert.equal(s.compactaciones.size, 0);
  await pausa(300);
  assert.equal(s.turno(r.turno.id).estado, 'detenido', 'el cierre del proceso no lo pisa');
  assert.ok(!s.mensajes(chat.id).some((m) => /No se pudo compactar/.test(m.texto)));
});

test('Compactar con Codex: un reinicio del servicio la da por interrumpida', async (t) => {
  const e = entorno(t);
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok' });
  const a = e.nuevo();
  const chat = a.crearChat({ proveedor: 'codex' });
  await a.enviar(chat.id, 'revisa');
  await esperar(terminado(a, chat.id), 15000, 'primer turno codex');
  e.cred('codex', e.cfg.sessionDirCodex, { cuenta: 'cx', modo: 'ok', esperaCompactar: 30000 });
  const r = await a.compactar(chat.id);
  a.parar();
  for (const p of a.compactaciones.values()) p.kill();   // el proceso muere con el servicio
  const b = e.nuevo();
  const turno = b.turno(r.turno.id);
  assert.equal(turno.estado, 'error');
  assert.match(turno.error, /reinicio/);
  assert.equal(b.turnoActivo(chat.id), null, 'el chat queda libre');
  assert.match(b.mensajes(chat.id).at(-1).texto, /se interrumpió porque el servicio se reinició/);
});

test('Compactar: la columna tipo se anade a una base anterior', async (t) => {
  const e = entorno(t);
  const s = e.nuevo();
  assert.ok(s.db.prepare('PRAGMA table_info(sistema_turnos)').all().some((c) => c.name === 'tipo'));
  s.parar();
  s.db.exec('ALTER TABLE sistema_turnos DROP COLUMN tipo');
  const s2 = e.nuevo();
  assert.ok(s2.db.prepare('PRAGMA table_info(sistema_turnos)').all().some((c) => c.name === 'tipo'));
});

test('Reinicio de codex-web: otra instancia reengancha el turno vivo y lo termina', async (t) => {
  const e = entorno(t);
  e.cred('claude', e.cfg.sessionDir, { cuenta: 'inst', modo: 'lento', espera: 1500 });
  const a = e.nuevo();
  const chat = a.crearChat({ proveedor: 'claude' });
  await a.enviar(chat.id, 'sobrevive');
  a.parar();                       // "reinicio": la instancia vieja deja de vigilar
  const b = e.nuevo();
  const turno = await esperar(terminado(b, chat.id), 15000, 'turno reenganchado');
  assert.equal(turno.estado, 'ok', turno.error);
  assert.equal(b.mensajes(chat.id).at(-1).texto, 'Listo: soy root.');
  assert.ok(b.registro().some((r) => r.tipo === 'turno.reenganchado'));
});

test('Sin cuenta con sesion: el turno falla con un mensaje claro', async (t) => {
  const e = entorno(t);
  const s = e.nuevo();
  const chat = s.crearChat({ proveedor: 'codex' });
  const r = await s.enviar(chat.id, 'hola');
  assert.equal(r.turno.estado, 'error');
  assert.match(s.mensajes(chat.id).at(-1).texto, /No hay ninguna cuenta de codex/);
});

test('Validacion de chats y cuentas de proyecto', async (t) => {
  const e = entorno(t);
  const s = e.nuevo();
  assert.throws(() => s.crearChat({ proveedor: 'nada' }), /proveedor desconocido/);
  assert.throws(() => s.crearChat({ proveedor: 'codex', esfuerzo: 'max' }), /esfuerzo no admitido/);
  assert.throws(() => s.crearChat({ proveedor: 'claude', modelo: 'a b; rm' }), /modelo invalido/);
  const chat = s.crearChat({ proveedor: 'claude', esfuerzo: 'max' });
  // Al pasar a Codex, el esfuerzo de Claude no vale y se limpia.
  const c2 = s.actualizarChat(chat.id, { proveedor: 'codex' });
  assert.equal(c2.esfuerzo, null);
  assert.equal(s.actualizarChat(chat.id, { archived: true }).archived, 1);
  await assert.rejects(s.enviar(chat.id, 'x'), /archivado/);
  assert.equal(s.listarChats().length, 0);
  assert.equal(s.listarChats({ archivados: true }).length, 1);

  // Las sesiones de los proyectos aparecen como cuentas si tienen credencial.
  const pdir = path.join(e.dir, 'proyecto-x');
  // createProject exige rutas absolutas de Linux; aqui basta la lista.
  e.store.listProjects = () => [{ id: 'p1', name: 'Web', session_dir: pdir }];
  assert.equal(s.cuentas('claude').length, 0);
  e.cred('claude', pdir, { cuenta: 'web' });
  assert.deepEqual(s.cuentas('claude').map((c) => c.id), ['proyecto:p1']);
  assert.ok(!('dir' in s.opciones().proveedores.find((p) => p.nombre === 'claude').cuentas[0]));
});

test('HTTP: rutas del chat de sistema', async (t) => {
  const e = entorno(t);
  const s = e.nuevo();
  const user = sistemaHttp.crear(s);
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => resolve(d ? JSON.parse(d) : {})); });
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!(await user({ req, res, url, readBody, json }))) json(res, 418, { error: 'no es de sistema' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const api = async (p, method = 'GET', body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  assert.equal((await api('/api/otra')).status, 418);
  const op = await api('/api/sistema/opciones');
  assert.equal(op.status, 200);
  assert.deepEqual(op.data.proveedores.find((p) => p.nombre === 'claude').esfuerzos, ['low', 'medium', 'high', 'xhigh', 'max']);
  const creado = await api('/api/sistema/chats', 'POST', { proveedor: 'claude', titulo: 'web' });
  assert.equal(creado.status, 201);
  const id = creado.data.id;
  assert.equal((await api('/api/sistema/chats')).data.chats.length, 1);
  assert.equal((await api(`/api/sistema/chats/${id}`, 'PATCH', { esfuerzo: 'enorme' })).status, 400);
  assert.equal((await api(`/api/sistema/chats/${id}`, 'PATCH', { titulo: 'nuevo' })).data.titulo, 'nuevo');
  assert.equal((await api(`/api/sistema/chats/${id}/mensaje`, 'POST', { texto: '   ' })).status, 400);
  const sobra = (await api('/api/sistema/chats', 'POST', { proveedor: 'claude', titulo: 'sobra' })).data.id;
  assert.equal((await api(`/api/sistema/chats/${sobra}`, 'DELETE')).status, 200);
  assert.equal((await api(`/api/sistema/chats/${sobra}`)).status, 404);
  assert.equal((await api(`/api/sistema/chats/${sobra}`, 'DELETE')).status, 404);
  assert.equal((await api('/api/sistema/chats/no-existe')).status, 404);
  const sinHilo = await api(`/api/sistema/chats/${id}/compactar`, 'POST');
  assert.equal(sinHilo.status, 409);
  assert.match(sinHilo.data.error, /todavia no tiene conversacion/);
  const est = await api(`/api/sistema/chats/${id}`);
  assert.equal(est.data.chat.id, id);
  assert.deepEqual(est.data.mensajes, []);
  assert.equal((await api('/api/sistema/registro?dia=mal')).status, 400);
  assert.ok((await api('/api/sistema/registro')).data.entradas.length >= 1);

  // Adjuntos: subida en crudo con nombre saneado, y descarga para la miniatura.
  const sube = await fetch(`${base}/api/sistema/chats/${id}/adjuntos`, {
    method: 'POST', body: Buffer.from('PNGDATA'),
    headers: { 'x-v4-filename': encodeURIComponent('../mi captura?.png'), 'content-type': 'application/octet-stream' }
  });
  assert.equal(sube.status, 201);
  const adj = await sube.json();
  assert.match(adj.nombre, /^\d{14}-mi captura_\.png$/);
  assert.ok(adj.esImagen);
  const baja = await fetch(`${base}/api/sistema/chats/${id}/adjuntos/${encodeURIComponent(adj.nombre)}`);
  assert.equal(baja.status, 200);
  assert.equal(baja.headers.get('content-type'), 'image/png');
  assert.equal(await baja.text(), 'PNGDATA');
  assert.equal((await fetch(`${base}/api/sistema/chats/${id}/adjuntos/${encodeURIComponent('..%2Fv4.db')}`)).status, 404);
  assert.equal((await fetch(`${base}/api/sistema/chats/${id}/adjuntos`, { method: 'POST', body: '' })).status, 400);
});

test('Deteccion de falta de cuota', () => {
  assert.ok(esLimiteDeCuota("You've hit your 5-hour limit · resets 4:30am"));
  assert.ok(esLimiteDeCuota('usage limit reached'));
  assert.ok(!esLimiteDeCuota('permission denied'));
});

test('systemd-run: el CLI se lanza a traves de /usr/bin/env (transicion de SELinux)', async () => {
  const l = new LanzadorSystemd();
  let visto = null;
  l._exec = async (a) => { visto = a; return { ok: true, codigo: 0, stdout: '', stderr: '' }; };
  await l.lanzar({ unidad: 'u1', bin: '/usr/local/bin/claude', args: ['-p', 'hola'], env: { HOME: '/home/x' }, cwd: '/', salida: '/s', errores: '/e' });
  const i = visto.indexOf('--');
  assert.deepEqual(visto.slice(i + 1), ['/usr/bin/env', '/usr/local/bin/claude', '-p', 'hola']);
  assert.ok(visto.includes('HOME=/home/x'));
});

test('systemd: espera a que la unidad arranque y da margen antes de darla por terminada', async () => {
  const l = new LanzadorSystemd({ systemctl: path.join(os.tmpdir(), 'no-existe-systemctl') });
  let visto = null;
  l._exec = async (a) => { visto = a; return { ok: true, codigo: 0, stdout: '', stderr: '' }; };
  await l.lanzar({ unidad: 'u2', bin: 'x', args: [], env: {}, cwd: '/', salida: '/s', errores: '/e' });
  assert.ok(!visto.includes('--no-block'));
  assert.equal(await l.vivo({ unidad: 'u2', inicio: new Date().toISOString() }), true);
  assert.equal(await l.vivo({ unidad: 'u2', inicio: new Date(Date.now() - 60000).toISOString() }), false);
});

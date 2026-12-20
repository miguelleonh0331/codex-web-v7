'use strict';
// Mientras un especialista compacta, su chat queda bloqueado bajo una capa animada.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Store } = require('../src/db.js');
const leer = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('compactacionDe: solo la compactacion que corre, no la que espera ni otros turnos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmp-'));
  const st = new Store(path.join(dir, 'v4.db'));
  try {
    st.createProject({ id: 'p1', name: 'p1', proveedor: 'claude', sessionDir: path.join(dir, 's'), rutaPrincipal: dir });
    st.createAgent({ id: 'a1', projectId: 'p1', name: 'Uno', instructions: 'x', home: dir, workspace: dir });
    assert.equal(st.compactacionDe('a1'), null, 'sin turnos no compacta');

    const normal = st.enqueueTurn({ agentId: 'a1', prompt: 'trabajo', origin: 'user' });
    st.markTurnRunning(normal);
    assert.equal(st.compactacionDe('a1'), null, 'un turno normal en marcha no es compactar');
    st.db.prepare("UPDATE turns SET status='done' WHERE id=?").run(normal);

    const cmp = st.enqueueTurn({ agentId: 'a1', prompt: '/compact', origin: 'compactar' });
    assert.equal(st.compactacionDe('a1'), null, 'en cola todavia no bloquea: puede esperar cupo o cuota mucho rato');

    st.markTurnRunning(cmp);
    const c = st.compactacionDe('a1');
    assert.ok(c, 'en marcha si');
    assert.equal(c.turno, cmp);
    assert.ok(Number.isFinite(Date.parse(c.desde)), 'con la hora de inicio para el contador');

    st.db.prepare("UPDATE turns SET status='done' WHERE id=?").run(cmp);
    assert.equal(st.compactacionDe('a1'), null, 'al terminar la capa se va');
  } finally {
    try { st.db.close(); } catch { /* ya cerrada */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('el estado de cada especialista publica «compactando» solo mientras trabaja', () => {
  const srv = leer('src/server.js');
  assert.match(srv, /compactando: a\.status === 'working' \? store\.compactacionDe\(a\.id\) : null/);
});

test('la capa existe, tapa el hilo y el cuadro, y deja la cabecera fuera', () => {
  const html = leer('public/index.html');
  const i = html.indexOf('id="messages"');
  const j = html.indexOf('id="compactando"');
  assert.ok(i > 0 && j > i, 'la capa va en el chat, tras los mensajes');
  assert.match(html, /id="compactando" class="compactando" hidden role="status" aria-live="polite"/);
  assert.match(html, /id="compactando-quien"/);
  assert.match(html, /id="compactando-dato"/);

  const app = leer('public/app.js');
  const f = app.slice(app.indexOf('function pintarCompactando'), app.indexOf('function ticCompactando'));
  assert.match(f, /activeConversation === 'user' \? a\.compactando : null/);
  assert.match(f, /el\.inert = true/, 'lo de debajo no se puede tocar ni con el teclado');
  assert.match(f, /el\.inert = false/, 'y vuelve a poder tocarse al terminar');
  assert.match(f, /msgs\.getBoundingClientRect\(\)\.top - chat\.getBoundingClientRect\(\)\.top/, 'empieza bajo la cabecera');
  assert.match(app, /const BAJO_LA_CAPA = \['messages', 'aprobacion-chat', 'tira-cli', 'send-form'\]/);
  assert.match(app, /function ajustarCompositor\(\) \{\n  pintarCompactando\(\);/, 'se decide en cada repintado del chat');
  assert.match(app, /renderAgents\(\);\n    pintarCompactando\(\);/, 'y en cada sondeo, aunque el abierto se borre');
});

test('el boton Compactar ya no borra su icono al pulsarlo', () => {
  const app = leer('public/app.js');
  const f = app.slice(app.indexOf("$('#compactar').onclick"), app.indexOf("$('#reset-session').onclick"));
  assert.doesNotMatch(f, /textContent/);
});

test('Sistema: boton Compactar, capa sobre la conversacion y Detener por encima', () => {
  const html = leer('public/sistema.html');
  assert.match(html, /<link rel="stylesheet" href="\/compactando\.css">/);
  const b = html.indexOf('id="compactar"');
  assert.ok(b > 0 && b < html.indexOf('id="renombrar"'), 'en la barra, antes de Renombrar');
  assert.match(html, /id="compactar" type="button" disabled/, 'apagado hasta saber si hay conversacion');
  assert.match(html, /id="compactando" class="compactando" hidden role="status" aria-live="polite"/);
  assert.match(html, /main\{[^}]*position:relative\}/, 'la capa se coloca dentro del chat');
  assert.match(html, /main \.estado\{position:relative;z-index:7\}/, 'Detener queda por encima de la capa');

  const js = leer('public/sistema.js');
  assert.match(js, /\$\('#compactar'\)\.onclick = compactar/);
  assert.match(js, /api\(`\/api\/sistema\/chats\/\$\{estado\.chat\.id\}\/compactar`, \{ method: 'POST' \}\)/);
  assert.match(js, /\$\('#compactar'\)\.disabled = !hay \|\| trabajando \|\| !!c\.archived \|\| !sesion/);
  const f = js.slice(js.indexOf('function pintarCompactando'), js.indexOf('function ticCompactando'));
  assert.match(f, /t\.tipo === 'compactar'/);
  assert.match(f, /e\.inert = true/);
  assert.match(f, /e\.inert = false/);
  assert.match(js, /pintarEstado\(\);\n    pintarCompactando\(\);/, 'en cada sondeo');
  assert.match(js, /compacta \? 'COMPACTANDO' : 'TRABAJANDO'/);
});

test('los estilos de la capa son un archivo compartido y van en la cache', () => {
  assert.doesNotMatch(leer('public/style.css'), /\.compactando\{/, 'no duplicados en style.css');
  assert.match(leer('public/index.html'), /<link rel="stylesheet" href="\/compactando\.css">/);
  assert.match(leer('public/sw.js'), /'\/compactando\.css'/);
});

test('la animacion respeta «reducir movimiento» y usa los colores del tema', () => {
  const css = leer('public/compactando.css');
  assert.match(css, /\.compactando\[hidden\]\{display:none\}/);
  assert.match(css, /@keyframes cmp-aprieta/);
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{\.compactando,\.cmp-anillo,\.cmp-pila i\{animation:none\}\}/);
  assert.match(css, /\.cmp-anillo\{[^}]*var\(--accent/);
});

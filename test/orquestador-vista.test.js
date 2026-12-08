'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fuente = fs.readFileSync(path.join(__dirname, '../public/orquestador.js'), 'utf8');

function panel() {
  const elementos = new Map(), llamadas = [];
  function elemento() {
    return { hidden: false, value: '', disabled: false, eventos: {}, atributos: {}, hijos: [],
      scrollHeight: 100, scrollTop: 0, clientHeight: 100,
      classList: { toggle() {} }, setAttribute(k, v) { this.atributos[k] = v; },
      removeAttribute(k) { delete this[k]; }, addEventListener(k, fn) { this.eventos[k] = fn; },
      replaceChildren(...hijos) { this.hijos = hijos; }, append(...hijos) { this.hijos.push(...hijos); }, focus() {}
    };
  }
  const $ = id => { if (!elementos.has(id)) elementos.set(id, elemento()); return elementos.get(id); };
  $('#tab-web').hidden = true;
  const contexto = vm.createContext({ $, URL, Promise, encodeURIComponent,
    proyectoId: 'uno', modo: 'real', ultimoTablero: { agentes: [{ id: 'jefe-uno', esArquitecto: true }] },
    location: { origin: 'https://panel.test' }, document: { hidden: false, activeElement: null, querySelector: $, createElement: elemento },
    setInterval() { return 1; }, clearInterval() {}, aplicarInspectorOculto() {}, registrar() {},
    peticion: async (ruta, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      llamadas.push({ ruta, body });
      if (ruta.includes('/messages')) return { messages: [{ id: 1, role: 'assistant', body: 'Hola' }], status: 'idle' };
      return body?.accion === 'ir' ? { abierto: true, url: body.url, width: 1200, height: 800 }
        : body?.accion === 'cerrar' ? { abierto: false }
        : { abierto: true, url: 'https://app.test/', titulo: 'Aplicación', width: 1200, height: 800 };
    }
  });
  vm.runInContext(fuente.slice(fuente.indexOf('let vistaWebEstado'), fuente.indexOf('// ----------------------------------------------------------- navegador de archivos')), contexto);
  return { $, contexto, llamadas };
}

test('abre una URL de aplicación con query y conserva el borrador entre pestañas', async () => {
  const { $, contexto, llamadas } = panel();
  $('#archivos-contenido').value = 'sin guardar';
  $('#vista-web-ruta').value = 'https://app.test/login?next=%2Fpanel';
  await contexto.cargarVistaWeb();
  assert.equal(llamadas[0].ruta, '/api/projects/uno/navegador');
  assert.equal(llamadas[0].body.url, 'https://app.test/login?next=%2Fpanel');
  contexto.mostrarTabArchivos(true);
  contexto.mostrarTabArchivos(false);
  assert.equal($('#archivos-contenido').value, 'sin guardar');
  assert.equal($('#tab-web').hidden, true);
});

test('rechaza protocolos ejecutables y credenciales antes de llamar a la API', async () => {
  const { $, contexto, llamadas } = panel();
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:password@app.test/']) {
    $('#vista-web-ruta').value = url;
    await contexto.cargarVistaWeb();
  }
  assert.equal(llamadas.length, 0);
});

test('al cambiar de proyecto no se envían teclas pendientes a otra sesión', async () => {
  const { contexto, llamadas } = panel();
  const pendiente = contexto.enviarAccionWeb({ accion: 'texto', texto: 'no cruzar proyectos' });
  contexto.proyectoId = 'dos';
  contexto.reiniciarVistaWeb();
  await pendiente;
  assert.equal(llamadas.length, 0);
});

test('el chat del jefe envía al canal de usuario y comparte el contexto del navegador', async () => {
  const { $, contexto, llamadas } = panel();
  await contexto.abrirChatJefe();
  assert.equal($('#chat-jefe').hidden, false);
  assert.equal($('.inspector-content').hidden, true);
  contexto.pintarVistaWeb({ abierto: true, url: 'https://app.test/' });
  $('#chat-jefe-texto').value = 'Revisa el login';
  await $('#chat-jefe-form').eventos.submit({ preventDefault() {} });
  const envio = llamadas.find(c => c.body?.conversation === 'user');
  assert.equal(envio.ruta, '/api/agents/jefe-uno/messages');
  assert.match(envio.body.text, /^Revisa el login/);
  assert.match(envio.body.text, /misma sesión/);
  assert.equal($('#chat-jefe-texto').value, '');
});

test('los borradores de chat quedan asociados a cada jefe', async () => {
  const { $, contexto } = panel();
  await contexto.abrirChatJefe('jefe-uno');
  $('#chat-jefe-texto').value = 'borrador del primer proyecto';
  contexto.cerrarChatJefe();
  await contexto.abrirChatJefe('jefe-dos');
  assert.equal($('#chat-jefe-texto').value, '');
  contexto.cerrarChatJefe();
  await contexto.abrirChatJefe('jefe-uno');
  assert.equal($('#chat-jefe-texto').value, 'borrador del primer proyecto');
});

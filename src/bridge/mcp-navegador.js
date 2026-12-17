#!/usr/bin/env node
'use strict';
/**
 * Servidor MCP del navegador del chat de sistema (stdio, JSON-RPC por lineas).
 *
 * Da al agente ojos y manos en el Chrome propio de Sistema (src/navegador.js):
 * abrir, ver la pagina con sus elementos numerados, clic, escribir, teclas,
 * desplazar, elegir en listas, capturas, pestanas, atras y esperar.
 *
 * - Siempre actua sobre la pestana activa (la mas reciente): la misma que ve
 *   el usuario. Si Chrome no esta abierto, lo abre.
 * - Los numeros de navegador_ver son atributos data-cc-ref puestos en la
 *   pagina: valen hasta que la pagina cambie; si no se encuentran, hay que
 *   volver a mirar.
 * - Las contrasenas nunca se leen: un campo de contrasena sale como tal, sin
 *   su valor.
 *
 * Entorno: V4_NAVEGADOR_BIN (chrome.exe o msedge.exe), V4_NAVEGADOR_PERFIL.
 */
const nav = require('../navegador');

const PROTOCOL_VERSION = '2024-11-05';
// Si la variable viene (aunque vacia) manda ella: vacia = sin navegador.
const BIN = 'V4_NAVEGADOR_BIN' in process.env ? process.env.V4_NAVEGADOR_BIN : nav.rutaNavegador({});
const PERFIL = process.env.V4_NAVEGADOR_PERFIL || nav.dirPerfil({});
const MAX_ELEMENTOS = 300;
const MAX_TEXTO = 12000;
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

const TOOLS = [
  {
    name: 'navegador_abrir',
    description: 'Abre una direccion en la pestana activa del navegador del usuario (Chrome con su perfil y sus sesiones iniciadas; el usuario lo ve en su pantalla). Con nueva_pestana=true la abre en otra pestana. Despues usa navegador_ver para leerla.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Direccion; sin https:// se anade.' }, nueva_pestana: { type: 'boolean' } }, required: ['url'] }
  },
  {
    name: 'navegador_ver',
    description: 'Lee la pagina de la pestana activa: titulo, direccion, elementos con los que se puede interactuar numerados [n] (enlaces, botones, campos, listas…) y el texto visible. Usa esos numeros en navegador_clic, navegador_escribir y navegador_seleccionar. Vuelve a llamarla cuando la pagina cambie.',
    inputSchema: { type: 'object', properties: { solo_elementos: { type: 'boolean', description: 'true: sin el texto de la pagina.' } } }
  },
  {
    name: 'navegador_clic',
    description: 'Hace clic (raton de verdad) en un elemento: por su numero de navegador_ver (ref), por un texto visible (texto) o en coordenadas de la captura (x, y).',
    inputSchema: { type: 'object', properties: { ref: { type: 'integer' }, texto: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, doble: { type: 'boolean' } } }
  },
  {
    name: 'navegador_escribir',
    description: 'Escribe texto. Con ref, primero hace clic en ese campo y (salvo limpiar=false) borra lo que tenia; sin ref, escribe donde este el cursor. Con enviar=true pulsa Enter al final.',
    inputSchema: { type: 'object', properties: { texto: { type: 'string' }, ref: { type: 'integer' }, limpiar: { type: 'boolean' }, enviar: { type: 'boolean' } }, required: ['texto'] }
  },
  {
    name: 'navegador_tecla',
    description: 'Pulsa una tecla o combinacion: Enter, Tab, Escape, Backspace, Delete, ArrowDown, ArrowUp, ArrowLeft, ArrowRight, PageDown, PageUp, Home, End, Space, o con modificadores como ctrl+a, ctrl+Enter, shift+Tab.',
    inputSchema: { type: 'object', properties: { tecla: { type: 'string' }, veces: { type: 'integer' } }, required: ['tecla'] }
  },
  {
    name: 'navegador_desplazar',
    description: 'Desplaza la pagina: direccion abajo o arriba, cantidad en pantallas (por defecto 1). Con ref, lleva ese elemento a la vista.',
    inputSchema: { type: 'object', properties: { direccion: { type: 'string', enum: ['abajo', 'arriba'] }, cantidad: { type: 'number' }, ref: { type: 'integer' } } }
  },
  {
    name: 'navegador_seleccionar',
    description: 'Elige una opcion de una lista desplegable (<select>) por su numero (ref) y el texto o valor de la opcion.',
    inputSchema: { type: 'object', properties: { ref: { type: 'integer' }, opcion: { type: 'string' } }, required: ['ref', 'opcion'] }
  },
  {
    name: 'navegador_captura',
    description: 'Devuelve una captura de lo que se ve ahora en la pestana activa (imagen). Util para paginas con mucho grafico o cuando navegador_ver no basta. Las coordenadas de la imagen valen para navegador_clic con x, y.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'navegador_pestanas',
    description: 'Pestanas del navegador. accion: listar (por defecto), cambiar (numero), nueva (url opcional) o cerrar (numero).',
    inputSchema: { type: 'object', properties: { accion: { type: 'string', enum: ['listar', 'cambiar', 'nueva', 'cerrar'] }, numero: { type: 'integer' }, url: { type: 'string' } } }
  },
  {
    name: 'navegador_atras',
    description: 'Vuelve a la pagina anterior de la pestana activa.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'navegador_esperar',
    description: 'Espera: hasta que aparezca un texto en la pagina (texto, hasta 30 s) o un numero de segundos (segundos, hasta 30).',
    inputSchema: { type: 'object', properties: { texto: { type: 'string' }, segundos: { type: 'number' } } }
  }
];

// ------------------------------------------------------------ conexion

let puerto = null;
async function chrome() {
  puerto = await nav.asegurar({ bin: BIN, perfil: PERFIL });
  return puerto;
}

async function pestanaActiva() {
  const p = await chrome();
  let [t] = await nav.pestanas(p);
  if (!t) t = await nav.nuevaPestana(p);
  return t;
}

/** Abre una sesion CDP con la pestana activa, ejecuta fn y la cierra. */
async function conPestana(fn) {
  const t = await pestanaActiva();
  const s = await nav.conectar(t.webSocketDebuggerUrl);
  try { return await fn(s, t); } finally { s.close(); }
}

async function evaluar(s, expr) {
  const r = await s.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'error en la pagina');
  return r.result ? r.result.value : undefined;
}

/** Tras una accion que puede navegar: un momento y luego hasta que cargue. */
async function asentar(s, ms = 600) {
  await pausa(ms);
  for (let i = 0; i < 40; i++) {
    let estado;
    try { estado = await evaluar(s, 'document.readyState'); } catch { estado = null; }
    if (estado === 'complete' || estado === 'interactive') return;
    await pausa(250);
  }
}

async function resumen(s) {
  const r = await evaluar(s, '({ t: document.title, u: location.href })').catch(() => null);
  return r ? `Pagina: ${r.t || '(sin titulo)'} — ${r.u}` : '';
}

// ------------------------------------------------------- dentro de la pagina

// Marca los elementos con los que se puede interactuar (data-cc-ref) y los
// describe. Corre dentro de la pagina: no puede usar nada de este archivo.
const VER = `(() => {
  const MAX = ${MAX_ELEMENTOS}, MAXT = ${MAX_TEXTO};
  for (const e of document.querySelectorAll('[data-cc-ref]')) e.removeAttribute('data-cc-ref');
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=option],[role=switch],[role=textbox],[role=combobox],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  const vh = innerHeight, vw = innerWidth;
  const limpia = (s, n) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, n);
  const out = []; let n = 0, fuera = 0;
  for (const e of document.querySelectorAll(sel)) {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const st = getComputedStyle(e);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
    if (n >= MAX) { fuera++; continue; }
    n++;
    e.setAttribute('data-cc-ref', String(n));
    const tag = e.tagName.toLowerCase();
    const rol = e.getAttribute('role');
    const tipo = tag === 'input' ? 'campo[' + (e.type || 'text') + ']' : tag === 'textarea' ? 'campo[texto]' : tag === 'select' ? 'lista' : tag === 'a' ? 'enlace' : tag === 'button' ? 'boton' : (rol || (e.isContentEditable ? 'editable' : tag));
    const nombre = limpia(e.getAttribute('aria-label') || (tag === 'select' ? '' : e.innerText) || e.getAttribute('placeholder') || e.title || e.getAttribute('alt') || e.name || (e.type === 'submit' || e.type === 'button' ? e.value : ''), 90);
    const x = [];
    if (tag === 'input' || tag === 'textarea') {
      if (e.type === 'password') x.push('(contraseña)');
      else if (e.type === 'checkbox' || e.type === 'radio') x.push(e.checked ? 'marcado' : 'sin marcar');
      else if (e.value) x.push('valor="' + limpia(e.value, 70) + '"');
      if (e.placeholder && nombre !== limpia(e.placeholder, 90)) x.push('pista="' + limpia(e.placeholder, 50) + '"');
    }
    if (tag === 'select') x.push('elegida="' + limpia(e.selectedOptions[0] && e.selectedOptions[0].text, 50) + '" opciones: ' + [...e.options].slice(0, 12).map((o) => limpia(o.text, 30)).join(' | '));
    if (tag === 'a') { const h = e.getAttribute('href') || ''; if (!/^(#|javascript:)/.test(h)) x.push('-> ' + limpia(h, 90)); }
    if (e.getAttribute('aria-checked') === 'true' || e.getAttribute('aria-selected') === 'true') x.push('marcado');
    if (e.disabled || e.getAttribute('aria-disabled') === 'true') x.push('desactivado');
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) x.push('(fuera de vista)');
    out.push('[' + n + '] ' + tipo + ' «' + nombre + '»' + (x.length ? ' ' + x.join(' ') : ''));
  }
  const texto = String((document.body && document.body.innerText) || '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  return { titulo: document.title, url: location.href, elementos: out, sobran: fuera, texto: texto.slice(0, MAXT), cortado: texto.length > MAXT,
    desplazamiento: Math.round(scrollY) + ' de ' + Math.max(0, document.documentElement.scrollHeight - vh) };
})()`;

const elemento = (ref) => `document.querySelector('[data-cc-ref="${Number(ref)}"]')`;

/** Centro de un elemento, despues de traerlo a la vista. */
async function centroDe(s, ref) {
  const r = await evaluar(s, `(() => { const e = ${elemento(ref)}; if (!e) return null;
    e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  if (!r) throw new Error(`No encuentro el elemento [${ref}]: la pagina cambio. Vuelve a llamar a navegador_ver.`);
  return r;
}

async function clicEn(s, x, y, veces = 1) {
  await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  for (let c = 1; c <= veces; c++) {
    await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: c });
    await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: c });
  }
}

const TECLAS = {
  enter: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowdown: ['ArrowDown', 'ArrowDown', 40], arrowup: ['ArrowUp', 'ArrowUp', 38], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  pagedown: ['PageDown', 'PageDown', 34], pageup: ['PageUp', 'PageUp', 33], home: ['Home', 'Home', 36], end: ['End', 'End', 35]
};
const MODIF = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };

async function tecla(s, combinacion) {
  const partes = String(combinacion).split('+').map((x) => x.trim()).filter(Boolean);
  const base = partes.pop();
  let modifiers = 0;
  for (const m of partes) {
    if (!MODIF[m.toLowerCase()]) throw new Error(`Modificador desconocido: ${m}`);
    modifiers |= MODIF[m.toLowerCase()];
  }
  let key, code, kc, text;
  const t = TECLAS[base.toLowerCase()];
  if (t) [key, code, kc, text] = t;
  else if (base.length === 1) {
    key = base; const may = base.toUpperCase();
    code = /[a-z]/i.test(base) ? 'Key' + may : /\d/.test(base) ? 'Digit' + base : '';
    kc = may.charCodeAt(0); text = base;
  } else throw new Error(`Tecla desconocida: ${base}`);
  if (modifiers & (MODIF.ctrl | MODIF.alt | MODIF.meta)) text = undefined;
  await s.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc, modifiers, text, unmodifiedText: text });
  await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc, modifiers });
}

function url(u) {
  const t = String(u || '').trim();
  if (!t) throw new Error('falta la direccion');
  return /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : 'https://' + t;
}

// ------------------------------------------------------------ herramientas

async function callTool(name, a) {
  switch (name) {
    case 'navegador_abrir': {
      const destino = url(a.url);
      if (a.nueva_pestana) {
        const p = await chrome();
        await nav.nuevaPestana(p, destino);
        await pausa(800);
        return conPestana(async (s) => { await asentar(s, 0); return `Abierta en una pestana nueva. ${await resumen(s)}`; });
      }
      return conPestana(async (s) => {
        await s.send('Page.navigate', { url: destino });
        await asentar(s);
        return `Abierta. ${await resumen(s)}\nUsa navegador_ver para leerla.`;
      });
    }
    case 'navegador_ver':
      return conPestana(async (s) => {
        const v = await evaluar(s, VER);
        const partes = [`Titulo: ${v.titulo || '(sin titulo)'}`, `Direccion: ${v.url}`, `Desplazamiento vertical: ${v.desplazamiento} px`, '',
          `Elementos (${v.elementos.length}${v.sobran ? `, y ${v.sobran} mas sin numerar: desplaza y vuelve a mirar` : ''}):`, ...v.elementos];
        if (!a.solo_elementos) partes.push('', 'Texto visible' + (v.cortado ? ' (cortado)' : '') + ':', v.texto || '(vacio)');
        return partes.join('\n');
      });
    case 'navegador_clic':
      return conPestana(async (s) => {
        let x = a.x, y = a.y, que;
        if (a.ref) { ({ x, y } = await centroDe(s, a.ref)); que = `[${a.ref}]`; }
        else if (a.texto) {
          const ref = await evaluar(s, `(() => { ${VER}; const q = ${JSON.stringify(String(a.texto).toLowerCase())};
            const l = [...document.querySelectorAll('[data-cc-ref]')];
            const e = l.find((e) => (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().toLowerCase() === q)
              || l.find((e) => (e.innerText || e.value || e.getAttribute('aria-label') || '').toLowerCase().includes(q));
            return e ? Number(e.getAttribute('data-cc-ref')) : null; })()`);
          if (!ref) throw new Error(`No hay ningun elemento con el texto «${a.texto}». Usa navegador_ver.`);
          ({ x, y } = await centroDe(s, ref)); que = `«${a.texto}»`;
        } else if (typeof x === 'number' && typeof y === 'number') que = `(${x}, ${y})`;
        else throw new Error('Indica ref, texto o x e y.');
        await clicEn(s, x, y, a.doble ? 2 : 1);
        await asentar(s);
        return `Clic en ${que}. ${await resumen(s)}`;
      });
    case 'navegador_escribir':
      return conPestana(async (s) => {
        if (a.ref) {
          const { x, y } = await centroDe(s, a.ref);
          await clicEn(s, x, y);
          if (a.limpiar !== false) {
            await evaluar(s, `(() => { const e = ${elemento(a.ref)}; if (!e) return;
              if ('select' in e && typeof e.select === 'function') e.select();
              else if (e.isContentEditable) { const r = document.createRange(); r.selectNodeContents(e); const sl = getSelection(); sl.removeAllRanges(); sl.addRange(r); } })()`);
            await s.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
            await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
          }
        }
        await s.send('Input.insertText', { text: String(a.texto) });
        if (a.enviar) { await tecla(s, 'Enter'); await asentar(s); }
        return `Escrito${a.ref ? ` en [${a.ref}]` : ''}${a.enviar ? ' y enviado con Enter' : ''}. ${await resumen(s)}`;
      });
    case 'navegador_tecla':
      return conPestana(async (s) => {
        const veces = Math.min(50, Math.max(1, a.veces || 1));
        for (let i = 0; i < veces; i++) await tecla(s, a.tecla);
        await asentar(s, 300);
        return `Pulsada ${a.tecla}${veces > 1 ? ` ${veces} veces` : ''}. ${await resumen(s)}`;
      });
    case 'navegador_desplazar':
      return conPestana(async (s) => {
        if (a.ref) { await centroDe(s, a.ref); return `[${a.ref}] a la vista.`; }
        const { w, h } = await evaluar(s, '({ w: innerWidth, h: innerHeight })');
        const dy = Math.round(h * 0.85 * (a.cantidad || 1)) * (a.direccion === 'arriba' ? -1 : 1);
        await s.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: w / 2, y: h / 2, deltaX: 0, deltaY: dy });
        await pausa(400);
        const pos = await evaluar(s, `Math.round(scrollY) + ' de ' + Math.max(0, document.documentElement.scrollHeight - innerHeight)`);
        return `Desplazado ${a.direccion === 'arriba' ? 'arriba' : 'abajo'}. Posicion: ${pos} px.`;
      });
    case 'navegador_seleccionar':
      return conPestana(async (s) => {
        const r = await evaluar(s, `(() => { const e = ${elemento(a.ref)}; if (!e) return 'no';
          if (e.tagName !== 'SELECT') return 'noselect';
          const q = ${JSON.stringify(String(a.opcion).toLowerCase())};
          const o = [...e.options].find((o) => o.text.trim().toLowerCase() === q || o.value.toLowerCase() === q)
            || [...e.options].find((o) => o.text.toLowerCase().includes(q));
          if (!o) return 'sinopcion';
          e.value = o.value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));
          return o.text.trim(); })()`);
        if (r === 'no') throw new Error(`No encuentro [${a.ref}]. Vuelve a llamar a navegador_ver.`);
        if (r === 'noselect') throw new Error(`[${a.ref}] no es una lista desplegable: usa navegador_clic.`);
        if (r === 'sinopcion') throw new Error(`[${a.ref}] no tiene la opcion «${a.opcion}».`);
        await asentar(s, 300);
        return `Elegida «${r}» en [${a.ref}].`;
      });
    case 'navegador_captura':
      return conPestana(async (s) => {
        const { data } = await s.send('Page.captureScreenshot', { format: 'jpeg', quality: 65 });
        return { imagen: data, texto: `Captura de la pestana activa. ${await resumen(s)}` };
      });
    case 'navegador_pestanas': {
      const p = await chrome();
      const l = await nav.pestanas(p);
      const accion = a.accion || 'listar';
      const de = (n) => { const t = l[Number(n) - 1]; if (!t) throw new Error(`No hay pestana ${n}.`); return t; };
      if (accion === 'nueva') { await nav.nuevaPestana(p, a.url ? url(a.url) : 'about:blank'); await pausa(800); }
      else if (accion === 'cambiar') { await fetch(`http://127.0.0.1:${p}/json/activate/${de(a.numero).id}`); await pausa(300); }
      else if (accion === 'cerrar') { await fetch(`http://127.0.0.1:${p}/json/close/${de(a.numero).id}`); await pausa(300); }
      const ahora = await nav.pestanas(p);
      return [`Pestanas (la 1 es la activa):`, ...ahora.map((t, i) => `${i + 1}. ${t.title || '(sin titulo)'} — ${t.url}`)].join('\n');
    }
    case 'navegador_atras':
      return conPestana(async (s) => {
        await evaluar(s, 'history.back()');
        await asentar(s, 800);
        return `Atras. ${await resumen(s)}`;
      });
    case 'navegador_esperar':
      return conPestana(async (s) => {
        if (a.texto) {
          const q = String(a.texto).toLowerCase();
          for (let i = 0; i < 60; i++) {
            const hay = await evaluar(s, `String(document.body && document.body.innerText || '').toLowerCase().includes(${JSON.stringify(q)})`).catch(() => false);
            if (hay) return `Ya aparece «${a.texto}». ${await resumen(s)}`;
            await pausa(500);
          }
          return `«${a.texto}» no aparecio en 30 s. ${await resumen(s)}`;
        }
        await pausa(Math.min(30, Math.max(0, Number(a.segundos) || 1)) * 1000);
        return `Esperado. ${await resumen(s)}`;
      });
    default:
      throw new Error(`Herramienta desconocida: ${name}`);
  }
}

// ---------------------------------------------------------------- protocolo

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'codex-web-navegador', version: '1.0.0' }
    } });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    try {
      const r = await callTool(params?.name, params?.arguments || {});
      const content = r && r.imagen
        ? [{ type: 'image', data: r.imagen, mimeType: 'image/jpeg' }, { type: 'text', text: r.texto }]
        : [{ type: 'text', text: String(r) }];
      return send({ jsonrpc: '2.0', id, result: { content } });
    } catch (err) {
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true } });
    }
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Metodo no soportado: ${method}` } });
}

if (require.main === module) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      handle(msg).catch((err) => {
        if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
      });
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

module.exports = { TOOLS, callTool, VER };

'use strict';
/**
 * Diagramas del chat: un bloque ```mermaid se ve dibujado, no como codigo.
 * Lo usan el chat de los especialistas (formatearCuerpo, app.js) y el de Sistema.
 *
 * El texto viene de un modelo y no se puede confiar en el. Mermaid lo limpia
 * (securityLevel strict) y ademas el dibujo se pone como IMAGEN (<img> con el
 * SVG en un data:), donde el navegador no ejecuta scripts ni pide nada fuera.
 *
 * La libreria (2,7 MB, en /vendor/) solo se carga con el primer diagrama.
 */
(function (raiz) {
  const LIBRERIA = '/vendor/mermaid-13.0.0/mermaid.min.js';
  const hechos = new Map();   // tema + codigo -> {src, ancho, alto} | {error}; los chats se repintan a menudo
  const enMarcha = new Map(); // lo mismo, mientras se dibuja
  const MAX_HECHOS = 80;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hayDom = typeof document !== 'undefined';
  const tema = () => (hayDom && document.documentElement.dataset.tema) || '';
  const clave = (codigo) => `${tema()}\n${codigo}`;

  const esDiagrama = (idioma) => String(idioma || '').toLowerCase() === 'mermaid';

  function lienzo(r) {
    if (!r) return '<span class="dg-espera">Dibujando…</span>';
    if (r.error) return `<span class="dg-aviso">No se pudo dibujar este diagrama: ${esc(r.error)}</span>`;
    return `<img class="dg-img" src="${r.src}" width="${r.ancho}" height="${r.alto}" alt="Diagrama. El texto está en el botón Código." title="Pulsa para ampliar">`;
  }

  /** La caja del diagrama. Si ya se dibujo antes sale con la imagen puesta, sin parpadeo. */
  function html(codigo) {
    const r = hechos.get(clave(codigo));
    const mal = !!(r && r.error);
    // Sin saltos entre etiquetas: el texto del chat va con white-space:pre-wrap.
    return `<div class="bloque diagrama${mal ? ' dg-mal' : ''}"${r ? ` data-dg="${esc(tema())}"` : ''}>`
      + '<div class="bloque-cab"><span>diagrama</span><span class="bloque-botones">'
      + '<button type="button" class="dg-ampliar" title="Ver el diagrama en grande">⤢ Ampliar</button>'
      + '<button type="button" class="dg-copiar" title="Copiar como imagen (para pegar en WhatsApp, Word…)">📷 Copiar</button>'
      + '<button type="button" class="dg-bajar" title="Descargar como imagen PNG">⇩ PNG</button>'
      + '<button type="button" class="dg-ver" title="Ver u ocultar el texto del diagrama">Código</button></span></div>'
      + `<div class="dg-lienzo">${lienzo(r)}</div>`
      + `<pre class="dg-codigo"${mal ? '' : ' hidden'}><code>${esc(codigo)}</code></pre></div>`;
  }

  const api = { html, esDiagrama, LIBRERIA };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  raiz.Diagramas = api;

  // ------------------------------------------------------------- dibujar

  let carga = null;
  function cargar() {
    if (raiz.mermaid) return Promise.resolve();
    carga = carga || new Promise((ok, mal) => {
      const s = document.createElement('script');
      s.src = LIBRERIA;
      s.onload = () => ok();
      s.onerror = () => { carga = null; s.remove(); mal(new Error('no se pudo cargar el programa que dibuja')); };
      document.head.appendChild(s);
    });
    return carga;
  }

  /** Colores del tema en hexadecimal, ya mezclados con el fondo (Mermaid no entiende var() ni transparencias). */
  function paleta() {
    const css = getComputedStyle(document.documentElement);
    const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
    const v = (n, por) => (css.getPropertyValue(n) || '').trim() || por;
    const capas = (...cs) => {
      ctx.globalAlpha = 1;
      for (const c of cs) { const [color, a] = Array.isArray(c) ? c : [c, 1]; ctx.globalAlpha = a; ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); }
      return '#' + [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((n) => n.toString(16).padStart(2, '0')).join('');
    };
    const fondo = capas(v('--bg', '#0f1115'));
    const texto = capas(fondo, v('--fg', '#e6e9ef'));
    const acento = capas(fondo, v('--accent', '#5b9dff'));
    const acento2 = capas(fondo, v('--accent2', acento));
    const luz = (h) => [1, 3, 5].reduce((s, i, k) => s + parseInt(h.slice(i, i + 2), 16) * [0.299, 0.587, 0.114][k], 0);
    const mezcla = (c, a) => capas(fondo, [c, a]);
    return { fondo, texto, acento, oscuro: luz(fondo) < 128, linea: mezcla(texto, 0.6),
      caja: mezcla(acento, 0.16), caja2: mezcla(acento2, 0.16), borde2: acento2, grupo: mezcla(texto, 0.05), bordeGrupo: mezcla(texto, 0.25) };
  }

  function configurar() {
    const p = paleta();
    raiz.mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'base',
      fontFamily: '"Segoe UI", system-ui, Roboto, Arial, sans-serif',
      // Etiquetas como texto SVG, no HTML: asi la imagen se puede copiar y descargar.
      htmlLabels: false, flowchart: { htmlLabels: false, useMaxWidth: false }, sequence: { useMaxWidth: false }, er: { useMaxWidth: false }, state: { useMaxWidth: false },
      // Lo que un diagrama no puede cambiar con %%{init}%%.
      secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'theme', 'themeVariables', 'themeCSS', 'fontFamily', 'htmlLabels'],
      themeVariables: {
        darkMode: p.oscuro, background: p.fondo, fontSize: '14px',
        primaryColor: p.caja, primaryTextColor: p.texto, primaryBorderColor: p.acento,
        secondaryColor: p.caja2, secondaryTextColor: p.texto, secondaryBorderColor: p.borde2,
        tertiaryColor: p.grupo, tertiaryTextColor: p.texto, tertiaryBorderColor: p.bordeGrupo,
        mainBkg: p.caja, nodeBorder: p.acento, nodeTextColor: p.texto, textColor: p.texto, titleColor: p.texto,
        lineColor: p.linea, clusterBkg: p.grupo, clusterBorder: p.bordeGrupo, edgeLabelBackground: p.fondo,
        actorBkg: p.caja, actorBorder: p.acento, actorTextColor: p.texto, actorLineColor: p.linea,
        signalColor: p.linea, signalTextColor: p.texto, labelTextColor: p.texto, loopTextColor: p.texto,
        noteBkgColor: p.caja2, noteTextColor: p.texto, noteBorderColor: p.borde2,
        attributeBackgroundColorOdd: p.fondo, attributeBackgroundColorEven: p.grupo
      }
    });
  }

  function comoImagen(svg) {
    let nodo = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    if (nodo.nodeName !== 'svg') nodo = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
    const caja = (nodo.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    const ancho = Math.ceil(caja[2]) || 600;
    const alto = Math.ceil(caja[3]) || 400;
    nodo.setAttribute('width', ancho);
    nodo.setAttribute('height', alto);
    // Solo el tamaño: en ese style van tambien los colores (Mermaid 13 los pone como variables).
    for (const p of ['max-width', 'width', 'height']) nodo.style.removeProperty(p);
    return { src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(nodo)).replace(/'/g, '%27'), ancho, alto };
  }

  let turno = Promise.resolve();
  let n = 0;
  /** Dibuja de uno en uno: la configuracion de Mermaid (los colores) es global. */
  function dibujar(codigo) {
    const k = clave(codigo);
    if (hechos.has(k)) return Promise.resolve(hechos.get(k));
    if (enMarcha.has(k)) return enMarcha.get(k);
    const p = turno.then(async () => {
      let r;
      let guardar = true;
      try {
        await cargar().catch((e) => { guardar = false; throw e; });   // sin red: se reintenta la proxima vez
        configurar();
        r = comoImagen((await raiz.mermaid.render(`dg-${Date.now()}-${++n}`, codigo)).svg);
      } catch (e) {
        r = { error: String((e && e.message) || e).split('\n')[0].slice(0, 200) };
      }
      enMarcha.delete(k);
      if (guardar) {
        hechos.set(k, r);
        if (hechos.size > MAX_HECHOS) hechos.delete(hechos.keys().next().value);
      }
      return r;
    });
    turno = p;
    enMarcha.set(k, p);
    return p;
  }

  const codigoDe = (caja) => caja.querySelector('.dg-codigo code').textContent;

  function contenedorConScroll(nodo) {
    for (let x = nodo.parentElement; x; x = x.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(x).overflowY) && x.scrollHeight > x.clientHeight) return x;
    }
    return null;
  }

  async function pintar(caja) {
    const de = tema();
    caja.dataset.dg = de;
    const r = await dibujar(codigoDe(caja));
    if (!caja.isConnected || caja.dataset.dg !== de) return;
    // El dibujo es mas alto que el hueco: quien estaba al final del chat sigue al final.
    const sc = contenedorConScroll(caja);
    const alFinal = sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
    caja.classList.toggle('dg-mal', !!r.error);
    caja.querySelector('.dg-lienzo').innerHTML = lienzo(r);
    if (r.error) caja.querySelector('.dg-codigo').hidden = false;
    if (alFinal) sc.scrollTop = sc.scrollHeight;
  }

  const pendientes = () => document.querySelectorAll('.diagrama:not([data-dg])').forEach(pintar);
  new MutationObserver(pendientes).observe(document.documentElement, { childList: true, subtree: true });
  new MutationObserver(() => document.querySelectorAll('.diagrama').forEach(pintar))
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-tema'] });
  pendientes();

  // ------------------------------------------------------------- botones

  /** El dibujo en PNG, con el fondo del tema y al doble de tamaño (sin pasar de lo que admite un canvas). */
  async function png(img) {
    await img.decode();
    const w = Number(img.getAttribute('width'));
    const h = Number(img.getAttribute('height'));
    const margen = 16;
    const escala = Math.min(2, 8000 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round((w + margen * 2) * escala);
    c.height = Math.round((h + margen * 2) * escala);
    const ctx = c.getContext('2d');
    ctx.fillStyle = paleta().fondo;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, margen * escala, margen * escala, w * escala, h * escala);
    return new Promise((ok, mal) => c.toBlob((b) => (b ? ok(b) : mal(new Error('sin imagen'))), 'image/png'));
  }

  function avisar(boton, texto) {
    boton.dataset.texto = boton.dataset.texto || boton.textContent;
    boton.textContent = texto;
    clearTimeout(boton._t);
    boton._t = setTimeout(() => { boton.textContent = boton.dataset.texto; }, 1800);
  }

  async function bajar(boton, img) {
    const f = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await png(img));
    a.download = `diagrama-${f.getFullYear()}${p(f.getMonth() + 1)}${p(f.getDate())}-${p(f.getHours())}${p(f.getMinutes())}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    avisar(boton, '✓ Descargado');
  }

  async function copiar(boton, img) {
    try {
      if (!raiz.isSecureContext || !navigator.clipboard || !raiz.ClipboardItem) throw new Error('sin portapapeles de imagen');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png(img) })]);
      avisar(boton, '✓ Copiado');
    } catch { await bajar(boton, img); }
  }

  function ampliar(img) {
    const d = document.createElement('dialog');
    d.className = 'dg-modal';
    d.innerHTML = '<div class="dg-barra"><button type="button" data-z="menos" aria-label="Alejar">−</button><button type="button" data-z="mas" aria-label="Acercar">+</button>'
      + '<button type="button" data-z="ajustar">Ajustar</button><button type="button" data-z="cerrar">Cerrar</button></div><div class="dg-grande"></div>';
    const hueco = d.querySelector('.dg-grande');
    const copia = img.cloneNode();
    copia.removeAttribute('title');
    hueco.appendChild(copia);
    document.body.appendChild(d);
    d.showModal();
    const w = Number(img.getAttribute('width'));
    const h = Number(img.getAttribute('height'));
    const ajuste = () => Math.min((hueco.clientWidth - 24) / w, (hueco.clientHeight - 24) / h, 3);
    let z = ajuste();
    const aplicar = () => { copia.style.width = `${w * z}px`; copia.style.height = `${h * z}px`; };
    aplicar();
    d.addEventListener('click', (e) => {
      const b = e.target.closest('[data-z]');
      if (e.target === d || (b && b.dataset.z === 'cerrar')) { d.close(); return; }
      if (!b) return;
      z = b.dataset.z === 'ajustar' ? ajuste() : Math.min(6, Math.max(0.1, z * (b.dataset.z === 'mas' ? 1.3 : 1 / 1.3)));
      aplicar();
    });
    d.addEventListener('keydown', (e) => e.stopPropagation());
    d.addEventListener('close', () => d.remove());
  }

  document.addEventListener('click', (e) => {
    const boton = e.target.closest('.dg-ampliar, .dg-copiar, .dg-bajar, .dg-ver, .diagrama .dg-img');
    const caja = boton && boton.closest('.diagrama');
    if (!caja) return;
    e.preventDefault();
    e.stopPropagation();
    if (boton.classList.contains('dg-ver')) { const c = caja.querySelector('.dg-codigo'); c.hidden = !c.hidden; return; }
    const img = caja.querySelector('.dg-img');
    if (!img) { avisar(boton, 'Sin dibujo'); return; }
    if (boton.classList.contains('dg-copiar')) copiar(boton, img).catch(() => avisar(boton, 'No se pudo'));
    else if (boton.classList.contains('dg-bajar')) bajar(boton, img).catch(() => avisar(boton, 'No se pudo'));
    else ampliar(img);
  });
})(typeof window !== 'undefined' ? window : globalThis);

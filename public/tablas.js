'use strict';
/**
 * Botones de las tablas del chat (los pinta pintarTabla en app.js):
 *
 *  📷  Copia la tabla como IMAGEN PNG al portapapeles, con estilo de informe
 *      (fondo blanco, cabecera gris): se pega en Excel, Word, WhatsApp o un
 *      correo como una captura. Sale entera aunque tenga scroll o algo la
 *      tape, y a doble resolucion. Si el navegador no deja copiar imagenes
 *      (http, navegadores viejos) se descarga como .png.
 *
 *  ⧉ Excel  Copia la tabla como tabla (HTML + texto con tabuladores): en
 *      Excel cada dato cae en su celda.
 *
 * La imagen se dibuja a mano en un canvas con el texto de cada celda: no
 * depende de librerias ni de como se vea la tabla en pantalla.
 */
(function tablas() {
  const ESTILO = {
    fuente: '"Segoe UI", Calibri, Arial, sans-serif',
    tam: 13, linea: 18, padX: 12, padY: 7, maxCol: 440, margen: 1,
    fondo: '#ffffff', cabFondo: '#e9edf3', cabTexto: '#111827', texto: '#1f2937',
    cebra: '#f6f8fb', borde: '#cdd5df'
  };

  /** Cabecera, filas y alineacion de cada celda, leidas del DOM. */
  function leer(tabla) {
    const fila = (tr) => [...tr.children].map((c) => ({ texto: c.innerText.replace(/\s+/g, ' ').trim(), al: c.style.textAlign || 'left' }));
    return {
      cab: [...tabla.querySelectorAll('thead tr')].map(fila)[0] || [],
      filas: [...tabla.querySelectorAll('tbody tr')].map(fila)
    };
  }

  /** Parte un texto en lineas que quepan en `ancho` (por palabras; una palabra muy larga se corta). */
  function partir(ctx, texto, ancho) {
    if (!texto) return [''];
    const lineas = [];
    let actual = '';
    for (const palabra of texto.split(' ')) {
      const prueba = actual ? `${actual} ${palabra}` : palabra;
      if (ctx.measureText(prueba).width <= ancho) { actual = prueba; continue; }
      if (actual) lineas.push(actual);
      actual = palabra;
      while (ctx.measureText(actual).width > ancho && actual.length > 1) {
        let n = actual.length - 1;
        while (n > 1 && ctx.measureText(actual.slice(0, n)).width > ancho) n--;
        lineas.push(actual.slice(0, n));
        actual = actual.slice(n);
      }
    }
    lineas.push(actual);
    return lineas;
  }

  function dibujar(tabla) {
    const { cab, filas } = leer(tabla);
    const todas = [cab, ...filas];
    const ncol = Math.max(...todas.map((f) => f.length), 1);
    const E = ESTILO;
    const escala = Math.max(2, Math.min(3, window.devicePixelRatio || 1));
    const medidor = document.createElement('canvas').getContext('2d');
    const fuente = (negrita) => `${negrita ? '600 ' : ''}${E.tam}px ${E.fuente}`;

    // Ancho de cada columna: el texto mas largo, con un tope (lo demas se parte en lineas).
    const anchos = [];
    for (let c = 0; c < ncol; c++) {
      let max = 30;
      todas.forEach((f, i) => {
        medidor.font = fuente(i === 0);
        const t = (f[c] && f[c].texto) || '';
        max = Math.max(max, medidor.measureText(t).width);
      });
      anchos.push(Math.ceil(Math.min(max, E.maxCol)) + E.padX * 2);
    }
    // Lineas de cada celda y alto de cada fila.
    const celdas = todas.map((f, i) => {
      medidor.font = fuente(i === 0);
      return anchos.map((w, c) => partir(medidor, (f[c] && f[c].texto) || '', w - E.padX * 2));
    });
    const altos = celdas.map((f) => Math.max(...f.map((l) => l.length)) * E.linea + E.padY * 2);
    const ancho = anchos.reduce((a, b) => a + b, 0) + E.margen * 2;
    const alto = altos.reduce((a, b) => a + b, 0) + E.margen * 2;

    const lienzo = document.createElement('canvas');
    lienzo.width = Math.ceil(ancho * escala);
    lienzo.height = Math.ceil(alto * escala);
    const ctx = lienzo.getContext('2d');
    ctx.scale(escala, escala);
    ctx.fillStyle = E.fondo;
    ctx.fillRect(0, 0, ancho, alto);
    ctx.textBaseline = 'middle';

    let y = E.margen;
    celdas.forEach((f, i) => {
      const h = altos[i];
      ctx.fillStyle = i === 0 ? E.cabFondo : (i % 2 === 0 ? E.cebra : E.fondo);
      ctx.fillRect(E.margen, y, ancho - E.margen * 2, h);
      ctx.font = fuente(i === 0);
      ctx.fillStyle = i === 0 ? E.cabTexto : E.texto;
      let x = E.margen;
      f.forEach((lineas, c) => {
        const w = anchos[c];
        const al = (todas[i][c] && todas[i][c].al) || 'left';
        ctx.textAlign = al === 'right' ? 'right' : al === 'center' ? 'center' : 'left';
        const tx = al === 'right' ? x + w - E.padX : al === 'center' ? x + w / 2 : x + E.padX;
        lineas.forEach((l, k) => ctx.fillText(l, tx, y + E.padY + E.linea * k + E.linea / 2));
        x += w;
      });
      y += h;
      // Raya bajo cada fila; la de la cabecera, mas marcada.
      ctx.fillStyle = E.borde;
      ctx.fillRect(E.margen, y - (i === 0 ? 1.5 : 1), ancho - E.margen * 2, i === 0 ? 1.5 : 1);
    });
    // Borde exterior y separadores de columna.
    ctx.strokeStyle = E.borde;
    ctx.lineWidth = 1;
    ctx.strokeRect(E.margen - 0.5, E.margen - 0.5, ancho - E.margen * 2 + 1, alto - E.margen * 2 + 1);
    let x = E.margen;
    for (let c = 0; c < ncol - 1; c++) {
      x += anchos[c];
      ctx.beginPath(); ctx.moveTo(x + 0.5, E.margen); ctx.lineTo(x + 0.5, alto - E.margen); ctx.stroke();
    }
    return lienzo;
  }

  function avisar(boton, texto, ok = true) {
    const antes = boton.dataset.texto || boton.textContent;
    boton.dataset.texto = antes;
    boton.textContent = texto;
    boton.classList.toggle('hecho', ok);
    boton.classList.toggle('mal', !ok);
    clearTimeout(boton._t);
    boton._t = setTimeout(() => { boton.textContent = antes; boton.classList.remove('hecho', 'mal'); }, 1800);
  }

  function descargar(blob, nombre) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = nombre;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  async function copiarImagen(boton, tabla) {
    const lienzo = dibujar(tabla);
    const blob = new Promise((ok, mal) => lienzo.toBlob((b) => (b ? ok(b) : mal(new Error('sin imagen'))), 'image/png'));
    try {
      if (!window.isSecureContext || !navigator.clipboard || !window.ClipboardItem) throw new Error('sin portapapeles de imagen');
      // La promesa (no el blob ya hecho) va directa a ClipboardItem: Safari
      // exige que la escritura empiece dentro del clic.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      avisar(boton, '✓ Copiada');
    } catch {
      const f = new Date();
      const p = (n) => String(n).padStart(2, '0');
      descargar(await blob, `tabla-${f.getFullYear()}${p(f.getMonth() + 1)}${p(f.getDate())}-${p(f.getHours())}${p(f.getMinutes())}.png`);
      avisar(boton, '⇩ Descargada');
    }
  }

  async function copiarExcel(boton, tabla) {
    const { cab, filas } = leer(tabla);
    const todas = [cab, ...filas].filter((f) => f.length);
    const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = '<table border="1" style="border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:11pt">'
      + todas.map((f, i) => `<tr>${f.map((c) => (i === 0
        ? `<th style="background:#e9edf3;font-weight:bold;text-align:${c.al};padding:3px 8px">${esc(c.texto)}</th>`
        : `<td style="text-align:${c.al};padding:3px 8px">${esc(c.texto)}</td>`)).join('')}</tr>`).join('')
      + '</table>';
    const tsv = todas.map((f) => f.map((c) => c.texto.replace(/\t/g, ' ')).join('\t')).join('\n');
    try {
      if (!navigator.clipboard || !window.ClipboardItem) throw new Error('sin portapapeles');
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([tsv], { type: 'text/plain' })
      })]);
      avisar(boton, '✓ Copiada');
    } catch {
      // Sin la API moderna (http): el texto con tabuladores tambien cae en celdas.
      const t = document.createElement('textarea');
      t.value = tsv;
      t.style.cssText = 'position:fixed;opacity:0;left:-9999px';
      document.body.appendChild(t);
      t.select();
      const ok = document.execCommand('copy');
      t.remove();
      avisar(boton, ok ? '✓ Copiada' : 'No se pudo', ok);
    }
  }

  document.addEventListener('click', (e) => {
    const boton = e.target.closest('.tabla-foto, .tabla-excel');
    if (!boton) return;
    const tabla = boton.closest('.tabla-bloque') && boton.closest('.tabla-bloque').querySelector('table');
    if (!tabla) return;
    e.preventDefault();
    e.stopPropagation();
    (boton.classList.contains('tabla-foto') ? copiarImagen : copiarExcel)(boton, tabla)
      .catch((err) => avisar(boton, 'No se pudo', false) || console.warn('tabla:', err));
  });

  // Para pruebas: la imagen sin tocar el portapapeles.
  window.tablaComoImagen = dibujar;
})();

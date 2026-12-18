'use strict';
/**
 * Bloques de codigo de los mensajes del chat, sin tocar el DOM (asi se prueba
 * con node). Los usa la pagina Sistema para pintar los ```bloques``` con sus
 * botones (▶ ejecutar, pegar en el CLI, copiar) y cli.js para dejar el comando
 * listo antes de mandarlo a la consola.
 */
(function (raiz) {
  /**
   * Parte un texto en trozos {tipo:'texto', texto} y {tipo:'codigo', idioma,
   * texto}. Un bloque sin cerrar (el mensaje aun llega) cuenta como bloque, igual
   * que en el chat principal. El lenguaje va pegado a la apertura (```bash): si
   * el bloque empieza por salto de linea, la primera linea ya es codigo.
   */
  function partir(texto) {
    const partes = String(texto == null ? '' : texto).split(/```/);
    const trozos = [];
    partes.forEach((parte, i) => {
      if (i % 2 === 0) { if (parte) trozos.push({ tipo: 'texto', texto: parte }); return; }
      const lineas = parte.split('\n');
      const idioma = (!parte.startsWith('\n') && /^[a-z0-9_+-]{1,15}$/i.test((lineas[0] || '').trim()))
        ? lineas.shift().trim()
        : (lineas.shift(), '');
      const codigo = lineas.join('\n').replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
      trozos.push({ tipo: 'codigo', idioma, texto: codigo });
    });
    // El salto de linea que separa el texto de un bloque no es un hueco aparte.
    return trozos.map((t, k) => {
      if (t.tipo !== 'texto') return t;
      let s = t.texto;
      if (k > 0 && trozos[k - 1].tipo === 'codigo') s = s.replace(/^[ \t]*\n/, '');
      if (k < trozos.length - 1 && trozos[k + 1].tipo === 'codigo') s = s.replace(/\n[ \t]*$/, '');
      return { tipo: 'texto', texto: s };
    }).filter((t) => t.tipo === 'codigo' || t.texto !== '');
  }

  /** **negrita** y `codigo` dentro de una linea de texto. */
  function enLinea(texto) {
    const out = [];
    const re = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
    const s = String(texto == null ? '' : texto);
    let desde = 0;
    for (let m = re.exec(s); m; m = re.exec(s)) {
      if (m.index > desde) out.push({ tipo: 'texto', texto: s.slice(desde, m.index) });
      out.push(m[1] !== undefined ? { tipo: 'negrita', texto: m[1] } : { tipo: 'codigo', texto: m[2] });
      desde = m.index + m[0].length;
    }
    if (desde < s.length) out.push({ tipo: 'texto', texto: s.slice(desde) });
    return out;
  }

  /**
   * Lo que se manda a la consola: el bloque tal cual, salvo que cada linea
   * empiece por el simbolo del prompt («$ comando»), que se quita. Sin saltos
   * de linea al final: el Enter lo pone quien lo manda.
   */
  function comandoParaCli(codigo) {
    const lineas = String(codigo == null ? '' : codigo).replace(/\r\n?/g, '\n').replace(/\s+$/, '').split('\n');
    const conPrompt = lineas.filter((l) => l.trim()).every((l) => /^\s*\$ /.test(l));
    return (conPrompt ? lineas.map((l) => l.replace(/^\s*\$ /, '')) : lineas).join('\n').replace(/^\n+/, '');
  }

  const api = { partir, enLinea, comandoParaCli };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.Bloques = api;
})(typeof window !== 'undefined' ? window : globalThis);

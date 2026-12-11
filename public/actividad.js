'use strict';
/**
 * «Que hace ahora» bajo el avatar de cada especialista.
 *
 * Una linea con la frase de su ultima accion («Editando index.html»), con la
 * orden completa en el titulo, y al pulsarla, las ultimas ~10 frases del
 * turno. La frase la escribe el servidor (src/actividad.js): aqui solo se
 * pinta, siempre con textContent (C-12).
 *
 * El elemento es PERSISTENTE por especialista: las listas se repintan en
 * cada sondeo, y si la linea se recreara cada vez, se cerraria sola al
 * desplegarla y el lector de pantalla no anunciaria los cambios (una region
 * aria-live tiene que existir antes de cambiar para que se anuncie).
 */
(function () {
  let contador = 0;
  const abiertas = new Set();
  const MARGEN = 4;

  /**
   * Si la lista flota (position:absolute, como en el orquestador), la coloca
   * centrada bajo la linea pero sin salirse ni de su sala (.office-room o
   * .dock) ni de la ventana: en el primer bot queda pegada a la izquierda y
   * en el ultimo a la derecha. En la app la lista va en el flujo y no se toca.
   */
  function colocar(caja) {
    const lista = caja.querySelector('.ahora-lista');
    if (!lista || lista.hidden || getComputedStyle(lista).position !== 'absolute') return;
    const contenedor = caja.closest('.office-room, .dock');
    const c = contenedor ? contenedor.getBoundingClientRect() : { left: 0, right: window.innerWidth };
    const izq = Math.max(c.left, 0) + MARGEN;
    const der = Math.min(c.right, document.documentElement.clientWidth || window.innerWidth) - MARGEN;
    lista.style.maxWidth = Math.max(der - izq, 120) + 'px';
    lista.style.transform = 'none';
    const base = caja.getBoundingClientRect();
    const ancho = lista.offsetWidth;
    let x = base.left + base.width / 2 - ancho / 2;
    x = Math.min(x, der - ancho);
    x = Math.max(x, izq);
    lista.style.left = Math.round(x - base.left) + 'px';
  }

  window.addEventListener('resize', () => { for (const c of abiertas) if (c.isConnected) colocar(c); else abiertas.delete(c); });

  function crear() {
    const id = `ahora-lista-${++contador}`;
    const caja = document.createElement('div');
    caja.className = 'ahora';
    caja.hidden = true;
    const linea = document.createElement('button');
    linea.type = 'button';
    linea.className = 'ahora-linea';
    linea.setAttribute('aria-expanded', 'false');
    linea.setAttribute('aria-controls', id);
    const txt = document.createElement('span');
    txt.className = 'ahora-txt';
    txt.setAttribute('aria-live', 'polite');
    linea.append(txt);
    const lista = document.createElement('ol');
    lista.className = 'ahora-lista';
    lista.id = id;
    lista.hidden = true;
    lista.setAttribute('aria-label', 'Lo último que ha hecho en este turno');
    caja.append(linea, lista);
    linea.addEventListener('click', (e) => {
      // Dentro de una fila que al pulsarse abre el chat: esto solo despliega.
      e.stopPropagation();
      e.preventDefault();
      const abrir = lista.hidden;
      lista.hidden = !abrir;
      linea.setAttribute('aria-expanded', String(abrir));
      caja.classList.toggle('abierta', abrir);
      if (abrir) { abiertas.add(caja); colocar(caja); } else abiertas.delete(caja);
    });
    return caja;
  }

  /** Pinta `ahora` ({frase, orden, recientes}) o esconde la linea si no hay. */
  function pintar(caja, ahora) {
    if (!caja) return;
    const frase = ahora && ahora.frase ? String(ahora.frase) : '';
    caja.hidden = !frase;
    if (!frase) return;
    const linea = caja.querySelector('.ahora-linea');
    const txt = caja.querySelector('.ahora-txt');
    if (txt.textContent !== frase) txt.textContent = frase;
    const titulo = ahora.orden ? `${frase}\n\n${ahora.orden}` : frase;
    if (linea.title !== titulo) linea.title = titulo;
    linea.setAttribute('aria-label', `Ahora: ${frase}. Pulsa para ver lo último que ha hecho.`);

    const recientes = Array.isArray(ahora.recientes) ? ahora.recientes : [];
    const firma = recientes.map((r) => `${r.seq}:${r.frase}`).join('|');
    const lista = caja.querySelector('.ahora-lista');
    if (lista.dataset.firma === firma) return;
    lista.dataset.firma = firma;
    lista.replaceChildren(...(recientes.length ? recientes : [{ frase }]).map((r) => {
      const li = document.createElement('li');
      li.textContent = r.frase || '';
      if (r.orden) li.title = r.orden;
      return li;
    }));
  }

  window.ActividadUI = { crear, pintar };
})();

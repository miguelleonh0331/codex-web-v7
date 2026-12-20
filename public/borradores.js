'use strict';
/*
 * Borradores: lo escrito y sin enviar en un chat se guarda en el servidor,
 * asi sobrevive a recargar o cerrar la pagina y se ve desde otro dispositivo.
 * Lo usan el chat de los especialistas (app.js) y el de Sistema (sistema.js).
 *
 *   const b = BORRADOR({ campo, url: () => ruta|null, cabeceras: () => ({...}), alCargar });
 *   b.abrir()     al cambiar de chat: guarda el del anterior y trae el suyo
 *   b.enviado()   despues de enviar: el servidor ya lo borro; esto lo confirma
 *
 * Reglas: nunca pisa lo que estas escribiendo. Al volver a la pestana trae la
 * ultima version (la de otro dispositivo) solo si no tocaste el cuadro.
 */
window.BORRADOR = function BORRADOR({ campo, url, cabeceras = () => ({}), alCargar = () => {} }) {
  const ESPERA_MS = 700;
  let ruta = null;      // chat al que pertenece lo que hay en el cuadro
  let guardado = '';    // lo que el servidor tiene, segun lo ultimo que sabemos
  let timer = null;

  const pedir = (r, opciones = {}) => fetch(r, {
    ...opciones,
    headers: { 'content-type': 'application/json', ...cabeceras() }
  });

  async function guardarYa(alSalir = false) {
    clearTimeout(timer); timer = null;
    if (!ruta || campo.value === guardado) return;
    const texto = campo.value;
    guardado = texto;
    // keepalive: la peticion sigue aunque la pagina se este cerrando.
    try { await pedir(ruta, { method: 'PUT', body: JSON.stringify({ texto }), keepalive: alSalir }); } catch { /* sin red: se reintenta al escribir */ }
  }

  async function traer(r) {
    try {
      const res = await pedir(r);
      if (!res.ok) return null;
      return (await res.json()).texto || '';
    } catch { return null; }
  }

  function poner(texto) {
    campo.value = texto;
    guardado = texto;
    alCargar();
  }

  async function abrir() {
    const nueva = url();
    if (nueva === ruta) return;
    const anterior = ruta;
    if (anterior) await guardarYa();
    ruta = nueva;
    // Sin chat no hay donde guardar. Y si lo escrito sin chat acaba creando
    // uno (Sistema), se queda: pasa a ser el borrador del chat nuevo.
    if (!nueva) { guardado = ''; return; }
    if (!anterior && campo.value) { guardado = ''; programar(); return; }
    poner('');
    const texto = await traer(nueva);
    if (texto === null || ruta !== nueva || campo.value !== '') return;   // otro chat o ya escribiste
    poner(texto);
  }

  async function refrescarSiIntacto() {
    if (!ruta || timer || campo.value !== guardado) return;
    const r = ruta;
    const texto = await traer(r);
    if (texto === null || ruta !== r || campo.value !== guardado || texto === campo.value) return;
    poner(texto);
  }

  function programar() {
    clearTimeout(timer);
    timer = setTimeout(() => { guardarYa(); }, ESPERA_MS);
  }

  function enviado() {
    clearTimeout(timer); timer = null;
    guardado = '';
    // El servidor lo borra al aceptar el mensaje; esto cubre un guardado que
    // saliera justo antes y llegara despues.
    if (ruta && !campo.value) pedir(ruta, { method: 'PUT', body: JSON.stringify({ texto: '' }) }).catch(() => {});
  }

  campo.addEventListener('input', programar);
  document.addEventListener('visibilitychange', () => (document.hidden ? guardarYa(true) : refrescarSiIntacto()));
  window.addEventListener('pagehide', () => guardarYa(true));
  // Dos ventanas a la vista no cambian de visibilidad: tambien al volver a la
  // ventana y al pulsar en el cuadro (justo antes de seguir escribiendo).
  window.addEventListener('focus', () => refrescarSiIntacto());
  campo.addEventListener('focus', () => refrescarSiIntacto());

  return { abrir, enviado, guardarYa, refrescarSiIntacto };
};

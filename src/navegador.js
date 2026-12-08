'use strict';

const VIEWPORT = { width: 1200, height: 800 };
const ACCIONES = new Set(['ir', 'atras', 'adelante', 'recargar', 'click', 'mover', 'tecla', 'texto', 'scroll', 'dialogo']);

// Un contexto aislado por proyecto; usuario y jefe comparten la misma página.
// No se persisten cookies, storageState, vídeos ni capturas en disco.
class NavegadorProyectos {
  constructor(obtenerNavegador) {
    this.obtenerNavegador = obtenerNavegador;
    this.sesiones = new Map();
    this.aperturas = new Map();
    this.limpieza = setInterval(() => {
      for (const [id, s] of this.sesiones) {
        if (Date.now() - s.ultimoUso > 30 * 60 * 1000) this.cerrar(id).catch(() => {});
      }
    }, 60000);
    this.limpieza.unref();
  }

  async sesion(id, crear = false) {
    let s = this.sesiones.get(id);
    if (this.aperturas.has(id)) return this.aperturas.get(id);
    if (s && !s.contexto.browser()?.isConnected()) { this.sesiones.delete(id); s = null; }
    if (!s && crear) {
      const apertura = (async () => {
        const browser = await this.obtenerNavegador();
        const contexto = await browser.newContext({ viewport: VIEWPORT, acceptDownloads: false });
        s = { contexto, pagina: null, dialogo: null, cola: Promise.resolve(), ultimoUso: Date.now() };
        this.sesiones.set(id, s);
        contexto.on('page', (pagina) => {
          s.pagina = pagina;
          pagina.setDefaultTimeout(5000);
          pagina.on('dialog', (dialogo) => { s.dialogo = dialogo; });
          pagina.on('close', () => {
            if (s.pagina === pagina) s.pagina = contexto.pages().filter(p => !p.isClosed()).at(-1) || null;
            s.dialogo = null;
          });
        });
        await contexto.newPage();
        return s;
      })();
      this.aperturas.set(id, apertura);
      try { s = await apertura; }
      catch (e) { await this.cerrar(id, false); throw e; }
      finally { this.aperturas.delete(id); }
    }
    if (s) s.ultimoUso = Date.now();
    return s;
  }

  async ver(id, imagen = true) {
    const s = await this.sesion(id);
    if (!s?.pagina || s.pagina.isClosed()) return { abierto: false };
    const pagina = s.pagina;
    const dialogo = s.dialogo ? { tipo: s.dialogo.type(), mensaje: s.dialogo.message(), valor: s.dialogo.defaultValue() } : null;
    const out = { abierto: true, url: pagina.url(), titulo: dialogo ? '' : await pagina.title().catch(() => ''), ...VIEWPORT, dialogo };
    if (imagen && !dialogo) {
      const buf = await pagina.screenshot({ type: 'jpeg', quality: 75, timeout: 5000 });
      out.imagenBase64 = buf.toString('base64');
      out.mimeType = 'image/jpeg';
    }
    return out;
  }

  async actuar(id, body) {
    if (body.accion === 'cerrar') { await this.cerrar(id); return { abierto: false }; }
    if (!ACCIONES.has(body.accion)) throw new Error('acción de navegador desconocida');
    let destino;
    if (body.accion === 'ir') {
      destino = new URL(String(body.url || '').trim());
      if (!['http:', 'https:'].includes(destino.protocol) || destino.username || destino.password || destino.href.length > 8000) {
        throw new Error('indica una URL http o https sin credenciales en la dirección');
      }
    }
    const s = await this.sesion(id, body.accion === 'ir');
    if (!s?.pagina) throw new Error('abre una dirección antes de interactuar');
    const trabajo = s.cola.catch(() => {}).then(async () => {
      const p = s.pagina;
      if (s.dialogo && body.accion !== 'dialogo') throw new Error('responde primero al diálogo de la página');
      const numero = (v, min, max) => {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new Error('coordenadas fuera de rango');
        return v;
      };
      let notificarDialogo;
      const dialogoAbierto = new Promise(resolve => { notificarDialogo = resolve; p.once('dialog', resolve); });
      const operacion = (async () => { switch (body.accion) {
        case 'ir': await p.goto(destino.href, { waitUntil: 'domcontentloaded', timeout: 20000 }); break;
        case 'atras': await p.goBack({ waitUntil: 'domcontentloaded', timeout: 20000 }); break;
        case 'adelante': await p.goForward({ waitUntil: 'domcontentloaded', timeout: 20000 }); break;
        case 'recargar': await p.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }); break;
        case 'click':
          await p.mouse.click(numero(body.x, 0, VIEWPORT.width), numero(body.y, 0, VIEWPORT.height), { clickCount: body.doble === true ? 2 : 1 });
          break;
        case 'mover': await p.mouse.move(numero(body.x, 0, VIEWPORT.width), numero(body.y, 0, VIEWPORT.height)); break;
        case 'scroll': await p.mouse.wheel(numero(body.dx || 0, -4000, 4000), numero(body.dy || 0, -4000, 4000)); break;
        case 'texto':
          if (typeof body.texto !== 'string' || body.texto.length > 20000) throw new Error('texto inválido o demasiado largo');
          await p.keyboard.insertText(body.texto);
          break;
        case 'tecla':
          if (typeof body.tecla !== 'string' || !/^(?:(?:Control|Meta|Alt|Shift)\+){0,4}(?:[a-zA-Z0-9]|Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space)$/.test(body.tecla)) throw new Error('tecla no admitida');
          await p.keyboard.press(body.tecla);
          break;
        case 'dialogo': {
          const d = s.dialogo;
          if (!d) throw new Error('no hay diálogo pendiente');
          if (body.aceptar === true) await d.accept(String(body.texto || '').slice(0, 20000));
          else await d.dismiss();
          s.dialogo = null;
          break;
        }
      } })();
      // Un clic o Enter pueden abrir un confirm: el usuario debe responder
      // desde otra petición sin quedar esperando a que ese clic termine.
      try { await Promise.race([operacion, dialogoAbierto]); }
      finally { p.removeListener('dialog', notificarDialogo); }
    });
    s.cola = trabajo;
    await trabajo;
    return this.ver(id, false);
  }

  async cerrar(id, esperar = true) {
    if (esperar && this.aperturas.has(id)) await this.aperturas.get(id).catch(() => {});
    const s = this.sesiones.get(id);
    this.sesiones.delete(id);
    if (s) await s.contexto.close();
  }

  async cerrarTodo() {
    clearInterval(this.limpieza);
    await Promise.all([...this.sesiones.keys()].map(id => this.cerrar(id)));
  }
}

module.exports = { NavegadorProyectos };

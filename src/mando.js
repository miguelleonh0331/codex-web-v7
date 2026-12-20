'use strict';
/**
 * Conexion con el «mando»: la bandeja del movil que reune las aprobaciones
 * de todas las instalaciones de MADRE.
 *
 * Esta instalacion manda, cada pocos segundos, la lista completa de lo que
 * espera una decision tuya, y recoge lo que decidiste en el movil para
 * aplicarlo aqui por la misma via que los botones de la web:
 *   - prueba o plan de Jefe Maestro  -> workflow.resolveNotice (solo la cabeza
 *                                       de cada proyecto: se contestan de una en una)
 *   - un especialista pide permiso   -> un mensaje tuyo a ese especialista
 *   - el chat de Sistema pide permiso-> un mensaje tuyo a ese chat
 *
 * Solo se conecta si encuentra el mando: con cfg.mandoUrl, o en modo
 * automatico si esta maquina esta en una red Tailscale (el mando vive en
 * https://<mandoHost>.<tu-red>.ts.net:<mandoPuerto>). Sin red, no hace nada
 * y no molesta. El token de esta instalacion se crea aqui, en
 * <datos>/secretos/mando.json, y no sale de la maquina salvo hacia el mando.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { PIDE_APROBACION, contiene } = require('./lilit');

const RESPUESTA_AGENTE = { Aprobar: 'Aprobado, adelante.', Rechazar: 'No lo apruebo: no lo hagas.' };
const OPCIONES_PLAN = ['Aprobar y ejecutar', 'Cancelar'];
const OPCIONES_PRUEBA = ['Probé y funciona', 'Falló'];
const CUERPO_MAX = 3500;
const ultimo = (s) => { const t = String(s || ''); return t.length > CUERPO_MAX ? '…' + t.slice(-CUERPO_MAX) : t; };

/** Token propio de esta instalacion (se crea una vez, con permisos restringidos). */
function tokenPropio(dataDir) {
  const dir = path.join(dataDir, 'secretos');
  const archivo = path.join(dir, 'mando.json');
  try { const t = JSON.parse(fs.readFileSync(archivo, 'utf8')).token; if (t && t.length >= 32) return t; } catch { /* se crea */ }
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(archivo, JSON.stringify({ token, creado: new Date().toISOString() }, null, 2), { mode: 0o600 });
  return token;
}

/** Ejecutable de tailscale: el del PATH o, en Windows, el de su instalacion. */
function binTailscale(plataforma = process.platform) {
  if (plataforma === 'win32') {
    const w = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe');
    if (fs.existsSync(w)) return w;
  }
  return 'tailscale';
}

/** La red Tailscale de esta maquina (sufijo MagicDNS), o null si no esta conectada. */
function redTailscale(bin = binTailscale()) {
  return new Promise((ok) => {
    execFile(bin, ['status', '--json'], { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, salida) => {
      if (err) return ok(null);
      try {
        const s = JSON.parse(salida);
        if (s.BackendState !== 'Running') return ok(null);
        const sufijo = s.MagicDNSSuffix || (s.CurrentTailnet && s.CurrentTailnet.MagicDNSSuffix) || null;
        ok(sufijo ? String(sufijo).replace(/\.$/, '') : null);
      } catch { ok(null); }
    });
  });
}

/** Direccion del mando segun la configuracion; null si esta apagado o no hay red. */
async function direccion(cfg, red = redTailscale) {
  if (cfg.mando === false || cfg.mando === 'off') return null;
  if (cfg.mandoUrl) return String(cfg.mandoUrl).replace(/\/+$/, '');
  // En las pruebas automaticas no se busca el mando real de la red.
  if (red === redTailscale && (process.env.NODE_TEST_CONTEXT || process.env.V4_SIN_MANDO)) return null;
  const sufijo = await red();
  return sufijo ? `https://${cfg.mandoHost || 'amdetecter'}.${sufijo}:${cfg.mandoPuerto || 8444}` : null;
}

// ------------------------------------------------------------ pendientes

/** Todo lo que en esta instalacion espera una decision tuya. */
function recolectar({ store, sistema }) {
  const lista = [];
  const sql = (q, ...p) => { try { return store.db.prepare(q).all(...p); } catch { return []; } };
  const proyectos = store.listProjects();
  const nombreProyecto = new Map(proyectos.map((p) => [p.id, p.name]));

  // 1. Pruebas y planes de Jefe Maestro: la cabeza de cada proyecto.
  for (const pr of proyectos) {
    const n = store.workflow.cabeza(pr.id);
    if (!n) continue;
    const cola = sql("SELECT COUNT(*) c FROM work_notices WHERE project_id=? AND resolved_at IS NULL AND kind IN ('attention','plan')", pr.id)[0];
    const tarea = n.task_id ? store.workflow.get(n.task_id, pr.id) : null;
    const dueno = tarea && tarea.owner_id ? store.getAgent(tarea.owner_id) : store.getArquitecto(pr.id);
    let opciones = [];
    try { opciones = JSON.parse(n.opciones || '[]'); } catch { opciones = []; }
    const plan = n.kind === 'plan';
    lista.push({
      clave: `aviso:${n.id}`, tipo: plan ? 'plan' : 'prueba', proyecto: pr.name, agente: dueno ? dueno.name : null,
      titulo: tarea ? `${n.title}: ${tarea.title}` : n.title, cuerpo: ultimo(n.body),
      opciones: plan ? OPCIONES_PLAN : (Array.isArray(opciones) && opciones.length ? opciones.map(String).slice(0, 6) : OPCIONES_PRUEBA),
      libre: true, enCola: Math.max(0, (cola ? cola.c : 1) - 1), desde: n.created_at,
      _aplicar: { como: 'aviso', proyecto: pr.id, id: n.id, plan }
    });
  }

  // 2. Especialistas que piden permiso y esperan (su ultimo mensaje es suyo).
  for (const a of store.listAllAgents()) {
    if (a.archived || a.status !== 'idle') continue;
    const u = sql('SELECT id, role, body, created_at FROM messages WHERE agent_id = ? ORDER BY id DESC LIMIT 1', a.id)[0];
    if (!u || u.role !== 'assistant' || !contiene(u.body, PIDE_APROBACION)) continue;
    lista.push({
      clave: `agente:${a.id}:${u.id}`, tipo: 'aprobacion', proyecto: nombreProyecto.get(a.project_id) || null, agente: a.name,
      titulo: `${a.name} pide tu aprobación`, cuerpo: ultimo(u.body), opciones: ['Aprobar', 'Rechazar'], libre: true, desde: u.created_at,
      _aplicar: { como: 'agente', id: a.id }
    });
  }

  // 3. Chats de Sistema que piden permiso y no estan trabajando.
  if (sistema) {
    for (const c of sistema.listarChats()) {
      if (c.ultimo_estado === 'en_curso') continue;
      const u = sql('SELECT id, rol, texto, created_at FROM sistema_mensajes WHERE chat_id = ? ORDER BY id DESC LIMIT 1', c.id)[0];
      if (!u || u.rol !== 'agente' || !contiene(u.texto, PIDE_APROBACION)) continue;
      lista.push({
        clave: `sistema:${c.id}:${u.id}`, tipo: 'sistema', proyecto: 'Sistema', agente: c.titulo,
        titulo: `Sistema · «${c.titulo}» pide tu aprobación`, cuerpo: ultimo(u.texto), opciones: ['Aprobar', 'Rechazar'], libre: true, desde: u.created_at,
        _aplicar: { como: 'sistema', id: c.id }
      });
    }
  }
  return lista;
}

/** La respuesta en palabras, como la mandarian los botones de la web. */
function respuesta(item, opcion, texto) {
  const nota = String(texto || '').trim();
  const a = item._aplicar;
  if (a.como === 'aviso' && a.plan) {
    if (opcion === 'Aprobar y ejecutar') return nota ? `Aprobar y ejecutar: ${nota}` : 'Aprobar y ejecutar';
    if (opcion === 'Cancelar') return nota ? `Cancelar: ${nota}` : 'Cancelar';
    return nota;   // solo texto: pedir cambios
  }
  if (a.como === 'aviso') return opcion ? (nota ? `${opcion}. ${nota}` : opcion) : nota;
  return [RESPUESTA_AGENTE[opcion] || opcion || '', nota].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------- cliente

class Mando {
  constructor({ cfg, store, sistema = null, red = redTailscale, fetchImpl = fetch, version = null }) {
    this.cfg = cfg; this.store = store; this.sistema = sistema;
    this.red = red; this.fetch = fetchImpl;
    this.url = null; this.ultimaBusqueda = 0;
    this.aplicadas = new Map();   // clave -> {ok, error}, hasta que el mando confirme
    this.estado = { conectado: false, url: null, estado: null, ultima: null, error: null };
    this.timer = null;
    this.version = version;
  }

  iniciar() {
    const cada = Math.max(2000, Number(this.cfg.mandoCadaMs) || 8000);
    const vuelta = async () => {
      let espera = cada;
      try { espera = await this.vuelta() || cada; } catch (e) { espera = 60000; this.estado.error = e.message; }
      this.timer = setTimeout(vuelta, espera);
      if (this.timer.unref) this.timer.unref();
    };
    this.timer = setTimeout(vuelta, 5000);
    if (this.timer.unref) this.timer.unref();
    return this;
  }

  parar() { clearTimeout(this.timer); }

  /** Una vuelta: busca el mando si hace falta, sincroniza y aplica. Devuelve la espera hasta la siguiente. */
  async vuelta() {
    if (!this.url) {
      // Sin mando conocido se vuelve a mirar cada 5 minutos, no en cada vuelta.
      if (Date.now() - this.ultimaBusqueda < 5 * 60 * 1000 && this.ultimaBusqueda) return 60000;
      this.ultimaBusqueda = Date.now();
      this.url = await direccion(this.cfg, this.red);
      if (!this.url) { this.estado = { ...this.estado, conectado: false, url: null }; return 60000; }
    }
    const items = recolectar({ store: this.store, sistema: this.sistema });
    const cuerpo = {
      nombre: this.cfg.nombre || require('node:os').hostname(), version: this.version,
      pendientes: items.map(({ _aplicar, ...x }) => x),
      aplicadas: [...this.aplicadas].map(([clave, r]) => ({ clave, ...r }))
    };
    let r;
    try {
      const res = await this.fetch(`${this.url}/api/madre/sincronizar`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-mando-token': tokenPropio(this.cfg.dataDir) },
        body: JSON.stringify(cuerpo), signal: AbortSignal.timeout(15000)
      });
      r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
    } catch (e) {
      const antes = this.estado.conectado;
      this.estado = { ...this.estado, conectado: false, error: e.message };
      if (antes) this.store.event('mando.desconectado', null, { url: this.url, error: e.message });
      // Un corte suelto de la red no cambia la direccion: se reintenta en
      // 30 s. Tras varios seguidos puede que la red sea otra: se vuelve a
      // buscar el mando enseguida, sin esperar los 5 minutos.
      this.fallos = (this.fallos || 0) + 1;
      if (!this.cfg.mandoUrl && this.fallos >= 3) { this.url = null; this.ultimaBusqueda = 0; this.fallos = 0; }
      return 30000;
    }
    this.fallos = 0;
    if (!this.estado.conectado) this.store.event('mando.conectado', null, { url: this.url, estado: r.estado });
    this.estado = { conectado: true, url: this.url, estado: r.estado, ultima: new Date().toISOString(), error: null };
    this.aplicadas.clear();   // el mando ya las tiene
    if (r.estado === 'bloqueada') return 10 * 60 * 1000;
    for (const d of Array.isArray(r.decisiones) ? r.decisiones : []) {
      this.aplicadas.set(d.clave, await this.aplicar(items, d));
    }
    // Si hubo decisiones, la siguiente vuelta cuanto antes para confirmarlas.
    return this.aplicadas.size ? 1500 : null;
  }

  /** Aplica una decision del movil; nunca lanza: devuelve {ok} o {ok:false, error}. */
  async aplicar(items, d) {
    const item = items.find((x) => x.clave === d.clave);
    if (!item) return { ok: false, error: 'ya no estaba pendiente aquí' };
    const texto = respuesta(item, d.opcion, d.texto);
    if (!texto) return { ok: false, error: 'respuesta vacía' };
    const a = item._aplicar;
    try {
      if (a.como === 'aviso') {
        this.store.workflow.resolveNotice(a.proyecto, a.id, texto);
      } else if (a.como === 'agente') {
        const base = this.cfg.apiUrl || `http://127.0.0.1:${this.cfg.port}`;
        const res = await this.fetch(`${base}/api/agents/${encodeURIComponent(a.id)}/messages`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-v4-token': this.cfg.authToken || '' },
          body: JSON.stringify({ text: texto }), signal: AbortSignal.timeout(15000)
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      } else if (a.como === 'sistema') {
        await this.sistema.enviar(a.id, texto);
      }
      this.store.event('mando.decision', a.como === 'agente' ? a.id : null, { clave: d.clave, opcion: d.opcion || null });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 300) };
    }
  }
}

module.exports = { Mando, recolectar, respuesta, direccion, redTailscale, tokenPropio, binTailscale };

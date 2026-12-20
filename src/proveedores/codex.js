'use strict';
/**
 * Proveedor: Codex CLI (OpenAI).
 *
 * Equivalencias con Claude Code, que es lo que hace posible el adaptador:
 *
 *   claude -p "..."                     codex exec "..."
 *   --output-format stream-json         --json          (JSONL por stdout)
 *   --permission-mode bypassPermissions --dangerously-bypass-approvals-and-sandbox
 *   --mcp-config fichero.json           ~/.codex/config.toml del agente
 *   --resume <id>                       codex exec resume <id>
 *   cwd del proceso                     -C <dir>
 *
 * La diferencia real esta en MCP: Claude acepta un fichero por invocacion y
 * Codex lo lee de su configuracion. Como cada agente tiene su propio HOME,
 * se escribe un config.toml por agente y el aislamiento es el mismo.
 */
const fs = require('node:fs');
const path = require('node:path');

/** Valor TOML para pasarlo por -c, que es lo que espera el CLI. */
const tomlv = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Servidor MCP del puente, inyectado por linea de comandos.
 *
 * No se escribe en config.toml a proposito: ese fichero vive en CODEX_HOME,
 * que es compartido porque ahi esta la sesion. Si el MCP fuera por fichero,
 * todos los agentes compartirian el mismo V4_AGENT_ID y el puente no sabria
 * quien le habla. Por linea de comandos cada turno lleva los suyos.
 */
function opcionesMcp(cfg, agent, { chainId, hop, turnId }) {
  const puente = path.join(cfg.appDir, 'src', 'bridge', 'mcp-server.js');
  const pares = [
    ['mcp_servers.v4.command', tomlv(process.execPath)],
    ['mcp_servers.v4.args', `[${tomlv(puente)}]`],
    ['mcp_servers.v4.env.V4_API', tomlv(cfg.apiUrl || `http://127.0.0.1:${cfg.port}`)],
    ['mcp_servers.v4.env.V4_BRIDGE_TOKEN', tomlv(cfg.bridgeToken)],
    ['mcp_servers.v4.env.V4_AGENT_ID', tomlv(agent.id)],
    ['mcp_servers.v4.env.V4_TURN_ID', tomlv(String(turnId || 0))],
    ['mcp_servers.v4.env.V4_CHAIN_ID', tomlv(chainId || '')],
    ['mcp_servers.v4.env.V4_HOP', tomlv(String(hop || 0))]
  ];
  return pares.flatMap(([k, v]) => ['-c', `${k}=${v}`]);
}

/*
 * Modelos de verdad, no una lista escrita a mano.
 *
 * El propio Codex CLI descarga los modelos que la cuenta puede usar y los
 * guarda en <CODEX_HOME>/models_cache.json (slug, visibility, priority...).
 * Se lee el mas reciente de las sesiones de esta instalacion y se ofrecen
 * los visibles ("list"), en el orden de prioridad que da OpenAI. Asi un
 * modelo nuevo (p. ej. gpt-6.3-astra) aparece solo, sin tocar el codigo.
 * Si no hay ningun cache (instalacion recien hecha), queda MODELOS_RESPALDO.
 */
const MODELOS_RESPALDO = ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol'];
const SOL_RESPALDO = 'gpt-6.2-sol';
const leidos = new Map(); // archivo -> { mtimeMs, datos }

function leerCacheModelos(archivo) {
  try {
    const st = fs.statSync(archivo);
    const previo = leidos.get(archivo);
    if (previo && previo.mtimeMs === st.mtimeMs) return previo.datos;
    const j = JSON.parse(fs.readFileSync(archivo, 'utf8'));
    const modelos = (Array.isArray(j.models) ? j.models : [])
      .filter((m) => m && m.visibility === 'list' && typeof m.slug === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(m.slug))
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
      .map((m) => m.slug);
    const datos = { modelos, cuando: Date.parse(j.fetched_at) || st.mtimeMs };
    leidos.set(archivo, { mtimeMs: st.mtimeMs, datos });
    return datos;
  } catch { return null; }
}

/** Carpetas CODEX_HOME de esta instalacion: la suya, las del pool y las de proyectos. */
function carpetasSesion(cfg) {
  if (!cfg || !cfg.dataDir) return [];
  const dirs = [cfg.sessionDirCodex || path.join(cfg.dataDir, 'session-codex')];
  for (const base of ['cuentas', 'proyectos']) {
    try {
      for (const d of fs.readdirSync(path.join(cfg.dataDir, base))) dirs.push(path.join(cfg.dataDir, base, d, 'session'));
    } catch { /* no existe todavia */ }
  }
  return [...new Set(dirs)];
}

/** Los modelos del cache mas reciente, o null si no hay ninguno usable. */
function modelosVivos(cfg) {
  let mejor = null;
  for (const dir of carpetasSesion(cfg)) {
    const d = leerCacheModelos(path.join(dir, 'models_cache.json'));
    if (d && d.modelos.length && (!mejor || d.cuando > mejor.cuando)) mejor = d;
  }
  return mejor ? mejor.modelos : null;
}

/** El «sol» de version mas alta (gpt-6.2-sol gana a gpt-6.1-sol y a gpt-6-sol). */
function solMasNuevo(lista) {
  const version = (s) => s.match(/^gpt-([\d.]+)-sol$/)[1].split('.').map(Number);
  const mayor = (a, b) => {
    const va = version(a), vb = version(b);
    for (let i = 0; i < Math.max(va.length, vb.length); i++) {
      if ((va[i] || 0) !== (vb[i] || 0)) return (va[i] || 0) > (vb[i] || 0) ? a : b;
    }
    return a;
  };
  const soles = (lista || []).filter((m) => /^gpt-[\d.]+-sol$/.test(m));
  return soles.length ? soles.reduce(mayor) : null;
}

module.exports = {
  nombre: 'codex',
  etiqueta: 'ChatGPT (Codex)',
  /*
   * Respaldo sin cache. El esquema es gpt-<generacion>-<nombre>; los nombres
   * sueltos (sol, luna, terra) NO valen como --model. Un nombre invalido
   * devuelve 400 model_not_found al instante. Con cache, manda modelosPara().
   */
  modelos: MODELOS_RESPALDO,
  esfuerzos: ['low', 'medium', 'high'],

  /*
   * Sin mapa de "niveles" a proposito, no por olvido.
   *
   * Para traducir un nivel a un modelo hay que saber cual de estos es mas
   * barato o mas capaz que otro, y aqui no esta comprobado: inventarlo
   * rutearia el trabajo a ciegas. Y el esfuerzo tampoco serviria todavia,
   * porque preparar() no pasa ninguna bandera de esfuerzo a este CLI (la
   * lista de arriba describe lo que el modelo admite, no lo que enviamos).
   *
   * Mientras no haya una medida real, una tarea con nivel corriendo sobre
   * Codex sale con los valores del especialista, como siempre.
   */

  reanuda: true,
  // El sol mas nuevo. Sistema lo envia tal cual al crear un chat.
  modeloPorDefecto: SOL_RESPALDO,

  /** Lista y modelo por defecto de esta instalacion, segun el cache del CLI. */
  modelosPara(cfg) {
    const vivos = modelosVivos(cfg);
    const modelos = vivos || MODELOS_RESPALDO;
    return { modelos, modeloPorDefecto: solMasNuevo(modelos) || modelos[0] || SOL_RESPALDO };
  },
  _solMasNuevo: solMasNuevo,

  binario(cfg) {
    if (cfg.codexBin) return cfg.codexBin;
    // Las mismas rutas donde suele quedar instalado, incluida la del paquete
    // npm que ya convive con codex-web en este servidor.
    const candidatos = [
      '/usr/local/bin/codex',
      '/usr/bin/codex',
      '/opt/codex-web/node_modules/.bin/codex',
      path.join(process.env.HOME || '/root', '.local/bin/codex')
    ];
    for (const c of candidatos) {
      try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* siguiente */ }
    }
    return null;
  },

  faltaBinario: 'No se encontro el binario de Codex. Instalalo o indica config.codexBin.',

  /** Donde vive la sesion compartida por todos los especialistas. */
  dirSesion(cfg) {
    return cfg.sessionDirCodex || path.join(cfg.dataDir, 'session-codex');
  },

  preparar(cfg, agent, turn, systemPrompt) {
    // Codex no tiene equivalente de --append-system-prompt: las instrucciones
    // del especialista y el protocolo del equipo van al principio del propio
    // mensaje, separadas de la tarea.
    const texto = `${systemPrompt}\n\n---\n\nTAREA:\n${turn.prompt}`;

    const args = ['exec'];
    if (agent.session_id) args.push('resume', agent.session_id);
    args.push(
      '--json',
      // Modo plan: segunda capa sobre la jaula. «exec resume» no admite -s,
      // pero si -c; probado en zynervox (codex-cli 0.166): dentro de la jaula
      // el sandbox de Codex lee el proyecto y niega toda escritura.
      ...(turn.modo === 'plan' || turn.modo === 'revision'
        ? ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
        : ['--dangerously-bypass-approvals-and-sandbox']),
      '--skip-git-repo-check',
      // «exec resume» no admite -C (codex-cli 0.174: "unexpected argument
      // '-C'"); cada reanudacion fallaba, se reiniciaba la sesion y el
      // especialista perdia el hilo. La carpeta ya la fija cwd (abajo).
      ...(agent.session_id ? [] : ['-C', agent.workspace]),
      ...opcionesMcp(cfg, agent, { chainId: turn.chain_id, hop: turn.hop, turnId: turn.id })
    );
    if (agent.model || cfg.modelCodex) args.push('--model', agent.model || cfg.modelCodex);
    args.push(texto);

    const sesion = this.dirSesion(cfg);
    fs.mkdirSync(sesion, { recursive: true });

    return {
      args,
      cwd: agent.workspace,
      env: {
        ...process.env,
        // El codex instalado por npm es un script con cabecera
        // "#!/usr/bin/env node". Si node no esta en el PATH del usuario del
        // servicio, el lanzamiento falla con un "node: no such file" que no
        // dice nada de Codex. Se garantiza aqui.
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}`,
        HOME: agent.home,
        // Compartido a proposito: una sola sesion para todos los
        // especialistas, igual que CLAUDE_CONFIG_DIR en el otro proveedor.
        CODEX_HOME: sesion,
        V4_AGENT_ID: agent.id,
        V4_AGENT_NAME: agent.name
      }
    };
  },

  /**
   * Codex reparte el turno en varios eventos y el texto llega ANTES del que
   * lo cierra, asi que no vale con quedarse con el ultimo. Esquema real,
   * capturado de una ejecucion:
   *
   *   {"type":"thread.started","thread_id":"..."}
   *   {"type":"turn.started"}
   *   {"type":"item.completed","item":{"type":"agent_message","text":"..."}}
   *   {"type":"turn.completed","usage":{...}}
   *
   * Por eso se va recogiendo por el camino en vez de guardar un solo evento.
   */
  recolectar(ev, bolsa) {
    if (!ev || !ev.type) return;
    if (ev.type === 'thread.started' && ev.thread_id) bolsa.sesion = ev.thread_id;
    if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message') {
      // El ultimo mensaje del agente es su respuesta; los anteriores son
      // pasos intermedios.
      bolsa.texto = ev.item.text || '';
    }
    if (ev.type === 'turn.completed') {
      bolsa.cerrado = true;
      if (ev.usage) bolsa.uso = ev.usage;
    }
    if (ev.type === 'turn.failed' || ev.type === 'error') {
      bolsa.error = (ev.error && (ev.error.message || ev.error)) || ev.message || 'error de Codex';
    }
  },

  esFinal(ev) {
    return !!ev && ev.type === 'turn.completed';
  },

  limiteDe(ev) {
    if (!ev || !ev.type) return null;
    if (!/rate.?limit|usage.?limit/i.test(ev.type)) return null;
    return ev.rate_limit_info || ev.rate_limits || null;
  },

  resultado(final, { stdout, stderr, code, bolsa = {} }) {
    if (bolsa.error) {
      return { ok: false, error: String(bolsa.error), sessionId: bolsa.sesion || null };
    }
    if (typeof bolsa.texto !== 'string') {
      const detalle = (stderr || stdout || '').trim().slice(-600);
      return { ok: false, error: `Salida no interpretable (code ${code}): ${detalle || 'sin salida'}` };
    }

    const u = bolsa.uso || (final && final.usage) || null;
    return {
      ok: true,
      text: bolsa.texto,
      // thread_id: permite continuar la conversacion con "exec resume".
      sessionId: bolsa.sesion || null,
      // Codex no publica coste en dolares: null, no un cero que se leeria
      // como gratis.
      cost: null,
      numTurns: null,
      uso: u ? {
        input_tokens: Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)),
        output_tokens: u.output_tokens || 0,
        cache_read_input_tokens: u.cached_input_tokens || 0,
        cache_creation_input_tokens: u.cache_write_input_tokens || 0
      } : null,
      modelUsage: null,
      raw: final
    };
  }
};

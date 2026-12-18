'use strict';
/**
 * Que esta haciendo un especialista, en palabras.
 *
 * Convierte una accion (herramienta propia del CLI, herramienta MCP del
 * equipo u orden de consola) en una frase corta en espanol, en gerundio y
 * con su objeto: «Editando index.html», «Copiando archivos a backup»,
 * «Modificando index.php y buscando coincidencias».
 *
 * Modulo PURO: sin dependencias, sin red, sin disco. La interpretacion con un
 * modelo externo, si se activa, vive aparte (actividad-ia.js) y solo entra
 * cuando estas reglas no saben decir nada mejor que «Ejecutando …».
 *
 * Lo que nunca hace: poner en la frase algo con pinta de secreto. La frase se
 * pinta en el navegador y se puede mandar a un modelo; un token que se cuela
 * aqui acaba en una captura de pantalla.
 *
 * Por que aqui SI se parte por "&&" y en cli-vivo.js no: la consola en vivo
 * guarda la orden tal cual y no debe tocarla. Esto solo LEE la orden para
 * resumirla, con un tokenizador que respeta comillas, $(…) y heredocs; si se
 * equivoca, lo peor que pasa es una frase imprecisa, no una orden rota.
 */

const MAX_FRASE = 80;
const MAX_OBJETO = 36;

// ------------------------------------------------------------- secretos

const RE_SECRETO = [
  /-----BEGIN [A-Z0-9 ]*(PRIVATE KEY|CERTIFICATE)-----/,
  /\b(sk-[A-Za-z0-9_-]{8,}|sk_(live|test)_[A-Za-z0-9]{8,}|gsk_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[abprs]-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{8,})/,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/,
  /\bbearer\s+\S{6,}/i,
  /\b(authorization|x-api-key|api-key|cookie)\s*:/i,
  /(password|passwd|pwd|contrase(ñ|n)a|secret|token|api[_-]?key|access[_-]?key|clave|auth)["']?\s*[:=]/i,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
  /\b(?=[A-Za-z0-9_+/=-]{32,}\b)(?=[A-Za-z0-9_+/=-]*\d)(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9_+/=-]{32,}/
];

/** ¿Tiene pinta de secreto? Prefiere equivocarse por exceso. */
function pareceSecreto(s) {
  const t = String(s == null ? '' : s);
  if (!t) return false;
  return RE_SECRETO.some((re) => re.test(t));
}

// Opciones cuyo VALOR es un secreto aunque no lo parezca («--password hola»).
const OPC_SECRETAS = /^-{1,2}(password|passwd|pass|pwd|token|api-?key|secret|auth|key|access-key|client-secret|private-key|bearer)$/i;
const VAR_SECRETA = /(PASS|PWD|TOKEN|SECRET|KEY|AUTH|CREDENTIAL|COOKIE)/i;

/**
 * Tapa en una orden lo que parezca secreto, para poder enviarla fuera (al
 * modelo de respaldo). Prefiere tapar de mas: la orden tapada solo sirve
 * para que alguien adivine en ocho palabras que hace.
 */
function limpiarSecretos(texto) {
  return String(texto == null ? '' : texto)
    .replace(/-----BEGIN [A-Z0-9 ]*(PRIVATE KEY|CERTIFICATE)-----[\s\S]*?(-----END [A-Z0-9 ]*(PRIVATE KEY|CERTIFICATE)-----|$)/g, '[clave omitida]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|sk_(live|test)_[A-Za-z0-9]{8,}|gsk_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[abprs]-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{8,})/g, '[secreto]')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(\.[A-Za-z0-9_-]+)?/g, '[secreto]')
    .replace(/(bearer\s+)\S+/gi, '$1[secreto]')
    .replace(/((?:authorization|x-api-key|api-key|cookie)\s*:\s*)[^'"\n]+/gi, '$1[secreto]')
    .replace(/((?:password|passwd|pwd|contrase(?:ñ|n)a|secret|token|api[_-]?key|access[_-]?key|clave|auth)["']?\s*[:=]\s*)(["']?)[^\s"'&,;]+\2/gi, '$1[secreto]')
    .replace(/(-{1,2}(?:password|passwd|pass|pwd|token|api-?key|secret|auth|access-key|client-secret|private-key|bearer)(?:\s+|=))(["']?)[^\s"']+\2/gi, '$1[secreto]')
    .replace(/\b([A-Z_]*(?:PASS|PWD|TOKEN|SECRET|KEY|AUTH|CREDENTIAL|COOKIE)[A-Z_]*=)(["']?)[^\s"']*\2/g, '$1[secreto]')
    .replace(/(\s-p)(?!\s)\S+/g, '$1[secreto]')                       // mysql -pclave
    .replace(/(\s-u\s+[^\s:]+:)\S+/g, '$1[secreto]')                   // curl -u user:clave
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, '$1[secreto]@')
    .replace(/\b(?=[A-Za-z0-9_+/=-]{32,}\b)(?=[A-Za-z0-9_+/=-]*\d)(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9_+/=-]{32,}/g, '[dato largo]');
}

// --------------------------------------------------------------- ayudas

function recortar(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  return t.slice(0, n - 1).trimEnd() + '…';
}

function mayuscula(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
function minuscula(s) {
  // «Git», «Python»… se quedan: solo baja el verbo del principio.
  return s ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

/** Un objeto apto para la frase, o null si no debe salir. */
function objeto(s, n = MAX_OBJETO) {
  const t = String(s == null ? '' : s).trim();
  if (!t || pareceSecreto(t)) return null;
  return recortar(t, n);
}

/**
 * Ruta legible: el nombre del archivo, o la ruta relativa si es corta.
 * «/var/www/html/app/index.php» → «index.php»; «src/app.js» → «src/app.js».
 */
function corta(ruta) {
  let r = String(ruta == null ? '' : ruta).trim().replace(/^['"]|['"]$/g, '');
  if (!r) return '';
  if (r === '.' || r === './') return 'la carpeta actual';
  if (r === '..') return 'la carpeta superior';
  if (r === '~' || r === '$HOME') return 'la carpeta personal';
  if (r === '/') return '/';
  if (/^\$\{?\w+\}?$/.test(r) || r.includes('$(')) return 'varios archivos';
  r = r.replace(/^\.\//, '');
  const sinBarra = r.replace(/\/+$/, '');
  if (!sinBarra.startsWith('/') && !sinBarra.startsWith('~') && sinBarra.length <= 28) return sinBarra;
  const partes = sinBarra.split('/').filter(Boolean);
  return partes.length ? partes[partes.length - 1] : sinBarra;
}

function ruta(r) { return objeto(corta(r)); }

/** El host de una URL, sin usuario, clave ni ruta. */
function host(url) {
  const s = String(url || '').trim().replace(/^['"]|['"]$/g, '');
  const m = s.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]*@)?([^/\s?#]+)/i);
  if (m) return m[1];
  const m2 = s.match(/^(?:[^@/\s]*@)?([a-z0-9.-]+\.[a-z]{2,}|localhost|\d+\.\d+\.\d+\.\d+)(:\d+)?(\/|$)/i);
  return m2 ? m2[1] + (m2[2] || '') : '';
}

/** Une objetos: «a», «a y b», «a, b y 3 más». */
function lista(objs) {
  const v = [...new Set(objs.filter(Boolean))];
  if (!v.length) return '';
  if (v.length === 1) return v[0];
  if (v.length === 2) return `${v[0]} y ${v[1]}`;
  return `${v[0]}, ${v[1]} y ${v.length - 2} más`;
}

function citar(patron, n = 28) {
  const p = String(patron == null ? '' : patron);
  if (!p || pareceSecreto(p) || p.length > n || /[\n\r]/.test(p)) return null;
  // Una expresion regular complicada no dice nada leida en voz alta.
  const meta = (p.match(/[\\[\](){}|^$*+?]/g) || []).length;
  if (meta >= 3) return null;
  return `"${p}"`;
}

// -------------------------------------------------------- tokenizador

/**
 * Parte una orden de shell en comandos. Respeta comillas simples y dobles,
 * $'…', escapes, $(…) y `…` (dentro no se parte), comentarios y heredocs.
 * Devuelve [{ palabras:[], redir:[{op, destino}], heredoc, tuberia }].
 * tuberia = true si su entrada viene de un "|" anterior.
 */
function tokenizar(orden) {
  const s = String(orden == null ? '' : orden);
  const cmds = [];
  let cur = nuevo(false);
  let palabra = null;          // null = no hay palabra a medias
  let pendientesHeredoc = [];  // delimitadores que esperan al salto de linea
  let i = 0;

  function nuevo(tuberia) { return { palabras: [], redir: [], heredoc: '', tuberia }; }
  function cerrarPalabra() {
    if (palabra == null) return;
    const ult = cur._redirPendiente;
    if (ult) { ult.destino = palabra; cur._redirPendiente = null; }
    else cur.palabras.push(palabra);
    palabra = null;
  }
  function cerrarCmd(siguienteTuberia) {
    cerrarPalabra();
    delete cur._redirPendiente;
    if (cur.palabras.length || cur.redir.length || cur.heredoc) cmds.push(cur);
    cur = nuevo(siguienteTuberia);
  }

  while (i < s.length) {
    const c = s[i];

    if (c === '\\' && i + 1 < s.length) {
      if (s[i + 1] === '\n') { i += 2; continue; }        // continuacion de linea
      palabra = (palabra || '') + s[i + 1]; i += 2; continue;
    }
    if (c === "'") {
      const fin = s.indexOf("'", i + 1);
      const j = fin < 0 ? s.length : fin;
      palabra = (palabra || '') + s.slice(i + 1, j); i = j + 1; continue;
    }
    if (c === '$' && s[i + 1] === "'") {
      const fin = s.indexOf("'", i + 2);
      const j = fin < 0 ? s.length : fin;
      palabra = (palabra || '') + s.slice(i + 2, j); i = j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1; let txt = '';
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) { txt += s[j + 1]; j += 2; continue; }
        if (s[j] === '$' && s[j + 1] === '(') { const k = cerrarParen(s, j + 1); txt += s.slice(j, k); j = k; continue; }
        txt += s[j]; j++;
      }
      palabra = (palabra || '') + txt; i = j + 1; continue;
    }
    if (c === '$' && s[i + 1] === '(') {
      const k = cerrarParen(s, i + 1);
      palabra = (palabra || '') + s.slice(i, k); i = k; continue;
    }
    if (c === '`') {
      const fin = s.indexOf('`', i + 1);
      const j = fin < 0 ? s.length : fin;
      palabra = (palabra || '') + s.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === '#' && palabra == null) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (c === '\n') {
      cerrarCmd(false);
      // Cuerpo de los heredocs abiertos en esta linea: hasta su delimitador.
      for (const h of pendientesHeredoc) {
        const lineas = [];
        let j = i + 1;
        for (;;) {
          if (j >= s.length) { i = s.length; break; }
          let fin = s.indexOf('\n', j); if (fin < 0) fin = s.length;
          const linea = s.slice(j, fin);
          j = fin + 1;
          if ((h.quitarTab ? linea.replace(/^\t+/, '') : linea).trim() === h.delim) { i = fin; break; }
          lineas.push(linea);
          if (fin >= s.length) { i = s.length; break; }
        }
        h.cmd.heredoc += (h.cmd.heredoc ? '\n' : '') + lineas.join('\n');
      }
      pendientesHeredoc = [];
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { cerrarPalabra(); i++; continue; }

    // Operadores
    const dos = s.slice(i, i + 2);
    const tres = s.slice(i, i + 3);
    if (dos === '&&' || dos === '||') { cerrarCmd(false); i += 2; continue; }
    if (c === ';') { cerrarCmd(false); i += (dos === ';;' ? 2 : 1); continue; }
    if (c === '|') { cerrarCmd(true); i += (dos === '|&' ? 2 : 1); continue; }
    if (c === '&' && dos !== '&>') { cerrarCmd(false); i++; continue; }
    const sep = (k) => k === undefined || /[\s;&|)]/.test(k);
    if (c === '{' && s[i + 1] === '}') { palabra = (palabra || '') + '{}'; i += 2; continue; }
    if (c === '(' || c === ')' || c === '{' && palabra == null && sep(s[i + 1]) || c === '}' && palabra == null && sep(s[i + 1])) {
      if (c === '(' && palabra != null) { palabra += c; i++; continue; }  // f() o =(…)
      cerrarCmd(false); i++; continue;
    }

    // Redirecciones: <<<, <<-, <<, >>, >, <, &>, 2>, 2>&1…
    const numRedir = palabra != null && /^\d$/.test(palabra) && (c === '>' || c === '<');
    if (c === '<' || c === '>' || dos === '&>') {
      if (numRedir) palabra = null; else cerrarPalabra();
      if (tres === '<<<') { cur._redirPendiente = { op: '<<<', destino: '' }; cur.redir.push(cur._redirPendiente); i += 3; continue; }
      if (dos === '<<') {
        let j = i + 2; let quitarTab = false;
        if (s[j] === '-') { quitarTab = true; j++; }
        while (s[j] === ' ' || s[j] === '\t') j++;
        let delim = '';
        if (s[j] === "'" || s[j] === '"') {
          const q = s[j]; const fin = s.indexOf(q, j + 1);
          delim = s.slice(j + 1, fin < 0 ? s.length : fin); j = (fin < 0 ? s.length : fin) + 1;
        } else {
          while (j < s.length && !/[\s;&|<>()]/.test(s[j])) { delim += s[j] === '\\' ? '' : s[j]; j++; }
        }
        cur.redir.push({ op: '<<', destino: delim });
        pendientesHeredoc.push({ delim, quitarTab, cmd: cur });
        i = j; continue;
      }
      let op = c; let j = i + 1;
      if (dos === '&>') { op = '>'; j = i + 2; if (s[j] === '>') j++; }
      else if (dos === '>>') { op = '>>'; j = i + 2; }
      else if (dos === '>|') { op = '>'; j = i + 2; }
      if (s[j] === '&') {           // 2>&1, >&2: a otro descriptor, no a archivo
        j++; while (/[0-9-]/.test(s[j] || '')) j++;
        i = j; continue;
      }
      cur._redirPendiente = { op, destino: '' };
      cur.redir.push(cur._redirPendiente);
      i = j; continue;
    }

    palabra = (palabra || '') + c; i++;
  }
  cerrarCmd(false);
  return cmds;
}

function cerrarParen(s, abre) {
  let prof = 0;
  for (let j = abre; j < s.length; j++) {
    if (s[j] === '(') prof++;
    else if (s[j] === ')') { prof--; if (prof === 0) return j + 1; }
    else if (s[j] === "'") { const f = s.indexOf("'", j + 1); if (f < 0) return s.length; j = f; }
  }
  return s.length;
}

// -------------------------------------------------- reglas por comando

// Prefijos que no cambian lo que se hace: se quitan antes de interpretar.
const ENVOLTORIOS = new Set(['sudo', 'doas', 'nohup', 'time', 'exec', 'command', 'builtin', 'nice',
  'ionice', 'stdbuf', 'timeout', 'env', 'rtk', 'unbuffer', 'chronic', 'caffeinate', 'xvfb-run', 'npx', 'pnpx', 'bunx', 'uvx', 'run0']);
// Opciones de esos prefijos que llevan valor aparte.
const OPC_CON_VALOR = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U']),
  nice: new Set(['-n']), ionice: new Set(['-c', '-n', '-p']), timeout: new Set(['-s', '-k']),
  env: new Set(['-u', '-C', '-S']), stdbuf: new Set([]), npx: new Set(['-p', '--package']), xargs: new Set(['-I', '-n', '-P', '-d', '-L', '-s', '-E'])
};
// Ordenes que no aportan nada a la frase si van acompañadas de otras.
const TRIVIALES = new Set(['cd', 'pushd', 'popd', 'echo', 'printf', 'true', 'false', ':', 'set', 'export',
  'unset', 'source', '.', 'clear', 'pwd', 'shopt', 'trap', 'wait', 'local', 'declare', 'readonly', 'alias',
  'for', 'while', 'until', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'case', 'esac', 'in', 'select',
  'function', 'return', 'exit', 'break', 'continue', '[', '[[', 'test', 'read', 'let', 'eval', 'umask', 'type', 'hash']);

function base(cmd) { return String(cmd || '').replace(/^.*[\\/]/, '').toLowerCase(); }

/** Quita prefijos (sudo, VAR=x, timeout 30…) y devuelve las palabras utiles. */
function desenvolver(palabras) {
  let p = palabras.slice();
  for (let vuelta = 0; vuelta < 8 && p.length; vuelta++) {
    // Asignaciones delante: FOO=1 BAR=2 cmd
    while (p.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(p[0])) p.shift();
    const b = base(p[0]);
    // Palabras clave de bloque delante del comando: «do cat x», «then rm y».
    if (['do', 'then', 'else', '!', 'time'].includes(b) && p.length > 1) { p.shift(); continue; }
    if (!ENVOLTORIOS.has(b)) break;
    if (b === 'npx' || b === 'pnpx' || b === 'bunx' || b === 'uvx') {
      p.shift();
      while (p.length && p[0].startsWith('-')) { const o = p.shift(); if (OPC_CON_VALOR.npx.has(o)) p.shift(); }
      continue;
    }
    p.shift();
    const conValor = OPC_CON_VALOR[b] || new Set();
    while (p.length && p[0].startsWith('-') && p[0] !== '--') {
      const o = p.shift();
      if (conValor.has(o)) p.shift();
    }
    if (p[0] === '--') p.shift();
    if (b === 'timeout' && p.length && /^\d+[smhd]?$/.test(p[0])) p.shift();
    if (b === 'env') while (p.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(p[0])) p.shift();
  }
  return p;
}

/** Argumentos que no son opciones. `conValor` = opciones que se comen la siguiente palabra. */
function posicionales(args, conValor = new Set()) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (a.startsWith('-') && a.length > 1) {
      if (conValor.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function tiene(args, ...opc) { return args.some((a) => opc.includes(a) || opc.some((o) => /^-[a-zA-Z]$/.test(o) && /^-[a-zA-Z]+$/.test(a) && a.includes(o[1]))); }

function valorDe(args, ...opc) {
  for (let i = 0; i < args.length; i++) {
    for (const o of opc) {
      if (args[i] === o) return args[i + 1];
      if (o.startsWith('--') && args[i].startsWith(o + '=')) return args[i].slice(o.length + 1);
    }
  }
  return undefined;
}

// Una interpretacion: verbo + objeto, con su peso para elegir la principal.
function I(verbo, obj, peso, extra) { return { verbo, obj: obj || '', peso, ...(extra || {}) }; }

const LENGUAJES = {
  python: 'Python', python3: 'Python', python2: 'Python', py: 'Python', node: 'Node', nodejs: 'Node', deno: 'Deno', bun: 'Bun',
  php: 'PHP', ruby: 'Ruby', perl: 'Perl', bash: 'Bash', sh: 'shell', zsh: 'shell', dash: 'shell', ksh: 'shell',
  'ts-node': 'TypeScript', tsx: 'TypeScript', lua: 'Lua', Rscript: 'R', pwsh: 'PowerShell', powershell: 'PowerShell'
};

/** Pista de que hace un script en linea, mirando su cuerpo. */
function pistaScript(codigo) {
  const c = String(codigo || '');
  if (!c.trim()) return '';
  const pistas = [
    [/\b(requests\.|urllib|http\.client|httpx|fetch\(|axios|https?\.request|https?\.get\()/, 'consulta la web'],
    [/\b(sqlite3|psycopg|pymysql|mysql\.connector|better-sqlite3|node:sqlite|DatabaseSync|PDO\(|mysqli_|pg\.Client|\.execute\(\s*["'`]\s*(SELECT|INSERT|UPDATE|DELETE))/i, 'consulta la base de datos'],
    [/\b(os\.remove|os\.unlink|shutil\.rmtree|unlinkSync|rmSync|fs\.rm\(|unlink\()/, 'borra archivos'],
    [/\b(shutil\.copy|copyFileSync|cpSync|fs\.copyFile|copy\()/, 'copia archivos'],
    [/(re\.sub|\.replace\()[\s\S]*(\.write\(|writeFileSync|write_text|file_put_contents)/, 'modifica archivos'],
    [/(\.write\(|writeFileSync|write_text|file_put_contents|open\([^)]*['"][wa]b?['"])/, 'escribe archivos'],
    [/\b(subprocess|child_process|execSync|spawnSync|os\.system|shell_exec|exec\()/, 'lanza comandos'],
    [/\b(json\.load|JSON\.parse|yaml\.safe_load|csv\.reader)/, 'analiza datos'],
    [/(open\(|readFileSync|read_text|readdirSync|os\.listdir|os\.walk|glob\.|file_get_contents)/, 'lee archivos'],
    [/\b(print|console\.log|echo)\b/, '']
  ];
  for (const [re, txt] of pistas) if (re.test(c)) return txt;
  return '';
}

function scriptEnLinea(lenguaje, codigo, peso = 3) {
  const pista = pistaScript(codigo);
  return I('Ejecutando', `un script de ${lenguaje}${pista ? ` que ${pista}` : ''}`, peso, { generica: !pista, larga: true });
}

const SUBS_GIT_REVISAR = new Set(['status', 'diff', 'show', 'blame', 'shortlog', 'describe', 'ls-files', 'rev-parse', 'grep', 'remote', 'config', 'reflog']);

function git(args) {
  const a = args.slice();
  while (a.length && a[0].startsWith('-')) { const o = a.shift(); if (['-C', '-c', '--git-dir', '--work-tree'].includes(o)) a.shift(); }
  const sub = a.shift() || '';
  const pos = posicionales(a, new Set(['-m', '-b', '-B', '-c', '-o', '--message', '-F']));
  if (sub === 'log') return I('Revisando', 'el historial de git', 2);
  if (SUBS_GIT_REVISAR.has(sub) || (sub === 'branch' && !pos.length)) return I('Revisando', 'cambios en git', 2);
  if (sub === 'add' || sub === 'commit') return I('Guardando', 'cambios en git', 4);
  if (sub === 'push') return I('Subiendo', 'cambios a git', 5);
  if (sub === 'pull' || sub === 'fetch') return I('Bajando', 'cambios de git', 4);
  if (sub === 'clone') return I('Clonando', ruta(pos[1] || (pos[0] || '').replace(/\.git$/, '')) || 'un repositorio', 5);
  if (sub === 'checkout' || sub === 'switch') {
    if (a.includes('--') || sub === 'checkout' && pos.length > 1) return I('Deshaciendo', 'cambios en git', 4);
    return I('Cambiando', `a la rama ${objeto(valorDe(a, '-b', '-c', '-B') || pos[0], 28) || ''}`.trim(), 4);
  }
  if (sub === 'branch') return I('Creando', `la rama ${objeto(pos[0], 28) || ''}`.trim(), 3);
  if (sub === 'merge' || sub === 'rebase' || sub === 'cherry-pick') return I('Integrando', 'cambios en git', 4);
  if (sub === 'stash') return I('Apartando', 'cambios en git', 3);
  if (sub === 'reset' || sub === 'restore' || sub === 'revert' || sub === 'clean') return I('Deshaciendo', 'cambios en git', 4);
  if (sub === 'rm') return I('Quitando', `${lista(pos.map(ruta)) || 'archivos'} de git`, 4);
  if (sub === 'mv') return I('Renombrando', `${ruta(pos[0]) || 'archivos'} en git`, 4);
  if (sub === 'tag') return I('Etiquetando', 'una versión en git', 4);
  if (sub === 'worktree') return I('Preparando', 'una copia de trabajo de git', 3);
  if (sub === 'init') return I('Creando', 'un repositorio git', 4);
  return I('Usando', `git ${objeto(sub, 16) || ''}`.trim(), 2);
}

function gestorPaquetes(nombre, args) {
  const pos = posicionales(args, new Set(['--prefix', '-w', '--workspace', '--filter', '-C', '--dir']));
  const sub = pos[0] || (nombre === 'yarn' ? 'install' : '');
  const resto = pos.slice(1);
  if (['install', 'i', 'ci', 'add'].includes(sub)) {
    const pkgs = resto.filter((x) => !x.startsWith('.') && !x.includes('/') || x.startsWith('@'));
    return pkgs.length ? I('Instalando', lista(pkgs.map((x) => objeto(x, 24))), 4) : I('Instalando', 'dependencias', 4);
  }
  if (['uninstall', 'remove', 'rm', 'un'].includes(sub)) return I('Quitando', lista(resto.map((x) => objeto(x, 24))) || 'dependencias', 4);
  if (['update', 'upgrade', 'up'].includes(sub)) return I('Actualizando', 'dependencias', 4);
  if (['test', 't'].includes(sub)) return I('Ejecutando', 'pruebas', 4);
  if (sub === 'run' || sub === 'run-script' || nombre !== 'npm' && sub && !['exec', 'dlx', 'create', 'init', 'audit', 'ls', 'list', 'outdated', 'publish', 'pack', 'link', 'version', 'view', 'info'].includes(sub)) {
    const tarea = sub === 'run' || sub === 'run-script' ? resto[0] : sub;
    return tareaNpm(tarea);
  }
  if (sub === 'start') return I('Arrancando', 'la aplicación', 4);
  if (sub === 'audit') return I('Revisando', 'la seguridad de las dependencias', 3);
  if (sub === 'ls' || sub === 'list' || sub === 'outdated' || sub === 'view' || sub === 'info') return I('Revisando', 'dependencias', 2);
  if (sub === 'publish') return I('Publicando', 'el paquete', 5);
  if (sub === 'init' || sub === 'create') return I('Creando', 'un proyecto nuevo', 4);
  if (sub === 'exec' || sub === 'dlx') return interpretarPalabras(resto, 0);
  return I('Ejecutando', `${nombre} ${objeto(sub, 16) || ''}`.trim(), 2, { generica: true });
}

function tareaNpm(tarea) {
  const t = String(tarea || '');
  if (!t) return I('Revisando', 'las tareas del proyecto', 2);
  if (/^(build|compile|bundle|dist)(:|$)/i.test(t)) return I('Compilando', '', 4);
  if (/^(test|spec|e2e)(:|$)/i.test(t)) return I('Ejecutando', 'pruebas', 4);
  if (/^(lint|format|prettier|eslint|check|typecheck|tsc)(:|$)/i.test(t)) return I('Revisando', 'el código', 3);
  if (/^(dev|start|serve|preview|watch)(:|$)/i.test(t)) return I('Arrancando', 'la aplicación', 4);
  if (/^(deploy|release|publish)(:|$)/i.test(t)) return I('Desplegando', '', 5);
  if (/^(migrate|db|seed)(:|$)/i.test(t)) return I('Actualizando', 'la base de datos', 5);
  return I('Ejecutando', `la tarea ${objeto(t, 24) || ''}`.trim(), 3);
}

const PRUEBAS = new Set(['jest', 'vitest', 'mocha', 'ava', 'tap', 'pytest', 'py.test', 'phpunit', 'pest', 'rspec', 'playwright', 'cypress', 'karma', 'nyc', 'c8']);
const COMPILAR = new Set(['tsc', 'webpack', 'vite', 'esbuild', 'rollup', 'parcel', 'babel', 'gcc', 'g++', 'clang', 'javac', 'rustc', 'swc', 'turbo', 'nx']);

function interprete(nombre, args, heredoc, peso) {
  const lenguaje = LENGUAJES[nombre] || nombre;
  // Comprobar sintaxis
  if (nombre.startsWith('node') && tiene(args, '--check', '-c')) return I('Comprobando', `la sintaxis de ${lista(posicionales(args).map(ruta)) || 'un script'}`, 3);
  if (nombre === 'php' && tiene(args, '-l')) return I('Comprobando', `la sintaxis de ${lista(posicionales(args).map(ruta)) || 'un script'}`, 3);
  if (nombre.startsWith('node') && args.includes('--test')) return I('Ejecutando', 'pruebas', 4);
  // python -m modulo
  const modulo = valorDe(args, '-m');
  if (modulo) {
    const resto = args.slice(args.indexOf('-m') + 2);
    if (/^(pytest|unittest|nose2?)$/.test(modulo)) return I('Ejecutando', 'pruebas', 4);
    if (modulo === 'pip') return gestorPip(resto);
    if (modulo === 'py_compile' || modulo === 'compileall') return I('Comprobando', 'la sintaxis de Python', 3);
    if (modulo === 'http.server') return I('Arrancando', 'un servidor web', 4);
    if (modulo === 'venv') return I('Creando', 'un entorno de Python', 3);
    if (modulo === 'json.tool') return I('Formateando', 'JSON', 1);
    return I('Ejecutando', `el módulo ${objeto(modulo, 24) || ''} de Python`.replace('  ', ' '), 3);
  }
  // Codigo en linea. Solo cuentan las opciones del interprete, las que van
  // ANTES del script: en «python app.py -c conf» el -c es del programa.
  const primero = args.findIndex((a) => !a.startsWith('-'));
  const delInterprete = primero < 0 ? args : args.slice(0, primero + 1);
  const OPC_CODIGO = {
    python: ['-c'], node: ['-e', '--eval', '-p', '--print', '-pe'], deno: ['eval'], php: ['-r'], ruby: ['-e'],
    perl: ['-e', '-E', '-pe', '-ne', '-lne', '-pie', '-lane'], lua: ['-e']
  };
  const familia = /^python/.test(nombre) || nombre === 'py' ? 'python' : /^node/.test(nombre) || nombre === 'bun' ? 'node' : nombre;
  const enLinea = OPC_CODIGO[familia] ? valorDe(delInterprete, ...OPC_CODIGO[familia]) : undefined;
  if (enLinea != null) return scriptEnLinea(lenguaje, enLinea, peso);
  if (/^(bash|sh|zsh|dash|ksh)$/.test(nombre)) {
    const idx = delInterprete.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
    if (idx >= 0 && args[idx + 1] != null) return { anidada: args[idx + 1] };
    if (primero < 0 && heredoc) return { anidada: heredoc };
  }
  if ((nombre === 'pwsh' || nombre === 'powershell') && valorDe(args, '-Command', '-c') != null) {
    return scriptEnLinea('PowerShell', valorDe(args, '-Command', '-c'), peso);
  }
  if (nombre === 'deno' || nombre === 'bun') {
    const pos = posicionales(args);
    if (pos[0] === 'test') return I('Ejecutando', 'pruebas', 4);
    if (pos[0] === 'install' || pos[0] === 'add') return I('Instalando', 'dependencias', 4);
    if (pos[0] === 'run' && pos[1]) return I('Ejecutando', `el script ${ruta(pos[1])}`, 3);
  }
  const pos = posicionales(args, new Set(['-W', '-X', '--require', '-r', '--import', '--loader', '-d']));
  const script = pos.find((x) => x !== '-' && !/^(run|test)$/.test(x));
  if (script) {
    if (/(^|\/)(manage\.py)$/.test(script)) return I('Ejecutando', `manage.py ${objeto(pos[pos.indexOf(script) + 1], 20) || ''}`.trim(), 3);
    if (/(^|\/)artisan$/.test(script)) return I('Ejecutando', `artisan ${objeto(pos[pos.indexOf(script) + 1], 24) || ''}`.trim(), 3);
    if (/(^|[._/-])(tests?|spec)([._/-]|$)/i.test(corta(script))) return I('Ejecutando', `pruebas de ${ruta(script)}`, 4);
    return I('Ejecutando', `el script ${ruta(script)}`, 3);
  }
  // Sin script: lee de la entrada (heredoc o tuberia).
  if (heredoc) return scriptEnLinea(lenguaje, heredoc, peso);
  return scriptEnLinea(lenguaje, '', peso);
}

function gestorPip(args) {
  const pos = posicionales(args, new Set(['-r', '--requirement', '-t', '--target', '-i', '--index-url']));
  if (pos[0] === 'install') {
    const pkgs = pos.slice(1);
    return pkgs.length && !args.includes('-r') ? I('Instalando', lista(pkgs.map((x) => objeto(x, 24))), 4) : I('Instalando', 'dependencias de Python', 4);
  }
  if (pos[0] === 'uninstall') return I('Quitando', 'dependencias de Python', 4);
  return I('Revisando', 'dependencias de Python', 2);
}

function servicio(accion, nombre) {
  const n = objeto(String(nombre || '').replace(/\.service$/, ''), 28);
  const de = n ? `el servicio ${n}` : 'un servicio';
  switch (accion) {
    case 'restart': case 'try-restart': case 'reload-or-restart': return I('Reiniciando', de, 5);
    case 'reload': case 'force-reload': return I('Recargando', de, 5);
    case 'start': return I('Arrancando', de, 5);
    case 'stop': case 'kill': return I('Parando', de, 5);
    case 'enable': return I('Activando', de, 5);
    case 'disable': case 'mask': return I('Desactivando', de, 5);
    case 'daemon-reload': return I('Recargando', 'la configuración de systemd', 3);
    case 'list-units': case 'list-unit-files': case '--failed': case 'list-timers': return I('Revisando', 'los servicios', 2);
    case 'cat': case 'edit': return I(accion === 'edit' ? 'Editando' : 'Leyendo', `la configuración de ${n || 'un servicio'}`, 3);
    default: return I('Revisando', de, 2);
  }
}

function docker(args) {
  const a = args.slice();
  while (a.length && a[0].startsWith('-')) { const o = a.shift(); if (['-H', '--context', '-c', '--host'].includes(o)) a.shift(); }
  let sub = a.shift() || '';
  if (sub === 'container' || sub === 'image') sub = a.shift() || sub;
  const compose = sub === 'compose' || sub === 'docker-compose';
  if (compose) sub = posicionales(a, new Set(['-f', '--file', '-p', '--project-name']))[0] || '';
  const pos = posicionales(a, new Set(['-p', '-e', '--env', '-v', '--volume', '--name', '-w', '-u', '--network', '-t', '--tag', '--tail', '--since', '-n']));
  const objetivo = objeto(compose ? pos[1] : pos[0], 28);
  switch (sub) {
    case 'ps': case 'ls': case 'stats': case 'top': return I('Revisando', 'contenedores', 2);
    case 'images': return I('Revisando', 'imágenes de Docker', 2);
    case 'logs': return I('Leyendo', `registros de ${objetivo || 'un contenedor'}`, 2);
    case 'build': return I('Construyendo', 'una imagen de Docker', 5);
    case 'pull': return I('Descargando', `la imagen ${objetivo || ''}`.trim(), 4);
    case 'push': return I('Subiendo', `la imagen ${objetivo || ''}`.trim(), 5);
    case 'up': return I('Levantando', 'contenedores', 5);
    case 'down': return I('Parando', 'contenedores', 5);
    case 'run': return I('Lanzando', `un contenedor${objetivo ? ' de ' + objetivo : ''}`, 5);
    case 'exec': return I('Ejecutando', `en el contenedor ${objetivo || ''}`.trim(), 3);
    case 'restart': return I('Reiniciando', `${compose ? 'contenedores' : 'el contenedor ' + (objetivo || '')}`.trim(), 5);
    case 'stop': case 'kill': return I('Parando', `${compose ? 'contenedores' : 'el contenedor ' + (objetivo || '')}`.trim(), 5);
    case 'start': return I('Arrancando', `${compose ? 'contenedores' : 'el contenedor ' + (objetivo || '')}`.trim(), 5);
    case 'rm': case 'rmi': case 'prune': return I('Borrando', `contenedores o imágenes de Docker`, 5);
    case 'inspect': return I('Revisando', `${objetivo || 'un contenedor'}`, 2);
    case 'cp': return I('Copiando', 'archivos de un contenedor', 4);
    default: return I('Usando', `docker ${objeto(sub, 16) || ''}`.trim(), 2);
  }
}

function baseDatos(nombre, args, heredoc) {
  let quien = valorDe(args, '-d', '--dbname', '-D', '--database');
  if (!quien && nombre === 'sqlite3') quien = posicionales(args)[0];
  if (!quien && (nombre === 'mysql' || nombre === 'mariadb')) quien = posicionales(args, new Set(['-u', '-h', '-P', '-e', '--user', '--host', '--port', '-S']))[0];
  if (!quien && nombre === 'psql') {
    const p = posicionales(args, new Set(['-U', '-h', '-p', '-c', '-f', '--username', '--host', '--port', '--command', '--file']))[0];
    quien = p && /^postgres(ql)?:\/\//.test(p) ? (p.match(/\/([^/?]+)(\?|$)/) || [])[1] : p;
  }
  const sql = String(valorDe(args, '-c', '-e', '--command', '--execute') || (nombre === 'sqlite3' ? posicionales(args)[1] : '') || heredoc || '');
  const n = ruta(quien);
  const de = n ? `la base de datos ${n}` : 'la base de datos';
  if (/^\s*(insert|update|delete|alter|create|drop|truncate|replace)\b/im.test(sql)) return I('Modificando', de, 5);
  return I('Consultando', de, 3);
}

function http(nombre, args) {
  const conValor = new Set(['-o', '-X', '-H', '-d', '-u', '--data', '--data-raw', '--data-binary', '--json', '-F', '--form', '--header',
    '--request', '--user', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar', '-m', '--max-time',
    '--connect-timeout', '-w', '--write-out', '-O', '--output-document', '-T', '--upload-file', '--retry', '-K', '--config', '--resolve', '-x', '--proxy', '-P']);
  const pos = posicionales(args, conValor);
  const url = pos.find((x) => /^[a-z]+:\/\//i.test(x) || host(x)) || pos[0];
  const h = objeto(host(url), 40) || 'una URL';
  const metodo = String(valorDe(args, '-X', '--request') || '').toUpperCase();
  const envia = metodo && metodo !== 'GET' && metodo !== 'HEAD' || tiene(args, '-d', '--data', '--data-raw', '--data-binary', '--json', '-F', '--form', '-T', '--upload-file');
  if (envia) return I('Enviando', `datos a ${h}`, 4);
  const destino = valorDe(args, '-o', '--output', '-O', '--output-document');
  if (nombre === 'wget' || destino && destino !== '/dev/null' && destino !== '-' || tiene(args, '-O') && nombre === 'curl') {
    return I('Descargando', `${destino && destino !== '-' && destino !== '/dev/null' ? (ruta(destino) || 'un archivo') + ' de ' : 'de '}${h}`, 4);
  }
  return I('Consultando', h, 3);
}

/** Interpreta un comando ya tokenizado. Devuelve una I(), o {anidada: script}. */
function interpretarPalabras(palabrasIn, profundidad, cmd = {}) {
  const palabras = desenvolver(palabrasIn);
  const heredoc = cmd.heredoc || '';
  const escribeEn = (cmd.redir || []).filter((r) => (r.op === '>' || r.op === '>>') && r.destino && !/^\/dev\/(null|std(out|err)|tty)$/.test(r.destino)).map((r) => r.destino);
  const leeDe = (cmd.redir || []).filter((r) => r.op === '<' && r.destino).map((r) => r.destino);
  if (!palabras.length) {
    if (escribeEn.length) return I('Escribiendo', lista(escribeEn.map(ruta)), 3);
    return null;
  }
  const nombre = base(palabras[0]);
  const args = palabras.slice(1);
  const pos = (cv) => posicionales(args, cv);
  const escribe = () => escribeEn.length ? I('Escribiendo', lista(escribeEn.map(ruta)), 4) : null;

  switch (nombre) {
    case 'cd': case 'pushd': {
      const d = ruta(pos()[0]);
      return I('Entrando', `en ${d || 'una carpeta'}`, 0, { trivial: true });
    }
    case 'echo': case 'printf': case 'print':
      return escribe() || I('Mostrando', 'un mensaje', 0, { trivial: true });
    case 'sleep': return I('Esperando', `${objeto(args[0], 8) || 'un momento'}${/^\d+$/.test(args[0] || '') ? ' s' : ''}`, 0.5, { trivial: true });
    case 'xargs': {
      const p = args.slice();
      while (p.length && p[0].startsWith('-')) { const o = p.shift(); if (OPC_CON_VALOR.xargs.has(o)) p.shift(); }
      return p.length ? interpretarPalabras(p, profundidad, {}) : I('Procesando', 'una lista', 1);
    }

    // ---- archivos
    case 'cp': case 'rsync': case 'scp': case 'install': case 'ditto': case 'robocopy': case 'copy-item': {
      const p = pos(new Set(['-e', '--exclude', '--include', '-t', '--target-directory', '-m', '-o', '-g', '-P', '-i', '-F', '--filter', '--chmod', '--chown']));
      if (nombre === 'install' && (tiene(args, '-d') || !p.length)) return I('Creando', `carpeta ${lista(p.map(ruta)) || ''}`.trim(), 3);
      const dest = valorDe(args, '-t', '--target-directory') || (p.length > 1 ? p[p.length - 1] : null);
      const fuentes = valorDe(args, '-t', '--target-directory') ? p : p.slice(0, -1);
      const remoto = (x) => /^[^/\s]*@?[a-z0-9.-]+:/i.test(x || '') && !/^[a-z]:[\\/]/i.test(x || '');
      const destTxt = dest ? (remoto(dest) ? objeto(dest.split(':')[0].replace(/^.*@/, ''), 28) : ruta(dest)) : null;
      if (fuentes.length === 1 && !remoto(fuentes[0]) && !/[*?]/.test(fuentes[0]) && destTxt) return I('Copiando', `${ruta(fuentes[0])} a ${destTxt}`, 4);
      return I('Copiando', `archivos${destTxt ? ' a ' + destTxt : ''}`, 4);
    }
    case 'mv': case 'move-item': case 'rename': {
      const p = pos(new Set(['-t', '--target-directory', '-S']));
      if (p.length === 2) {
        const dir = (x) => x.replace(/\/+$/, '').replace(/[^/]*$/, '');
        const mismoDir = dir(p[0]) === dir(p[1]) && !p[1].endsWith('/');
        return mismoDir ? I('Renombrando', `${ruta(p[0])} a ${ruta(p[1])}`, 4) : I('Moviendo', `${ruta(p[0])} a ${ruta(p[1])}`, 4);
      }
      return I('Moviendo', `archivos${p.length ? ' a ' + ruta(p[p.length - 1]) : ''}`, 4);
    }
    case 'rm': case 'rmdir': case 'unlink': case 'shred': case 'remove-item': case 'del': case 'trash': case 'trash-put':
      return I('Borrando', lista(pos().map(ruta)) || 'archivos', 5);
    case 'mkdir': case 'md': return I('Creando', `carpeta ${lista(pos(new Set(['-m', '--mode'])).map(ruta))}`.trim(), 3);
    case 'touch': case 'new-item': return I('Creando', lista(pos(new Set(['-d', '-t', '-r'])).map(ruta)) || 'un archivo', 3);
    case 'ln': return I('Enlazando', lista(pos(new Set(['-t', '-S'])).slice(-1).map(ruta)) || 'archivos', 3);
    case 'chmod': case 'chown': case 'chgrp': case 'setfacl': case 'icacls': case 'chattr': {
      const p = pos(new Set(['-m', '-x', '--reference']));
      const objs = nombre === 'setfacl' ? p : p.slice(1);
      return I('Cambiando', `permisos de ${lista(objs.map(ruta)) || 'archivos'}`, 4);
    }
    case 'tee': {
      const p = pos();
      return p.length ? I('Escribiendo', lista(p.map(ruta)), 4) : I('Mostrando', 'la salida', 0.5);
    }
    case 'dd': return I('Copiando', 'datos en bruto', 4);
    case 'truncate': return I('Vaciando', lista(pos(new Set(['-s', '--size'])).map(ruta)) || 'un archivo', 4);

    // ---- leer
    case 'cat': case 'bat': case 'batcat': case 'less': case 'more': case 'nl': case 'get-content': case 'type': case 'od': case 'xxd': case 'hexdump': case 'strings': {
      const p = pos();
      if (!p.length && heredoc && escribeEn.length) return I('Escribiendo', lista(escribeEn.map(ruta)), 4);
      if (escribeEn.length) return I('Escribiendo', lista(escribeEn.map(ruta)), 4);
      if (!p.length) return cmd.tuberia ? I('Mostrando', 'la salida', 0.5) : I('Leyendo', lista(leeDe.map(ruta)) || 'la entrada', 1);
      return I('Leyendo', lista(p.map(ruta)), 2);
    }
    case 'head': case 'tail': {
      const p = pos(new Set(['-n', '-c', '--lines', '--bytes', '--pid', '-s']));
      if (!p.length) return I('Recortando', 'la salida', 0.5);
      if (nombre === 'tail' && tiene(args, '-f', '-F', '--follow')) return I('Siguiendo', lista(p.map(ruta)), 3);
      return I('Leyendo', lista(p.map(ruta)), 2);
    }
    case 'wc': {
      const p = pos();
      return p.length ? I('Contando', `líneas de ${lista(p.map(ruta))}`, 1.5) : I('Contando', 'resultados', 0.5);
    }
    case 'stat': case 'file': case 'readlink': case 'realpath': case 'md5sum': case 'sha256sum': case 'sha1sum':
      return I('Revisando', lista(pos().map(ruta)) || 'archivos', 1.5);
    case 'ls': case 'dir': case 'tree': case 'exa': case 'eza': case 'lsd': case 'get-childitem': case 'gci': {
      const p = pos(new Set(['-I', '-L', '--ignore', '-P', '--sort', '--color', '-w']));
      if (p.length > 1 && p.every((x) => /\.[a-z0-9]{1,5}$/i.test(x))) return I('Revisando', lista(p.map(ruta)), 1.5);
      const d = p.length ? lista(p.map(ruta)) : 'actual';
      return I('Revisando', d === 'actual' || d === 'la carpeta actual' ? 'la carpeta actual' : `la carpeta ${d}`, 1.5);
    }
    case 'du': case 'ncdu': return I('Midiendo', `el tamaño de ${lista(pos(new Set(['-d', '--max-depth', '--exclude'])).map(ruta)) || 'la carpeta actual'}`, 1.5);
    case 'df': case 'free': case 'uptime': case 'uname': case 'hostname': case 'whoami': case 'id': case 'lsblk': case 'nproc': case 'lscpu': case 'vmstat': case 'iostat': case 'date': case 'timedatectl':
      return I('Revisando', 'el sistema', 1);
    case 'which': case 'whereis': case 'command-v': return I('Buscando', `dónde está ${objeto(pos()[0], 20) || 'un programa'}`, 1);

    // ---- buscar
    case 'grep': case 'egrep': case 'fgrep': case 'rg': case 'ag': case 'ack': case 'select-string': case 'zgrep': case 'git-grep': {
      const cv = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '--include', '--exclude', '--exclude-dir', '-g', '--glob', '-t', '--type', '-T', '--max-count', '--context', '--color', '--colour', '-d', '-D', '--regexp', '--max-depth']);
      const p = pos(cv);
      const pat = valorDe(args, '-e', '--regexp', '-Pattern') != null ? valorDe(args, '-e', '--regexp', '-Pattern') : p.shift();
      const donde = p.filter((x) => x !== '.' && x !== './').map(ruta).filter(Boolean);
      const q = citar(pat);
      const que = q || 'coincidencias';
      if (cmd.tuberia && !donde.length) return I('Filtrando', q ? `por ${q}` : 'la salida', 1.5);
      if (tiene(args, '-l', '--files-with-matches', '-L', '--files-without-match')) return I('Buscando', `archivos con ${que}${donde.length ? ' en ' + lista(donde) : ''}`, 2.5);
      return I('Buscando', `${que}${donde.length ? ' en ' + lista(donde) : ''}`, 2.5);
    }
    case 'find': case 'fd': case 'fdfind': case 'locate': case 'mlocate': {
      const p = pos(new Set(['-name', '-iname', '-path', '-type', '-maxdepth', '-mindepth', '-mtime', '-size', '-newer', '-user', '-perm', '-regex', '-e', '--extension', '-t', '--type', '-d', '--max-depth', '-E', '--exclude', '-exec', '-not']));
      const nom = valorDe(args, '-name', '-iname', '-path', '-regex');
      const ext = valorDe(args, '-e', '--extension');
      const patron = nom || (ext ? '*.' + ext : (nombre !== 'find' ? p.shift() : null));
      const lugar = nombre === 'find' ? p[0] : p[0];
      const en = lugar && lugar !== '.' && lugar !== './' ? ` en ${ruta(lugar)}` : '';
      const q = citar(patron, 24);
      if (args.includes('-delete')) return I('Borrando', `archivos${q ? ' ' + q : ''}${en}`, 5);
      const exec = args.indexOf('-exec');
      if (exec >= 0) {
        const fin = args.findIndex((x, k) => k > exec && (x === ';' || x === '\\;' || x === '+'));
        const sub = interpretarPalabras(args.slice(exec + 1, fin < 0 ? undefined : fin), profundidad, {});
        if (sub && !sub.anidada && sub.peso >= 3) return sub;
      }
      return I('Buscando', `archivos${q ? ' ' + q : ''}${en}`, 2);
    }

    // ---- modificar texto
    case 'sed': case 'gsed': {
      const cv = new Set(['-e', '-f', '--expression', '--file', '-l']);
      const p = pos(cv);
      const tieneExpr = valorDe(args, '-e', '--expression') != null || valorDe(args, '-f', '--file') != null;
      const archivos = (tieneExpr ? p : p.slice(1)).map(ruta).filter(Boolean);
      if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) return I('Modificando', lista(archivos) || 'archivos', 5);
      if (!archivos.length) return I('Transformando', 'texto', 0.5);
      return escribe() || I('Leyendo', lista(archivos), 2);
    }
    case 'perl': {
      if (args.some((a) => /^-[a-zA-Z]*i/.test(a))) {
        const p = pos(new Set(['-e', '-E', '-M', '-I']));
        return I('Modificando', lista(p.map(ruta)) || 'archivos', 5);
      }
      return interprete('perl', args, heredoc, 3);
    }
    case 'awk': case 'gawk': case 'mawk': {
      const p = pos(new Set(['-F', '-v', '-f']));
      const archivos = p.slice(valorDe(args, '-f') ? 0 : 1).map(ruta).filter(Boolean);
      if (args.includes('-i') && args.includes('inplace')) return I('Modificando', lista(archivos) || 'archivos', 5);
      return escribe() || (archivos.length ? I('Analizando', lista(archivos), 2) : I('Procesando', 'texto', 0.5));
    }
    case 'sort': case 'uniq': case 'cut': case 'tr': case 'column': case 'paste': case 'fmt': case 'fold': case 'rev': case 'tac': case 'comm': case 'expand':
      return escribe() || I('Procesando', 'texto', 0.5);
    case 'jq': case 'yq': {
      const p = pos(new Set(['--arg', '--argjson', '-f', '--slurpfile', '--rawfile']));
      const archivos = p.slice(1).map(ruta).filter(Boolean);
      return escribe() || (archivos.length ? I('Leyendo', lista(archivos), 2) : I('Procesando', 'JSON', 0.5));
    }
    case 'diff': case 'cmp': case 'colordiff': case 'delta': case 'compare-object': {
      const p = pos(new Set(['-U', '-C', '--label', '-x', '--exclude']));
      return I('Comparando', p.length >= 2 ? `${ruta(p[0])} y ${ruta(p[1])}` : 'archivos', 2);
    }
    case 'patch': return I('Aplicando', 'un parche', 5);
    case 'nano': case 'vim': case 'vi': case 'nvim': case 'emacs': case 'code': case 'ed': case 'micro':
      return I('Editando', lista(pos().map(ruta)) || 'un archivo', 4);
    case 'set-content': case 'out-file': case 'add-content':
      return I('Escribiendo', ruta(valorDe(args, '-Path', '-FilePath')) || lista(pos().map(ruta)) || 'un archivo', 4);

    // ---- git, paquetes, compilar, pruebas
    case 'git': return git(args);
    case 'gh': {
      const p = pos(new Set(['-R', '--repo', '-t', '--title', '-b', '--body', '-B', '--base', '-H', '--head']));
      if (p[0] === 'pr' && p[1] === 'create') return I('Creando', 'una petición de cambios', 5);
      if (p[0] === 'pr' && p[1] === 'merge') return I('Integrando', 'una petición de cambios', 5);
      if (p[0] === 'release') return I('Publicando', 'una versión', 5);
      if (p[0] === 'run' || p[0] === 'workflow') return I('Revisando', 'la integración continua', 2);
      return I('Consultando', 'GitHub', 2);
    }
    case 'npm': case 'pnpm': case 'yarn': return gestorPaquetes(nombre, args);
    case 'composer': {
      const s = pos()[0] || '';
      if (/^(install|i|require|update|up)$/.test(s)) return I('Instalando', 'dependencias de PHP', 4);
      if (s === 'dump-autoload' || s === 'dumpautoload') return I('Regenerando', 'el autoload de PHP', 3);
      if (s === 'test') return I('Ejecutando', 'pruebas', 4);
      return I('Usando', 'composer', 2);
    }
    case 'pip': case 'pip3': case 'pipx': return gestorPip(args);
    case 'uv': case 'poetry': case 'pipenv': {
      const p = pos();
      if (p[0] === 'pip') return gestorPip(p.slice(1));
      if (/^(add|install|sync|lock)$/.test(p[0] || '')) return I('Instalando', 'dependencias de Python', 4);
      if (p[0] === 'run') return interpretarPalabras(p.slice(1), profundidad, cmd);
      return I('Usando', nombre, 2);
    }
    case 'apt': case 'apt-get': case 'dnf': case 'yum': case 'apk': case 'pacman': case 'zypper': case 'brew': case 'snap': case 'choco': case 'winget': {
      const p = pos();
      if (/^(install|add|-S)$/.test(p[0] || '') || args.includes('-S')) return I('Instalando', `paquetes del sistema${p.length > 1 ? ': ' + lista(p.slice(1).map((x) => objeto(x, 20))) : ''}`, 5);
      if (/^(remove|purge|del|uninstall|autoremove)$/.test(p[0] || '')) return I('Quitando', 'paquetes del sistema', 5);
      if (/^(update)$/.test(p[0] || '')) return I('Actualizando', 'la lista de paquetes', 3);
      if (/^(upgrade|dist-upgrade|full-upgrade)$/.test(p[0] || '')) return I('Actualizando', 'paquetes del sistema', 5);
      return I('Revisando', 'paquetes del sistema', 2);
    }
    case 'dpkg': case 'rpm': return I('Revisando', 'paquetes del sistema', 2);
    case 'make': case 'cmake': case 'ninja': case 'gradle': case 'gradlew': case 'mvn': case 'ant': case 'msbuild': {
      const p = pos(new Set(['-C', '-f', '-j', '-B', '-S', '-G']));
      if (p.some((x) => /^(test|check)$/.test(x))) return I('Ejecutando', 'pruebas', 4);
      if (p.some((x) => /^(install|deploy)$/.test(x))) return I('Instalando', 'el proyecto', 5);
      if (p.some((x) => /^(clean)$/.test(x))) return I('Limpiando', 'la compilación', 3);
      return I('Compilando', '', 4);
    }
    case 'cargo': case 'go': case 'dotnet': case 'swift': case 'mix': case 'stack': {
      const s = pos()[0] || '';
      if (/^(test|t)$/.test(s)) return I('Ejecutando', 'pruebas', 4);
      if (/^(build|b|check|install|publish)$/.test(s)) return s === 'check' ? I('Comprobando', 'el código', 3) : I('Compilando', '', 4);
      if (/^(run|r)$/.test(s)) return I('Ejecutando', 'el programa', 4);
      if (/^(add|get|restore|fetch|mod)$/.test(s)) return I('Instalando', 'dependencias', 4);
      if (/^(fmt|clippy|vet|lint)$/.test(s)) return I('Revisando', 'el código', 3);
      return I('Usando', nombre, 2);
    }
    case 'eslint': case 'prettier': case 'stylelint': case 'ruff': case 'black': case 'flake8': case 'pylint': case 'mypy': case 'shellcheck': case 'phpcs': case 'phpstan': case 'rubocop': case 'biome':
      return I('Revisando', `el código${pos()[0] ? ' de ' + ruta(pos()[0]) : ''}`, 3);

    // ---- interpretes
    case 'node': case 'nodejs': case 'python': case 'python3': case 'python2': case 'py': case 'php': case 'ruby': case 'deno': case 'bun':
    case 'ts-node': case 'tsx': case 'lua': case 'rscript': case 'bash': case 'sh': case 'zsh': case 'dash': case 'ksh': case 'pwsh': case 'powershell':
      return interprete(nombre, args, heredoc, 3);

    // ---- red
    case 'curl': case 'wget': case 'http': case 'https': case 'xh': case 'invoke-webrequest': case 'iwr': case 'invoke-restmethod': case 'irm':
      return http(nombre, args);
    case 'ssh': case 'mosh': case 'sshpass': {
      if (nombre === 'sshpass') return I('Conectando', 'a un servidor', 4);
      const p = pos(new Set(['-i', '-p', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-W', '-b', '-c', '-E', '-S', '-w', '-Q', '-I', '-m', '-e']));
      const destino = String(p[0] || '').replace(/^.*@/, '');
      return I('Conectando', `a ${objeto(destino, 32) || 'un servidor'}`, 4);
    }
    case 'sftp': case 'ftp': case 'lftp': return I('Transfiriendo', 'archivos', 4);
    case 'ping': case 'traceroute': case 'mtr': case 'nc': case 'telnet': case 'tracepath':
      return I('Comprobando', `la conexión con ${objeto(host(pos(new Set(['-c', '-W', '-w', '-i', '-p'])).slice(-1)[0] || '') || pos(new Set(['-c', '-W', '-w', '-i']))[0], 32) || 'un servidor'}`, 2);
    case 'dig': case 'nslookup': case 'host': case 'whois': return I('Consultando', `el DNS de ${objeto(pos(new Set(['-t', '-p']))[0], 32) || 'un dominio'}`, 2);
    case 'ss': case 'netstat': case 'lsof': case 'ufw': case 'iptables': case 'nft': case 'firewall-cmd': {
      if (/^(ufw|iptables|nft|firewall-cmd)$/.test(nombre) && args.some((a) => /^(allow|deny|delete|-A|-I|-D|--add|--remove|add|insert|reject)/.test(a))) return I('Cambiando', 'el cortafuegos', 5);
      return I('Revisando', /^(ufw|iptables|nft|firewall-cmd)$/.test(nombre) ? 'el cortafuegos' : 'puertos y conexiones', 2);
    }
    case 'openssl': return I('Revisando', 'certificados', 2);
    case 'certbot': return I('Renovando', 'certificados', 5);
    case 'tailscale': return I('Revisando', 'la red Tailscale', 2);

    // ---- servicios, procesos, registros
    case 'systemctl': {
      const p = pos(new Set(['-n', '--lines', '-p', '--property', '-t', '--type', '--state', '-H', '-M']));
      return servicio(p[0], p[1]);
    }
    case 'service': { const p = pos(); return servicio(p[1] || 'status', p[0]); }
    case 'journalctl': {
      const u = valorDe(args, '-u', '--unit');
      return I('Leyendo', u ? `registros de ${objeto(u.replace(/\.service$/, ''), 28) || 'un servicio'}` : 'registros', 2);
    }
    case 'dmesg': return I('Leyendo', 'registros del sistema', 2);
    case 'nginx': case 'apachectl': case 'apache2ctl': case 'httpd': case 'caddy': {
      if (tiene(args, '-t', 'configtest', '-T') || args.includes('validate')) return I('Comprobando', `la configuración de ${nombre.replace(/ctl$/, '')}`, 3);
      if (args.includes('-s') && /reload|stop|quit/.test(valorDe(args, '-s') || '')) return I('Recargando', nombre, 5);
      return I('Usando', nombre, 2);
    }
    case 'pm2': case 'supervisorctl': case 'forever': {
      const p = pos();
      return /^(restart|reload)$/.test(p[0] || '') ? I('Reiniciando', objeto(p[1], 24) || 'procesos', 5)
        : /^(start)$/.test(p[0] || '') ? I('Arrancando', objeto(p[1], 24) || 'procesos', 5)
        : /^(stop|delete)$/.test(p[0] || '') ? I('Parando', objeto(p[1], 24) || 'procesos', 5)
        : /^(logs)$/.test(p[0] || '') ? I('Leyendo', 'registros', 2) : I('Revisando', 'procesos', 2);
    }
    case 'kill': case 'pkill': case 'killall': case 'stop-process': case 'taskkill': {
      const p = pos(new Set(['-s', '-n', '-u', '-signal']));
      const quien = p.filter((x) => !/^-?\d+$/.test(x) && !/^-[A-Z]+$/.test(x))[0];
      return I('Parando', quien ? `el proceso ${objeto(quien, 24)}` : 'un proceso', 4);
    }
    case 'ps': case 'top': case 'htop': case 'pgrep': case 'pidof': case 'get-process': case 'btop': case 'pstree':
      return I('Revisando', 'procesos', 1.5);
    case 'crontab': return tiene(args, '-l') ? I('Revisando', 'tareas programadas', 2) : I('Editando', 'tareas programadas', 5);
    case 'docker': case 'podman': case 'docker-compose': case 'nerdctl':
      return docker(nombre === 'docker-compose' ? ['compose', ...args] : args);
    case 'kubectl': case 'helm': {
      const s = pos()[0] || '';
      if (/^(get|describe|top|status|list|ls)$/.test(s)) return I('Revisando', 'el clúster', 2);
      if (s === 'logs') return I('Leyendo', 'registros del clúster', 2);
      if (/^(apply|install|upgrade|rollout|create|patch|scale|set)$/.test(s)) return I('Desplegando', 'en el clúster', 5);
      if (/^(delete|uninstall)$/.test(s)) return I('Borrando', 'recursos del clúster', 5);
      return I('Usando', nombre, 2);
    }

    // ---- bases de datos
    case 'psql': case 'mysql': case 'mariadb': case 'sqlite3': case 'mongosh': case 'mongo': case 'redis-cli': case 'sqlcmd': case 'clickhouse-client':
      return baseDatos(nombre, args, heredoc);
    case 'mysqldump': case 'pg_dump': case 'pg_dumpall': case 'mongodump': return I('Exportando', 'la base de datos', 4);
    case 'pg_restore': case 'mongorestore': return I('Restaurando', 'la base de datos', 5);

    // ---- empaquetar
    case 'tar': case 'bsdtar': {
      const banderas = args.filter((a) => !a.startsWith('--')).join(' ');
      const archivo = valorDe(args, '-f', '--file') || (args[0] && !args[0].startsWith('-') && /f/.test(args[0]) ? args[1] : null)
        || args.find((a) => /\.(tar|tgz|tar\.gz|tar\.bz2|tar\.xz|tbz2?|txz|tar\.zst)$/i.test(a));
      const n = ruta(archivo) || 'un archivo';
      if (/(^|\s)-?[a-zA-Z]*x/.test(banderas) || args.includes('--extract')) return I('Descomprimiendo', n, 4);
      if (/(^|\s)-?[a-zA-Z]*t/.test(banderas) || args.includes('--list')) return I('Revisando', `el contenido de ${n}`, 2);
      return I('Empaquetando', archivo ? n : 'archivos', 4);
    }
    case 'zip': case '7z': case '7za': case 'rar': case 'compress-archive': {
      const p = pos(new Set(['-x', '-i', '-P', '-p']));
      if ((nombre === '7z' || nombre === '7za' || nombre === 'rar') && /^(x|e)$/.test(p[0] || '')) return I('Descomprimiendo', ruta(p[1]) || 'un archivo', 4);
      return I('Empaquetando', ruta(nombre.startsWith('7') || nombre === 'rar' ? p[1] : p[0]) || 'archivos', 4);
    }
    case 'unzip': case 'gunzip': case 'bunzip2': case 'unxz': case 'unrar': case 'zstd': case 'expand-archive': {
      if (nombre === 'unzip' && tiene(args, '-l')) return I('Revisando', `el contenido de ${ruta(pos()[0]) || 'un archivo'}`, 2);
      if (nombre === 'zstd' && !tiene(args, '-d')) return I('Comprimiendo', ruta(pos()[0]) || 'archivos', 3);
      return I('Descomprimiendo', ruta(pos(new Set(['-d']))[0]) || 'un archivo', 4);
    }
    case 'gzip': case 'bzip2': case 'xz': return tiene(args, '-d') ? I('Descomprimiendo', ruta(pos()[0]) || 'un archivo', 4) : I('Comprimiendo', ruta(pos()[0]) || 'archivos', 3);

    // ---- usuarios y permisos del sistema
    case 'useradd': case 'adduser': case 'usermod': case 'userdel': case 'passwd': case 'groupadd': case 'gpasswd':
      return I('Cambiando', 'usuarios del sistema', 5);
    case 'mount': case 'umount': return I(nombre === 'mount' ? 'Montando' : 'Desmontando', ruta(pos(new Set(['-t', '-o']))[0]) || 'un disco', 4);
    case 'reboot': case 'shutdown': case 'poweroff': return I('Reiniciando', 'la máquina', 6);
    case 'claude': case 'codex': return I('Consultando', `a ${nombre === 'claude' ? 'Claude' : 'Codex'}`, 3);
    default: break;
  }
  if (PRUEBAS.has(nombre)) return I('Ejecutando', 'pruebas', 4);
  if (COMPILAR.has(nombre)) return nombre === 'tsc' && tiene(args, '--noEmit') ? I('Comprobando', 'los tipos', 3) : I('Compilando', '', 4);
  if (/^\.{0,2}\/.+\.(sh|bash)$/.test(palabras[0]) || /\.(sh|bash)$/.test(nombre)) return I('Ejecutando', `el script ${ruta(palabras[0])}`, 3);
  if (/^\.{0,2}\//.test(palabras[0]) && /\.(py|js|mjs|cjs|php|rb|pl|ts)$/.test(nombre)) return I('Ejecutando', `el script ${ruta(palabras[0])}`, 3);
  if (TRIVIALES.has(nombre)) return I('Preparando', 'la consola', 0, { trivial: true });
  if (escribeEn.length) return I('Escribiendo', lista(escribeEn.map(ruta)), 3);
  // Desconocido: solo el nombre del programa, nunca sus argumentos (podrian
  // llevar una clave).
  const prog = objeto(palabras[0].replace(/^.*[\\/]/, ''), 24);
  return I('Ejecutando', prog ? `\`${prog}\`` : 'una orden', 1, { generica: true, desconocida: true });
}

/** Lista de interpretaciones de una orden completa (recursivo con bash -c). */
function interpretaciones(orden, profundidad = 0) {
  const out = [];
  let cmds;
  try { cmds = tokenizar(orden); } catch { return out; }
  for (const c of cmds) {
    let r;
    try { r = interpretarPalabras(c.palabras, profundidad, c); } catch { r = null; }
    if (!r) continue;
    if (r.anidada != null) {
      if (profundidad < 3) out.push(...interpretaciones(r.anidada, profundidad + 1));
      continue;
    }
    out.push(r);
  }
  return out;
}

function frase1(x) { return x.obj ? `${x.verbo} ${x.obj}` : x.verbo; }

/**
 * Elige las dos mas relevantes, sin repetir, en el orden en que se lanzan.
 * Mismo verbo: se juntan los objetos («Leyendo a.js y b.js»).
 */
function componer(lista_) {
  if (!lista_.length) return { frase: '', generica: true };
  const utiles = lista_.filter((x) => !x.trivial);
  const fuente = utiles.length ? utiles : lista_;

  // Sin repetir: misma frase o mismo verbo+objeto.
  const vistos = new Set();
  const unicas = [];
  for (const x of fuente) {
    const k = frase1(x).toLowerCase();
    if (vistos.has(k)) continue;
    vistos.add(k); unicas.push(x);
  }
  // Las dos de mas peso; en empate, la primera que se lanza.
  const orden = unicas.map((x, i) => ({ x, i })).sort((a, b) => b.x.peso - a.x.peso || a.i - b.i);
  let elegidas = orden.slice(0, 2);
  // Una de relleno (peso < 1) solo acompaña si no hay nada mejor.
  if (elegidas.length === 2 && elegidas[1].x.peso < 1 && elegidas[0].x.peso >= 1) elegidas = elegidas.slice(0, 1);
  elegidas.sort((a, b) => a.i - b.i);
  const xs = elegidas.map((e) => e.x);

  let frase;
  const sinPrep = (o) => String(o || '').replace(/ (en|a|de) /g, ' ');
  if (xs.length === 2 && xs[0].obj && xs[0].verbo !== xs[1].verbo && sinPrep(xs[0].obj) === sinPrep(xs[1].obj)) {
    // Mismo objeto, dos verbos: «Guardando y subiendo cambios a git».
    frase = `${xs[0].verbo} y ${minuscula(xs[1].verbo)} ${xs[1].obj}`;
  } else if (xs.length === 2 && xs[0].verbo === xs[1].verbo && xs[0].obj && xs[1].obj && !/ (en|a|de) /.test(xs[0].obj + ' ' + xs[1].obj)) {
    frase = `${xs[0].verbo} ${xs[0].obj} y ${xs[1].obj}`;
  } else if (xs.length === 2) {
    frase = `${frase1(xs[0])} y ${minuscula(frase1(xs[1]))}`;
  } else {
    frase = frase1(xs[0]);
  }
  const generica = xs.every((x) => x.generica);
  return { frase: final(frase), generica, larga: xs.some((x) => x.larga) };
}

function final(frase) {
  let f = mayuscula(String(frase || '').replace(/\s+/g, ' ').trim());
  // Ultima red: si algo con pinta de secreto se colo, fuera la frase entera
  // menos el verbo.
  if (pareceSecreto(f)) f = f.split(' ')[0] + ' …';
  return recortar(f, MAX_FRASE);
}

/**
 * Orden de consola → {frase, generica}.
 * generica = true cuando las reglas solo saben decir «Ejecutando `x`» o un
 * script sin pista: es cuando tiene sentido preguntar al modelo de respaldo.
 */
function deOrden(orden) {
  const s = String(orden == null ? '' : orden).trim();
  if (!s) return { frase: 'Ejecutando una orden', generica: true };
  const r = componer(interpretaciones(s));
  if (!r.frase) return { frase: 'Preparando la consola', generica: false };
  return r;
}

// --------------------------------------------------------- herramientas

/** Herramientas MCP del equipo (mcp__<servidor>__<herramienta>). */
function deMcp(nombre, input) {
  const i = input || {};
  const partes = String(nombre).split('__');
  const servidor = partes[1] || '';
  const h = partes.slice(2).join('__') || servidor;
  const quien = (x) => objeto(x, 28);
  switch (h) {
    case 'send_message': return `Enviando un mensaje${quien(i.to) ? ' a ' + quien(i.to) : ''}`;
    case 'ask_team': return 'Preguntando al equipo';
    case 'read_inbox': return 'Leyendo su buzón';
    case 'list_agents': return 'Revisando quién hay en el equipo';
    case 'whoami': return 'Comprobando su identidad';
    case 'create_specialist': return `Creando el especialista ${quien(i.name) || ''}`.trim();
    case 'recordar': return 'Anotando en su memoria';
    case 'vault_escribir': return `Guardando en el baúl ${quien(i.titulo) ? '«' + quien(i.titulo) + '»' : 'una nota'}`;
    case 'vault_leer': return `Consultando el baúl${quien(i.titulo) ? ': «' + quien(i.titulo) + '»' : ''}`;
    case 'vault_buscar': return `Buscando en el baúl${citar(i.texto) ? ' ' + citar(i.texto) : ''}`;
    case 'claim_files': return `Reservando ${lista((i.paths || []).map(ruta)) || 'archivos'}`;
    case 'release_files': return `Liberando ${lista((i.paths || []).map(ruta)) || 'archivos'}`;
    case 'list_claims': return 'Revisando las reservas de archivos';
    case 'reiniciar_servicio': return `Reiniciando el servicio ${quien(String(i.servicio || '').replace(/\.service$/, '')) || ''}`.trim();
    case 'actualizar_contrato': return `Actualizando el contrato${quien(i.especialista) ? ' de ' + quien(i.especialista) : ''}`;
    case 'programar_una_vez': return `Programando ${quien(i.owner) ? 'para ' + quien(i.owner) + ' ' : ''}dentro de ${Number(i.enMinutos) || '?'} min`;
    case 'programar_lista': return 'Revisando lo que hay programado';
    case 'programar_cancelar': return 'Cancelando una tarea programada';
    case 'parar_especialista': return `Parando a ${quien(i.especialista) || 'un especialista'}`;
    case 'task_list': return 'Revisando las tareas';
    case 'task_create': return `Encargando «${objeto(i.title, 40) || 'una tarea'}»${quien(i.owner) ? ' a ' + quien(i.owner) : ''}`;
    case 'task_update': {
      const a = i.action;
      if (a === 'complete') return 'Cerrando su tarea';
      if (a === 'attention') return 'Pidiéndote una prueba o decisión';
      if (a === 'retry') return 'Reintentando una tarea';
      return 'Guardando el avance de su tarea';
    }
    case 'project_exec': return `Ejecutando la operación ${quien(i.action) || ''} del proyecto`.replace('  ', ' ');
    case 'server_exec': {
      const r = deOrden(i.command);
      return r.frase;
    }
    default: {
      // Otros MCP: nombre legible de la herramienta y del servidor.
      const legible = h.replace(/[_-]+/g, ' ').trim();
      return `Usando ${objeto(legible, 30) || 'una herramienta'}${servidor && servidor !== h ? ' (' + objeto(servidor, 20) + ')' : ''}`;
    }
  }
}

/**
 * Herramienta del CLI → frase. Para Bash devuelve lo de deOrden().
 * Siempre devuelve {frase, generica}.
 */
function deHerramienta(nombre, input) {
  const n = String(nombre || '');
  const i = input && typeof input === 'object' ? input : {};
  const ok = (frase) => ({ frase: final(frase), generica: false });
  switch (n) {
    case 'Bash': case 'bash': case 'shell': case 'local_shell': case 'exec_command':
      return deOrden(Array.isArray(i.command) ? i.command.join(' ') : i.command || i.cmd);
    case 'BashOutput': return ok('Mirando la salida de la consola');
    case 'KillShell': case 'KillBash': return ok('Cortando un proceso de consola');
    case 'Read': return ok(`Leyendo ${ruta(i.file_path) || 'un archivo'}`);
    case 'Write': return ok(`Escribiendo ${ruta(i.file_path) || 'un archivo'}`);
    case 'Edit': case 'MultiEdit': return ok(`Editando ${ruta(i.file_path) || 'un archivo'}`);
    case 'NotebookEdit': return ok(`Editando ${ruta(i.notebook_path) || 'un cuaderno'}`);
    case 'Grep': {
      const q = citar(i.pattern);
      const donde = ruta(i.path) || (i.glob ? objeto(i.glob, 20) : null);
      return ok(`Buscando ${q || 'coincidencias'}${donde ? ' en ' + donde : ''}`);
    }
    case 'Glob': return ok(`Buscando archivos ${objeto(i.pattern, 30) || ''}${i.path ? ' en ' + ruta(i.path) : ''}`);
    case 'WebFetch': return ok(`Consultando la web ${objeto(host(i.url), 40) || ''}`);
    case 'WebSearch': case 'web_search': return ok(`Buscando en internet ${citar(i.query, 40) || ''}`);
    case 'Task': case 'Agent': return ok(`Delegando: ${objeto(i.description, 50) || 'una subtarea'}`);
    case 'TodoWrite': case 'todo_list': return ok('Actualizando su lista de pendientes');
    case 'ExitPlanMode': return ok('Presentando un plan');
    case 'Skill': return ok(`Usando la skill ${objeto(i.skill || i.name, 30) || ''}`);
    case 'ToolSearch': return ok('Cargando herramientas');
    case 'ListMcpResourcesTool': case 'ReadMcpResourceTool': return ok('Consultando recursos MCP');
    default: break;
  }
  if (n.startsWith('mcp__')) return ok(deMcp(n, i));
  // Herramienta sin regla: su nombre, legible.
  const legible = objeto(n.replace(/[_-]+/g, ' '), 30);
  return { frase: final(`Usando ${legible || 'una herramienta'}`), generica: true };
}

/** Cambios de archivos de Codex (file_change): [{path, kind}] → frase. */
function deCambios(cambios) {
  const lista_ = Array.isArray(cambios) ? cambios : [];
  const grupos = { Creando: [], Editando: [], Borrando: [] };
  for (const c of lista_) {
    const tipo = String((c && (typeof c.kind === 'object' ? c.kind && c.kind.type : c.kind)) || 'update').toLowerCase();
    const r = ruta(c && (c.path || c.file));
    const v = tipo === 'add' || tipo === 'create' ? 'Creando' : tipo === 'delete' || tipo === 'remove' ? 'Borrando' : 'Editando';
    if (r) grupos[v].push(r);
  }
  const partes = Object.entries(grupos).filter(([, v]) => v.length).map(([verbo, v]) => I(verbo, lista(v), 4));
  if (!partes.length) return { frase: 'Editando archivos', generica: false };
  return componer(partes);
}

module.exports = {
  deOrden, deHerramienta, deMcp, deCambios, tokenizar, limpiarSecretos, pareceSecreto,
  corta, host, MAX_FRASE
};

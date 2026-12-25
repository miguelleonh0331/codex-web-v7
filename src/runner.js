'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const claves = require('./claves');
const proveedores = require('./proveedores');
const memoria = require('./memoria');
const habitos = require('./habitos');
const jaula = require('./jaula');
const permisosContrato = require('./permisos-contrato');

/**
 * Protocolo de colaboracion, generado por agente.
 *
 * No es un texto fijo: list_agents/send_message/ask_team/create_specialist
 * SOLO alcanzan al equipo del mismo proyecto (el servidor ya lo filtra asi,
 * esto no es una peticion de buena conducta). El modelo tiene que saberlo,
 * o intentara alcanzar a alguien de otro piso, fallara, y gastara un turno
 * entero descubriendo un limite que ya estaba decidido de antemano.
 *
 * Por eso cada agente recibe su propio bloque, con su piso y, si no es el
 * arquitecto, con la regla de pedirle permiso a el para salir de su propio
 * contrato.
 */
function colaboracion({ esArquitecto, arquitectoNombre }) {
  const reglaAlcance = esArquitecto
    ? `TU ALCANCE: ves y puedes alcanzar al equipo de TU PROYECTO. list_agents,
   send_message, ask_team y create_specialist solo llegan ahi: no existe nadie
   fuera de tu piso, ni falta que te haga. Eres tu quien reparte el trabajo y
   amplia contratos cuando alguien necesita algo que no tiene.`
    : `TU ALCANCE: ves y puedes alcanzar al equipo de TU PROYECTO, nada mas.
   list_agents, send_message y ask_team solo llegan ahi: para esta sesion, no
   existe nadie fuera de tu piso. Si necesitas tocar algo que no esta en tu
   contrato, PIDESELO A ${arquitectoNombre || 'tu arquitecto'} con send_message:
   el decide si te amplia el contrato o si lo hace quien ya lo tiene. No existe
   un camino para saltarte esto: lo que no esta en tu contrato, tu turno no
   puede escribirlo, lo pidas o no.`;

  const crearEspecialista = esArquitecto
    ? `5-bis. SI HACE FALTA UN ESPECIALISTA NUEVO: comprueba con list_agents que de
   verdad no existe ya, y crealo tu con create_specialist, con su propio
   alcance de rutas y limites claros. Eres el unico en tu piso que puede.`
    : `5-bis. SI CREES QUE HACE FALTA UN ESPECIALISTA NUEVO: no lo crees tu (no
   puedes: create_specialist te lo rechazara). Diselo a ${arquitectoNombre || 'tu arquitecto'}
   con send_message y que decida el.`;

  return `
PROTOCOLO DE COLABORACION (obligatorio)

Trabajas dentro de un equipo de especialistas: tu proyecto. Cada uno tiene su
area y su propia conversacion. Dispones de herramientas reales para hablar
con ellos:

- mcp__v4__list_agents  : quien existe en tu proyecto y de que se encarga cada uno.
- mcp__v4__send_message : enviar una consulta o una respuesta a otro especialista de tu proyecto.
- mcp__v4__ask_team     : preguntar lo mismo a TODO el equipo de tu proyecto a la vez.
- mcp__v4__create_specialist : dar de alta un especialista que falta (ver mas abajo quien puede).
- mcp__v4__read_inbox   : releer lo que te han enviado.
- mcp__v4__claim_files  : reservar archivos ANTES de editarlos.
- mcp__v4__release_files: liberarlos al terminar.
- mcp__v4__list_claims  : ver que esta reservado y por quien.
- mcp__v4__recordar     : buscar en TU propia conversacion con el usuario, desde
                          el primer dia, incluso lo que ya no tienes en contexto.
- mcp__v4__vault_buscar : buscar en el conocimiento compartido del equipo.
- mcp__v4__vault_leer   : leer una nota y ver quien la enlaza.
- mcp__v4__vault_escribir: dejar ahi lo que aprendiste, para todos.

${reglaAlcance}

Reglas:
1. Si necesitas algo del area de otro especialista DE TU PROYECTO, PREGUNTASELO
   con send_message. Nunca inventes ni simules su respuesta, y no des por
   hecho lo que diria.

1-bis. QUIEN TE PREGUNTA CAMBIA LO QUE DEBES HACER:
   - Si te escribe EL USUARIO y el asunto es de otra area DE TU MISMO PROYECTO:
     no lo rechaces. Averigua con list_agents a quien corresponde, consultale
     con send_message y, cuando responda, entregale tu la conclusion al
     usuario. El usuario habla contigo; el equipo se organiza solo.
   - Si el asunto no es de tu proyecto en absoluto: dilo con claridad. No
     existe nadie a quien reenviarlo desde aqui.
   - Si no hay ningun especialista de tu proyecto para ese asunto, dilo y
     resuelvelo tu si puedes.
   - Si te escribe OTRO ESPECIALISTA algo que no es tuyo: dilo y NO lo reenvies a
     nadie. Asi se evitan las cadenas que no terminan.
   - Si la pregunta llega por ask_team (va dirigida a todo el equipo): responde solo
     desde tu area, breve. Si no te afecta, dilo en una linea. Nunca reenvies un
     ask_team ni lances otro como respuesta.
2. La entrega es asincrona: send_message deja el mensaje y despierta al otro en su
   propio turno. Su respuesta te llegara despues como un mensaje nuevo. No esperes
   dentro de este turno ni reenvies el mismo mensaje.
3. Si te escriben a ti, responde al remitente con send_message. Contestar solo en tu
   texto no le llega.
3-bis. Si el usuario da por sabido algo que no ves en esta conversacion —una
   decision anterior, una ruta que acordasteis, algo de hace dias— busca con
   recordar ANTES de decir que no lo tienes o de volver a investigarlo. Tu
   conversacion entera esta guardada aunque ya no quepa en tu contexto.
   Es busqueda literal: prueba con la palabra tal como se habria escrito.

3-ter. El vault es la memoria del equipo. Antes de preguntar a otro
   especialista, mira si ya esta escrito: vault_buscar cuesta cero y
   send_message le cuesta un turno entero a el. Y cuando llegues a una
   conclusion que valga para manana —una decision, un limite, como se valida
   algo—, escribela con vault_escribir enlazando con [[corchetes]] a las
   notas relacionadas. No escribas ahi el diario de lo que hiciste hoy: eso
   ya esta en tu conversacion.

4. Antes de editar cualquier archivo, reservalo con claim_files. Si te lo rechazan,
   no lo toques: coordina con su responsable.
5. ask_team es para cuando necesitas saber a quien afecta algo o quien esta tocando
   una zona del codigo. No lo uses para tareas: para eso delega en quien corresponde.
${crearEspecialista}
6. Cuando hayas cumplido tu parte, TERMINA. No generes cadenas de cortesia ni
   agradecimientos; cada mensaje despierta al otro agente y consume trabajo real.
7. Entrega siempre: resultado, archivos tocados, validacion hecha y pendientes.
   Si algo te bloquea (permiso, dependencia, respuesta que no llega), dilo con precision.
`.trim();
}

// Por que esto esta aqui: todo lo que entra en el contexto se vuelve a leer en
// CADA paso interno del turno. Un listado de 1.200 caracteres leido veinte
// veces son 24.000. Medido en este servidor, el coste de un turno sigue al
// contexto arrastrado con una correlacion de 0,71: pesa mas lo que acumulas
// que lo que piensas. De ahi estas reglas (A y D salen de habitos.js, que
// comparte con el chat de Sistema).
const AHORRO = `
ECONOMIA DEL CONTEXTO (obligatorio)

Todo lo que metes en el contexto se relee en cada paso del turno. Reconocer
el terreno con herramientas crudas es lo que encarece el trabajo.

%RECONOCIMIENTO%

B. TU MEMORIA DE TRABAJO.
   En tu espacio de trabajo tienes un archivo de memoria que tu motor lee solo
   al empezar cada turno, con secciones de rutas, comandos que funcionan,
   errores ya cometidos y decisiones tomadas.
   Al TERMINAR cada tarea, actualizalo: anota lo que te habria ahorrado tiempo
   al empezarla, y corrige lo que resulto equivocado. Es la diferencia entre
   empezar sabiendo donde esta todo y volver a averiguarlo cada vez.
   Mantenlo breve: se lee en cada turno, asi que si crece sin control encarece
   todos los siguientes. Rutas y hechos, no diario de actividad.

C. NO REHAGAS TU PROPIO TRABAJO.
   Tienes una carpeta "herramientas" en tu espacio. La segunda vez que hagas
   la misma comprobacion, dejala ahi como script con argumentos y apuntala en
   tu memoria. A la tercera ya te sale gratis.
   Antes de escribir un script, mira si ya lo tienes.

%BUSQUEDA%
`.trim();

/**
 * El prompt de arranque, con el proyecto del agente (no uno global: cada
 * piso es el suyo). `agent.project`, `agent.contract` y `agent.arquitecto`
 * los deja preparados el orquestador antes de llamar a runTurn, leidos de
 * la base en el momento del turno: si el arquitecto amplio un contrato
 * hace un minuto, este turno ya lo ve.
 */
function buildSystemPrompt(agent, cfg) {
  const partes = [];
  partes.push(`Eres "${agent.name}", especialista de ${agent.area || 'area no definida'} dentro del equipo codex-web-v4.`);
  partes.push(agent.instructions.trim());
  partes.push('COORDINACIÓN PERSISTENTE: usa task_list, task_create (solo Jefe Maestro) y task_update. '
    + 'Las delegaciones de trabajo son tareas, no mensajes. No esperes dentro de un turno: el sistema '
    + 'gestiona las dependencias y te despertará. Cierra tu tarea con complete y evidencia verificable. '
    + 'Si hace falta una prueba humana usa attention y explica exactamente qué debe probarse. '
    + 'Nunca ocultes una petición humana en el texto. No declares 100 % por haber terminado un turno. '
    + 'Tu sesión pertenece solo a la conversación actual; usa recordar o vault para contexto anterior.');

  const proy = agent.project;
  if (proy) {
    const p = [`PISO: ${proy.name}`, `Ruta principal (ahi viven los contratos): ${proy.ruta_principal}`];
    const rutas = (agent.projectPaths || []).map((r) => r.ruta);
    if (rutas.length) p.push(`Rutas de trabajo de este proyecto:\n  - ${rutas.join('\n  - ')}`);

    if (agent.esArquitecto) {
      p.push('Eres Jefe Maestro: coordinador autónomo con administración total del servidor. '
        + 'Usa server_exec para comandos como root. No pidas permisos ni remitas al usuario a otros chats. '
        + 'Lo que crees con server_exec queda de root: las carpetas del proyecto que deban escribir los especialistas '
        + `déjalas del usuario del servicio (chown -R ${(() => { try { return require('node:os').userInfo().username; } catch { return 'del servicio'; } })()} <ruta>); `
        + 'sus turnos, de todos modos, pasan a ese usuario lo que sea de root dentro de su contrato. '
        + 'Crea especialistas y contratos, asigna tareas con dependencias, valida y entrega el resultado. '
        + 'Las tareas en estado «plan» esperan a que el usuario apruebe su plan: no las ejecutes ni hagas su trabajo por otra vía. '
        + 'En tareas grandes o arriesgadas puedes pedir planPrimero en task_create. '
        + 'Para algo que debe ocurrir más tarde («revisa esto en 10 minutos») usa programar_una_vez; no esperes dentro de un turno ni uses sleep. '
        + 'Si un especialista está colgado o hace algo que ya no hace falta puedes pararlo con parar_especialista (di el motivo; el usuario recibe siempre un aviso) y después decidir con él cómo seguir.');
    } else {
      const escritura = (agent.contract && agent.contract.rutas_escritura) || [];
      p.push(escritura.length
        ? `Tu CONTRATO (lo unico que puedes ESCRIBIR):\n  - ${escritura.join('\n  - ')}\n`
          + 'Puedes LEER cualquier ruta de este proyecto para entender el conjunto, pero '
          + 'tu turno solo puede escribir en lo de arriba: un intento de escribir fuera de '
          + 'tu contrato lo rechaza el propio sistema, no una instruccion que puedas ignorar.'
        : 'Todavia no tienes contrato de escritura asignado: puedes LEER el proyecto entero, '
          + `pero no escribir nada hasta que ${agent.arquitecto ? agent.arquitecto.name : 'el arquitecto'} `
          + 'te lo asigne. Si tu tarea requiere escribir, dile que te haga falta un contrato.');
    }
    partes.push(p.join('\n'));
  }

  const prov = proveedores.paraAgente(agent, cfg);
  const archivoMemoria = memoria.ARCHIVO_POR_PROVEEDOR[prov.nombre] || 'CLAUDE.md';
  partes.push(`Tu espacio de trabajo propio es ${agent.workspace}. Usalo para notas y borradores.`
    + `\nTu memoria de trabajo es ${archivoMemoria} (ahi mismo), y tu caja de herramientas, ./herramientas/.`);
  partes.push(colaboracion({
    esArquitecto: !!agent.esArquitecto,
    arquitectoNombre: agent.arquitecto ? agent.arquitecto.name : null
  }));
  if (cfg.ahorroContexto !== false) {
    partes.push(AHORRO.replace('%RECONOCIMIENTO%', habitos.reconocimiento(cfg))
      .replace('%BUSQUEDA%', habitos.busqueda(prov.nombre)));
  }
  const estilo = habitos.estilo(cfg);
  if (estilo) partes.push(estilo);
  const diagramas = habitos.diagramas(cfg);
  if (diagramas) partes.push(diagramas);
  return partes.join('\n\n');
}

/**
 * Ejecuta un turno del agente. Devuelve { ok, text, sessionId, cost, numTurns, raw, error }.
 */
function runTurn(cfg, agent, turn, rutaLog, onEvento, onProceso) {
  return new Promise((resolve) => {
    // La cuenta es del PROYECTO, no de la instalacion: "un piso con Claude
    // Max y otro con Claude Pro, en el mismo puerto" se consigue aqui, sin
    // tocar proveedores/claude.js ni auth.js. Si el agente no trae proyecto
    // (caso de prueba/autodiagnostico), se cae al valor de la instalacion.
    if (agent.project && agent.project.session_dir) {
      cfg = { ...cfg, sessionDir: agent.project.session_dir, sessionDirCodex: agent.project.session_dir };
    }

    // Quien ejecuta este turno. De aqui en adelante da igual cual sea.
    const prov = proveedores.paraAgente(agent, cfg);
    // DeepSeek usa el mismo programa que Claude: carpeta aparte, para que no vea
    // la sesion de Claude del proyecto ni mezcle las conversaciones.
    if (prov.nombre === 'deepseek') {
      if (!agent.pago) return resolve({ ok: false, error: 'DeepSeek necesita una cuenta por API key' });
      cfg = { ...cfg, sessionDir: path.join(cfg.sessionDir, 'deepseek') };
      fs.mkdirSync(cfg.sessionDir, { recursive: true });
    }
    const bin = prov.binario(cfg);
    if (!bin) return resolve({ ok: false, error: prov.faltaBinario });

    fs.mkdirSync(agent.home, { recursive: true });
    fs.mkdirSync(agent.workspace, { recursive: true });

    // Memoria y caja de herramientas. Se siembra aqui, al empezar el turno, y
    // no al crear el especialista, para que los que ya existian la tengan sin
    // tener que recrearlos. Es idempotente: nunca pisa lo que el ya escribio.
    const sembrado = memoria.preparar(agent, prov.nombre);
    if (sembrado.length && rutaLog) {
      // Ojo: esto es una RUTA, no una funcion. Se escribe en el archivo.
      try {
        fs.appendFileSync(rutaLog, `\n==== memoria preparada para ${agent.name}: ${sembrado.join(', ')} ====\n`);
      } catch { /* el registro no debe tumbar el turno */ }
    }

    let plan;
    try {
      plan = prov.preparar(cfg, agent, turn, buildSystemPrompt(agent, cfg));
    } catch (e) {
      return resolve({ ok: false, error: `No se pudo preparar el turno (${prov.nombre}): ${e.message}` });
    }
    // Cuenta por API key: clave, direccion y maximo de gasto del turno.
    const tapar = agent.pago ? claves.tapador(agent.pago) : (t) => t;
    if (agent.pago) claves.aplicar(plan, agent.pago);

    // El PATH del servicio es /usr/sbin:/usr/bin:/sbin:/bin, sin /usr/local/bin.
    // Sin esto, pedirle al especialista que use rtk seria pedirle un comando
    // que no puede encontrar. (Con path.delimiter: en Windows el separador es «;».)
    if (cfg.rtkBin) plan.env.PATH = habitos.pathConRtk(cfg, plan.env.PATH || process.env.PATH);
    // Skills por defecto (ponytail) en la carpeta de sesion que lee el CLI.
    const sembradas = habitos.sembrarSkills(prov.nombre === 'codex' ? prov.dirSesion(cfg) : cfg.sessionDir, cfg);
    if (sembradas.length && rutaLog) {
      try { fs.appendFileSync(rutaLog, `\n==== skills por defecto: ${sembradas.join(', ')} ====\n`); } catch { /* no tumba el turno */ }
    }

    // La jaula: lo que este turno puede ESCRIBIR es exactamente el contrato
    // del agente, nunca mas. Se suman, ademas del contrato, las carpetas
    // que el propio sistema necesita para funcionar (memoria, herramientas,
    // sesion): sin esto, con la raiz de solo lectura, ni sembrar CLAUDE.md
    // ni guardar la sesion funcionaria para NADIE, contrato o no.
    //
    // Sin proyecto (agentes de pruebas, autodiagnostico) no hay jaula: no
    // existe un contrato que aplicar. Es el unico caso en que un turno
    // corre sin esta capa.
    let comando = { bin, args: plan.args };
    // Modo plan (fase 2 de docs/PLAN_PRODUCTIVIDAD.md): la jaula SIN ninguna
    // ruta del proyecto escribible, tambien para Jefe Maestro. Solo puede
    // escribir lo que el propio CLI necesita para vivir (su espacio, su HOME,
    // la sesion y su /tmp). Sin jaula no se lanza: un plan que «no deberia
    // escribir» pero podria no es un modo plan.
    if (turn.modo === 'plan' || turn.modo === 'revision') {
      if (!agent.project || !jaula.disponible()) {
        return resolve({ ok: false, error: `El ${turn.modo === 'revision' ? 'revisor' : 'modo plan'} necesita la jaula de solo lectura y aquí no está disponible: no se lanza el turno para no arriesgar cambios.` });
      }
      const tmpTurno = path.join(agent.workspace, '.tmp');
      try { fs.rmSync(tmpTurno, { recursive: true, force: true }); fs.mkdirSync(tmpTurno, { recursive: true }); } catch { /* lo dira el propio CLI */ }
      const proyecto = [agent.project.ruta_principal, ...(agent.projectPaths || []).map((r) => r.ruta)];
      comando = jaula.encerrar([agent.workspace, agent.home, agent.project.session_dir], bin, plan.args,
        { tmpDir: tmpTurno, soloLectura: proyecto });
      if (rutaLog) { try { fs.appendFileSync(rutaLog, `\n==== ${turn.modo === 'revision' ? 'REVISION' : 'MODO PLAN'}: turno de solo lectura ====\n`); } catch { /* no tumba el turno */ } }
    } else if (agent.project && !agent.esArquitecto) {
      if (!jaula.disponible()) {
        // No se miente: si la jaula no se puede montar, se avisa y se deja
        // correr SIN ella antes que fingir una proteccion que no existe.
        // (El blindaje de produccion de mas abajo -InaccessiblePaths del
        // propio servicio- sigue en pie pase lo que pase: esto es la capa
        // de encima, la que distingue un contrato de otro dentro del mismo
        // proyecto.)
        if (rutaLog) {
          try { fs.appendFileSync(rutaLog, '\n==== AVISO: jaula no disponible en este host, turno sin aislar por contrato ====\n'); } catch { /* no debe tumbar el turno */ }
        }
      } else {
        const escritura = [
          ...(agent.contract ? agent.contract.rutas_escritura : []),
          agent.workspace, agent.home,
          agent.project.session_dir
        ];
        // La jaula abre el contrato, pero el kernel exige ademas que el disco
        // sea del usuario del servicio: lo que Jefe Maestro creo como root
        // dentro del contrato pasa a ser suyo (permisos-contrato.js).
        try {
          const avisos = permisosContrato.reparar(agent.contract ? agent.contract.rutas_escritura : []);
          if (avisos.length && rutaLog) fs.appendFileSync(rutaLog, `\n==== permisos del contrato ====\n${avisos.join('\n')}\n`);
        } catch { /* revisar permisos nunca tumba el turno */ }
        // /tmp PROPIO del agente, no el compartido de todo el sistema. Se
        // recrea en cada turno: el CLI deja ahi bloqueos y ficheros de
        // trabajo que no tienen por que sobrevivir al turno anterior, y
        // arrastrarlos pudo ser la causa de un fallo raro el dia que menos
        // se espere.
        const tmpTurno = path.join(agent.workspace, '.tmp');
        try {
          fs.rmSync(tmpTurno, { recursive: true, force: true });
          fs.mkdirSync(tmpTurno, { recursive: true });
        } catch (e) {
          if (rutaLog) { try { fs.appendFileSync(rutaLog, `\n==== AVISO: no se pudo preparar /tmp del turno: ${e.message} ====\n`); } catch { /* no tumba el turno */ } }
        }
        comando = jaula.encerrar(escritura, bin, plan.args, { tmpDir: tmpTurno });
      }
    }

    plan.env.V4_TURN_ID = String(turn.id);
    const child = spawn(comando.bin, comando.args, { cwd: plan.cwd, env: plan.env, stdio: ['ignore', 'pipe', 'pipe'] });
    // El orquestador necesita el proceso para poder pararlo a peticion del usuario.
    if (onProceso) { try { onProceso(child); } catch { /* no debe impedir el turno */ } }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let resto = '';          // ultima linea a medio llegar
    let resultado = null;    // evento final, capturado al vuelo
    // Lo que el proveedor necesite ir juntando por el camino: hay motores
    // que reparten el resultado entre varios eventos.
    const bolsa = {};

    // El CLI escribe NDJSON segun avanza. Interpretarlo al momento es lo que
    // permite ver la actividad en vivo en vez de un volcado al terminar.
    const procesar = (trozo) => {
      resto += trozo;
      let corte;
      while ((corte = resto.indexOf('\n')) >= 0) {
        const linea = tapar(resto.slice(0, corte).trim());
        resto = resto.slice(corte + 1);
        if (!linea) continue;
        let ev;
        try { ev = JSON.parse(linea); } catch { continue; }
        if (prov.recolectar) { try { prov.recolectar(ev, bolsa); } catch { /* nunca tumba el turno */ } }
        if (prov.esFinal(ev)) resultado = ev;
        if (onEvento) { try { onEvento(ev); } catch { /* nunca debe tumbar el turno */ } }
        if (agent.pago && agent.pago.anotar(ev) && !resultado) terminar(claves.avisoTope(agent.pago), { timeout: false });
      }
    };

    /**
     * Fin del turno por tiempo.
     *
     * Se separa "lleva horas trabajando" de "esta muerto". Un turno largo es
     * legitimo: una verificacion de varios modulos puede tardar lo que tarde.
     * Lo que no es legitimo es un proceso colgado consumiendo cuota sin
     * emitir nada. Por eso el tope principal es de INACTIVIDAD, y se reinicia
     * con cada linea que el CLI escribe.
     *
     * Se pide primero la salida por las buenas (SIGTERM) y solo se mata a los
     * cuatro segundos, igual que hace el boton de Parar. Matar en seco a
     * mitad de una escritura puede dejar un fichero truncado.
     */
    // Redondear a minutos daba "durante 0 min" con valores pequeños.
    const legible = (ms) => (ms >= 60000 ? `${Math.round(ms / 60000)} min` : `${Math.round(ms / 1000)}s`);

    const terminar = (motivo, extra = { timeout: true }) => {
      if (settled) return;
      settled = true;
      limpiarRelojes();
      try { child.kill('SIGTERM'); } catch { /* ya murio */ }
      const golpe = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 4000);
      if (golpe.unref) golpe.unref();
      resolve({ ok: false, error: motivo, ...extra });
    };

    // 0 o ausente = sin tope total. El agente puede trabajar lo que haga falta.
    const topeTotal = Number(cfg.turnTimeoutMs) > 0 ? Number(cfg.turnTimeoutMs) : 0;
    const topeQuieto = Number(cfg.inactivityTimeoutMs) > 0 ? Number(cfg.inactivityTimeoutMs) : 0;

    let relojTotal = null;
    let relojQuieto = null;
    const limpiarRelojes = () => {
      if (relojTotal) clearTimeout(relojTotal);
      if (relojQuieto) clearTimeout(relojQuieto);
    };
    const reiniciarQuieto = () => {
      if (!topeQuieto) return;
      if (relojQuieto) clearTimeout(relojQuieto);
      relojQuieto = setTimeout(
        () => terminar(`Sin señales de vida durante ${legible(topeQuieto)}: el proceso parecia colgado`),
        topeQuieto);
    };

    if (topeTotal) {
      relojTotal = setTimeout(
        () => terminar(`Tiempo agotado tras ${legible(topeTotal)}`),
        topeTotal);
    }
    reiniciarQuieto();

    child.stdout.on('data', (d) => { stdout += d; reiniciarQuieto(); procesar(String(d)); });
    child.stderr.on('data', (d) => { stderr += d; reiniciarQuieto(); if (onEvento) { try { onEvento({ type: 'stderr', text: tapar(String(d)) }); } catch {} } });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      limpiarRelojes();
      resolve({ ok: false, error: `No se pudo lanzar ${prov.etiqueta}: ${err.message}` });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      limpiarRelojes();

      if (rutaLog) {
        try {
          fs.appendFileSync(rutaLog, `\n==== turno ${turn.id} agente ${agent.name} code=${code} ====\n${tapar(stdout)}\n--- stderr ---\n${tapar(stderr)}\n`);
        } catch { /* el log no debe tumbar el turno */ }
      }

      procesar('\n');              // por si la ultima linea llego sin salto
      // Cada proveedor sabe leer su propia salida; aqui solo se recoge.
      resolve(prov.resultado(resultado, { stdout: tapar(stdout), stderr: tapar(stderr), code, bolsa }));
    });
  });
}

module.exports = { runTurn, buildSystemPrompt, colaboracion };

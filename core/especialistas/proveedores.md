# 4 · Proveedores

> **Área:** los adaptadores de los CLI de IA (Claude Code y Codex CLI) y la construcción del
> prompt de sistema.
> **Una línea:** traduce "ejecuta este turno" al dialecto de cada CLI, y es donde se añade un
> motor nuevo.

---

## Archivos que posee

| Archivo | Líneas | Qué es |
| --- | --- | --- |
| `src/proveedores/index.js` | 51 | Registro, `obtener`, `paraAgente`, `disponibles` |
| `src/proveedores/claude.js` | 125 | Adaptador de Claude Code |
| `src/proveedores/codex.js` | 200 | Adaptador de Codex CLI |
| `src/runner.js` (§ prompt) | — | `buildSystemPrompt`, `colaboracion()`, `AHORRO` — **compartido con Orquestador** |

El resto de `runner.js` (invocación, relojes, jaula) es de **Orquestador**. Aquí solo el
prompt.

---

## El contrato que cumple un proveedor

Documentado en `index.js:9-22`:

```js
nombre, etiqueta, modelos[], esfuerzos[]
reanuda                      // si sabe continuar una conversación anterior
binario(cfg)                 → ruta o null
faltaBinario                 // mensaje cuando no está
preparar(cfg, agent, turn, systemPrompt) → { args, env, cwd }
esFinal(ev)                  → boolean
limiteDe(ev)                 → info de límite de cuota, o null
resultado(final, {stdout, stderr, code, bolsa})
                             → { ok, text, sessionId, cost, numTurns, uso, error }
```

**Miembros opcionales usados de facto:** `modeloPorDefecto` (lo lee `disponibles()`),
`recolectar(ev, bolsa)` (lo llama el runner solo `if (prov.recolectar)`), `dirSesion(cfg)`
(solo Codex). `resultado` devuelve además `modelUsage` y `raw`.

**Registro:**

```js
PROVEEDORES = { claude, codex };  POR_DEFECTO = 'claude';
obtener(nombre)      // PROVEEDORES[nombre.toLowerCase()] || claude   ← cae a Claude en silencio
paraAgente(agent, cfg)  // obtener(agent.proveedor || cfg.proveedor || POR_DEFECTO)
```

**Precedencia del motor:** `agents.proveedor` (fila del especialista) → `projects.proveedor`
(el piso) → `cfg.proveedor` (que **no existe en `DEFAULTS`**, así que es `undefined`) →
`'claude'`. La herencia la hace el orquestador al hidratar el turno; antes el campo del piso
era decorativo.

**Principio declarado:** *"si un proveedor no sabe hacer algo, se degrada solo para él. El
proveedor más limitado no marca el techo de todos."*

---

## Claude Code vs Codex CLI

| Aspecto | Claude | Codex |
| --- | --- | --- |
| Invocación | `claude -p "<prompt>"` | `codex exec "<texto>"` |
| Streaming | `--output-format stream-json --verbose` | `--json` |
| Permisos | `--permission-mode bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` |
| Prompt de sistema | **bandera** `--append-system-prompt` (se **cachea**) | **no existe**: se prepone al mensaje de usuario, **sin caché**, cada turno |
| MCP | archivo `<agent.home>/mcp.json`, **modo 0600** | pares `-c mcp_servers.v4.*` en **argv** |
| Reanudar | `--resume <session_id>` | `exec resume <id>`, **inmediatamente tras `exec`**, antes de las banderas |
| Directorio de trabajo | cwd del proceso | `-C <dir>` |
| Aislamiento de sesión | `CLAUDE_CONFIG_DIR` (por piso) | `CODEX_HOME` (por piso, **compartido entre especialistas**) |
| Evento final | `result` — trae todo | `turn.completed` — **el texto ya pasó antes** |
| Acumulación | no necesita `recolectar` | **`recolectar` obligatorio** |
| Coste USD | `total_cost_usd` | **`null`** (no lo publica; no un 0 que se leería como gratis) |
| Ventana de contexto | `modelUsage[m].contextWindow` | **nunca se publica** |
| `num_turns` | sí | `null` |
| Límites de uso | formato **verificado**: `rate_limit_event` + `rate_limit_info` | **heurística** por nombre de tipo (`/rate.?limit|usage.?limit/i`) |
| Detección de binario | `cfg.claudeBin` (lo detecta `config.js`) | **autodetecta** 4 rutas candidatas |
| Actividad de herramientas | `tool_use` en `assistant.content[]` → se registra | **no se registra** |
| Modelos | `haiku, sonnet, opus, opusplan, fable` | los del `models_cache.json` del CLI (`modelosPara(cfg)`); respaldo `gpt-6.2-sol, gpt-6.1-sol, gpt-6.1-terra, gpt-6-sol` |
| Esfuerzos | `low, medium, high, xhigh, max` | `low, medium, high` |

### Por qué Codex mete el MCP en la línea de comandos

`config.toml` vive en `CODEX_HOME`, que es **compartido** entre todos los especialistas del
piso porque ahí está la sesión. Si el MCP fuera por archivo, todos los agentes compartirían
el mismo `V4_AGENT_ID` y **el puente no sabría quién le habla**. Está documentado en
`codex.js:26-31`. Consecuencia incómoda: el `bridgeToken` de Codex **viaja en `argv`**,
visible en `ps` para cualquier usuario del host, mientras en Claude va en un archivo `0600`
(D-35).

### Parseo en dos fases de Codex

El esquema real capturado es `thread.started` → `turn.started` →
`item.completed{item.type:'agent_message'}` → `turn.completed{usage}`. El texto llega
**antes** del evento que cierra el turno, de ahí `recolectar`:

- `thread.started.thread_id` → `bolsa.sesion` (es el `sessionId`)
- `item.completed` con `agent_message` → `bolsa.texto` (**se sobrescribe**: el último mensaje
  es la respuesta)
- `turn.completed` → `bolsa.cerrado`, `bolsa.uso`
- `turn.failed` o `error` → `bolsa.error`

El `uso` se **normaliza al vocabulario de Claude**: `cached_input_tokens` →
`cache_read_input_tokens`, `cache_write_input_tokens` → `cache_creation_input_tokens`. Así
`alVuelo` y `db.guardarContexto` no necesitan saber de quién vienen.

### Sobre los modelos de Codex

El esquema es `gpt-<generacion>-<nombre>`; los nombres sueltos (`sol`, `luna`, `terra`) no
valen. Desde 2026-12-19 la lista **no se escribe a mano**: el CLI descarga los modelos de la
cuenta en `<CODEX_HOME>/models_cache.json` y `modelosPara(cfg)` ofrece los `visibility: "list"`
del cache más reciente (instalación, pool y proyectos), por `priority`. El por defecto es el
`gpt-<n>-sol` de versión más alta. Sin cache, la lista de respaldo. (Antes, con Plus, se habían
rechazado `gpt-6.1-astra` y otros; hoy el cache de esas cuentas sí ofrece la familia astra.)

---

## El prompt de sistema: `buildSystemPrompt(agent, cfg)`

Secciones, en orden, unidas con `\n\n`:

1. `Eres "<name>", especialista de <area> dentro del equipo …`
2. `agent.instructions.trim()` — **sin guarda de null** (D-26)
3. **Bloque de piso** (si hay `agent.project`): nombre del piso, `ruta_principal` (ahí viven
   los contratos) y la lista de `projectPaths`. Luego bifurca:
   - **Arquitecto:** coordina, decide qué especialistas hacen falta, mantiene los contratos
     en `<ruta_principal>/contracts/`, y su propio contrato de escritura es **solo esa
     carpeta**. Lo demás lo lee, nunca lo edita.
   - **No arquitecto:** `Tu CONTRATO (lo unico que puedes ESCRIBIR):` con las rutas, más la
     frase clave: *"un intento de escribir fuera de tu contrato lo rechaza el propio sistema,
     no una instruccion que puedas ignorar"*. Sin contrato: puede leer todo el piso y no
     escribir nada hasta que el arquitecto se lo asigne.
4. **Espacio de trabajo:** `agent.workspace`, el nombre del archivo de memoria resuelto por
   proveedor (`memoria.ARCHIVO_POR_PROVEEDOR`), y `./herramientas/`.
5. `colaboracion({esArquitecto, arquitectoNombre})`
6. Si `cfg.ahorroContexto !== false`:
   `AHORRO.replace('%RECONOCIMIENTO%', cfg.rtkBin ? AHORRO_RTK : AHORRO_SIN_RTK)`

### `colaboracion()` — punto de extensión 1

**No es texto fijo: se genera por agente.** Razón documentada: `list_agents`,
`send_message`, `ask_team` y `create_specialist` solo alcanzan al equipo del **mismo piso**
(filtrado en el servidor, no una petición de buena conducta). Sin decírselo al modelo, va a
intentar alcanzar a alguien de otro piso, fallará, y gastará un turno entero descubriendo un
límite ya decidido.

Dos variables interpoladas:

- **`reglaAlcance`** — arquitecto: "eres tú quien reparte el trabajo y amplía contratos". No
  arquitecto: "si necesitas tocar algo que no está en tu contrato, PÍDESELO A
  `<arquitecto>` con send_message… no existe un camino para saltarte esto".
- **`crearEspecialista`** (regla 5-bis) — arquitecto: "eres el único en tu piso que puede".
  No arquitecto: "no lo crees tú (no puedes: `create_specialist` te lo rechazará)".

Cuerpo fijo: catálogo de las herramientas MCP y siete reglas numeradas. Las que importan:

| Regla | Contenido |
| --- | --- |
| 1 | preguntar, nunca simular la respuesta de otro |
| **1-bis** | **quién pregunta cambia qué hacer** — acoplada a las plantillas de `deliverMail` |
| 2 | la entrega es asíncrona: `send_message` despierta al otro en su propio turno |
| 3 | contestar solo en el texto no le llega a nadie |
| 3-bis | usar `recordar` **antes** de decir "no lo tengo" |
| 3-ter | `vault_buscar` cuesta cero; `send_message` le cuesta **un turno entero** al otro |
| 4 | `claim_files` antes de editar; si lo rechazan, no tocarlo |
| 5 | `ask_team` es para saber a quién afecta algo, no para repartir tareas |
| 6 | al cumplir, **TERMINAR**; sin cadenas de cortesía |
| 7 | entregar siempre: resultado, archivos tocados, validación y pendientes |

### `AHORRO` — punto de extensión 2

Justificación en el propio archivo: todo lo que entra en contexto se relee en **cada paso
interno** del turno (un listado de 1.200 caracteres leído veinte veces son 24.000), y el
coste de un turno sigue al contexto arrastrado con **correlación medida de 0,71** sobre los
turnos reales de este servidor.

Tres constantes y un marcador:

- **`AHORRO_RTK`** (si `cfg.rtkBin`) — cifras medidas sobre este código: `rtk ls` −76 %,
  `rtk git status` −51 %, `rtk read -m 80` −95 %, `rtk read -l aggressive` −89 %. Regla de
  uso: rtk para **orientarse**; una vez sabes qué archivo editarás, leerlo entero con la
  herramienta normal, porque para editar hace falta el texto exacto. Aviso explícito:
  **`rtk read` sin banderas no filtra nada**, el ahorro está en `-m` y `-l aggressive`.
- **`AHORRO_SIN_RTK`** — alternativa genérica (grep con contexto corto, listados sin `-l`,
  lecturas por rango de líneas).
- **`AHORRO`** — plantilla con el marcador literal `%RECONOCIMIENTO%` (sección A) más
  **B. TU MEMORIA DE TRABAJO** y **C. NO REHAGAS TU PROPIO TRABAJO**.

Coste total: ~1,6 KB / ~400 tokens, en la parte **cacheada** del prompt de Claude. Se paga
una vez por sesión, no por paso — **pero en Codex se paga en cada turno, sin caché**.

**Trampa real:** `AHORRO` usa `String.prototype.replace` con el marcador literal. Si metes
`$&`, `$1` o `$$` en `AHORRO_RTK`/`AHORRO_SIN_RTK`, se activan los patrones de reemplazo
especiales de JS y el texto sale corrupto.

---

## Variables de entorno que llegan al CLI hijo

| Variable | Claude | Codex |
| --- | --- | --- |
| `HOME` | `agent.home` | `agent.home` |
| Config/sesión | `CLAUDE_CONFIG_DIR = cfg.sessionDir` | `CODEX_HOME = cfg.sessionDirCodex` |
| `V4_AGENT_ID`, `V4_AGENT_NAME` | sí | sí |
| `PATH` | heredado (+ dir de rtk si procede) | **reescrito**: `dirname(process.execPath):$PATH` |

`V4_API`, `V4_BRIDGE_TOKEN`, `V4_AGENT_ID`, `V4_CHAIN_ID` y `V4_HOP` **no van en el entorno
del CLI**: van en el `env` del servidor MCP del puente — por archivo en Claude, por `-c` en
Codex.

---

## Contrato — PUEDO

- Añadir un proveedor nuevo en `src/proveedores/`, registrarlo en `index.js`.
- Añadir modelos y esfuerzos a las listas de un proveedor existente.
- Cambiar los argumentos que se pasan al CLI.
- Cambiar el texto de `colaboracion()` y de los bloques `AHORRO`.
- Normalizar el `uso` de un proveedor nuevo al vocabulario de Claude.

## Contrato — NO PUEDO

- **Dar por hecho que añadir el archivo en `src/proveedores/` basta.** Hay **cinco** sitios
  más que hay que tocar — ver la lista de abajo. `alVuelo` **no es agnóstico de proveedor**
  pese a las apariencias.
- **Devolver un `0` donde el proveedor no publica el dato.** `cost: null`, `ventana: null`
  (C-05).
- **Escribir el MCP de Codex en `config.toml`.** Rompe la identidad del puente.
- **Quitar el `mode: 0o600` de `<agent.home>/mcp.json`.** Contiene el `bridgeToken`.
- **Mover `CODEX_HOME` al home del agente.** Rompe el inicio de sesión único del piso.
- **Poner el `resume <id>` de Codex en otra posición.** Va inmediatamente tras `exec`.
- **Destructurar `preparar` o `dirSesion` de un proveedor.** `codex.dirSesion` usa `this`.
- **Ampliar el prompt sin calcular el coste por turno** (C-17), y sin recordar que en Codex
  no se cachea.
- **Cambiar `colaboracion()` regla 1-bis sin mirar `deliverMail`**, ni al revés.
- **Meter `$&`, `$1` o `$$` en los bloques de `AHORRO`.**
- **Afirmar en el prompt una protección que depende de `jaula.disponible()`** sin cerrar el
  hueco de C-05.

---

## Añadir un proveedor nuevo: los seis sitios

1. `src/proveedores/<nuevo>.js` — implementa el contrato completo.
2. `src/proveedores/index.js` — añadir a `PROVEEDORES`.
3. **`src/orchestrator.js` → `alVuelo`** — su propia rama de contexto. Las ramas
   `assistant`+`usage` y `result`+`modelUsage` son **exclusivas de Claude**; la rama
   `turn.completed`+`usage.cached_input_tokens` es **exclusiva de Codex**. Sin esto, el
   proveedor nuevo **no reporta contexto nunca**. (Lo correcto sería moverlo al contrato con
   un `contextoDe(ev)`; hoy ese miembro no existe.)
4. **`src/orchestrator.js` → `esLimiteDeCuota`** — solo reconoce los mensajes **en inglés del
   CLI de Claude**. Si el proveedor nuevo dice "no quota" de otra forma, su turno irá a la
   rama 7 (**error duro, sin reintento, texto del usuario perdido**) en vez de a la rama 6
   (`esperando_cuota`, trabajo intacto). Lo mismo con `cuota.cuandoVuelve`, que busca
   literalmente `resets`.
5. **`src/memoria.js` → `ARCHIVO_POR_PROVEEDOR`** — si no, el agente recibe `CLAUDE.md` (el
   fallback) mientras su motor lee otro archivo, **y el prompt le miente sobre dónde está su
   memoria**.
6. **La compactación automática** solo funciona si el proveedor publica el tamaño de ventana.
   Con `ventana: null` nunca se compacta, y el prompt que se encola es la cadena literal
   `'/compact'`, que es un comando del **CLI de Claude** — en otro motor se enviaría como
   texto de usuario.

Y una trampa de datos: `guardarContexto` hace `ventana || null`, así que **un agente que pase
de Claude a Codex verá su `ctx_ventana` puesto a NULL** y perderá la compactación para
siempre hasta volver a Claude.

---

## Interfaces que expongo

A `orchestrator.js` y `runner.js`: el contrato de proveedor. A `server.js`:
`disponibles(cfg)` para pintar la UI y `PROVEEDORES` para validar `body.proveedor`.
A `runner.js`: `colaboracion` y `AHORRO` están exportados y son el punto de extensión del
prompt.

## Interfaces que consumo

`node:fs`, `node:path`, `node:child_process` (solo para rutas y `process.execPath`).
`src/memoria.js` para resolver el nombre del archivo de memoria.

---

## Invariantes

1. **El contrato de proveedor se cumple entero** o el runner falla de formas raras.
2. **`obtener()` cae a Claude ante un nombre desconocido, en silencio.** Una errata en
   `projects.proveedor` ejecuta Claude sin aviso (D-36).
3. **`null`, no `0`, cuando el dato no existe.**
4. **El `uso` se normaliza al vocabulario de Claude.**
5. **El MCP de Codex va en argv; el de Claude en archivo `0600`.**
6. **`CODEX_HOME` es compartido por piso; `HOME` es por agente.**
7. **El prompt de sistema de Codex va dentro del mensaje de usuario**, no en una bandera.
8. **`%RECONOCIMIENTO%` es un marcador literal de un solo reemplazo.**
9. **Añadir un proveedor toca seis sitios**, no uno.

---

## Deuda conocida en mi área

- **D-35** El `bridgeToken` de Codex viaja en `argv`, visible en `ps`. Asimetría de seguridad
  real entre proveedores.
- **D-36** `obtener()` cae a Claude en silencio ante un nombre desconocido.
- **D-37** `claude.resultado` tiene un `JSON.parse(stdout)` de reserva que **nunca puede
  funcionar** con `--output-format stream-json` (stdout es NDJSON multilínea). Si no llegó el
  evento `result`, el camino real es siempre `Salida no interpretable (code N)`.
- **D-38** La actividad en vivo (`registrarActividad`) y los resúmenes de herramienta
  (`etiquetaHerramienta`, `resumirHerramienta`) están escritos **solo contra los nombres de
  herramienta de Claude**. Los `item.completed` de Codex no alimentan la tira de actividad.
- **D-39** `cfg.sessionDirCodex`, `cfg.modelCodex` y `cfg.proveedor` **no existen en
  `DEFAULTS`**: son `undefined` salvo que el `config.json` los traiga. En la práctica Claude
  y Codex del mismo piso **comparten el mismo directorio** (`CLAUDE_CONFIG_DIR` y
  `CODEX_HOME` apuntando ahí), cada uno con su subestructura.
- **D-40** La compactación automática es, de hecho, exclusiva de Claude (ver §6 de arriba).

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Proveedor nuevo? → los SEIS sitios de la lista, no solo el archivo
[ ] ¿Toqué el contrato? → ¿lo cumplen los dos proveedores existentes?
[ ] ¿Devuelvo datos que el CLI no publica? → null, nunca 0
[ ] ¿Toqué el prompt? → coste por turno calculado; ¿afecta a Codex sin caché?
[ ] ¿Toqué colaboracion()? → ¿hace falta tocar deliverMail en orchestrator.js?
[ ] ¿Toqué AHORRO? → ¿hay $& $1 $$ en el texto? ¿sigue el marcador %RECONOCIMIENTO%?
[ ] node --check src/proveedores/*.js src/runner.js
[ ] node test/selftest-proyectos.js → 29/29
[ ] Prueba REAL con cada proveedor: un turno completo en un piso Claude y en un piso Codex
```

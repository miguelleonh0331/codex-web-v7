# 3 · Orquestador

> **Área:** la cola de turnos, la concurrencia, el seguimiento de contexto, el correo interno
> entre especialistas y la espera por cuota.
> **Una línea:** decide **qué** se ejecuta, **cuándo** y **qué pasa después**; es el único que
> lanza procesos.

---

## Archivos que posee

| Archivo | Líneas | Qué es |
| --- | --- | --- |
| `src/orchestrator.js` | 732 | Bucle, concurrencia, contexto, `deliverMail`, ramas de salida |
| `src/runner.js` | 424 | Construcción del prompt de sistema, invocación del CLI, dos relojes |
| `src/cuota.js` | 95 | Lee del texto del error a qué hora vuelve la cuota |

`runner.js` toca el prompt, que es frontera con **Proveedores** — ver `proveedores.md` para
`colaboracion()` y el bloque `AHORRO`.

---

## Modelo mental: el ciclo de vida de un turno

```
ORIGEN     usuario (HTTP) │ deliverMail (origin 'peer') │ compactarSiHaceFalta (origin 'compactar')
             ↓
ENCOLADO   store.enqueueTurn(...)            → status 'pending', evento turn.queued
             ↓
TICK       cada 1000 ms: deliverMail() y luego dispatch()
             ↓
DISPATCH   1. libres = cfg.maxConcurrentTurns - active.size     ← tope GLOBAL, en memoria
           2. ¿gasto del día >= cfg.topeGastoDiario?            ← evento gasto.tope cada 10 min
           3. candidatos = store.nextPendingTurns(libres * 4)    ← FIFO estricto por id
           4. ¿este agente ya tiene un turno activo?             ← comprobación en MEMORIA
           5. ¿runningCountForProject(piso) >= topePiso?          ← tope POR PISO, en SQLite
           6. ¿compactarSiHaceFalta? → si sí, consume el slot
           7. execute(turn, agent)                               ← fire-and-forget
             ↓
EXECUTE    active.set / markTurnRunning / agent.status='working' / evento turn.started
           cliVivo.empezar(agent.id, turn.id)
           HIDRATACIÓN: project, proveedor heredado, projectPaths, esArquitecto,
                        contract, arquitecto     ← releído de la base EN CADA TURNO
           guardia.fotografiar()  si cfg.rutasProtegidas tiene algo
           runTurn(...)  → spawn del CLI dentro de la jaula
           guardia.comparar() → incidente, o borrar la foto
             ↓
SALIDA     siete ramas, en este orden exacto (ver abajo)
             ↓
           agent.status = 'idle'
```

### Las siete ramas de salida, en orden

| # | Condición | Qué hace |
| --- | --- | --- |
| 1 | `cancelados.has(turn.id)` | status `cancelado`, mensaje de sistema, **return** |
| 2 | sesión caducada **y es Claude de verdad** | `sesion.recuperar(cfgDelTurno)`; si ok, turno vuelve a `pending`, **un solo reintento** |
| 3 | hilo inexistente y había `session_id` | `session_id = null`, turno a `pending`, un reintento |
| 4 | ok y `origin === 'compactar'` | mensaje `Contexto compactado: Xk → Yk`, `done` |
| 5 | ok | `addMessage('assistant')`, `finishTurn 'done'` con coste/tokens/modelo, notifica |
| 6 | `esLimiteDeCuota(error)` | si lleva ≥ `topeEsperaCuotaMs` (24 h) se rinde; si no, `esperarCuota` y **no cuenta como error** |
| 7 | resto | `addMessage('system')`, `finishTurn 'error'` o `'timeout'`, notifica |

La rama 2 está **restringida a Claude** (`esClaudeDeVerdad`) por un fallo real: un turno de
Codex falló con "Not logged in", este bloque lo tomó por sesión de Claude caducada, y el
error en pantalla hablaba de Claude y de una ruta ajena al piso.

---

## Concurrencia: dos topes, dos fuentes de verdad

| Tope | De dónde sale | Dónde se mide |
| --- | --- | --- |
| Global | `cfg.maxConcurrentTurns` (hoy **3**) | `this.active.size` — **memoria** |
| Por piso | `projects.max_turnos`, o el global si es 0 | `store.runningCountForProject()` — **SQLite** |
| Uno por agente | invariante del sistema | `[...this.active.values()].includes(id)` — **memoria** |

El global es el techo absoluto: un `max_turnos` mayor que `maxConcurrentTurns` no sirve de
nada. Esto es lo que permite "un piso con Claude Max y otro con Claude Pro" sin que uno
agote al otro.

Son **dos fuentes de verdad distintas** y divergen si alguien manipula `turns.status` por
fuera de los métodos de `Store`.

---

## Seguimiento de contexto: `alVuelo(agent, turn, ev)`

Único punto de entrada de eventos del CLI. Atiende **cuatro formatos distintos**, y solo los
dos primeros pasos son agnósticos de proveedor:

```
1. cliVivo.anotar(...)                              ← siempre, primero, en try/catch
2. prov.limiteDe(ev) → store.guardarLimite() + RETURN   ← agnóstico, por contrato del proveedor
3. ev.type === 'assistant' && message.usage         ← CLAUDE: contexto en vivo
4. ev.type === 'assistant' con content[] tool_use   ← CLAUDE: registrarActividad
5. ev.type === 'result'                             ← CLAUDE: medida final + ventana
6. ev.type === 'turn.completed' && ev.usage         ← CODEX: usado = input + cached_input
```

Detalles que costaron trabajo y no hay que deshacer:

- **La ventana sale del modelo principal por tokens leídos**, no del primero de
  `ev.modelUsage`: conviven haiku auxiliar y opusplan en el mismo turno.
- El contexto usado es **la última iteración** de `ev.usage.iterations`, no la suma del
  turno: sumarlas contaba la caché una vez por herramienta.
- Si `usado <= 0` **no se guarda nada**. Un `/compact` no mide, y un cero borraría la última
  medida buena.
- `contextoEnVivo` solo escribe si `Math.abs(pct - previo.pct) >= 1`: 60 escrituras en vez
  de 600. El filtro llevaba un `&& usado <= previo.usado` que lo anulaba (el contexto siempre
  crece) y produjo **879 escrituras en un turno real**.
- Si `agent.ctx_ventana` es 0 o null, `contextoEnVivo` **sale sin hacer nada**: la ventana
  solo se conoce desde el segundo turno del especialista. No se adivina por el nombre del
  modelo.
- `avisarContexto`: umbral `cfg.avisoContextoPorcentaje`, **un solo aviso por subida**,
  rearmado con histéresis de 5 puntos (`pct < umbral - 5`).

### Compactación automática: `compactarSiHaceFalta`

Todas las guardas, en orden: `cfg.compactarAlPorcentaje > 0` · `turn.origin !== 'compactar'`
· hay `session_id` · hay `ctx_ventana` **y** `ctx_usado` · umbral rebajado 20 puntos (mínimo
40) si `turn.reintentos > 0` · **`compactados.get(agent.id) !== agent.ctx_visto`** · no hay
ya otra compactación en cola para ese agente.

**La guarda del bucle es la crítica.** `/compact` no consume contexto, así que `ctx_usado`
sigue alto después: sin recordar `ctx_visto` y esperar una medida *nueva*, el sistema
compactaría para siempre. `docs/AHORRO.md` afirma que esto está cubierto por el
autodiagnóstico — **lo estaba en el de v4; `selftest-proyectos.js` no lo cubre** (D-30).

---

## `deliverMail()` y `esProbableRespuesta` — el bucle de los cuatro turnos

Lee `mailbox` con `status='queued'`, 20 por tick. Clasifica cada mensaje en **tres
plantillas mutuamente excluyentes**, con esta prioridad:

| Prioridad | Caso | Cómo se detecta | Cabecera del prompt |
| --- | --- | --- | --- |
| 1 | **Difusión** | mismo `body` exacto a varios destinatarios en el mismo `chain_id` | `[PREGUNTA A TODO EL EQUIPO - de X]` |
| 2 | **Respuesta en cadena propia** | `!difusion` **y** el destinatario ya escribió a alguien en esta cadena antes de este mensaje | `[RESPUESTA recibida de X, dentro de una conversacion que TU empezaste]` |
| 3 | Consulta nueva | lo demás | `[MENSAJE INTERNO del equipo - de X]` |

**El fallo que originó el caso 2.** El prompt genérico decía "atiende esta consulta… si no es
de tu competencia, dilo" a un especialista que estaba recibiendo **la respuesta a su propia
pregunta**. Contestaba "esto no es para mí", el otro caía en el mismo espejo, y se perdían
cuatro turnos sin que nadie cerrara el hilo. La plantilla 2 le dice explícitamente que **no**
evalúe "¿es esto de mi área?" y le da dos caminos cerrados: reportar el resultado exacto a
quien lo encargó, o una sola aclaración concreta y, si ya aclaró una vez, reportarlo como
bloqueo.

**Está acoplado al prompt.** La regla `1-bis` de `colaboracion()` en `runner.js` ("si te
escribe otro especialista algo que no es tuyo, dilo y NO lo reenvíes") y estas cabeceras se
escribieron juntas. **Cambiar una sin la otra reabre el bucle.**

El tope de saltos **no está aquí**: lo aplica `queueMail` en `server.js`. `deliverMail` solo
propaga `hop + 1`.

---

## `runTurn` (runner.js) — del prompt al proceso

1. **Override de cuenta por piso:** clona `cfg` con `sessionDir` y `sessionDirCodex`
   apuntando a `agent.project.session_dir`. (Es la tercera copia de `cfgDelProyecto`, sin
   `vaultDir` — D-07.)
2. `prov = proveedores.paraAgente(agent, cfg)`; sin binario, resuelve `{ok:false, error}`.
3. `memoria.preparar(agent, prov.nombre)` — siembra idempotente, **al empezar el turno**, no
   al crear el especialista, para que los que ya existían la tengan.
4. `plan = prov.preparar(cfg, agent, turn, buildSystemPrompt(agent, cfg))`.
5. **PATH de rtk:** si `cfg.rtkBin` y su directorio no está en `plan.env.PATH`, se prepone.
   El PATH del servicio es `/usr/sbin:/usr/bin:/sbin:/bin`, **sin `/usr/local/bin`**.
6. **Jaula**, solo si `agent.project`:
   ```js
   const escritura = [
     ...(agent.contract ? agent.contract.rutas_escritura : []),
     agent.workspace, agent.home, agent.project.session_dir
   ];
   ```
   Las tres últimas son obligatorias: con la raíz en solo-lectura, ni sembrar `CLAUDE.md` ni
   guardar la sesión funcionaría para nadie. `tmpTurno = <workspace>/.tmp`, **borrado y
   recreado cada turno** (los CLI dejan ahí bloqueos).
7. `spawn(comando.bin, comando.args, {stdio: ['ignore','pipe','pipe']})`. `stdin` es
   `ignore`: nada interactivo.
8. **Parseo NDJSON incremental**, línea a línea, descartando las ilegibles. `prov.recolectar`,
   `prov.esFinal` y `onEvento` van en `try/catch`: "nunca tumba el turno".
9. **Dos relojes.** `turnTimeoutMs` (hoy **0 = sin tope total**) y
   `inactivityTimeoutMs` (**30 min**), que se reinicia con cada chunk de stdout *y* stderr.
   El tope principal es de **inactividad**: un turno largo es legítimo, lo ilegítimo es un
   proceso colgado consumiendo cuota sin emitir nada.
10. `terminar()` manda `SIGTERM` y `SIGKILL` a los 4 s — igual que el botón Parar, porque
    matar en seco a mitad de una escritura puede truncar un archivo.

---

## `cuota.js` — no limita nada, lee la hora

El problema que resuelve: un aviso `You've hit your session limit · resets 4:30am
(America/Lima)` recibido a las 4:24 producía 6 minutos de espera útil y 24 de espera
inventada.

- `cuandoVuelve(error, {zona, ahora, margenMs})` → regex `resets? H(:MM)? (am|pm)?`.
- **La zona del propio aviso prevalece** sobre la configurada: "la dice quien pone el límite".
- `TOPE_CONFIABLE_MS = 12 h`: si la hora deducida está a más de medio día, devuelve `null`
  porque lo más probable es haber entendido mal.
- `null` significa "usa la espera de siempre". **Ante la duda se espera de más, nunca de
  menos.**
- `desfaseZona` pide la hora de pared a `Intl` en lugar de usar una tabla, por el horario de
  verano, y `proximaHoraDePared` recalcula el desfase para el día siguiente: correcto en la
  frontera de un cambio de hora.

El consumidor acota el resultado entre `+60 s` y `+2 h`: una lectura errónea de "siete horas"
dejaría el trabajo muerto toda la tarde.

`esLimiteDeCuota(error)` es **puramente léxico y sobre texto en inglés del CLI**:
`hit your N-hour limit`, `usage limit reached`, `rate.?limit`, `\bquota\b`, `resets? H…`.
Todo lo demás se considera fallo real y **no se reintenta, a propósito**: un error de código
fallaría igual media hora después.

---

## Contrato — PUEDO

- Cambiar las políticas de reparto: prioridades, equidad entre pisos, tamaño de la ventana de
  candidatos.
- Añadir ramas de salida a `execute`, respetando el orden de las existentes.
- Añadir tipos de evento a `alVuelo`, incluidos los de un proveedor nuevo.
- Ajustar umbrales de compactación y aviso de contexto.
- Cambiar las tres plantillas de `deliverMail`, **si cambio también `colaboracion()`**.
- Añadir relojes o topes, documentando por qué.

## Contrato — NO PUEDO

- **Cachear el contrato, el proyecto o las rutas del agente** entre turnos (C-04).
- **Insertar un `await` antes de `markTurnRunning` y `active.set`** en `execute`: abre una
  ventana de doble lanzamiento en el mismo `dispatch` (C-15).
- **Perder la comprobación del tope por piso** al reescribir el bucle: un piso consumiría
  toda la concurrencia global.
- **Llamar a `recoverStaleTurns()` en caliente.** Marca `error` **todos** los `running` y
  `idle` todos los `working`, de cualquier piso. En el arranque es correcto; en caliente mata
  turnos vivos.
- **Hacer que `onEvento`, `recolectar` o `alAvisar` puedan tumbar un turno** (C-13).
- **Guardar un contexto de 0.** Borraría la última medida buena.
- **Adivinar el tamaño de ventana** de un modelo por su nombre.
- **Cambiar la cadena de la jaula a algo que no sea un solo PID.** `detener()` depende de que
  `unshare` (sin `--fork`) haga `exec` de `bash` y el script termine en
  `exec unshare … -- "$0" "$@"`. Añadir `--fork`, un `&`, o quitar cualquiera de los dos
  `exec` hace que `SIGTERM` mate un envoltorio y deje el CLI huérfano consumiendo cuota.
- **Quitar el reloj de inactividad.** Es el único tope real hoy (`turnTimeoutMs` es 0).
- **Ampliar la lista de rutas de escritura** más allá de contrato ∪ `{workspace, home,
  session_dir}` ∪ `/tmp←tmpDir`. En particular: nada de `cfg.dataDir`, `cfg.logsDir`,
  `project.ruta_principal` completa ni `cfg.appDir`.
- **Asumir que `agent.instructions` no es null.** Hoy `partes.push(agent.instructions.trim())`
  revienta y el `try/catch` lo convierte en `No se pudo preparar el turno (claude): Cannot
  read properties of null`, un mensaje que no apunta a la causa (D-26).

---

## Interfaces que expongo

```js
const orq = new Orchestrator(cfg, store);
orq.start(intervalMs = 1000);     // recoverStaleTurns() + setInterval(tick)
orq.stop();
orq.busy;                          // getter: active.size
orq.detener(agentId);              // → {en_curso, en_cola}
orq.alAvisar = async (tipo, agent, extra) => {…};   // hook que asigna server.js
```

`detener(agentId)`: marca `cancelados`, `SIGTERM`, `SIGKILL` a los 4 s, y cancela en la base
los `pending` del agente. **No toca los `esperando_cuota`**: un turno aparcado por cuota
sobrevive al botón Parar y volverá a salir solo (D-27).

Tipos que pasa a `alAvisar`: `turn.done` (con `{retomado}`), `turn.error`, `guardia`,
`contexto.alto`.

También exporta `esLimiteDeCuota(error)`, y `runner.js` exporta `colaboracion` y `AHORRO`.

---

## Interfaces que consumo

`./db` · `./runner` · `./proveedores` · `./guardia` · `./session` · `./cli-vivo` ·
`./cuota` · `./memoria` (vía runner) · `./jaula` (vía runner)

---

## Invariantes

1. **Un agente, un turno a la vez.**
2. **El contrato se relee en cada turno.**
3. **`execute` no se espera, pero `markTurnRunning`/`active.set` son lo primero.**
4. **El tope por piso se comprueba contra SQLite, el global contra memoria.**
5. **La guarda `ctx_visto` del bucle de compactación no se toca sin entenderla.**
6. **Contexto 0 no se guarda. Ventana desconocida es `null`, no un valor adivinado.**
7. **Un solo aviso de contexto por subida, con histéresis.**
8. **Las tres plantillas de `deliverMail` y `colaboracion()` se cambian juntas.**
9. **La cuota es espera, no error.** La rama 6 va antes de la 7 por eso.
10. **Ante duda en la hora de reinicio, esperar de más.**
11. **El tope de inactividad se reinicia con stdout *y* stderr.**
12. **`SIGTERM` y `SIGKILL` a los 4 s**, nunca `SIGKILL` directo: trunca archivos.
13. **La lista de escritura del turno es exactamente la de §6 de `runTurn`.** No ampliarla.
14. **Sin `agent.project` no hay jaula y no hay override de sesión.** Es el único camino sin
    la capa de contrato, reservado a agentes de prueba y autodiagnóstico.

---

## Deuda conocida en mi área

- **D-26** `buildSystemPrompt` revienta con `instructions` null y el mensaje no apunta a la
  causa.
- **D-27** `detener()` no cancela los turnos en `esperando_cuota`.
- **D-28** `this.reintentados` está indexado por `turnId`, que crece sin cota, y **nunca se
  limpia**: fuga de memoria lenta en un servicio de larga vida. (`compactados`, `ctxVivo` y
  `avisadosCtx` están acotados por número de agentes.)
- **D-29** `nextPendingTurns(libres * 4)` es FIFO estricto por id, sin equidad: un piso
  saturado puede monopolizar la ventana de candidatos y dejar por inanición a pisos con
  capacidad libre.
- **D-30** La guarda anti-bucle de compactación **no está cubierta** por
  `selftest-proyectos.js` (sí lo estaba en la suite de v4). Romperla deja a un especialista
  inservible **en silencio**.
- **D-31** La detección de `difusion` compara el **cuerpo exacto** dentro de un `chain_id`.
  Dos especialistas que manden el mismo texto literal en la misma cadena activan la plantilla
  de difusión por error, y eso además **desactiva** `esProbableRespuesta` (que lleva
  `!difusion` por delante).
- **D-32** El segundo bloque de reintento (hilo inexistente) **no está aislado por
  proveedor**: su regex `/no conversation found|session id|--resume|resume/i` es lo bastante
  amplia para que cualquier error ajeno que contenga la palabra "resume" borre
  `agent.session_id` y queme el único reintento del turno.
- **D-11** `projects.tope_gasto` no se aplica: `gastoDelDia` es global.
- **D-33** `recoverStaleTurns()` al arrancar pierde los turnos en vuelo con su texto, sin
  distinguir piso ni antigüedad.
- **D-34** Un turno de compactación consume un slot de los dos topes y cuenta como lanzado:
  puede desplazar trabajo real.

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Toqué dispatch? → ¿siguen los dos topes y la comprobación un-turno-por-agente?
[ ] ¿Toqué execute?  → ¿markTurnRunning y active.set siguen antes del primer await?
                       ¿el orden de las siete ramas se mantiene?
[ ] ¿Toqué alVuelo?  → ¿las ramas de Claude y de Codex siguen separadas?
[ ] ¿Toqué el prompt? → ¿cambié también deliverMail / colaboracion si hacía falta?
                        ¿cuánto cuesta por turno? (C-17)
[ ] ¿Toqué la lista de escritura? → ¿sigue siendo contrato ∪ {workspace, home, session_dir}?
[ ] ¿Toqué la invocación del CLI? → ¿detener() sigue matando el proceso real y no un envoltorio?
[ ] node --check src/orchestrator.js src/runner.js src/cuota.js
[ ] node test/selftest-proyectos.js → 29/29
[ ] Prueba REAL: manda un mensaje a un especialista y mira que el turno llegue a 'done'
[ ] Prueba REAL de cadena: que A pregunte a B y que B conteste a A sin rebotar
```

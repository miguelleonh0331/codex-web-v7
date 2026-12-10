# DEUDA.md — hallazgos abiertos de codex-web-v6

> **Leer antes de proponer mejoras.** Varias de las "mejoras obvias" ya están aquí
> explicadas, y unas cuantas son bugs reales con el diagnóstico hecho.
>
> Todo lo de este archivo salió de leer el código el 2026-10-31 y verificar contra el host.
> **Nada de aquí lo pidió el usuario**: es una lista de hallazgos, no una lista de tareas
> aprobadas. Antes de arreglar algo que cambie comportamiento visible, confírmalo.

**Cómo usar esta lista.** Los IDs (`D-01`, `D-02`…) los referencian los archivos de
`especialistas/`. Si vas a tocar un área, busca su ID aquí para ver si lo que ibas a
"arreglar" es en realidad una decisión con motivo.

---

## Leyenda de gravedad

| Nivel | Significado |
| --- | --- |
| 🔴 **Crítico** | pérdida de datos, hueco de seguridad, o algo que ya está roto en producción |
| 🟠 **Serio** | funcionalidad caída o aislamiento incompleto; no urge pero sorprende |
| 🟡 **Molesto** | bug visible de alcance pequeño, o deuda que crecerá |
| ⚪ **Cosmético** | código muerto, nombres desactualizados, inconsistencias |

---

# 🔴 Críticos

### D-01 · Los helpers de root, el sudoers y el unit NO están versionados
**Dueño:** Aislamiento · Operación

```bash
grep -E 'conceder-acceso|reiniciar-servicio|sbin|sudoers' install.sh   # → 0 resultados
```

`/usr/local/sbin/codex-v6-conceder-acceso`, `/usr/local/sbin/codex-v6-reiniciar-servicio`,
`/etc/sudoers.d/codex-web-v6` y el unit real **existen en el host pero no en el repo**, y
`install.sh` no los instala.

- Una instalación nueva queda **sin barrera de root**: `permisos.js` inoperante, la jaula y
  las concesiones de ruta sin funcionar, 2 checks del selftest en rojo.
- **Si alguien borra los scripts, no hay de dónde recuperarlos.**

**Arreglo:** versionarlos (p. ej. `instalacion/sbin/`, `instalacion/sudoers.d/`,
`systemd/codex-web-v6.service`), con las ~45 líneas de comentarios de decisión del unit real,
y hacer que `install.sh` los despliegue con sus modos (`750 root:root` y `440 root:root`).
**Es la tarea de mayor valor de todo este documento.**

---

### D-02 · La autoactualización está muerta: tres causas independientes
**Dueño:** Operación

| Causa | Evidencia | Efecto |
| --- | --- | --- |
| **Sin remoto git, rama `master`** | `.git/config` no tiene `[remote "origin"]`; `HEAD → refs/heads/master`; no existe `.git/FETCH_HEAD`. (`proyecto.md` dice "main": **es incorrecto**) | `buscar()` → `502`; `hayNuevos` siempre `false` |
| **`sudo -n` denegado para `systemd-run`** | `sudo -l -U codex-web-v6`: NOPASSWD solo los 2 helpers; el `(ALL) ALL` lleva `targetpw` | fallan `systemd-run` y `systemctl restart`, **y el `spawn` con `stdio:'ignore'` se traga el error** → la API devuelve `{lanzada:true}` y la web se queda en "Preparando" para siempre |
| **Corre la suite de v4** | `actualizar.sh:157` → `test/selftest.js`; `systemd-run` no propaga `V4_CONFIG`; `/etc/codex-web-v4` está en `InaccessiblePaths` | el `grep` de "N fallidas" no encuentra nada → reporta **"0 pruebas correctas"**: **verde falso** |

**Hay que arreglar los tres.** Arreglar uno solo deja el flujo igual de roto, pero más difícil
de diagnosticar.

---

### D-03 · `requireAuth: false` con bind en la IP de Tailscale
**Dueño:** Servidor

`authOk()` devuelve `true` sin más, así que **toda la API de usuario está abierta** a quien
alcance `127.0.0.1:3211` o `<IP-TAILSCALE>:3211`. Eso incluye:

- `POST /api/actualizacion/aplicar` — **despliega código**
- `POST /api/projects/:id/paths/:n/conceder` — **ejecuta `sudo`**
- `POST /api/agents/:id/contract` — **amplía una jaula**
- `POST /api/externos` — emite credenciales
- `DELETE /api/agents/:id?purgar=1` — borra definitivo
- `POST /api/lilit/clave` — escribe un secreto

El `authToken` ya está generado en el config. **Solo falta poner `requireAuth: true`** — pero
eso cambia el acceso del usuario, así que es una decisión suya, no un arreglo a aplicar sin
preguntar.

---

### D-04 · `/api/push/*` son públicos (antes de la guarda de auth)
**Dueño:** Servidor · Interfaz

Los cuatro endpoints de push están declarados **antes** de `authOk`. Cualquiera que alcance el
puerto puede:

- registrar su propio endpoint en `POST /api/push/suscribir` y **recibir después todos los
  avisos de todos los pisos** — que incluyen nombres de especialistas y **160 caracteres de
  su respuesta**;
- disparar avisos con `POST /api/push/probar`.

Ojo al arreglarlo: el registro de push desde el service worker depende hoy de que sean
públicos. Mover la guarda exige ajustar `activarPush()`.

---

### D-05 · El config es legible desde dentro de un turno enjaulado
**Dueño:** Aislamiento

`/etc/codex-web-v6/config.json` es `0600 codex-web-v6:users`, pero **la jaula no restringe
lectura** (modelo A: lee todo, escribe lo tuyo) y los turnos corren **como
`codex-web-v6`**. Así que un turno puede leer `authToken` y `bridgeToken`, y con el
`bridgeToken` hablar con `/api/internal/*` **suplantando el `agentId` de otro piso**.

Relacionado y del mismo origen: **D-06**.

---

### D-06 · Lectura cruzada entre pisos
**Dueño:** Aislamiento · Identidad

`/var/lib/codex-web-v6/proyectos/*/session/{.credentials.json,auth.json}` y `*/vault` son
legibles por cualquier turno de cualquier piso.

**El aislamiento por piso es de escritura, no de lectura.** Eso está asumido en el diseño
(los agentes necesitan leer para trabajar), pero conviene saber que **incluye las
credenciales de los otros pisos**.

---

### D-07 · Sin validación de que las rutas de contrato caigan dentro de `project_paths`
**Dueño:** Aislamiento

`store.setContract` acepta **cualquier array de strings**, y `jaula.encerrar` solo exige
`startsWith('/')`. Un contrato con `/etc`, `/usr` o **`/`** se montaría `rw` y **anularía la
jaula completa** (`remount,bind,rw /` revierte la protección base).

**Arreglo:** validar en `setContract` y en el endpoint que cada ruta esté contenida en alguna
`project_paths` del piso, con `path.resolve` y comprobación de prefijo con separador.

---

### D-08 · `POST /api/import` aplica de verdad cuando `dryRun` está ausente
**Dueño:** Servidor

```js
const ensayo = body.dryRun !== false && body.dryRun !== undefined ? !!body.dryRun : false;
```

Con `dryRun` **ausente**, `ensayo` sale `false` y **la importación se aplica**. Es exactamente
lo contrario de lo que dice el comentario de arriba: *"Por defecto solo se informa: tocar el
equipo sin que lo confirmes seria una sorpresa desagradable"*.

**Arreglo de una línea:** `const ensayo = body.dryRun !== false;`

---

# 🟠 Serios

### D-09 · `claims` sin `project_id`: el bug del vault, sobreviviendo
**Dueño:** Datos · Puente MCP

La tabla es `(path PK, agent_id, note, created_at)` y `listClaims()` no filtra. Es el **mismo
problema** que motivó el arreglo del vault, en otra tabla:

- **`list_claims` filtra entre pisos:** un agente del piso A ve las rutas absolutas reservadas
  y los nombres de los especialistas del piso B. Es además **la única herramienta MCP que no
  manda identidad alguna**.
- **`claim_files` filtra por el mensaje de rechazo:** `path` es PK global, así que si dos pisos
  comparten una ruta (plausible en `/etc`, `/srv/www`, rutas de despliegue), el rechazo revela
  el `agent_name` del otro piso. Y una reserva de A **bloquea** a B.
- `release_files` es la única que no filtra (compara `agent_id`).
- **No tiene test** en `selftest-proyectos.js`.

**Arreglo coherente con el patrón:** añadir `project_id`, derivarlo de
`store.getAgent(agentId).project_id`, PK a `(project_id, path)`, y pasar `as=` en
`list_claims`.

---

### D-10 · `limites` con PK global pese a haber una cuenta por piso
**Dueño:** Datos · Identidad

`limites.tipo` es PK global, pero las ventanas de cuota son **por cuenta**, y hay una cuenta
por piso. Dos pisos guardando su `five_hour` **se pisan mutuamente**. Y `/api/providers`
devuelve `store.listarLimites()` **embebido dentro del estado del proveedor del piso**,
presentando como del piso algo que es global.

Hacerlo per-piso exige **cambiar la PK**, no añadir una columna — y las migraciones son solo
aditivas (C-06). Es un cambio que hay que diseñar, no parchear.

---

### D-11 · `cfgDelProyecto` triplicada, y dos copias sin `vaultDir`
**Dueño:** Servidor

La misma regla está en tres sitios: `server.js:1416` (completa), `orchestrator.js:602` y
`runner.js:233` (**las dos sin `vaultDir`**). Si alguien añade una cuarta clave, esas dos no
la verán.

**Arreglo:** extraerla a un módulo y usarla en los tres sitios. Añadir también el `projectId`
al objeto que devuelve, para que el consumidor no tenga que arrastrar el `proyecto` en
paralelo.

---

### D-12 · `cfgDelProyecto` declarada en la línea 1409, usada en la 625
**Dueño:** Servidor

Funciona por *hoisting* de la `function declaration`. Convertirla en `const`/arrow, o
moverla, **rompe los cuatro endpoints de vault interno en silencio** hasta ejecutarlos. Y
quien lea el bloque de vault no la encuentra.

**Arreglo:** subirla a ámbito de módulo, junto a `agentPublic` y `nameOf`.

---

### D-13 · `list_agents` nunca devuelve los externos
**Dueño:** Puente MCP · Servidor

El puente desestructura `const { agents, externos } = await api('/api/internal/agents?as=…')`,
pero el handler devuelve **solo `{agents}`**. `externos` es siempre `undefined`, el guard
`(externos || [])` evita el crash, y el bloque "Agentes FUERA de este servidor" del puente es
**código muerto**.

**Efecto práctico:** un agente **nunca sabe que puede escribir a un externo**, aunque
`send_message` sí los entrega (`status: 'encolado_fuera'`). La funcionalidad documentada en
`docs/AGENTE-EXTERNO.md` es invisible para los agentes.

---

### D-14 · `/api/export` y `/api/import` están roscados en el frontend
**Dueño:** Interfaz

`#exportar` llama a `/api/export` **sin `projectId`** → el servidor responde
`400 "indica projectId"`. Y `/api/import` manda `{...datos, dryRun}`, pero **el archivo
exportado no contiene `projectId`** → también 400. **Los dos botones fallan siempre.**

---

### D-15 · `v4ctl` no tiene noción de piso
**Dueño:** Operación

Ningún subcomando pasa `projectId`, así que `agents` cae en `listAllAgents()` y **mezcla
pisos** — rompe el aislamiento que justifica v6. Además su default de config es
`/etc/codex-web-v4/config.json`.

---

### D-16 · El panel de la web mezcla pisos (6 de 8 pestañas)
**Dueño:** Interfaz · Servidor

`/api/mailbox`, `/api/claims`, `/api/guardia`, `/api/lilit`, `/api/informe` y `/api/events` se
piden **sin `projectId`** y el servidor los sirve globales. Con varios pisos, las pestañas
"Entre agentes", "Reservas", "Guardia", "LILIT", "Gasto" y "Sistema" mezclan proyectos, y
**LILIT habla por voz de agentes de pisos que no estás mirando**.

**Trampa al arreglarlo:** si se añade filtrado en el servidor, el frontend **deja de recibir
datos en silencio** por los `catch {}` vacíos de `renderPanel` y `refreshAllInterno`.

Antes de arreglar hay que **decidir si LILIT es de la instalación o del piso**. Hoy el código
dice "instalación" y la UI sugiere "piso". Esa decisión es del usuario.

---

### D-17 · El unit real divergió del template del repo
**Dueño:** Operación · Aislamiento

| Aspecto | Template | Unit real |
| --- | --- | --- |
| Aislamiento | **ninguno** | `InaccessiblePaths` (8 rutas) + `ReadOnlyPaths` (2) |
| Límites | **ninguno** | `MemoryMax=1536M`, `CPUQuota=150%`, `TasksMax=256` |
| `UMask` | `0027` | `0077` |

**Regenerar el unit con `install.sh` rompe producción**: pierde el aislamiento frente a
`codex-web` y `codex-web-v4`, y pierde las ~45 líneas de decisiones documentadas que viven
**solo en el host**. Ver `aislamiento.md` §4. Se arregla junto con **D-01**.

---

### D-18 · Una ruta de contrato inexistente mata todos los turnos del agente
**Dueño:** Aislamiento

`mount --bind <r> <r>` falla si `r` no existe, y `set -e` corta el guion: el turno muere
**antes de arrancar el CLI**. No hay filtro `fs.existsSync` previo. Un contrato que apunte a
una ruta borrada deja al especialista inservible, con un error que no apunta a la causa.

---

### D-19 · El `enCurso` de los dos módulos de login es global, no por piso
**Dueño:** Identidad

- Iniciar el login del piso B **cancela el del piso A** (en `auth.js`, silenciosamente).
- Si se llama `/providers/claude/code` con un `projectId` **distinto** del usado en `/login`,
  el código se entrega al proceso de A mientras la huella se comprueba en el archivo de B: se
  reporta **fallo aunque el login de A haya tenido éxito**.
- `/providers/{claude,codex}/cancel` **no reciben `projectId`**: un cancel desde A aborta el
  login de B.

---

### D-20 · `borrarAgente` deja huérfanos en `contracts` y `claims`
**Dueño:** Datos

Limpia `messages`, `actividad`, `turns`, `mailbox` y `agents`, pero **no `contracts` ni
`claims`**. Y como `contracts.agent_id` es **PK**, recrear un agente con el mismo id
**heredaría el contrato viejo** — es decir, **la jaula vieja**.

---

### D-21 · La guarda anti-bucle de compactación no tiene test
**Dueño:** Orquestador

`docs/AHORRO.md` afirma que *"está cubierta por el autodiagnóstico, porque romperla deja a un
especialista inservible en silencio"*. **Lo estaba en la suite de v4**;
`selftest-proyectos.js` no la cubre. Es el hueco de cobertura más caro: el síntoma es
silencioso.

---

### D-22 · El `bridgeToken` de Codex viaja en `argv`
**Dueño:** Proveedores

Va en `-c mcp_servers.v4.env.V4_BRIDGE_TOKEN="…"`, **visible en `ps` para cualquier usuario
del host**. En Claude va en un archivo `0600`. Asimetría de seguridad real entre proveedores.

No tiene arreglo trivial: el MCP de Codex **debe** ir en argv (si fuera en `config.toml`,
compartido vía `CODEX_HOME`, todos los agentes tendrían el mismo `V4_AGENT_ID`). Habría que
cambiar el modelo de identidad del puente.

---

### D-23 · El guardia está inactivo
**Dueño:** Aislamiento

`/etc/codex-web-v6/config.json` no define `rutasProtegidas` → vale `[]` → `fotografiar()`
devuelve `null` → el orquestador ni entra. **Hoy no vigila nada.** Todo el subsistema
(`guardia.js`, la tabla, los endpoints, la pestaña de la UI, el hallazgo urgente de LILIT)
está construido y apagado.

---

### D-24 · `createAgent` acepta `body.workspace` sin validar
**Dueño:** Servidor

A diferencia de `rutaPrincipal` en `POST /api/projects` (que exige `startsWith('/')`), aquí se
hace `fs.mkdirSync` sobre **lo que llegue**. Dos agentes con el mismo workspace comparten
adjuntos, y el workspace entra en la lista de escritura de la jaula.

---

# 🟡 Molestos

| ID | Hallazgo | Dueño |
| --- | --- | --- |
| **D-25** | `instalar-remoto.sh` hardcodea `-b main` y `paquete/main`, y el repo está en `master`: **falla tal cual** | Operación |
| **D-26** | `projects.tope_gasto` se almacena y se puede editar, pero **no hay consulta que calcule gasto por piso**: `gastoDelDia` es global y es lo que consume el orquestador. **El tope por piso está declarado y no se aplica** | Datos · Orquestador |
| **D-27** | ~~`cfg.maxAgents` se compara contra `listAllAgents().length`: el tope es de la instalación aplicado como si fuera del piso. Un piso lleno impide crecer a los demás~~ **Resuelta 2026-12-10**: se cuentan solo los especialistas del proyecto de quien los crea (`listAgents(project_id)`); prueba en `test/mejoras.test.js` | Servidor |
| **D-28** | `POST /api/agents/:id/reset` y `POST /api/guardia/:n/visto` responden `200` para ids inexistentes: los únicos sin la guarda `if (!a) return 404` | Servidor |
| **D-29** | `GET\|PUT /api/agents/:id/notas` usa `getAgent(mm[1])` **sin `decodeURIComponent`**, a diferencia del resto | Servidor |
| **D-30** | `shutdown()` solo cierra el listener de `bindHosts[0]`: los de la IP de Tailscale **nunca se cierran**; el proceso sale por el `setTimeout(exit, 5000)` y corta conexiones en vuelo | Servidor |
| **D-31** | `this.reintentados` está indexado por `turnId` (que crece sin cota) y **nunca se limpia**: fuga de memoria lenta en un servicio de larga vida | Orquestador |
| **D-32** | `nextPendingTurns(libres*4)` es FIFO estricto, sin equidad: un piso saturado **monopoliza la ventana de candidatos** y deja por inanición a pisos con capacidad libre | Orquestador |
| **D-33** | `detener()` **no cancela los turnos en `esperando_cuota`**: sobreviven al botón Parar y vuelven a salir solos | Orquestador |
| **D-34** | El segundo bloque de reintento no está aislado por proveedor: la regex `/no conversation found\|session id\|--resume\|resume/i` es tan amplia que **cualquier error con la palabra "resume" borra el `session_id`** y quema el único reintento | Orquestador |
| **D-35** | La detección de `difusion` compara el **cuerpo exacto** en un `chain_id`: dos especialistas que manden el mismo texto literal activan la plantilla equivocada, **y eso desactiva `esProbableRespuesta`** | Orquestador |
| **D-36** | `buildSystemPrompt` revienta con `instructions` null, y el mensaje resultante (`Cannot read properties of null`) **no apunta a la causa** | Orquestador |
| **D-37** | `recoverStaleTurns()` al arrancar pierde los turnos en vuelo **con su texto**, sin distinguir piso ni antigüedad | Orquestador |
| **D-38** | Un turno de compactación **consume un slot** de los dos topes y cuenta como lanzado: puede desplazar trabajo real | Orquestador |
| **D-39** | `obtener()` cae a Claude **en silencio** ante un proveedor desconocido: una errata en `projects.proveedor` ejecuta Claude sin aviso | Proveedores |
| **D-40** | `guardarContexto` hace `ventana \|\| null`, así que **un agente que pase de Claude a Codex pierde `ctx_ventana`** y con ella la compactación, para siempre, hasta volver a Claude | Proveedores · Datos |
| **D-41** | La compactación automática es **de facto exclusiva de Claude**: exige `ctx_ventana` (que Codex nunca publica) y encola la cadena literal `'/compact'`, que es un comando del CLI de Claude | Proveedores |
| **D-42** | La actividad en vivo y los resúmenes de herramienta están escritos **solo contra los nombres de Claude**: los `item.completed` de Codex **no alimentan la tira de actividad** | Proveedores |
| **D-43** | `marcarRutaConcedida(id, concedida)` solo recibe el id de fila, **sin validar pertenencia al piso** — y es el método que afirma que una ACL real existe | Datos |
| **D-44** | `V4_DATA_DIR` se aplica **después** de derivar `sessionDir`, `agentsDir`, `dbPath` y `logsDir`: cambia `cfg.dataDir` pero no las rutas derivadas. **Funciona a medias** | Datos |
| **D-45** | No existe método para **borrar un proyecto** (solo `archived = 1`). Un `DELETE` manual dejaría agentes, rutas, servicios y contratos huérfanos sin que nada proteste | Datos |
| **D-46** | Colisión de nombres en el almacén de copias del guardia: `f.replace(/[^\w.-]/g,'_')` **no es inyectivo** (`/etc/a/b` y `/etc/a_b` → `_etc_a_b`). Con ambos protegidos, `revertir` restauraría contenido cruzado | Aislamiento |
| **D-47** | `/api/internal/agents/:id`, `/:id/inbox` y `/:id/historial` toman el id **de la URL tal cual**: el comentario afirma "no puede pedir el historial de otro" pero **el código no lo impone** — lo impone solo que el puente codifique `AGENT_ID` | Puente MCP |
| **D-48** | `retroenlaces` y `buscar` **releen todas las notas del piso en cada llamada**, y `vault_leer` llama a `retroenlaces` siempre: O(notas) por lectura | Puente MCP |
| **D-49** | `#project-label` **nunca se muestra**: está `hidden` en el HTML y `app.js` solo le asigna `textContent`; falta `.hidden = false` | Interfaz |
| **D-50** | Al cambiar de piso **no se limpian todos los cursores** (`ultimoMsgId`, `tiraDeQuien`, `actividadDesde`, `lilitDichos`, `vistos`…). Hoy inocuo porque `selected = null` corta los pintados; **deja de serlo** si alguien permite conservar la selección | Interfaz |
| **D-51** | `selectAgent()` desde una notificación push puede apuntar a **otro piso**: `a` queda `undefined` → cabecera en blanco y mensajes de un agente que no está en la lista | Interfaz |
| **D-52** | `/robot.js` y `/voz.js` se sirven **sin cache-busting** (el `?v=` solo va a `app.js`, `style.css` y `faces.js`). Se salvan por el `no-store` y el network-first, pero no hay red de seguridad | Interfaz |
| **D-53** | `authOk` compara con `.includes(cfg.authToken)`: **no es constant-time** | Servidor |
| **D-54** | `/api/informe` ejecuta SQL crudo desde el handler en vez de un método de `Store`: rompe la frontera que mantiene el resto del archivo | Servidor |
| **D-55** | `readBody` tiene tope de 2.000.000 **caracteres**, no bytes: con multibyte el límite real es mayor | Servidor |
| **D-56** | `config.example.json` documenta **10 claves de ~40**, **sin `rtkBin`**, y con `turnTimeoutMs: 900000` (valor antiguo; el default actual es `0`). Quien lo copie arranca con cortes a los 15 min | Operación |
| **D-57** | `guardarSuscripcion` **no escribe la columna `agente`** de `push_subs`, que existe | Datos |
| **D-58** | `/api/lilit` usa el **`cfg` global**: audita con la sesión y el gasto de la instalación, no del piso abierto | LILIT |

---

# ⚪ Cosméticos y código muerto

| ID | Hallazgo | Dueño |
| --- | --- | --- |
| **D-59** | **`faces.js` es código muerto en el cliente pero vivo en tres referencias del servidor** (`SHELL` del SW, `assetVersion()`, `renderIndex()`). Doble efecto real: **tocar solo `robot.js` o `voz.js` no mueve la versión**, así que el aviso de versión nueva nunca salta; y tocar `faces.js` invalida toda la interfaz sin motivo. **Hay que limpiar los tres sitios a la vez** | Interfaz |
| **D-60** | `lastEventId` (`app.js:9`) declarada y nunca usada | Interfaz |
| **D-61** | `robot.js` define `filter id="brillo"` **sin sufijo único** (los gradientes sí lo llevan): con varios avatares hay ids duplicados. Funciona por el orden de resolución del navegador, pero es frágil | Interfaz |
| **D-62** | El bloque `project` de `config.example.json` está **muerto en v6**: `grep cfg.project` en `src/` → 0 usos. Sustituido por la tabla `projects`. `vaultDir` del ejemplo también es inerte | Operación |
| **D-63** | `package.json`: `name` sigue siendo `codex-web-v4`, y `scripts.selftest` apunta a la suite inservible. **No existe script para `selftest-proyectos.js`** | Operación |
| **D-64** | `claude.resultado` tiene un `JSON.parse(stdout)` de reserva que **nunca puede funcionar** con `--output-format stream-json` (stdout es NDJSON multilínea) | Proveedores |
| **D-65** | `cfg.sessionDirCodex`, `cfg.modelCodex` y `cfg.proveedor` **no existen en `DEFAULTS`**: son `undefined` salvo que el config los traiga | Proveedores · Datos |
| **D-66** | `auth.js` **no scopea `HOME`** (usa `cfg.dataDir`), solo `CLAUDE_CONFIG_DIR`; `proveedores/claude.js` sí usa `HOME = agent.home`. Asimetría entre login y turno | Identidad |
| **D-67** | El nombre de marca sigue siendo `codex-web-v4` en `index.html`, el manifiesto, la cabecera de `sw.js`, los prefijos `v4-*` de `localStorage` y el nombre del binario `v4ctl`. **Ojo:** `renderIndex()` parchea `>codex-web-v4<` en caliente, así que **cambiar ese literal rompe la sustitución del nombre de la instalación** | varios |
| **D-68** | La base de datos se llama **`v4.db`** dentro del `dataDir` de v6 | Datos |
| **D-69** | `marcarIncidente` **filtra campos en silencio** mientras `updateAgent`/`updateProject` lanzan: es el patrón viejo, inconsistente (ver C-07) | Datos |
| **D-70** | `/api/push/clave` y `/api/health` **no comprueban el método**: responden a POST y DELETE igual | Servidor |

---

# Discrepancias entre documentos (no son bugs de código)

| Afirmación previa | Realidad verificada |
| --- | --- |
| `proyecto.md`: "repo git, rama **`main`**" | la rama es **`master`**, y **no hay remoto** |
| `proyecto.md`: config "**root:root**, solo legible con `sudo -n cat`" | es **`600 codex-web-v6:users`**, dir `750`. El servicio lo lee como su propio usuario |
| `docs/ACTUALIZAR.md`: "Pasa las **395** pruebas" | `README.md` dice **27** para la misma suite; `selftest.js` tiene ~550 `check()`; la de v6 tiene **29** |
| `docs/ACTUALIZAR.md`: todas las rutas y nombres de servicio | son de **v4** (`/opt/codex-web-v4`, `/var/lib/codex-web-v4/v4.db`) |
| `docs/AHORRO.md`: la guarda anti-bucle "está cubierta por el autodiagnóstico" | lo estaba en la suite de v4; **la de v6 no la cubre** (D-21) |
| Comentario en `server.js`: un agente "no puede pedir el historial de otro" | el código **no lo impone** (D-47) |
| Comentario en `server.js:/api/import`: "por defecto solo se informa" | **aplica de verdad** si `dryRun` falta (D-08) |

---

# Si tuviera que arreglar por orden de valor

Esto es una **sugerencia**, no un plan aprobado. El usuario decide.

1. **D-01** — versionar los helpers de root, el sudoers y el unit real. Hoy un borrado
   accidental es irrecuperable, y una instalación nueva nace sin barrera de root.
2. **D-08** — el `dryRun` de `/api/import`. Una línea, y evita un destrozo silencioso del
   equipo.
3. **D-07** — validar que las rutas de contrato caigan dentro de `project_paths`. Es el único
   hueco que permite anular la jaula entera desde la API.
4. **D-02** — la autoactualización: las tres causas. Mientras no esté, **desplegar es manual**
   y hay que decirlo.
5. **D-09** — `project_id` en `claims`. Cierra el último resto del bug del vault.
6. **D-21** — test de la guarda anti-bucle de compactación. Un síntoma silencioso merece un
   test.
7. **D-13 + D-14 + D-49** — tres bugs de funcionalidad visible, baratos: los externos
   invisibles, los botones de export/import roscados, y la etiqueta del piso que nunca se
   muestra.
8. **D-11 + D-12** — unificar `cfgDelProyecto`. Es la pieza más importante del aislamiento y
   está en tres copias, dos de ellas incompletas.
9. **D-03** (`requireAuth`) y **D-16** (el panel sin scoping) — **requieren decisión del
   usuario** antes de tocarse: la primera cambia su forma de acceder, la segunda exige decidir
   si LILIT y el panel son de la instalación o del piso.

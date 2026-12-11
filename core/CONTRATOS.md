# CONTRATOS.md — reglas que los diez especialistas respetan

> Leer después de [`README.md`](README.md) y antes de tocar cualquier archivo.
> Cada regla trae **el porqué**, porque una regla sin motivo se salta en la primera prisa.
> Todas salen de un fallo real ya sufrido en este sistema, no de buenas prácticas genéricas.

---

## C-01 · El piso se deriva de la base, nunca se declara

**Regla.** El `project_id` sale siempre de consultar la base a partir de una identidad de
confianza. Nunca de un `projectId` que venga del cliente HTTP en un endpoint interno, y
nunca de un parámetro que mande el modelo.

**Patrón canónico, en dos variantes:**

```js
// A) Endpoints internos (/api/internal/*) y herramientas MCP:
//    la identidad es el AGENT_ID, que viene del entorno del proceso hijo.
const quien = store.getAgent(url.searchParams.get('as'));   // o body.agentId|from|createdBy
if (!quien) return json(res, 400, { error: 'agente desconocido' });   // FALLA, no cae a un default
const proyecto = store.getProject(quien.project_id);
const cfgP = cfgDelProyecto(proyecto);

// B) API de usuario: el projectId sí viene del cliente, pero es OBLIGATORIO y se valida.
const proyecto = proyectoDePeticion(url.searchParams.get('projectId'));
if (!proyecto) return json(res, 400, { error: 'indica projectId: la cuenta es de un proyecto' });
```

**Por qué.** El `bridgeToken` es **uno solo para toda la instalación**: lo comparten todos
los agentes de todos los pisos. Si un endpoint interno aceptara un `projectId` declarado,
sería autoafirmación pura y cualquier filtro posterior sería teatro. En las herramientas
MCP la protección es más fuerte todavía: **ninguna de las 16 tiene `projectId` en su
`inputSchema`** (todas con `additionalProperties: false`), así que el modelo no tiene dónde
mentir.

**El fallo que lo originó.** `vault.*` recibía el `cfg` global, cuyo `dataDir` es de la
instalación entera: un solo directorio `<dataDir>/vault` para los cuatro pisos. Una nota
escrita desde un piso aparecía buscando desde cualquier otro. Verificado escribiendo una
nota "como si" fuera de un piso y encontrándola sin ningún contexto.

**Fallar cerrado, no abierto.** Si falta la identidad → `400`. Nunca un fallback a "el
primer proyecto" ni a `cfg` global.

---

## C-02 · Separación física, no filtro lógico

**Regla.** Cuando un recurso es por piso, dale **una ruta o una clave distinta** por piso.
No guardes todo junto y filtres al leer.

```js
// cfgDelProyecto() — src/server.js
vaultDir: path.join(cfg.dataDir, 'proyectos', proyecto.id, 'vault')
```

**Por qué.** Un bug en un filtro filtra datos. Un bug en una ruta no puede filtrar lo que
no está en el mismo directorio. Es la diferencia entre "se nos olvidó un `WHERE`" y "es
imposible".

**Dónde ya está aplicado:** sesión del proveedor (`<dataDir>/proyectos/<id>/session`),
vault (`.../vault`), `mcp.json` por agente (en `agent.home`, modo `0600`).

**Dónde NO está aplicado y es deuda viva:** la tabla `claims` (reservas de archivos) no
tiene `project_id` y su PK es la ruta, global. Ver `DEUDA.md` D-05.

---

## C-03 · La fila y el archivo legible se escriben juntos

**Regla.** Un contrato vive en dos sitios: la fila de `contracts` (fuente de verdad de la
jaula) y un `.md` en `<ruta_principal>/contracts/` (lo que lee el equipo y lo que versiona
git). **Nunca escribas uno sin el otro.**

```js
store.setContract(agentId, { projectId, rutasEscritura, alcance, fichero, actualizadoPor });
escribirContratoLegible(agent, contrato);   // obligatorio, en la misma operación
```

Los tres sitios que lo hacen hoy: `server.js` al crear el arquitecto, el endpoint interno
`/api/internal/contrato` y el endpoint de usuario `/api/agents/:id/contract`.

**Por qué.** Si se desincronizan, el equipo lee un contrato y el sistema aplica otro. El
especialista pide permiso para algo que ya tiene o cree tener algo que no.

---

## C-04 · El contrato se relee en cada turno, nunca se cachea

**Regla.** `orchestrator.execute()` relee de la base, por turno: `project`, `projectPaths`,
`contract`, `arquitecto`, `es_arquitecto`. Son mutaciones en memoria del objeto `agent`, no
se persisten.

**Por qué.** Si el arquitecto amplió un contrato hace un minuto, este turno ya lo ve. Y si
lo **recortó**, también. Cachear el contrato convierte un recorte de permisos en algo que
tarda en aplicar, que es exactamente lo contrario de lo que se quiere de un permiso.

---

## C-05 · Nunca afirmar una protección que no se aplicó

**Regla.** Si una capa de seguridad no se pudo activar, se dice. No se finge.

Ejemplos vivos de esta regla, todos deliberados:

| Situación | Qué hace el código |
| --- | --- |
| `jaula.disponible() === false` | escribe `==== AVISO: jaula no disponible en este host, turno sin aislar por contrato ====` en el log y corre sin jaula |
| `cfg.rutasProtegidas` vacío | `guardia.fotografiar()` devuelve `null`, no una foto vacía |
| Codex no publica coste en dólares | `cost: null`, **no** un `0` que se leería como gratis |
| Codex no publica tamaño de ventana | `ventana: null`, no un valor adivinado por el nombre del modelo |
| Archivo mayor que `MAX_COPIA` en el guardia | `reversible: false`, y se dice |

**Tensión conocida.** El prompt de sistema le dice al especialista que su contrato "lo
rechaza el propio sistema, no una instrucción que puedas ignorar". Eso **solo es verdad si
`jaula.disponible()`**. Hoy, si la jaula no está, el aviso queda únicamente en el log del
turno: ni en la UI ni en la tabla de eventos. Si vas a cambiar ese comportamiento, el cambio
correcto es **negarse a lanzar el turno**, nunca callar.

---

## C-06 · Las migraciones son solo aditivas, y el `SCHEMA` no es la verdad

**Regla.** Para añadir una columna, añádela al array `COLUMNAS_NUEVAS` de `src/db.js`:

```js
const COLUMNAS_NUEVAS = [ ['agents', 'notas', 'TEXT'], /* [tabla, columna, tipo] */ ];
```

`migrar(db)` hace `PRAGMA table_info(<tabla>)` y, si falta, `ALTER TABLE … ADD COLUMN`. Es
idempotente y corre en cada arranque.

**Lo que esto implica:**

- El bloque `SCHEMA` **no describe el esquema real**. Hay **21 columnas** que existen solo en
  `COLUMNAS_NUEVAS`. Añadir una columna solo a `SCHEMA` no la crea en una base existente.
- No se puede renombrar, borrar, cambiar tipo, ni añadir `NOT NULL` sin `DEFAULT` (falla si
  la tabla tiene filas).
- La tabla destino debe existir ya en `SCHEMA`. Poner `['tabla_nueva','col','TEXT']` sin
  crear la tabla hace que el `ALTER TABLE` reviente **en el arranque** y tumbe el servicio.
- No hay tabla de versiones ni directorio `migrations/`. No lo inventes sin hablarlo.

**Por qué aditivas.** Es lo que hace reversible la autoactualización: el código viejo puede
releer una base migrada sin enterarse de las columnas nuevas. Una migración destructiva
rompe la marcha atrás.

---

## C-07 · Las columnas que se escriben son lista blanca explícita

**Regla.** Nunca pasar el body del cliente a `store.updateAgent` / `updateProject`. Hay dos
capas de lista blanca y las dos **lanzan** ante un campo desconocido:

- `db.js`: `updateAgent` permite `name, area, instructions, model, effort, status,
  session_id, archived, avatar_seed, avatar_color, notas, proveedor, recepcion`;
  `updateProject` permite `proveedor, max_turnos, tope_gasto, archived`.
- `server.js`: cada handler traduce explícitamente del nombre de la API al de la columna.

**Por qué lanzan en vez de filtrar en silencio.** Antes filtraban callando, y un guardado
decía "ok" sin escribir nada. Añadir una columna editable sin meterla en la lista produce
una excepción visible, no un no-op invisible. (Nota de inconsistencia: `marcarIncidente`
sí filtra en silencio — es el patrón viejo, no lo copies.)

**Inmutables a propósito:** `projects.name`, `projects.session_dir`,
`projects.ruta_principal`. Cambiar la ruta principal movería dónde viven los contratos.

---

## C-08 · Encolar, nunca ejecutar desde el handler HTTP

**Regla.** Un handler HTTP jamás lanza un CLI. Encola:

```js
store.enqueueTurn({ agentId, prompt, origin: 'user', chainId: uid('chain'), hop: 0 });
return json(res, 202, { ok: true });
```

**Por qué.** El orquestador es el único que respeta `maxConcurrentTurns`, el tope por piso
(`projects.max_turnos`), el tope de gasto diario, la espera por cuota, la compactación
automática y las trazas. Ejecutar por fuera salta las seis cosas a la vez.

---

## C-09 · Los tres topes anti-bucle se propagan siempre

**Regla.** Toda herramienta o endpoint que **despierte a otro agente** debe propagar
`chainId` y `hop`.

| Tope | Dónde se aplica | Valor |
| --- | --- | --- |
| Saltos en una cadena | `queueMail` en `server.js` → `blockMail` | `cfg.maxHops = 6` |
| Crear especialista solo en el salto 0 | `/api/internal/agents` | `hop > 0` → `blocked` |
| Difusión solo en el salto 0 | `/api/internal/broadcast` | `hop !== 0` → `blocked` |
| Deduplicación de mensaje idéntico | `store.recentMailFrom` | `cfg.dedupeWindowMs = 60000` |

**Por qué.** Sin esto, dos especialistas educados se mandan cortesías hasta agotar la
cuota. Cada mensaje consume un turno real y cuesta dinero real.

**Patrón de bloqueo.** Un bloqueo es `{ status: 'blocked', reason }` con **HTTP 200**, no un
código de error. El cliente MCP solo lanza si `!res.ok`, así que hay que comprobarlo
explícitamente: `if (out.status === 'blocked') return 'NO ENTREGADO: ' + out.reason;`.

---

## C-10 · Nada de privilegios directos: siempre un script de root con su propia lista negra

**Regla.** El código Node nunca llama a `systemctl`, `setfacl`, `chown` ni nada con
privilegios. Llama a `src/permisos.js`, que llama por `sudo -n` a uno de los **dos** scripts
de `/usr/local/sbin/`, y **cada script vuelve a validar como root**.

```
agente → herramienta MCP → endpoint interno (lista blanca del piso, en Node)
       → permisos.js → sudo -n → script root (lista negra hardcodeada) → acción
```

**Por qué las dos capas.** Quien invoca `sudo -n` es el mismo usuario que ejecuta los
turnos. Cualquier filtro escrito en JavaScript es eludible llamando a `sudo` directamente.
La lista negra tiene que vivir donde `codex-web-v6` no pueda escribirla — de ahí el
`750 root:root` de los scripts, y de ahí que los dos scripts **estén dentro de su propia
lista negra** (si no, se podría conceder ACL de escritura sobre el guardián y reescribirlo).

**Nunca** leer la lista negra de un archivo, variable de entorno, base de datos o config que
`codex-web-v6` pueda escribir.

---

## C-11 · Lista negra, no lista blanca, en las capas de sistema

**Regla.** En la unidad systemd y en los scripts de root se usa lista **negra**.

**Por qué.** Los pisos se dan de alta en caliente, con rutas que no se conocen al arrancar.
Una lista blanca fija (`ProtectSystem=strict`, `ReadWritePaths=`) obligaría a **reiniciar el
servicio y matar los turnos en marcha** cada vez que el usuario añade una ruta. Y hay un
motivo más grave: `ProtectSystem` bloquea a nivel de **montaje**, capa que el kernel
comprueba **antes** que los permisos Unix, así que una ACL concedida por el helper de root
no la podría revertir — daría `Read-only file system` aunque `getfacl` dijera `rwx`.
Probado y verificado con `nsenter` contra el servicio real.

La restricción fina **sí** es lista blanca, pero vive una capa más arriba: en `jaula.js`, en
un namespace de montaje nuevo por turno.

---

## C-12 · El texto que entra al DOM se escapa antes de transformarlo

**Regla.** En `public/app.js`, `enriquecer()` llama a `escapeHtml()` **primero** y aplica las
transformaciones (menciones, negritas, enlaces, rutas) después.

**Por qué.** Ese texto lo escribió un modelo de lenguaje que acaba de leer archivos
arbitrarios del servidor.

**Excepciones conscientes que NO deben imitarse sin pensarlo:** `f.url` de los adjuntos y
`color` se interpolan crudos en `filaMensaje`. Lo correcto, y lo que hace el resto del
archivo, es `textContent` para cualquier cosa que venga de fuera.

---

## C-13 · La telemetría no puede tumbar trabajo ya hecho

**Regla.** `store.event()` **nunca lanza**: `try/catch` con `console.error`. Lo mismo
`cliVivo.anotar()`, `prov.recolectar()`, `onEvento()` y el hook `alAvisar`.

**Por qué.** Un fallo al escribir en `events`, o un error de red al mandar una notificación,
no debe convertir un turno terminado con éxito en un turno fallido. Si alguien "arregla"
`event()` para que propague, cualquier problema de disco empieza a matar turnos buenos.

---

## C-14 · Sondeo con cursor, no estado global compartido

**Regla.** No hay SSE ni WebSocket en este sistema, a propósito. Todo es sondeo HTTP con
cursores incrementales (`?desde=N`, `?since=N`) y candados anti-solape en el cliente
(`refrescando`, `pintandoMensajes`, `actividadEnVuelo`, `tiraEnVuelo`).

Dos obligaciones al tocar el frontend:

1. **Revalidar `selected` al volver de un `await`:** `if (selected !== deQuien) return;`.
   Sin esto se pintan mensajes de un especialista en la conversación de otro.
2. **Cursores separados** para consumidores distintos del mismo endpoint. La tira del chat y
   la pestaña "Salida" leen ambas `/api/agents/:id/cli` a ritmos distintos; si comparten
   cursor, quien pregunta primero se lleva las líneas y el otro queda en blanco.

---

## C-15 · Un solo proceso, estado en memoria

**Regla.** El orquestador asume **una sola instancia del servicio** por base de datos.
`active`, `procesos`, `reintentados`, `compactados`, `avisadosCtx` y `cancelados` son `Map`s
y `Set`s en memoria.

**Por qué importa.** La invariante "un agente ejecuta un turno a la vez" se comprueba con
`[...this.active.values()].includes(agentId)`, **no** contra la base. Dos instancias contra
la misma SQLite duplicarían turnos y corromperían conversaciones (dos `--resume` con el
mismo `session_id`). Si algún día hace falta escalar, el cambio no es "levantar otro
proceso": es mover esa invariante a la base.

Relacionado: `execute()` se lanza *fire-and-forget* desde `dispatch()`. Funciona porque
`markTurnRunning` y `active.set` ocurren **antes del primer `await`**. Insertar cualquier
`await` antes de esas dos líneas abre una ventana de doble lanzamiento.

---

## C-16 · Cero dependencias npm

**Regla.** No hay `dependencies`, ni `package-lock.json`, ni `node_modules/`. Todo va sobre
módulos nativos (`node:sqlite`, `node:crypto`, `node:http`, `fetch` global).

**Por qué.** En este servidor **npm no tiene salida a la red**. Por eso hay un codificador
PNG escrito a mano (`src/iconos.js`), un intérprete de rutas SVG (`src/trazo.js`), Web Push
completo con RFC 8291 + RFC 8292 (`src/push.js`) y un servidor MCP JSON-RPC artesanal
(`src/bridge/mcp-server.js`). No son reinvenciones por gusto.

`node:sqlite` es lo que fija `engines.node >= 22.5.0`.

---

## C-17 · Todo lo que entra en el prompt se paga en cada paso del turno

**Regla.** Antes de añadir texto a `buildSystemPrompt`, calcula el coste.

**El dato medido en este servidor:** 41 turnos reales de un especialista en 2 días, $164.48
en total, mediana $2.77 por turno, el más caro $15.25. **Correlación entre coste y contexto
releído: r = 0,71.** El turno de $15.25 hizo solo 12 pasos pero releyó 7,3 M de tokens.

Dos corolarios que ya están decididos:

- **Bajar el modelo no arregla esto**: sigue releyendo los millones de tokens. Hay que quitar
  los millones.
- En Claude el prompt de sistema va en `--append-system-prompt` y se **cachea**. En Codex no
  existe equivalente: va dentro del mensaje de usuario, **sin caché**, en cada turno. Lo que
  añadas se paga doble allí.

---

## C-18 · Verificar contra el servicio real

**Regla.** Una afirmación sobre comportamiento del sistema necesita una verificación
independiente de lo que diga el agente o el código.

Ejemplos del método ya usado aquí, que conviene repetir:

| Qué se quería probar | Cómo se probó de verdad |
| --- | --- |
| Que un servicio se reinició | `ActiveEnterTimestamp` de systemd, no el "ya está" del agente |
| Que la jaula bloquea escritura | `nsenter --mount --pid` + `setpriv --reuid=<uid real>`. **Sin `setpriv` el test corre como root y no prueba nada** — error ya cometido una vez |
| Que un archivo lo escribió el uid correcto | leyendo el dueño desde fuera del proceso, cuando ya terminó |
| Que el aislamiento de vault funciona | escribiendo desde el piso A y comprobando que es invisible desde el B |
| Que `sudo` fallaba por el unit | `journalctl -t sudo` mostraba **cero** intentos: el fallo era antes de llegar a sudo |

---

## C-19 · «Qué hace ahora»: frase sin secretos, campos opcionales

**Regla.** Cada acción de la consola en vivo lleva una frase en español (`actividad`,
«Editando index.html», «Instalando dependencias y compilando») que escribe
`src/actividad.js` —puro, sin red ni disco— y que se pinta bajo el avatar de cada
especialista. Tres obligaciones:

1. **La frase nunca lleva secretos.** Solo verbo + objeto (nombre de archivo, host, patrón
   corto, servicio); nunca los argumentos de una orden desconocida (de ella sale solo el
   nombre del programa). Todo objeto pasa por `pareceSecreto()` y la frase final otra vez.
   Si se añade una regla que muestre un argumento nuevo, debe pasar por `objeto()`/`ruta()`.
2. **El respaldo con modelo (`src/actividad-ia.js`) está apagado por defecto**
   (`actividadIA: false`). Encendido, solo pregunta por órdenes largas que las reglas no
   saben leer, nunca bloquea (la frase por reglas va primero), cachea por hash, respeta
   `actividadIAPorMinuto` y manda la orden tras `limpiarSecretos()`.
3. **Campos nuevos, siempre opcionales**, para no romper clientes viejos:

| Dónde | Campo | Forma |
| --- | --- | --- |
| `GET /api/state` y `GET /api/orquestador` → `agents[]` | `ahora` | `null` si no trabaja; si no `{frase, orden, t, turno, enCurso, recientes:[{seq,t,frase,orden}]}` (≤10, la más nueva al final) |
| `GET /api/agents/:id/cli` | `ahora` | igual; `frase:''` si no hay turno en marcha |
| `GET /api/agents/:id/cli` → `lineas[]` (clase `herramienta`, también con `solo=ordenes`) | `actividad` (y `actividadIA:true` si la reescribió el modelo) | texto |
| `GET /api/workflow/state` | `ahora` | `{ <agentId>: {frase, t} }` solo de quien trabaja |

`cliVivo.anotar()` entiende también los eventos de Codex (`item.started`/`item.completed`
con `command_execution`/`commandExecution`, `file_change`, `mcp_tool_call`, `web_search`,
`agent_message`, `reasoning`, `todo_list`; `turn.completed`/`turn.failed`): ya no se pintan
en crudo. La orden de cada línea se sigue guardando **tal cual** (`orden`); la frase la lee
con un tokenizador que respeta comillas y heredocs, pero nunca la reescribe.

---

## C-20 · Una credencial solo sale del servidor cifrada con la frase del usuario

**Regla.** El backup de una sesión del baúl (`POST /api/cuentas/:id/exportar`) se devuelve
**siempre** cifrado con AES-256-GCM y clave scrypt derivada de una frase de paso de al menos
12 caracteres (`src/cuentas-backup.js`). No hay modo "en claro". La frase va en el **cuerpo**
del POST, nunca en la URL (las URL acaban en logs de proxys e historial), y no se guarda ni
se registra. Los eventos `cuenta.exportada` / `cuenta.importada` llevan solo id, etiqueta y
proveedor.

Formato del archivo (`sesion-<proveedor>-<etiqueta>-<AAAA-MM-DD>.json`):

```js
{ formato: 'codex-web-baul-sesion', version: 1, exportada: '<ISO>', proveedor: 'codex'|'claude',
  etiqueta, cuenta_email, plan,
  cifrado: { alg: 'aes-256-gcm', kdf: 'scrypt', N, r, p, salt, iv, tag },   // base64
  datos: '<base64>' }  // cifra de {archivos: {'auth.json' | '.credentials.json': contenido}}
```

Los campos en claro (formato, version, exportada, proveedor, etiqueta, email, plan) van
como **AAD**: cambiarlos en el archivo rompe el tag igual que una frase mala.

**Importar** (`POST /api/cuentas/importar`, cuerpo `{archivo, frase}`, tope 256 KB + margen,
413 si se pasa) crea **siempre una cuenta nueva** con su propia `session_dir`; si ya hay una
con esa etiqueta y proveedor, la nueva se llama `"<etiqueta> (importada)"`. Nunca pisa una
existente. Solo acepta el archivo de credencial de su proveedor (nada de rutas) y lo escribe
con `tmp + chmod 0600 + rename`. Comprueba con `datosDeCuenta`: conecta → `libre`; no
conecta → se queda en `conectando` y la respuesta trae `aviso` para reconectarla.

**Por qué.** El archivo lleva tokens OAuth con refresh: quien lo tenga usa la cuenta.
Exportar una cuenta asignada exporta la credencial **del proyecto** (mismo criterio que
`liberar`), porque allí es donde se renovó el token. Y la misma sesión en dos servidores a la
vez se autodestruye: al renovar uno, la rotación invalida al otro — la UI lo advierte.

---

## Checklist de cierre (vale para cualquier cambio)

```
[ ] ¿Toca datos de un agente?  → scoped por piso desde el día uno (C-01, C-02)
[ ] ¿Endpoint nuevo?           → ¿está del lado correcto de la guarda de auth? (ver servidor.md §3)
[ ] ¿Herramienta MCP nueva?    → inputSchema sin identidad + case en el switch (puente-mcp.md)
[ ] ¿Columna nueva?            → en COLUMNAS_NUEVAS, y en la lista blanca si es editable (C-06, C-07)
[ ] ¿Toca systemd o sudoers?   → leer aislamiento.md completo ANTES (C-11)
[ ] ¿Toca el prompt?           → ¿cuánto cuesta por turno? ¿afecta a Codex sin caché? (C-17)
[ ] ¿Regla nueva de actividad? → objeto por objeto()/ruta(), caso en test/actividad.test.js (C-19)
[ ] node --check sobre lo tocado
[ ] node test/selftest-proyectos.js → 29/29
[ ] systemctl is-active codex-web codex-web-v4 codex-web-v6 → los tres active
[ ] ¿Afirmas que algo funciona? → ¿cómo lo verificaste, independientemente? (C-18)
```

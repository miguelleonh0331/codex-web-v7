# 7 · Puente MCP

> **Área:** las 16 herramientas que los agentes usan para hablar entre ellos y con el
> sistema, más el vault del equipo.
> **Una línea:** es la superficie que ve el modelo; aquí se decide qué puede y qué no puede
> hacer un especialista.

---

## Archivos que posee

| Archivo | Líneas | Qué es |
| --- | --- | --- |
| `src/bridge/mcp-server.js` | 423 | Servidor MCP stdio artesanal, las 16 herramientas |
| `src/vault.js` | 161 | Notas Markdown enlazadas estilo Obsidian, por piso |

**Nota de corrección:** `src/trazo.js` **no** es un módulo de trazas ni de logging, pese al
nombre. Es un intérprete de rutas SVG y pertenece a **Interfaz**. El logging real está en
`cli-vivo.js` (Operación), `store.event()` (Datos) y `<logsDir>/<agentId>.log`
(Orquestador).

---

## Modelo mental

- **Servidor MCP stdio sin SDK:** JSON-RPC 2.0 delimitado por `\n`, leído de `process.stdin`
  con buffer propio. `protocolVersion: 2024-11-05`. Métodos: `initialize`,
  `notifications/initialized`, `notifications/cancelled` (ignoradas), `ping`, `tools/list`,
  `tools/call`.
- **Un proceso por turno y por agente.** No hay un MCP compartido.
- **Los errores de herramienta no son errores JSON-RPC:** se devuelven como
  `result.content[0].text = "Error: …"` con `isError: true`, para que el modelo los lea como
  texto.
- **Toda herramienta devuelve un `String`.** `handle()` hace `String(text)`. No se devuelven
  objetos ni contenido estructurado: el valor de retorno es **prosa para el modelo**.

### La cadena de confianza

```
orquestador → env del proceso hijo → V4_AGENT_ID → ?as= / from / agentId / createdBy
           → store.getAgent(id).project_id  (EN LA BASE)  → el piso
```

Cuatro variables, leídas **una sola vez al arrancar** y **no sobrescribibles por el modelo**:

| Variable | Para qué |
| --- | --- |
| `V4_API` | base del servidor, por defecto `http://127.0.0.1:3212` |
| `V4_BRIDGE_TOKEN` | cabecera `x-v4-bridge-token` en toda petición |
| `V4_AGENT_ID` | **la identidad** |
| `V4_CHAIN_ID` / `V4_HOP` | cadena y salto, para los topes anti-bucle |

**Ninguna de las 16 herramientas expone un parámetro `projectId` en su `inputSchema`**, y
todas llevan `additionalProperties: false`. El modelo **no tiene dónde mentir**. Ese es el
invariante central de esta área.

---

## Las 16 herramientas

| Herramienta | Parámetros | Endpoint | Deriva el piso |
| --- | --- | --- | --- |
| `whoami` | — | `GET /internal/agents/{AGENT_ID}` | N/A (su propia ficha) |
| `list_agents` | — | `GET /internal/agents?as=` | **✅ correcta** |
| `send_message` | `to`\*, `text`\* | `POST /internal/mailbox` | **✅** del emisor; `to` se resuelve con `resolveAgent(projectId, to)` |
| `ask_team` | `text`\* | `POST /internal/broadcast` | **✅** del emisor, solo `hop===0` |
| `create_specialist` | `name`\*, `area`\*, `instructions`\* | `POST /internal/agents` | **✅** de `createdBy`; veta `hop>0` y exige `es_arquitecto` |
| `read_inbox` | `limit` (1-100, def. 20) | `GET /internal/agents/{AGENT_ID}/inbox` | implícita (id en la ruta, del env) |
| `recordar` | `texto`\*, `limite` (1-20, def. 8) | `GET /internal/agents/{AGENT_ID}/historial` | implícita |
| `vault_escribir` | `titulo`\*, `texto`\*, `carpeta` | `POST /internal/vault/escribir` | **✅** vía `cfgDelProyecto` |
| `vault_leer` | `titulo`\*, `carpeta` | `GET /internal/vault/leer?as=` | **✅** |
| `vault_buscar` | `texto` (opcional) | `GET /internal/vault/{listar,buscar}?as=` | **✅** |
| `claim_files` | `paths`\*, `note` | `POST /internal/claims` | **❌ NO scopeada** |
| `release_files` | `paths`\* | `POST /internal/claims/release` | **❌ NO scopeada** |
| `list_claims` | — | `GET /internal/claims` | **❌ NO manda identidad alguna** |
| `reiniciar_servicio` | `servicio`\* | `POST /internal/reiniciar-servicio` | **✅** + `proyectoPuedeReiniciar` + lista negra del helper root |
| `actualizar_contrato` | `especialista`\*, `rutasEscritura`\*, `alcance` | `POST /internal/contrato` | **✅ la más estricta**: exige arquitecto, resuelve con `resolveAgent`, veta tocar al arquitecto |

(\* = requerido)

**Veredicto: 13 de 16 correctas.** Las tres excepciones no son porque el modelo mande un
`projectId`, sino porque **la tabla `claims` no tiene dimensión de piso** (D-05). `list_claims`
es la única herramienta de todo el inventario que llama a `/api/internal/*` **sin pasar
identidad**.

---

## El vault: `src/vault.js`

Markdown enlazado estilo Obsidian sobre archivos planos. Sin dependencias, sin estado en
memoria: cada llamada relee el disco.

### Estructura y formato

```
<vaultDir>/<carpeta>/<Titulo>.md
```

```
---
titulo: Troncales de salida
autor: Telefonia
actualizada: 2026-10-31T12:00:00.000Z
---
<cuerpo markdown con enlaces [[asi]]>
```

Carpeta por defecto `'comun'`. Permisos `0640`. `MAX_NOTA = 200 KB`, excede → `throw`.
`escribir()` quita un front-matter existente del texto entrante para no duplicar cabecera si
el modelo reenvía una nota ya leída.

### API

```js
raiz(cfg)                  // cfg.vaultDir || <dataDir>/vault   — con efecto: mkdir
listar(cfg)                // {titulo, carpeta, bytes, editada}[] ordenado por editada desc
leer(cfg, titulo, carpeta) // sin carpeta, BUSCA el título en todo el vault (case-insensitive)
escribir(cfg, {…})
buscar(cfg, consulta, limite = 10)   // indexOf literal, trozo de 260 chars con 80 de contexto
retroenlaces(cfg, titulo)  // quién enlaza a esta nota — LEE TODAS las notas en cada llamada
enlacesDe(texto)           // [[Nota|alias]] y [[Nota#ancla]] → 'Nota'
archivoDe(titulo)          // saneado; CONSERVA los espacios a propósito
```

Dos decisiones que no son obvias:

- **`archivoDe` conserva los espacios.** Los enlaces de Obsidian usan el título literal:
  `[[Troncales de salida]]` tiene que encontrar su archivo. (Efecto lateral: el guion está en
  la clase de caracteres eliminados, así que `vault-notas` → `vault notas`.)
- **`leer` sin carpeta busca en todo el vault.** Quien escribe un enlace no tiene por qué
  saber dónde vive la nota.

**Defensa path-traversal:** `rutaDe()` comprueba
`path.resolve(f).startsWith(path.resolve(base) + path.sep)` o lanza `'ruta fuera del vault'`.

### El aislamiento del vault

**`vault.js` por sí mismo no aísla nada, y eso es deliberado.** Todas sus funciones reciben
`cfg` y no conocen pisos. El aislamiento lo impone el llamador único:

```js
vaultDir: path.join(cfg.dataDir, 'proyectos', proyecto.id, 'vault')
```

con `proyecto = store.getProject(quien.project_id)` y
`quien = store.getAgent(as | body.agentId)`.

En `/api/internal/vault/listar|leer|buscar`, si falta `as` o el agente no existe →
**400, no fallback**. Fallar cerrado, no abierto. Hay **4 checks de regresión** en
`test/selftest-proyectos.js`: escribe desde A, comprueba invisible desde B, comprueba visible
desde A, y comprueba que `listar` sin `as` falla.

---

## El patrón que hay que copiar (el bug del vault)

**El bug.** `vault.*` recibía el `cfg` global, cuyo `dataDir` es de la instalación entera: un
solo directorio `<dataDir>/vault` para los cuatro pisos. Una nota de un piso aparecía
buscando desde cualquier otro. Peor: los endpoints no exigían identidad, así que bastaba
llamar sin contexto. Verificado escribiendo una nota "como si" fuera de un piso y
encontrándola sin ningún contexto.

**El arreglo tiene tres capas, y las tres son obligatorias:**

1. **Identidad por entorno, nunca por argumento.** El `AGENT_ID` entra por `V4_AGENT_ID`;
   ninguna herramienta tiene identidad en su `inputSchema`. El modelo no puede mentir porque
   no hay campo donde mentir.
2. **Piso resuelto en la base.** `store.getAgent(as).project_id`. Nunca un `project_id` que
   venga del cliente. El comentario de `server.js:581` lo dice: *"si el bridge pudiera decir
   'soy del proyecto que quiera', cualquier filtro de aquí en adelante sería teatro"*.
3. **Separación física, no filtro lógico.** `vaultDir` distinto por piso. No se filtra una
   colección compartida: **no hay colección compartida**. Un bug en el filtro no puede
   filtrar lo que no está en el mismo directorio.

---

## Contrato — PUEDO

- Añadir herramientas MCP, respetando el checklist de abajo.
- Cambiar el texto que devuelve una herramienta (es prosa para el modelo, y el estilo
  importa: ver abajo).
- Ampliar el vault: carpetas, metadatos, índice.
- Añadir un `case` al `switch` de `callTool()`.

## Contrato — NO PUEDO

- **Poner `projectId`, `agentId` ni ninguna identidad en un `inputSchema`.** La identidad
  viene del entorno.
- **Quitar `additionalProperties: false`** de un esquema.
- **Hacer que una herramienta caiga a un default cuando falta la identidad.** `400` /
  `blocked`, cerrado.
- **Olvidar propagar `chainId` y `hop`** en una herramienta que despierte a otro agente
  (C-09). Reabre el riesgo de cascada infinita.
- **Devolver un objeto en vez de un `String`.**
- **Tratar `{status:'blocked'}` como éxito.** Llega con HTTP 200: hay que comprobarlo
  explícitamente.
- **Dar al vault el `cfg` global.**
- **Quitar la comprobación path-traversal de `rutaDe`.**
- **Quitar el `MAX_NOTA`.**
- **Dar a un agente una herramienta que escriba fuera de su contrato.** La escritura de
  archivos **no** pasa por aquí: pasa por la jaula. Si alguna vez una herramienta MCP escribe
  archivos directamente (el servidor no está enjaulado), estaría saltándose todo el modelo de
  contratos. No lo hagas sin rediseñar el modelo.

---

## Checklist para una herramienta MCP nueva

```
[ ] inputSchema SIN projectId/agentId/identidad, con additionalProperties: false
[ ] la llamada pasa AGENT_ID: ?as= en GET, {agentId|from|createdBy} en el body de POST
[ ] ¿despierta a otro agente? → propaga chainId y hop
[ ] AÑADIDA AL ARRAY `TOOLS`  ─┐  son DOS sitios y nada fuerza el acoplamiento:
[ ] AÑADIDO EL `case` AL SWITCH ┘  olvidar el segundo da "Herramienta desconocida: …"
[ ] el handler del servidor hace store.getAgent(...) y FALLA (400/blocked) si no existe
[ ] el recurso se deriva de quien.project_id, idealmente a una ruta o tabla separada
[ ] el texto de retorno dice QUÉ HACER A CONTINUACIÓN (ver abajo)
[ ] test de cruce en test/selftest-proyectos.js:
      escribir desde A → comprobar invisible desde B → comprobar que sin identidad falla
```

### El estilo del texto de retorno importa

El estilo establecido **incluye la instrucción de qué hacer a continuación**: *"No
reintentes"*, *"No vuelvas a preguntar"*, *"Coordina con su responsable usando
send_message"*. **Es lo único que frena los bucles de reintento del modelo.** Una herramienta
que devuelva solo `"error"` provoca que el modelo lo intente otras cinco veces, y cada
intento cuesta tokens reales.

---

## Interfaces que expongo

A los CLI de IA: las 16 herramientas, vía stdio JSON-RPC.
A `server.js`: la API de `vault.js` (`listar`, `leer`, `escribir`, `buscar`, `retroenlaces`,
`raiz`, `archivoDe`, `enlacesDe`).

## Interfaces que consumo

`/api/internal/*` de **Servidor** (con `x-v4-bridge-token`). `node:fs`, `node:path`.
Nada más: el puente no importa ningún módulo de `src/`, habla por HTTP a propósito — así
corre como proceso hijo independiente.

---

## Invariantes

1. **La identidad viene del entorno, no de los argumentos.**
2. **El piso se resuelve en la base.**
3. **Separación física por piso, no filtro.**
4. **Fallar cerrado ante falta de identidad.**
5. **`chainId` y `hop` se propagan siempre.**
6. **Toda herramienta devuelve un String, y ese String incluye qué hacer después.**
7. **`{status:'blocked'}` llega con HTTP 200 y hay que comprobarlo.**
8. **Añadir una herramienta son DOS sitios**: `TOOLS` y el `switch`.
9. **`<agent.home>/mcp.json` se escribe con `mode 0600`** (lo hace Proveedores): contiene el
   `bridgeToken`.
10. **El `V4_BRIDGE_TOKEN` es la frontera de `/api/internal/*`.** No hay segunda
    autenticación ahí: el aislamiento es **entre agentes cooperativos**, no contra un proceso
    local hostil.

---

## Deuda conocida en mi área

- **D-05** **`claims` sin `project_id`** — el mismo bug que se arregló en el vault,
  **sobrevive aquí**. La tabla es `(path PK, agent_id, note, created_at)` y `listClaims()` no
  filtra. Consecuencias concretas:
  - `list_claims` **filtra entre pisos**: un agente de A ve las rutas absolutas reservadas y
    los nombres de los especialistas de B.
  - `claim_files` filtra por el **mensaje de rechazo**: `path` es PK global, así que si dos
    pisos comparten una ruta (plausible en `/etc`, `/srv/www`, rutas de despliegue), el
    rechazo revela el `agent_name` del otro piso.
  - `release_files` es la única de las tres que no filtra, porque compara
    `existing.agent_id === agentId`.
  - **No tiene test** en `selftest-proyectos.js`.
  - Arreglo coherente con el patrón: añadir `project_id` a `claims`, derivarlo de
    `store.getAgent(agentId).project_id`, cambiar la PK a `(project_id, path)` y pasar `as=`
    en `list_claims`.
- **D-17** `list_agents` desestructura `{agents, externos}` pero el servidor devuelve solo
  `{agents}`. `externos` es siempre `undefined`, el guard `(externos || [])` evita el crash, y
  el bloque "Agentes FUERA de este servidor" del puente es **código muerto**. Resultado
  práctico: **un agente nunca sabe que puede escribir a un externo**, aunque `send_message` sí
  entrega a externos (`status: 'encolado_fuera'`). La funcionalidad documentada en
  `docs/AGENTE-EXTERNO.md` es invisible para los agentes.
- **D-49** `/api/internal/agents/:id`, `/:id/inbox` y `/:id/historial` toman el id **de la URL
  tal cual**, sin verificar que sea el agente del llamante ni de su piso. El comentario del
  servidor afirma "no puede pedir el historial de otro", pero **el código no lo impone**: lo
  impone únicamente que el puente codifique `AGENT_ID` en la URL. No es explotable por el
  modelo hoy (solo controla argumentos de tool), pero la afirmación del comentario no se
  cumple.
- **D-50** Rendimiento del vault: `retroenlaces` y `buscar` **releen todas las notas del piso
  en cada invocación**, y `vault_leer` llama a `retroenlaces` siempre. El coste es O(notas)
  por lectura. Aceptable con decenas de notas, no con miles.

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Herramienta nueva? → el checklist completo de arriba (los 9 puntos)
[ ] ¿Toqué TOOLS?       → ¿añadí también el case al switch?
[ ] ¿Toqué el vault?    → ¿sigue recibiendo cfgDelProyecto y no el global?
[ ] ¿Toqué rutaDe?      → ¿sigue la comprobación de path-traversal?
[ ] node --check src/bridge/mcp-server.js src/vault.js
[ ] node test/selftest-proyectos.js → 29/29 (4 de esos checks son del vault)
[ ] Prueba REAL con un agente: pedirle que use la herramienta nueva y mirar la respuesta
[ ] Prueba REAL de cruce: desde un agente del piso A, intentar alcanzar algo del piso B
```

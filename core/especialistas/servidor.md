# 2 · Servidor

> **Área:** la API REST completa, el router, el servido de estáticos, las cuatro
> credenciales y `cfgDelProyecto`.
> **Una línea:** es la puerta; nada entra al sistema sin pasar por aquí.

---

## Archivos que posee

| Archivo | Líneas | Qué es |
| --- | --- | --- |
| `src/server.js` | 2079 | Todo: arranque, router, auth, estáticos, ~83 endpoints |

---

## Modelo mental

- **No hay framework.** `node:http` puro. Un único `handler(req, res)`: si el path empieza
  por `/api/` va a `api()`, si no a `serveStatic()`.
- **No hay middlewares.** El router es una cascada lineal de `if (p === '…' && m === '…')`
  dentro de `api()` (líneas ~525 a ~1882), terminando en `404 {error:'ruta no encontrada'}`.
  **El orden de la cascada es significativo** (ver §3).
- **Un `http.Server` por host de `cfg.bindHosts`.** `listenWithRetry` reintenta `EADDRINUSE`
  con backoff; aborta solo si lleva más de 30 intentos *y* ninguna otra interfaz sirve
  (el `ip_local_port_range` de este host cubre todo el espacio de puertos).
- **HTTPS no lo sirve este proceso:** lo pone `tailscale serve` por delante. `urlSegura()`
  ejecuta `tailscale serve status --json` (caché 60 s) y devuelve `null` si no hay Tailscale,
  en vez de inventarse una URL.
- **No hay SSE ni WebSocket.** Todo es sondeo con cursor (C-14). El único canal empujado es
  Web Push.

---

## 1 · `cfgDelProyecto` — la pieza crítica

Definida **dentro de `api()`**, alrededor de la línea 1409:

```js
function cfgDelProyecto(proyecto) {
  return {
    ...cfg,
    sessionDir:      proyecto.session_dir,   // cuenta de Claude de ESE piso
    sessionDirCodex: proyecto.session_dir,   // misma carpeta para Codex
    vaultDir: path.join(cfg.dataDir, 'proyectos', proyecto.id, 'vault')
  };
}
```

Devuelve una copia superficial de `cfg` con **exactamente tres claves** sobreescritas. Todo
lo demás (`dataDir`, `agentsDir`, `dbPath`, `claudeBin`, `rutasProtegidas`,
`topeGastoDiario`, `maxHops`, `maxAgents`, `authToken`, `bridgeToken`…) sigue siendo el de la
instalación.

Su compañera es `proyectoDePeticion(idOQuery)`: trim + `store.getProject(id)`, `null` si
vacío o inexistente.

**Las 12 llamadas de hoy:** los cuatro endpoints de `/api/internal/vault/*` (derivando el
piso del agente), los siete de `/api/providers/*` y `GET /api/vault`.

**Tres cosas que hay que saber:**

1. Está declarada **en la línea 1409 pero se usa en la 625**. Funciona por *hoisting* de la
   `function declaration`. Convertirla en `const`/arrow, o moverla, rompe los cuatro
   endpoints de vault interno **en silencio** hasta ejecutarlos. Debería subirse a ámbito de
   módulo, junto a `agentPublic` y `nameOf`.
2. **No incluye el `projectId`.** Quien recibe el objeto no puede saber de qué piso es, lo
   que obliga a arrastrar el `proyecto` en paralelo.
3. **Su lógica está triplicada**: `server.js:1416`, `orchestrator.js:602` y `runner.js:233`.
   Las dos copias de fuera **omiten `vaultDir`**. Si añades una cuarta clave, esas dos no la
   verán (D-07).

---

## 2 · Las cuatro credenciales

| Credencial | Cabecera / fuente | Protege | Función |
| --- | --- | --- | --- |
| Token de usuario | `x-v4-token`, `?token=`, cookie `v4token` | la API de usuario | `authOk(req, url)` |
| Token del puente | `x-v4-bridge-token` | todo `/api/internal/*` | `bridgeOk(req)` |
| Token de externo | `x-v4-externo` | `/api/externo/*` | `externoDePeticion(req)` |
| Sesión del CLI | `<sessionDir>/.credentials.json` | *no es auth de la web* | `session.estado()` |

**`cfg.requireAuth` es `false` en producción y por defecto**, así que `authOk` devuelve
`true` siempre y **toda la API de usuario está abierta a quien alcance `127.0.0.1:3211` o la
IP de Tailscale**. El `authToken` ya está generado en el config; solo falta activarlo. Ver
D-02.

- `bridgeToken` es **uno para toda la instalación**. El aislamiento entre pisos en
  `/api/internal/*` **no lo da el token**, lo da que el servidor derive el `project_id` del
  agente que llama (C-01).
- El token de externo se genera en `POST /api/externos`, se **muestra una sola vez**, y en la
  base solo queda su `sha256`.
- No hay sesiones de servidor, ni usuarios, ni roles. El único control de rol es
  `agent.es_arquitecto`.

---

## 3 · El orden de la cascada (esto se rompe solo)

```
línea ~530   /api/push/*  y  /api/health        ← PÚBLICOS, sin ninguna auth
línea ~578   /api/internal/*                    ← bridgeOk(), NO authOk()
línea ~775   if (!authOk(req, url)) return 401  ← LA GUARDA
línea ~780   todo el resto de la API de usuario
```

**Un endpoint nuevo colocado por encima de la línea 775 queda público y nada lo avisa.** Si
va dentro de `/api/internal/*`, queda tras `bridgeOk` pero **no** tras `authOk`.

Otros detalles del router que conviene conocer:

- `readBody(req)` acumula en un string con tope duro de 2.000.000 **caracteres** (no bytes);
  con multibyte el límite real es mayor. `leerBinario(req, max)` para subidas, tope
  `cfg.maxUploadMb || 50`.
- Las rutas con parámetro usan regex `[^/]+`, **no `.+`**, salvo el caso deliberado de
  `attachments/(.+)$`. Un `.+` en el primer grupo se tragaría subrutas y adelantaría a
  handlers posteriores de la cascada.
- `/api/push/clave` y `/api/health` **no comprueban el método**: responden a POST y DELETE
  igual.

---

## 4 · Inventario de endpoints, por scoping

### Scoped correctamente — derivan el piso del agente (`/api/internal/*`)

`GET /agents?as=` · `GET /vault/listar|leer|buscar?as=` · `POST /vault/escribir` ·
`POST /mailbox` (del emisor) · `POST /agents` (de `createdBy`, + exige `es_arquitecto` y
veta `hop>0`) · `POST /broadcast` (del emisor, solo `hop===0`) ·
`POST /reiniciar-servicio` (+ `proyectoPuedeReiniciar`) · `POST /contrato` (+ exige
arquitecto y resuelve con `resolveAgent`)

### Scoped correctamente — `projectId` obligatorio (API de usuario)

`GET /api/export` · `POST /api/import` · `GET|POST /api/projects*` ·
los 7 de `/api/providers/*` con `projectId` · `GET /api/vault` · `POST /api/broadcast` ·
`POST /api/agents` (en el body)

### Scoped implícitamente por el id del agente en la ruta

`/api/agents/:id/*` — messages, activity, cli, stop, compact, reset, notas, attachments,
contract. El servidor resuelve el piso desde `agent.project_id`.

### **NO scoped** — mezclan pisos en una sola respuesta

| Endpoint | Qué mezcla |
| --- | --- |
| `GET /api/agents` **sin `projectId`** | `listAllAgents()`: la instalación entera |
| `GET|POST /api/internal/claims`, `/release` | **la única familia interna sin derivar piso** |
| `GET /api/mailbox`, `/api/turns`, `/api/events`, `/api/claims` | todo de todos los pisos |
| `GET /api/informe`, `/api/lilit`, `/api/guardia` | idem, y usan `cfg` global |
| `GET /api/externos`, `/api/externo/*` | `recepcionistas()` es global |
| `POST /api/providers/{claude,codex}/cancel` | actúan sobre estado global de módulo |
| `/api/push/*` | `suscripciones()` global, y además públicos |
| `GET /api/state` | **mixto**: `agents` sí está filtrado, `claims`/`guardia`/`gasto` no |

Ese `/api/state` mixto es el más peligroso de la lista: invita a pensar que todo el payload
está acotado.

---

## 5 · Lo que hace `serveStatic`, por orden de precedencia

1. `/manifest.webmanifest` → se lee de disco y **se reescribe al vuelo** con `cfg.nombre` y
   la semilla de iconos. `no-store`.
2. `/icons/(icon|maskable|apple-touch-icon|badge|muestra)-<tam>-<semilla>.png` → **PNG
   generado en memoria** por `iconos.generar()`. Va **antes** del servido de disco, a
   propósito.
3. `/` o `/index.html` → `renderIndex()`: inyecta `window.V4_VERSION`, sustituye
   `>codex-web-v4<` por `cfg.nombre`, añade `?v=<assetVersion()>` a `/app.js`, `/style.css`
   y `/faces.js`, y **si `cfg.requireAuth` es false borra el bloque entre
   `<!-- login:inicio -->` y `<!-- login:fin -->`** y desoculta `#app`.
4. Resto de `public/`, con guarda `path.normalize` + `startsWith(PUBLIC_DIR)` → 403.
   `cache-control: no-store` salvo `.png`.

`assetVersion()` = suma de `mtimeMs` de `app.js` + `style.css` + `faces.js`. Es la huella de
caché y lo que compara el aviso de versión nueva del cliente. **`faces.js` es código muerto
en el cliente** — ver D-19.

---

## Contrato — PUEDO

- Añadir endpoints, respetando §3 (lado correcto de la guarda) y C-01 (scoping).
- Añadir claves a la respuesta de `/api/state` y de `/api/health`.
- Mutar `cfg` en caliente, **si también persisto** (`guardar()` + `Object.assign(cfg, …)`),
  como ya hacen `PATCH /api/app` y `POST /api/iconos`.
- Traducir nombres de la API a nombres de columna antes de llamar a `store.update*`.
- Montar la respuesta pública de un agente con `agentPublic()`.

## Contrato — NO PUEDO

- **Aceptar un `projectId` del cliente en un endpoint `/api/internal/*`** (C-01). El
  `bridgeToken` es compartido: sería autoafirmación.
- **Pasar el `cfg` global a `vault.*`, `auth.*` o `authCodex.*`.** Siempre
  `cfgDelProyecto(proyecto)`.
- **Resolver un nombre de agente sin `projectId`.** Siempre
  `store.resolveAgent(projectId, ref)`.
- **Pasar el body del cliente directo a `store.updateAgent`** (C-07).
- **Ejecutar un CLI desde un handler.** Encolar siempre (C-08).
- **Llamar a `sudo`, `systemctl` o `setfacl` directamente.** Solo vía `permisos.js` (C-10).
- **Escribir `store.setContract` sin `escribirContratoLegible`** (C-03).
- **Permitir que un arquitecto reciba un contrato.** Dos barreras ya existentes:
  `POST /api/agents/:id/contract` devuelve 400 si `a.es_arquitecto`, y
  `POST /api/internal/contrato` devuelve `blocked`. El arquitecto escribe solo en
  `<ruta_principal>/contracts`.
- **Conceder una ruta que no esté ya en `project_paths` de ese piso.** El endpoint de
  concesión resuelve `rutaId` contra `listProjectPaths(pr.id)`; no añadir una variante que
  acepte una ruta arbitraria del body.
- **Convertir `cfgDelProyecto` en `const`/arrow ni moverla** sin arreglar antes los cuatro
  usos que dependen del hoisting.
- **Mover la guarda de auth hacia arriba** sin ajustar el registro de push del service
  worker, que hoy depende de que `/api/push/*` sea público.

---

## Interfaces que expongo

A la web: toda la API REST. A `v4ctl` y al puente MCP: `/api/internal/*` y un puñado de
endpoints de usuario.

**Patrones de respuesta establecidos:**

- Éxito que encola trabajo → `202 {ok: true}`.
- Bloqueo de política → **`200 {status: 'blocked', reason}`**, no un código de error (C-09).
- Error de validación → `400 {error: '<mensaje que explica el por qué>'}`. El estilo del
  proyecto es explicar: `'indica projectId: la cuenta es de un proyecto, no de la instalación'`.
- Errores de `actualizar.js` → propaga `e.codigo` como status HTTP.

---

## Interfaces que consumo

`./config` (`load`, `guardar`) · `./db` (`Store`, `uid` — **la dependencia dominante**) ·
`./orchestrator` (`Orchestrator`, y le asigno el hook `orq.alAvisar`) · `./session` ·
`./auth` · `./auth-codex` · `./push` · `./proveedores` · `./guardia` · `./vault` ·
`./lilit` · `./lilit-groq` · `./actualizar` · `./iconos` · `./cli-vivo` ·
`./nombres-arquitecto` · `./permisos`

**No importo** (son del orquestador y del runner): `runner.js`, `jaula.js`, `cuota.js`,
`memoria.js`, `trazo.js`, `iconos-datos.js`, `lilit-frases.js`, `proveedores/claude.js`,
`proveedores/codex.js`, `bridge/mcp-server.js`.

---

## Invariantes

1. **La guarda de auth está en la línea ~775.** Saber de qué lado cae lo que añades.
2. **En `/api/internal/*` el piso se deriva de la base.** Nunca del cliente.
3. **En la API de usuario, `projectId` es obligatorio y se valida con `store.getProject`.**
4. **Todo lo que lea o escriba sesión de CLI o vault va por `cfgDelProyecto`.**
5. **Nombres de archivo del cliente pasan por `nombreSeguro()`** y el resultado se comprueba
   con `startsWith(dir)`. Igual para estáticos con `path.normalize` + `startsWith(PUBLIC_DIR)`.
6. **Lista blanca explícita de columnas**, nunca el body.
7. **Encolar, no ejecutar.**
8. **Contrato en base y `.md` legible, juntos.**
9. **`cfg` mutado en caliente va acompañado de `guardar()`.** Persistir sin mutar (o al
   revés) deja config y memoria divergentes hasta el reinicio.
10. **Regex de ruta con `[^/]+`.**
11. **Privilegios solo por `permisos.js`.**
12. **Auditoría obligatoria** en acciones sensibles: eventos `servicio.reiniciado`,
    `servicio.rechazado`, `contract.updated`, `project.path.added`, `guardia.cambio`,
    `agente.actualizado`, `vault.escrito`.

---

## Deuda conocida en mi área

- **D-02** `requireAuth: false` con bind en la IP de Tailscale: toda la API abierta,
  incluido `POST /api/actualizacion/aplicar` (despliega código), la concesión de rutas por
  `sudo`, la emisión de credenciales de externo y el purgado de agentes.
- **D-03** `/api/push/*` son públicos (están antes de la guarda): cualquiera que alcance el
  puerto puede registrar un endpoint y recibir después todos los avisos de todos los pisos,
  que incluyen nombres de especialistas y 160 caracteres de su respuesta.
- **D-07** `cfgDelProyecto` triplicada, y las dos copias de fuera sin `vaultDir`.
- **D-08** `cfgDelProyecto` declarada en la 1409 y usada en la 625 (hoisting).
- **D-16** `POST /api/import`: `const ensayo = body.dryRun !== false && body.dryRun !==
  undefined ? !!body.dryRun : false;` — con `dryRun` **ausente**, `ensayo` sale `false` y
  **la importación se aplica de verdad**, lo contrario de lo que dice el comentario de
  arriba. Lo correcto sería `body.dryRun !== false`.
- **D-17** `/api/internal/agents` devuelve solo `{agents}`, pero el puente desestructura
  `{agents, externos}`. `externos` es siempre `undefined` → los agentes **nunca ven la lista
  de externos** y ese bloque del puente es código muerto.
- **D-18** `POST /api/agents/:id/reset` y `POST /api/guardia/:n/visto` responden `200` para
  ids inexistentes: son los únicos sin la guarda `if (!a) return 404`.
- **D-20** `GET|PUT /api/agents/:id/notas` usa `store.getAgent(mm[1])` **sin
  `decodeURIComponent`**, a diferencia del resto.
- **D-21** `shutdown()` solo cierra el listener de `bindHosts[0]`: los servidores del resto de
  binds (la IP de Tailscale) nunca se cierran y el proceso sale por el `setTimeout(exit, 5000)`.
- **D-22** `createAgent` acepta `body.workspace` **sin validar** que sea absoluto ni que esté
  dentro de las rutas del piso, y hace `mkdirSync` sobre lo que llegue. Dos agentes con el
  mismo workspace comparten adjuntos.
- **D-23** `/api/informe` ejecuta SQL crudo (`store.db.prepare(...)`) desde el handler, en vez
  de un método de `Store`.
- **D-24** (resuelta 2026-12-10, ver D-27 en DEUDA.md) `cfg.maxAgents` se comparaba contra `listAllAgents().length`: el tope era de la
  instalación, aplicado como si fuera del piso. Ahora cuenta solo los del proyecto.
- **D-25** `authOk` compara con `.includes(cfg.authToken)`, que no es *constant-time*.

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Endpoint nuevo? → ¿está del lado correcto de la guarda de la línea ~775?
[ ] ¿Toca datos de un agente? → proyecto derivado de la base (interno) o projectId obligatorio (usuario)
[ ] ¿Toca vault, sesión o login? → pasa por cfgDelProyecto(proyecto)
[ ] ¿Resuelve un agente por nombre o id de fuera? → store.resolveAgent(projectId, ref)
[ ] ¿Escribe columnas? → lista blanca explícita, traduciendo nombres
[ ] ¿Lanza trabajo? → store.enqueueTurn, no spawn
[ ] ¿Acción sensible? → emite evento de auditoría
[ ] ¿Guarda en cfg? → guardar() + Object.assign(cfg, cambios)
[ ] node --check src/server.js
[ ] node test/selftest-proyectos.js → 29/29
[ ] curl el endpoint nuevo, y curl uno viejo para comprobar que la cascada no se movió
```

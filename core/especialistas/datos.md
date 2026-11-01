# 1 · Datos

> **Área:** esquema SQLite, migraciones, configuración de la instalación, memoria de trabajo
> del especialista y credenciales en disco.
> **Una línea:** es el único que decide la forma de los datos; todos los demás le piden.

---

## Archivos que posee

| Archivo | Líneas | Qué es |
| --- | --- | --- |
| `src/db.js` | 1069 | Clase `Store`: esquema, migraciones y **todos** los métodos de consulta |
| `src/config.js` | 158 | Carga, defaults, derivados y escritura atómica de `config.json` |
| `src/session.js` | 65 | Lee y recupera `.credentials.json` de Claude |
| `src/memoria.js` | 101 | Siembra `CLAUDE.md` / `AGENTS.md` en el workspace del agente |

Exporta `{ Store, now, uid }`. `now()` = ISO-8601 UTC. `uid(prefijo)` =
`` `${prefijo}-${crypto.randomUUID()}` ``.

---

## Modelo mental

- Motor: **`node:sqlite` → `DatabaseSync`**, API **sincrónica**. No es `better-sqlite3`.
- **Una sola conexión** para todo el proceso, con `journal_mode = WAL` y
  `busy_timeout = 5000`. Los dos PRAGMAs están ahí por un fallo real:
  `database is locked` tumbaba el servicio.
- Archivo: `cfg.dbPath`, que por defecto es `<dataDir>/v4.db`. **Sí, en v6 sigue llamándose
  `v4.db`.** Renombrarlo sin mover el archivo deja una base vacía con el esquema completo y
  sin datos, en silencio.
- **No existe ni una sola cláusula `REFERENCES` / `FOREIGN KEY`** en todo `db.js`, pese a que
  `PRAGMA foreign_keys = ON` está activo. Las relaciones son por convención y el borrado en
  cascada es manual.

---

## Esquema: tablas, y cuáles tienen `project_id`

### Con `project_id` (el piso es parte del dato)

| Tabla | Clave | Notas |
| --- | --- | --- |
| `projects` | `id` PK, `name` UNIQUE | `proveedor`, `session_dir`, `ruta_principal`, `max_turnos`, `tope_gasto`, `archived` |
| `project_paths` | `(project_id, ruta)` UNIQUE | `principal`, **`concedida`** (1 = la ACL real existe) |
| `project_services` | `(project_id, servicio)` UNIQUE | lista blanca de unidades reiniciables |
| `contracts` | `agent_id` **PK** | máx. 1 contrato por agente. `rutas_escritura` = JSON de rutas **absolutas literales** |
| `agents` | `id` PK, `(project_id, name)` UNIQUE | el nombre es único **dentro** del piso, no global |

### Sin `project_id` (el piso se deduce por JOIN con `agents`, o no se deduce)

`messages` · `mailbox` · `turns` · `actividad` · `events` · `claims` · `limites` ·
`externos` · `externo_cola` · `guardia` · `push_subs`

**Esto es lo más importante que hay que saber de esta área.** La consecuencia práctica:

- `turns` solo se puede acotar por piso con un JOIN. Hoy **solo** `runningCountForProject()`
  lo hace.
- `limites` tiene `tipo` como PK global, pero las ventanas de cuota son **por cuenta**, y
  hay una cuenta por piso. Dos pisos guardando su `five_hour` se pisan. Hacerlo per-piso
  exige cambiar la PK, no añadir una columna.
- `claims.path` es PK global: dos pisos que declaren la misma ruta se bloquean mutuamente, y
  el mensaje de rechazo revela el nombre del especialista del otro piso.
- `push_subs` es global: un dispositivo suscrito recibe los avisos de todos los pisos.

### Índices

Explícitos: `idx_messages_agent(agent_id, id)`, `idx_mailbox_to(to_agent, status)`,
`idx_turns_status(status, id)`, `idx_turns_agente(agent_id, id)`,
`idx_actividad_agente(agent_id, id)`, `idx_events_id(id)`,
`idx_agents_project(project_id, archived)`, `idx_paths_project(project_id)`,
`idx_services_project(project_id)`.

---

## Migraciones

```js
const COLUMNAS_NUEVAS = [ ['agents', 'notas', 'TEXT'], ... ];   // [tabla, columna, tipo]
function migrar(db) { /* PRAGMA table_info + ALTER TABLE ADD COLUMN si falta */ }
```

Se aplica en `open()` **después** de `db.exec(SCHEMA)`, en cada arranque. Idempotente por
columna, el orden de las entradas es irrelevante. No hay tabla de versiones, ni
`user_version`, ni directorio `migrations/`.

**21 columnas existen solo aquí, no en `SCHEMA`:** `agents` gana `avatar_seed`, `effort`,
`avatar_color`, `ctx_usado`, `ctx_ventana`, `ctx_modelo`, `ctx_visto`, `notas`, `proveedor`,
`recepcion`; `turns` gana `ctx_usado`, `ctx_ventana`, `proximo_intento`, `reintentos`,
`espera_desde`, `tok_entrada`, `tok_salida`, `tok_cache`, `proveedor`, `modelo`.

---

## Contrato — PUEDO

- Añadir tablas al bloque `SCHEMA` y columnas a `COLUMNAS_NUEVAS`.
- Añadir métodos de consulta a `Store`, incluidos los que hacen JOIN con `agents` para
  acotar por piso.
- Ampliar las listas blancas de `updateAgent` / `updateProject` cuando añado una columna
  editable.
- Añadir claves a `DEFAULTS` en `config.js` y derivarlas en `load()`.
- Cambiar la plantilla de `memoria.plantilla()`.

## Contrato — NO PUEDO

- **Escribir una migración destructiva.** Ni `DROP`, ni `RENAME`, ni cambio de tipo, ni
  `NOT NULL` sin `DEFAULT`. Rompe la marcha atrás de la autoactualización (ver `operacion.md`).
- **Añadir una columna solo a `SCHEMA`.** En una base existente no se crearía.
- **Añadir `['tabla_nueva', 'col', 'TEXT']` a `COLUMNAS_NUEVAS` sin crear la tabla en
  `SCHEMA`.** El `ALTER TABLE` revienta en el arranque y tumba el servicio.
- **Quitar `journal_mode = WAL` ni `busy_timeout = 5000`.**
- **Abrir una segunda conexión `Store` sobre la misma base desde otro proceso** sin pensarlo
  (ver C-15 en `CONTRATOS.md`). Los tests sí lo hacen, en vivo.
- **Hacer que `event()` lance.** Es telemetría y nunca debe tumbar un turno (C-13).
- **Convertir `updateAgent`/`updateProject` en "filtrar en silencio".** Deben lanzar (C-07).
- **Sobrescribir la memoria de trabajo de un agente.** `memoria.preparar()` solo siembra si
  el archivo no existe. Es la invariante del módulo.
- **Devolver la clave de Groq entera** desde nada de lo que yo exponga.
- **Renombrar `v4.db`** sin migrar el archivo y sin avisar al usuario.

---

## Interfaces que expongo

### Dónde está la frontera entre pisos

| Método | Acota por piso | Nota |
| --- | --- | --- |
| `resolveAgent(projectId, ref)` | **SÍ** | **Esta es la frontera real.** Si `ref` es un id de otro piso, devuelve `null` |
| `getAgentByName(projectId, name)` | SÍ | |
| `listAgents(projectId, incluirArchivados)` | SÍ | |
| `getArquitecto(projectId)` | SÍ | |
| `runningCountForProject(projectId)` | SÍ | JOIN `turns` × `agents` |
| `proyectoPuedeReiniciar(projectId, servicio)` | SÍ | lista blanca de servicios del piso |
| `getAgent(id)` | **NO** | lookup crudo, **cruza pisos** |
| `getContract(agentId)` | **NO** | solo por `agent_id` |
| `listAllAgents()` | **NO** | global, declarado "solo para barra lateral y LILIT" |
| `recepcionistas()` | **NO** | global: un externo puede escribir al recepcionista de cualquier piso |
| `updateAgent(id, campos)` / `borrarAgente(id)` | **NO** | |

**Regla de uso.** `getAgent(id)` es legítimo cuando el id viene de una fuente de confianza
(el `AGENT_ID` del entorno, o un id que ya validaste). En cuanto el id venga de una query,
un body o el modelo, usa `resolveAgent(projectId, ref)`. El comentario de `db.js:706` lo
dice sin rodeos: sin `projectId` aquí, los filtros de más arriba son decorativos.

### Métodos globales a la instalación (por diseño, hoy)

`listProjects` · `listTurns` · `listMailbox` · `listEvents` · `listClaims` · `incidentes` ·
`ultimosMensajes` · `informeUso` · `gastoPorDia` · `gastoDelDia` · `turnosEnEspera` ·
`runningCount` · `listarLimites` · `listarExternos` · `suscripciones` ·
`nextPendingTurns(limit)`

Para hacer cualquiera de estos "por piso" hay que **escribir el JOIN**, no basta con añadir
un argumento.

### `config.js`

- Lee `process.env.V4_CONFIG || '/etc/codex-web-v4/config.json'`. **El default es v4**; en v6
  la variable la fija systemd. Sin ella, v6 leería (o fallaría al leer) la config de v4.
- `load()` **tiene efectos secundarios**: genera y **persiste** `authToken` y `bridgeToken`
  (24 bytes hex, `mode 0600`) si faltan, y hace `mkdirSync` de `dataDir`, `sessionDir`,
  `agentsDir`, `logsDir`. No lo llames desde un script de solo lectura.
- `guardar(cambios)` **relee el archivo del disco** antes de fusionar, para no fijar valores
  derivados. Escribe a `.nuevo` + `rename` (atómico), `mode 0600`. **No es merge profundo**:
  pasarle `{project: {name: 'x'}}` destruye las otras claves de `project`.
- Autodetección: `detectClaude()` prueba 4 rutas, `detectRtk()` prueba 3, con
  `fs.accessSync(X_OK)`.

### `session.js`

- `archivoSesion(cfg)` → `<cfg.sessionDir>/.credentials.json`.
- `estado(archivo)` → `{existe, expiraEn, vigente, renovable, utilizable, expiraIso}`.
  **`utilizable = vigente || renovable`** es intencional: "caducado" no es "sin sesión",
  porque el CLI refresca solo. No simplificar a `vigente` (falsa alarma ya padecida).
- `recuperar(cfg)` copia `cfg.sessionSource` → destino, **solo hacia adelante**
  (`origen.expiraEn > actual.expiraEn`). Escritura `tmp` + `chmod 0600` + `rename`.
  Invertir o quitar esa comparación reintroduce dos copias del mismo token compitiendo: al
  refrescar una, la rotación invalida la otra.

### `memoria.js`

`ARCHIVO_POR_PROVEEDOR = { claude: 'CLAUDE.md', codex: 'AGENTS.md' }`, fallback `'CLAUDE.md'`.
No inventa un sistema de memoria: **siembra el archivo que cada CLI ya lee por sí mismo**.
`preparar(agent, proveedor)` crea el `.md` (`0640`) y `workspace/herramientas/LEEME.md` si no
existen, dentro de un `try {} catch {}` vacío — si el disco falla, el turno continúa.

---

## Interfaces que consumo

Ninguna de `src/`. Soy la capa de abajo. `config.js` solo usa `node:fs`, `node:path`,
`node:crypto`.

---

## Invariantes

1. **`SCHEMA` no es la verdad del esquema.** Toda columna nueva va en `COLUMNAS_NUEVAS`.
2. **Las migraciones son solo `ADD COLUMN`.** Aditivas o nada (C-06).
3. **WAL + `busy_timeout` no se quitan.** Están por un fallo reproducible.
4. **`resolveAgent` es la frontera entre pisos.** Usarlo siempre que el id venga de fuera.
5. **`updateAgent` / `updateProject` lanzan ante campo desconocido.** No volver al filtrado
   silencioso.
6. **`projects.name`, `session_dir` y `ruta_principal` son inmutables** vía `updateProject`.
7. **`event()` nunca lanza.**
8. **`registrarActividad` poda a 200 filas por agente en cada inserción.** Es una llamada por
   cada herramienta que usa el agente; subir `max` encarece todas.
9. **`memoria.preparar` nunca sobrescribe.** Añadir secciones a `plantilla()` no afecta a
   agentes existentes, y eso es correcto.
10. **`session.recuperar` solo avanza**, y escribe con `tmp` + `chmod 0600` + `rename`.
11. **`estado().utilizable` incluye `renovable`.** No simplificar.
12. **`guardar()` relee del disco.** No volcar el objeto en memoria.
13. **`borrarAgente` limpia `messages`, `actividad`, `turns`, `mailbox` y `agents`** en ese
    orden — y **deja huérfanos en `contracts` y `claims`**, que es un bug conocido (D-09).

---

## Deuda conocida en mi área

Ver `DEUDA.md` para el detalle y la gravedad. Lo que toca aquí:

- **D-05** `claims` sin `project_id` (PK global). Fuga de visibilidad entre pisos.
- **D-06** `limites` con PK global pese a haber una cuenta por piso.
- **D-09** `borrarAgente` deja huérfanos en `contracts` y `claims`. Como `contracts.agent_id`
  es PK, recrear un agente con el mismo id heredaría **la jaula vieja**.
- **D-10** No existe método para borrar un proyecto (solo `archived = 1`).
- **D-11** `projects.tope_gasto` se almacena y se puede editar, pero **no hay ninguna
  consulta que calcule gasto por piso**: `gastoDelDia` es global y es lo que consume el
  orquestador. El tope por piso está declarado y no se aplica.
- **D-12** `marcarRutaConcedida(id, concedida)` solo recibe el id de fila, sin validar
  pertenencia al proyecto. Es el método que afirma que una ACL real existe.
- **D-13** `V4_DATA_DIR` se aplica **después** de derivar `sessionDir`, `agentsDir`, `dbPath`
  y `logsDir`: cambia `cfg.dataDir` pero no las rutas derivadas. Funciona a medias.
- **D-14** `guardarSuscripcion` no escribe la columna `agente` de `push_subs`, que existe.
- **D-15** Los workspaces de agente son **planos**: `<dataDir>/agents/<agentId>/workspace`,
  no anidados bajo el piso. Mover esa jerarquía rompe el `agent.workspace` ya guardado en
  filas existentes; las migraciones son de columnas, no de datos.

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Columna nueva?     → en COLUMNAS_NUEVAS (no solo en SCHEMA)
[ ] ¿Tabla nueva?       → creada en SCHEMA, y con project_id si toca datos de un agente
[ ] ¿Editable desde la API? → añadida a la lista blanca de updateAgent/updateProject
[ ] ¿Método de consulta nuevo? → ¿acota por piso? Si no puede, documéntalo aquí como global
[ ] ¿Migración? → ¿es aditiva? ¿el código viejo puede releer esta base?
[ ] node --check src/db.js src/config.js
[ ] node test/selftest-proyectos.js → 29/29
[ ] sudo -n systemctl restart codex-web-v6 && curl -s localhost:3211/api/health
```

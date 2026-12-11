# 6 · Identidad

> **Área:** el inicio de sesión de Claude y de Codex, las credenciales por piso y la
> recuperación de sesión caducada.
> **Una línea:** consigue y mantiene viva la cuenta del proveedor **de cada piso**, que es lo
> que hace posible el multi-proyecto.

---

## Archivos que posee

| Archivo | Líneas | Qué es |
| --- | --- | --- |
| `src/auth.js` | 175 | Login OAuth de Claude Code (pegar un código) |
| `src/auth-codex.js` | 171 | Login *device code* de Codex CLI |
| `src/session.js` | 65 | Lee/recupera `.credentials.json` — **propiedad compartida con Datos** |
| `src/cuentas-backup.js` | 191 | Backup cifrado de una sesión del baúl: exportar/importar (C-20) |

---

## Modelo mental

**La cuenta es del PISO, no de la instalación.** Eso es la razón de existir de v6: cuatro
pisos pueden tener cuatro cuentas de Claude distintas (una Max, una Pro, dos de otra
organización) en el mismo puerto y el mismo servidor.

El mecanismo es sencillo y está en un solo sitio:

```js
cfgDelProyecto(proyecto) → { ...cfg, sessionDir: proyecto.session_dir,
                                    sessionDirCodex: proyecto.session_dir, vaultDir: … }
```

y luego:

| Proveedor | Variable | Archivo de credenciales |
| --- | --- | --- |
| Claude | `CLAUDE_CONFIG_DIR = cfg.sessionDir` | `<sessionDir>/.credentials.json` |
| Codex | `CODEX_HOME = cfg.sessionDirCodex` | `<CODEX_HOME>/auth.json` |

Con `session_dir = /var/lib/codex-web-v6/proyectos/<projectId>/session`.

**Los ocho endpoints de `/api/providers/*` exigen `projectId`** y devuelven
`400 {error:'indica projectId'}` si falta. Quitar esa exigencia reintroduce el fallo ya
sufrido de pisos compartiendo cuenta.

---

## `auth.js` — Claude Code (OAuth con pegado de código)

| Función | Qué hace |
| --- | --- |
| `entorno(cfg)` | `HOME = cfg.dataDir`, `CLAUDE_CONFIG_DIR = cfg.sessionDir` |
| `estado(cfg)` | `claude auth status` → `{loggedIn, email, orgName, subscriptionType, authMethod}` + `session.estado()` |
| `iniciarLogin(cfg, {consola})` | `spawn(claudeBin, ['auth','login', consola ? '--console' : '--claudeai'])`; escanea stdout+stderr con `/https:\/\/\S*oauth\S*/`; timeout de 45 s para obtener la URL; vida del login **10 min** |
| `enviarCodigo(cfg, codigo)` | escribe el código en `proc.stdin`, espera `close` o 60 s |
| `cerrarSesion(cfg)` | `claude auth logout` |

### La pieza que no se toca: la huella de la sesión

```js
const antes = huellaSesion(cfg);       // sha256 del .credentials.json
proc.stdin.write(codigo + '\n');
// … éxito SOLO si:  st.conectado && huella cambió
```

**Por qué.** Sin comparar la huella, un código **rechazado** se reporta como login exitoso,
porque ya había una sesión previa y `auth status` sigue diciendo "logged in". El cambio de
huella es la única prueba de que el código nuevo hizo algo.

En caso de fallo, extrae el contexto alrededor de `/invalid|expired|error|denied|failed/i`
para dar un mensaje útil en vez de un volcado.

---

## `auth-codex.js` — ChatGPT vía Codex CLI (device code)

| Función | Qué hace |
| --- | --- |
| `entorno(cfg)` | `CODEX_HOME = codex.dirSesion(cfg)`; añade `dirname(process.execPath)` al `PATH` porque el `codex` de npm tiene shebang `#!/usr/bin/env node`; `mkdirSync` recursivo |
| `estado(cfg)` | `codex login status`; `conectado = /logged in/i && !/not logged in/i` sobre stdout+stderr **limpios de ANSI** (`limpio()` quita `\[[0-9;]*m`) |
| `iniciar(cfg)` | `spawn(bin, ['login','--device-auth'])`; extrae `url` y `codigo` (`/^\s*([A-Z0-9]{4}-[A-Z0-9]{4,6})\s*$/m`); timeout **15 min** (vida del código) |
| `comprobar(cfg)` | **no hay nada que pegar de vuelta**: la UI consulta hasta que `estado().conectado`, y entonces `cancelar(null, true)` y `{listo:true}` |
| `datosCuenta(cfg)` | lee `auth.json`, decodifica **solo el payload** del `tokens.id_token` (JWT) sin verificar firma, para mostrar `email`, `name`, `chatgpt_plan_type`, `exp` |
| `cerrarSesion(cfg)` | `codex logout` |

Tras `close`, `enCurso` se conserva **60 s** para que la UI pueda leer el desenlace.

**El `id_token` se decodifica solo para mostrar campos. El token nunca sale de
`datosCuenta`:** no se loguea, no se devuelve por API, no se guarda en la base. Está escrito
en el propio archivo.

---

## `session.js` — el cuidado de la credencial de Claude

- `archivoSesion(cfg)` → `<cfg.sessionDir>/.credentials.json`.
- `estado(archivo)` → `{existe, expiraEn, vigente, renovable, utilizable, expiraIso}`.
  - `vigente = expiresAt > Date.now()`
  - `renovable = !!(refreshToken || refresh_token)`
  - **`utilizable = vigente || renovable`** ← intencional. "Caducado" **no es** "sin sesión":
    el CLI refresca solo. Simplificar a `vigente` produce una falsa alarma ya padecida.
  - Ante cualquier error, todo en `false`/`0`.
- `recuperar(cfg)` copia `cfg.sessionSource` → destino. Falla con motivo si no hay origen, si
  no se puede leer, si el origen está caducado, o si
  **`origen.expiraEn <= actual.expiraEn`** — solo recupera **hacia adelante**.
  Escritura atómica: copia a `destino + '.nuevo'`, `chmodSync(0o600)`, `renameSync`.

**Por qué solo hacia adelante.** Dos copias del mismo token compiten: al refrescar una, la
rotación invalida la otra. Copiar un token más viejo es un retroceso que rompe la sesión
buena.

**Por qué `tmp` + `chmod` + `rename`.** Un `writeFileSync` directo deja una ventana con el
archivo a medias o con permisos laxos. Son credenciales.

Esta función la llama **el orquestador**, en la rama 2 de salida de `execute`, con
`cfgDelTurno` (no `this.cfg`) y **solo si el proveedor es Claude de verdad**.

---

## `cuentas-backup.js` — backup y migración de una sesión del baúl

Lógica pura (sin base ni rutas), probada en `test/cuentas-backup.test.js`.

| Función | Qué hace |
| --- | --- |
| `exportar({proveedor, archivos, meta}, frase)` | async; valida frase (≥ 12), proveedor y que `archivos` sea exactamente el archivo de credencial de ese proveedor con JSON dentro; cifra `{archivos}` con AES-256-GCM, clave scrypt (N=2^15, r=8, p=1), salt 16 B e IV 12 B aleatorios; metadatos en claro como AAD. Tope 256 KB |
| `importar(json, frase)` | async; acepta texto u objeto; valida tamaño, formato, versión, proveedor, parámetros scrypt (≤ 64 MiB de memoria), base64; descifra. Frase mala o archivo tocado → `ERROR_DESCIFRAR`, el mismo mensaje en ambos casos |
| `nombreDescarga(proveedor, etiqueta)` | `sesion-<proveedor>-<etiqueta limpia>-<AAAA-MM-DD>.json` |

Rutas (detrás de `authOk`, como todo `/api/cuentas`; formato y reglas en **C-20**):

- `POST /api/cuentas/:id/exportar` `{frase}` → el JSON cifrado con `Content-Disposition:
  attachment`. Si la cuenta está `asignada`, lee la credencial del `session_dir` del proyecto
  (`cuentas.dirCredencialVigente`); si no hay credencial, 400.
- `POST /api/cuentas/importar` `{archivo, frase}` → 201 `{cuenta, conectada, aviso}`. Cuenta
  nueva siempre; escribe con `cuentas.escribirCredencial` (tmp + 0600 + rename).

UI: «Descargar backup» en cada cuenta libre o asignada y «Importar backup» junto a «Crear
sesión» (`public/orquestador.js`). Avisa siempre de no usar la sesión en dos servidores a la
vez y de que el archivo es una credencial; si la página no va por HTTPS, también de que viaja
sin cifrar por la red.

---

## Contrato — PUEDO

- Añadir flujos de login para un proveedor nuevo, siguiendo el patrón de estos dos.
- Añadir campos informativos al `estado()` de cada proveedor.
- Mejorar los mensajes de error de login.
- Resolver el `enCurso` global convirtiéndolo en un mapa por piso (es D-47).

## Contrato — NO PUEDO

- **Recibir el `cfg` global.** Siempre `cfgDelProyecto(proyecto)`. Pasar `cfg` apunta a la
  carpeta de la instalación y rompe el aislamiento de cuentas: es el fallo que motivó todo
  esto y está documentado en el código.
- **Quitar la exigencia de `projectId`** en los ocho endpoints de `/api/providers/*`.
- **Quitar la comparación de huella de `enviarCodigo`.** Un código inválido se reportaría
  como éxito.
- **Simplificar `estado().utilizable` a `vigente`.**
- **Invertir o quitar la condición "solo hacia adelante" de `recuperar`.**
- **Escribir credenciales sin `tmp` + `chmod 0600` + `rename`.**
- **Loguear, devolver por API o persistir el `id_token` de Codex.**
- **Verificar la firma del JWT y usarlo para autorizar algo.** Se decodifica solo para
  mostrar; si algún día hace falta autorizar con él, es un diseño nuevo, no un ajuste.
- **Exportar una credencial sin cifrar**, poner la frase en la URL o registrarla, o
  importar sobre una cuenta existente (C-20).
- **Mover la sesión de Codex al home del agente.** `CODEX_HOME` es compartido por piso a
  propósito: una sola sesión para todos sus especialistas.

---

## Interfaces que expongo

```js
// auth.js  (Claude)
auth.estado(cfgP)                      → {conectado, email, orgName, plan, sesion:{…}}
auth.iniciarLogin(cfgP, {consola})     → {url, caduca_en_ms}
auth.enviarCodigo(cfgP, codigo)        → {ok} | {ok:false, error}
auth.cancelar(motivo)                  // ⚠ estado GLOBAL de módulo, sin piso
auth.cerrarSesion(cfgP)

// auth-codex.js  (Codex)
authCodex.estado(cfgP)                 → {conectado, cuenta:{…}}
authCodex.iniciar(cfgP)                → {url, codigo, expiraEn:900}
authCodex.comprobar(cfgP)              → {listo} | {esperando}
authCodex.cancelar(motivo, exito)      // ⚠ estado GLOBAL de módulo
authCodex.cerrarSesion(cfgP)

// session.js
sesion.archivoSesion(cfg)              → ruta
sesion.estado(archivo)                 → {existe, vigente, renovable, utilizable, …}
sesion.recuperar(cfg)                  → {ok} | {ok:false, motivo}
```

## Interfaces que consumo

`node:child_process` (`spawn`, `spawnSync`), `node:fs`, `node:path`, `node:crypto`.
`src/proveedores/codex.js` → `dirSesion(cfg)`.

---

## Invariantes

1. **La cuenta es del piso.** `projectId` obligatorio, `cfgDelProyecto` siempre.
2. **`cfgDelProyecto` reescribe las TRES claves**: `sessionDir`, `sessionDirCodex` y
   `vaultDir`. El `vaultDir` entró ahí por un fallo real verificado.
3. **`runner.js` reescribe `sessionDir` y `sessionDirCodex` a `project.session_dir`** antes de
   preparar el turno.
4. **`enviarCodigo` compara la huella sha256 antes/después** y exige `conectado && cambio`.
5. **`utilizable = vigente || renovable`.**
6. **`recuperar` solo avanza**, con escritura atómica y `0600`.
7. **El `id_token` no sale de `datosCuenta`.**
8. **La recuperación de sesión está restringida a Claude** (`esClaudeDeVerdad` en el
   orquestador), por un fallo real con Codex.

---

## Deuda conocida en mi área

- **D-47** **`enCurso` es un singleton de módulo, global, no por piso**, en los dos archivos.
  Consecuencias concretas:
  - Iniciar el login del piso B **cancela el del piso A**, en `auth.js` silenciosamente.
  - Si se llama `POST /api/providers/claude/code` con un `projectId` **distinto** del usado en
    `/login`, el código se entrega al proceso de A mientras la comprobación de huella mira el
    archivo de B: el resultado se reporta como fallo **aunque el login de A haya tenido
    éxito**.
  - `POST /api/providers/{claude,codex}/cancel` no reciben `projectId`: un cancel desde A
    aborta el login en curso de B.
- **D-48** `auth.js` **no scopea `HOME`** (usa `cfg.dataDir`); solo scopea
  `CLAUDE_CONFIG_DIR`. En cambio `proveedores/claude.js` sí usa `HOME = agent.home`.
  Asimetría entre el login y el turno.
- **D-42** (ver `aislamiento.md`) **El scoping por piso es de rutas, no de aislamiento real.**
  Los turnos corren como `codex-web-v6` con lectura abierta, así que un turno de un piso
  **puede leer** `../<otroPiso>/session/.credentials.json` y `auth.json`. La jaula restringe
  escritura, no lectura.
- **D-06** `limites` (ventanas de cuota) tiene PK global pese a haber una cuenta por piso: dos
  pisos se pisan mutuamente el `five_hour`. Y `/api/providers` devuelve
  `store.listarLimites()` **embebido dentro del estado del proveedor del piso**, presentando
  como del piso algo que es global.

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Recibo cfg? → ¿es cfgDelProyecto(proyecto) y no el global?
[ ] ¿Endpoint nuevo de proveedor? → projectId obligatorio, 400 si falta
[ ] ¿Toqué enviarCodigo? → ¿sigue comparando la huella antes/después?
[ ] ¿Toqué recuperar?    → ¿sigue copiando solo hacia adelante, con tmp+chmod+rename?
[ ] ¿Toqué datosCuenta?  → ¿el id_token sigue sin salir de la función?
[ ] node --check src/auth.js src/auth-codex.js src/session.js
[ ] Prueba REAL de aislamiento: estado del proveedor del piso A y del B, y comprobar que
    reportan cuentas distintas (o la misma, pero leyendo de rutas distintas)
[ ] Prueba REAL de login: cerrar sesión en un piso y comprobar que el otro sigue conectado
```

# proyecto.md — codex-web-v7

Creado el 2026-10-31. **Instancia nueva, clon de `codex-web-v6`.**

## Qué es esto, y por qué existe

`codex-web-v7` es una copia completa e **independiente** de `codex-web-v6`, levantada con un
único propósito: **ser el taller donde se trabaja sobre el código de v6**.

El motivo es concreto: v6 no puede trabajar sobre sí mismo. Su propio helper de root tiene
`/opt/codex-web-v6` en lista negra y `codex-web-v6.service` en la lista de servicios
protegidos — y con razón, porque reiniciarse mataría el turno que lo está pidiendo. Desde v7
sí se puede: cambiar el código de v6, reiniciar su servicio y comprobar el resultado, todo
dentro de un turno.

Para entender el sistema en sí (arquitectura, módulos, contratos, invariantes), **lee
`core/README.md`**: es el mapa maestro y es idéntico al de v6 salvo lo que se anota aquí.

## Dónde está todo

| Pieza | Ruta / valor |
| --- | --- |
| Código | `/opt/codex-web-v7` — repo git propio, rama **`main`**, sin remoto |
| Datos | `/var/lib/codex-web-v7` (`750 codex-web-v7:users`) |
| Base de datos | `/var/lib/codex-web-v7/v4.db` (nueva y limpia; el nombre `v4.db` viene heredado) |
| Config | `/etc/codex-web-v7/config.json` (`600 codex-web-v7:users`) |
| Servicio | `codex-web-v7.service` — `User=codex-web-v7` (uid 468), `Group=users` |
| Puerto | **3213** en `127.0.0.1` y `100.92.146.21` |
| HTTPS | `https://vicibox05.tail4f0d24.ts.net:8446` (tailnet only) |
| Helpers de root | `/usr/local/sbin/codex-v7-conceder-acceso`, `/usr/local/sbin/codex-v7-reiniciar-servicio` (`750 root:root`) |
| Sudoers | `/etc/sudoers.d/codex-web-v7` (`440 root:root`) — dos comandos |

## El piso que ya está creado

| | |
| --- | --- |
| Nombre | `codex-web-v6` |
| Ruta principal | `/opt/codex-web-v6` — **concedida** (ACL real para `codex-web-v7`) |
| Proveedor | `claude` |
| Servicios reiniciables | `codex-web-v6.service` |
| Arquitecto | `Arqui Mariana de codex-web-v6`, contrato fijo a `/opt/codex-web-v6/contracts` |

**La sesión del proveedor está vacía.** Hay que hacer login desde la web de v7 (Proveedor →
Claude) antes de que el arquitecto pueda ejecutar un turno. Su cuenta es la del piso, no la
de la instalación: vive en
`/var/lib/codex-web-v7/proyectos/<projectId>/session`.

El arquitecto **no hace nada al nacer**: espera órdenes. Cuando le pidas que descubra el
proyecto, explorará `/opt/codex-web-v6` y repartirá especialistas.

## Las cinco diferencias respecto a v6

Todo lo demás del código es idéntico. Esto es lo que cambia, y por qué.

### 1. v7 tiene AUTORIDAD COMPLETA sobre v6

Decisión explícita del usuario: *"v7 tiene autoridad porque va a mejorar a v6"*. **Nada de v6
está cerrado para v7**, ni código, ni datos, ni configuración.

| Ruta de v6 | v7 |
| --- | --- |
| `/opt/codex-web-v6` | ✅ leer y escribir (código, `.git/`, crear y borrar) |
| `/var/lib/codex-web-v6` | ✅ leer y escribir (base `v4.db`, logs, backups, vaults, sesiones) |
| `/etc/codex-web-v6` | ✅ leer y escribir (su configuración) |
| `codex-web-v6.service` | ✅ reiniciar |
| `git` sobre v6 | ✅ (`safe.directory` configurado) |

**Lo que esto implica, con los ojos abiertos:** un agente de v7 puede leer el `bridgeToken`
de v6 y hablar con su API interna suplantando a cualquiera de sus agentes, y puede leer las
credenciales OAuth de sus pisos. **El aislamiento entre v6 y v7 es de una sola dirección**, a
propósito: v7 manda sobre v6, v6 no puede tocar v7.

### 1-bis. Lo que sigue cerrado, y no se abre sin que el usuario lo pida

| | Por qué |
| --- | --- |
| `codex-web`, `codex-web-v4`, `codex-webv2` (`/opt`, `/var/lib`, `/etc`) | producción de verdad |
| `codex-web.service`, `codex-web-v4.service`, `sshd`, `tailscaled`, `dbus` | no se reinician |
| v7 **sobre sí mismo** (`/opt`, `/var/lib`, `/etc` de v7) | un sistema que se modifica a sí mismo se queda sin taller |
| `codex-web-v7.service` | reiniciarse mataría el turno que lo pide |
| Los **cuatro** helpers de root (`codex-v6-*`, `codex-v7-*`) | si v7 pudiera escribirlos, la lista negra dejaría de existir: sería root total |
| `/etc/sudoers(.d)`, `/etc/shadow`, `/etc/passwd`, `/etc/ssh`, `/root`, `/boot`, `/etc/systemd`, `/proc`, `/sys`, `/dev` | lo de siempre |

**El límite fino NO es esta lista: es el CONTRATO de cada especialista**, aplicado por
`jaula.js` en un namespace de montaje nuevo por turno. Esto solo marca **el techo de lo que
`Arqui Mariana` puede repartir**. Un especialista con contrato a `/opt/codex-web-v6/src/db.js`
no puede tocar nada más, aunque la ACL del usuario alcance a todo v6.

### 1-ter. Respaldo de v6

Antes de abrir la autoridad se dejó en `/var/lib/codex-web-v7/backups/`:

- `v6-codigo-<fecha>.tar.gz` — el árbol de `/opt/codex-web-v6`
- `v6-base-<fecha>.db` — la base, copiada en caliente con `VACUUM INTO` (un `cp` saldría a
  medias: va en WAL). Verificada: contiene `ZYNERVOX-DIALER` y `Viexperu`
- `v6-config-<fecha>.tar.gz` — `/etc/codex-web-v6`

Para restaurar el código: `tar xzf <respaldo> -C /opt`. Para la base: parar v6, copiar el
`.db` sobre `/var/lib/codex-web-v6/v4.db`, borrar `-wal` y `-shm`, arrancar.

### 2. El unit cierra lo que v6 deja abierto

`InaccessiblePaths` añade **`/var/lib/codex-web-v6`, `/etc/codex-web-v6`** y
`/opt/codex-webv2`. Eso cierra, solo para la dirección v7→v6, los dos agujeros que `DEUDA.md`
registra como D-05 y D-06 (el config legible desde un turno, y la lectura cruzada de
credenciales entre pisos).

`ReadOnlyPaths` mantiene `/opt/codex-web` y `/opt/codex-web-v4`, pero **no** incluye
`/opt/codex-web-v6`: es el objeto de trabajo. Lo que limita qué se puede escribir ahí es el
**contrato** de cada especialista, aplicado por `jaula.js` en un namespace de montaje nuevo
por turno.

Todo lo demás del unit es copia literal del de v6, **incluidas sus decisiones de no ponerle
`ProtectSystem=strict` ni `NoNewPrivileges=true`, y de dejar `/etc/shadow` y `/etc/sudoers`
fuera de `InaccessiblePaths`**. Los motivos están escritos en el propio unit y en
`core/especialistas/aislamiento.md` §4. No los revierta nadie.

### 3. El usuario está en el grupo `codex-web`

Es el único camino al binario de Claude, que vive en
`/opt/codex-web/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude` con modo
`0750 root:codex-web`. **No se tocó porque es producción.** Lo que ese grupo abre de más se
cierra en el unit (`/opt/codex-web` en solo-lectura, `/opt/codex-webv2` inaccesible).

### 4. Cuatro archivos tuvieron que adaptarse

Los nombres de los helpers y las rutas están **hardcodeados** en el código. Si algún día se
clona otra instancia, son estos:

| Archivo | Qué cambió |
| --- | --- |
| `src/permisos.js` | `AYUDANTE` y `AYUDANTE_SERVICIO` → `codex-v7-*` |
| `src/server.js` | el fallback del nombre de instalación |
| `src/jaula.js` | un comentario (el uid real ahora es `codex-web-v7`) |
| `test/selftest-proyectos.js` | `CONFIG_PATH`, los dos helpers, el `require` de `jaula.js`, y el servicio que debe salir rechazado (ahora `codex-web-v7.service`, porque el de v6 está permitido a propósito) |

**Si falta cualquiera de estos, el síntoma es confuso:** `sudo` responde
`"a password is required"`, porque la llamada cae a la regla global `(ALL) ALL` con
`targetpw` en vez de a la regla `NOPASSWD` del usuario.

### 5. La semilla del icono es distinta

`iconoSemilla` propio, para que v6 y v7 no sean el mismo icono en la pantalla de inicio del
móvil. Es exactamente el problema que ese sistema resuelve.

## Lo que se verificó, y cómo

No por autoreporte: con un medio independiente en cada caso.

| Qué | Cómo |
| --- | --- |
| Los 2 helpers de root, **23 casos** | ejecutándolos de verdad con `setpriv --reuid=468`; 14 rechazos esperados (incluida la evasión con `..`), 1 permiso esperado, 8 rechazos de servicio |
| `InaccessiblePaths` y `ReadOnlyPaths` | `nsenter --mount --pid` contra el PID real del servicio **+ `setpriv` como el uid sin privilegios**. Sin `setpriv` el test corre como root y no prueba nada |
| v7 escribe en el código de v6 | creando un archivo y leyendo su dueño desde fuera del proceso |
| v7 **no** ve los datos ni la config de v6 | `ls` dentro del namespace del servicio: `Permission denied` |
| La jaula funciona | `jaula.disponible()` dentro del namespace → `true` (prueba la cadena de doble `unshare` anidado) |
| v6 se reinicia desde v7 | **`ActiveEnterTimestamp` de systemd**, no el "ok" de la API: `17:07:40` → `19:05:03` |
| Producción intacta | `systemctl is-active` de los tres, antes y después de cada cambio, y `curl /api/health` de v6 |
| Regresión | `node test/selftest-proyectos.js` → **29 de 29** |

## Reglas operativas

- `sudo -n` para lo protegido.
- **Antes y después de tocar cualquier unit o sudoers:**
  `systemctl is-active codex-web codex-web-v4 codex-web-v6 codex-web-v7` — los cuatro deben
  seguir `active`.
- **`/opt/codex-web` y `/opt/codex-web-v4` son producción y no se tocan.**
  `/opt/codex-web-v6` es el objeto de trabajo, pero **está vivo**: un error aquí tumba un
  servicio que el usuario usa. Antes de un cambio grande, copia de seguridad.
- La suite de v6 (`test/selftest.js`) **no aplica**: usa el esquema viejo y revienta en el
  primer `createAgent`. La de esta versión es `test/selftest-proyectos.js`.
- Cualquier endpoint, tabla o herramienta MCP nueva **va scoped por piso desde el día uno**.
  Ver `core/CONTRATOS.md` C-01.
- No pidas permiso para pasos ya autorizados, pero **detente a confirmar antes de cambios de
  diseño que el usuario no haya pedido** — y muy especialmente antes de tocar nada dentro de
  `/opt/codex-web-v6`, que es un sistema en uso.

## Pendiente

- **Login del proveedor.** La sesión de Claude del piso está vacía: hay que hacerla desde la
  web de v7. Hasta entonces el arquitecto no puede ejecutar turnos.
- **`requireAuth` está en `false`**, igual que en v6 y v4. Con el bind en la IP de Tailscale,
  toda la API queda abierta a quien alcance el puerto. El `authToken` ya está generado en el
  config: activarlo es decisión del usuario (`DEUDA.md` D-03).
- **La autoactualización no funciona**, por las mismas tres causas heredadas de v6
  (`DEUDA.md` D-02): sin remoto git, `sudo -n systemd-run` denegado, y el script corre la
  suite equivocada. Desplegar aquí es manual.
- Las ~70 deudas de `core/DEUDA.md` se heredan tal cual, salvo D-05 y D-06, que el unit de v7
  cierra en la dirección v7→v6.

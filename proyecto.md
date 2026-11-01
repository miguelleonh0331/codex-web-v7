# proyecto.md — instrucciones para el próximo agente

Última actualización: 2026-10-31.

## Qué es esto

`codex-web-v6` es la versión **multi-piso** del sistema. Un "piso" (`project` en la
base) es un proyecto con su propio proveedor (Claude o Codex), su propia sesión/cuenta,
sus propias rutas concedidas y sus propios especialistas. Es sucesor de
`codex-web-v4` (single-proyecto, "Masterchief · Mirmidon"), que sigue vivo en paralelo
y **no debe tocarse** al trabajar aquí.

No dupliques lo que ya está escrito en `README.md` y `ENTREGA.md` de este mismo
directorio — ahí está el diseño completo. Este archivo es solo el estado operativo y
lo que falta.

## Dónde está todo

| Pieza | Ruta |
| --- | --- |
| Código | `/opt/codex-web-v6` (repo git, rama `main`) |
| Datos (SQLite, sesiones, workspaces, vault) | `/var/lib/codex-web-v6` |
| Config | `/etc/codex-web-v6/config.json` (root:root, solo legible con `sudo -n cat`) |
| Servicio | `codex-web-v6.service` — `sudo -n systemctl status/restart codex-web-v6` |
| Puerto interno | 3211 (loopback + IP de Tailscale `100.92.146.21`) |
| Helpers de root usados por el servicio | `/usr/local/sbin/codex-v6-conceder-acceso`, `/usr/local/sbin/codex-v6-reiniciar-servicio` |
| Regla sudoers del servicio | `/etc/sudoers.d/codex-web-v6` — **debe quedar en modo 440**, si alguna vez lo recreas con `cat >` revisa el permiso |

Otros proyectos en el mismo servidor, **no tocar sin que el usuario lo pida**:
- `/opt/codex-web` → `codex-web.service`
- `/opt/codex-web-v4` → `codex-web-v4.service`

## Piezas clave del código

- `src/db.js` — esquema: `projects`, `project_paths`, `project_services`, `contracts`,
  más `agents.project_id`/`agents.es_arquitecto`. Todo método de agentes está scoped
  por `project_id`.
- `src/jaula.js` — sandbox de escritura por turno (doble `unshare` anidado: el externo
  gana `CAP_SYS_ADMIN` para montar, el interno recupera el uid/gid real antes de
  ejecutar el CLI, porque Claude/Codex rechazan correr como uid 0).
- `src/permisos.js` + los dos scripts en `/usr/local/sbin/` — conceder acceso a una
  ruta y reiniciar un servicio, vía `sudo -n`, con lista negra de rutas/servicios
  protegidos.
- `src/orchestrator.js` — selecciona motor (`agent.project.proveedor`), concurrencia
  por piso, seguimiento de contexto (Claude y Codex, formatos de evento distintos),
  y la lógica de `deliverMail` que distingue **consulta nueva** vs **respuesta dentro
  de la misma cadena** (`esProbableRespuesta`) para no caer en bucles de confusión.
- `src/server.js` — API REST con todos los endpoints scoped por proyecto
  (`/api/projects`, `/api/agents?projectId=`, `/api/vault?projectId=`,
  `/api/providers` por proyecto, etc.). `cfgDelProyecto(proyecto)` es el punto único
  que arma `sessionDir`/`sessionDirCodex`/`vaultDir` por piso — cualquier endpoint
  nuevo que toque datos de un agente debe pasar por ahí, no por `cfg` global.
- `src/bridge/mcp-server.js` — herramientas MCP por agente (`send_message`,
  `list_agents`, `vault_*`, `reiniciar_servicio`, `actualizar_contrato`, etc.), todas
  derivan el proyecto del `AGENT_ID` de confianza, nunca de un `projectId` que mande
  el modelo.
- `public/` — UI con selector de piso (`piso-selector`, `localStorage` bajo `PISO_KEY`).

## Qué quedó verificado (con pruebas reales, no solo autoreporte del agente)

- Aislamiento entre pisos: `list_agents`, `send_message`, `ask_team`,
  `create_specialist` y **vault** (escribir/leer/buscar/listar) — probado escribiendo
  desde un piso y confirmando que es invisible desde el otro.
- La jaula de escritura respeta exactamente las rutas del contrato + workspace + home +
  sessionDir; probado en positivo (escribe) y negativo (bloquea con
  "Read-only file system"), con verificación de dueño del archivo desde fuera del
  proceso.
- Los dos motores (Claude y Codex) corren conversaciones reales multi-salto, incluida
  una acción de reinicio de servicio, verificada por un medio independiente
  (`ActiveEnterTimestamp` de systemd), no por lo que dice el agente.
- Producción (`codex-web` y `codex-web-v4`) permaneció aislada en cada cambio de unidad
  systemd / sudoers, reverificado con `nsenter --mount --pid` + `setpriv --reuid=... `
  como el uid real sin privilegios (sin `setpriv` el test queda corrido como root y no
  sirve — error que yo mismo cometí una vez, ojo con repetirlo).
- RTK habilitado (`rtkBin` en config.json) y probado con un turno real
  (`rtk --version` dentro de la jaula).
- Suite de regresión: `node test/selftest-proyectos.js` → **29 de 29** al día de hoy.
  (`test/selftest.js`, heredado de v4, usa un esquema distinto — no sirve para v6,
  no lo corras aquí esperando que pase.)

## Pendiente / abierto

- **No resuelto explícitamente por el usuario:** si quiere agregar al prompt de
  colaboración (`colaboracion()`/bloque `AHORRO` en `runner.js`) un modo de respuestas
  más comprimidas (estilo "Ultracave") o de diff mínimo (estilo "Ponytail"). La
  decisión tomada fue "afinar lo que existe" y no importar nada externo — eso ya se
  hizo (vault + RTK). Esta parte quedó señalada pero sin pedir permiso explícito para
  implementarla. **No la implementes sin confirmación directa del usuario.**
- No hay otras tareas pendientes abiertas por el usuario a esta fecha.

## Reglas operativas

- Usa `sudo -n` para archivos protegidos (`/etc/codex-web-v6/config.json`,
  reinicios de servicio) — está habilitado sin contraseña para el usuario de este
  servicio.
- Antes de tocar cualquier unidad systemd o regla sudoers, verifica que
  `codex-web` y `codex-web-v4` sigan activos después del cambio
  (`systemctl is-active codex-web codex-web-v4 codex-web-v6`).
- Cualquier endpoint, tabla o herramienta MCP nueva que toque datos de un agente debe
  quedar scoped por proyecto desde el día uno — el bug más caro de esta sesión fue
  justamente un vault que no lo estaba.
- No pidas permiso para pasos ya autorizados por el usuario ("arranca directamente no
  pares hasta concluir" sigue vigente como forma de trabajar en este proyecto), pero
  sí detente a confirmar antes de cambios de diseño nuevos que el usuario no haya
  pedido todavía (ver sección "Pendiente" arriba).

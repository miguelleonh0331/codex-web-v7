# core/ — mapa maestro de codex-web-v6

> **Este es el archivo que se lee primero.** Mapea los demás. Si solo vas a leer una cosa
> antes de tocar código, lee esto y después el `.md` del especialista dueño del archivo que
> vas a modificar.

Escrito el 2026-10-31 a partir de una lectura completa del código real (8.583 líneas en
`src/`, ~5.600 en `public/`, más los scripts de root, la unidad systemd y el sudoers
verificados en el host). No es un resumen de `proyecto.md`: donde el código y la
documentación previa no coinciden, aquí manda el código y la discrepancia queda anotada en
[`DEUDA.md`](DEUDA.md).

---

## 1. Qué es este sistema, en diez líneas

`codex-web-v6` es una **plataforma multi-proyecto de agentes de IA que trabajan sobre el
propio servidor**. La unidad de aislamiento se llama **piso** (`project` en la base):

- Cada piso tiene su **proveedor** (Claude Code o Codex CLI), su **cuenta** (directorio de
  sesión propio), sus **rutas concedidas**, su **vault** y sus **especialistas**.
- Cada piso nace con un **arquitecto** (`agents.es_arquitecto = 1`), el único que puede
  crear especialistas y repartir **contratos**.
- Un **contrato** es la lista literal de rutas que un especialista puede *escribir*. No es
  una instrucción en el prompt: es un **namespace de montaje de Linux** levantado por turno
  (`src/jaula.js`). Escribir fuera devuelve `Read-only file system`.
- Los especialistas se hablan entre ellos por **herramientas MCP** (`send_message`,
  `ask_team`, `vault_*`…) servidas por un puente propio, y solo alcanzan a su propio piso.

El usuario trabaja desde una web (sin framework, `public/app.js`) que sondea una API REST
(sin framework, `node:http`). **Cero dependencias npm en todo el proyecto.**

---

## 2. Dónde está todo (verificado en el host)

| Pieza | Ruta / valor real |
| --- | --- |
| Código | `/opt/codex-web-v6` — repo git en rama **`master`**, **sin remoto configurado** |
| Datos | `/var/lib/codex-web-v6` (`750 codex-web-v6:users`) |
| Base de datos | `/var/lib/codex-web-v6/v4.db` — sí, sigue llamándose `v4.db` |
| Config | `/etc/codex-web-v6/config.json` (`600 codex-web-v6:users`, dir `750`) |
| Servicio | `codex-web-v6.service` — `User=codex-web-v6` (uid 469), `Group=users` |
| Puerto / binds | **3211** en `127.0.0.1` y `<IP-TAILSCALE>` (Tailscale) |
| Helpers de root | `/usr/local/sbin/codex-v6-conceder-acceso`, `/usr/local/sbin/codex-v6-reiniciar-servicio` (`750 root:root`) |
| Sudoers | `/etc/sudoers.d/codex-web-v6` (`440 root:root`) — exactamente **dos** comandos |
| Variable clave | `V4_CONFIG=/etc/codex-web-v6/config.json`, la fija systemd. **Sin ella el código cae al default de v4.** |

**Vecinos que NO se tocan sin que el usuario lo pida:** `/opt/codex-web` →
`codex-web.service` y `/opt/codex-web-v4` → `codex-web-v4.service`. Los tres servicios
conviven activos en este host.

---

## 3. Los diez especialistas

Cada archivo de `especialistas/` tiene la **misma estructura**: identidad · archivos que
posee · modelo mental · **contrato (puede / no puede)** · interfaces que expone y consume ·
**invariantes numerados** · deuda de su área · checklist de cierre.

| # | Especialista | Área | Archivo |
| --- | --- | --- | --- |
| 1 | **Datos** | Esquema SQLite, migraciones, configuración, memoria de trabajo del agente | [`especialistas/datos.md`](especialistas/datos.md) |
| 2 | **Servidor** | API REST, router, estáticos, autenticación, `cfgDelProyecto` | [`especialistas/servidor.md`](especialistas/servidor.md) |
| 3 | **Orquestador** | Cola de turnos, concurrencia, contexto, correo interno, cuota | [`especialistas/orquestador.md`](especialistas/orquestador.md) |
| 4 | **Proveedores** | Adaptadores de Claude Code y Codex CLI, construcción del prompt | [`especialistas/proveedores.md`](especialistas/proveedores.md) |
| 5 | **Aislamiento** | Jaula de escritura, helpers de root, sudoers, unidad systemd, guardia | [`especialistas/aislamiento.md`](especialistas/aislamiento.md) |
| 6 | **Identidad** | Login de Claude y Codex, credenciales por piso, recuperación de sesión | [`especialistas/identidad.md`](especialistas/identidad.md) |
| 7 | **Puente MCP** | Las 16 herramientas que usan los agentes, vault del equipo | [`especialistas/puente-mcp.md`](especialistas/puente-mcp.md) |
| 8 | **Interfaz** | `public/` completo, PWA, iconos generados, notificaciones push | [`especialistas/interfaz.md`](especialistas/interfaz.md) |
| 9 | **LILIT** | Auditoría sin modelo, voz, frases, nombres de arquitecto | [`especialistas/lilit.md`](especialistas/lilit.md) |
| 10 | **Operación** | Autoactualización, instalación, `v4ctl`, consola en vivo, pruebas | [`especialistas/operacion.md`](especialistas/operacion.md) |

Y dos documentos transversales:

- **[`CONTRATOS.md`](CONTRATOS.md)** — las reglas que los **diez** respetan, sin excepción.
  Si solo tienes tiempo para un archivo más, es este.
- **[`DEUDA.md`](DEUDA.md)** — hallazgos abiertos, con evidencia y gravedad. Leerlo antes de
  proponer mejoras: varias de las "mejoras obvias" ya están aquí explicadas, y unas cuantas
  son bugs reales con el diagnóstico hecho.

---

## 4. Ruteo: tengo que tocar un archivo, ¿de quién es?

| Archivo | Dueño |
| --- | --- |
| `src/db.js`, `src/config.js`, `src/session.js`, `src/memoria.js` | 1 · Datos |
| `src/server.js` | 2 · Servidor |
| `src/orchestrator.js`, `src/runner.js`, `src/cuota.js` | 3 · Orquestador |
| `src/proveedores/*.js` | 4 · Proveedores |
| `src/jaula.js`, `src/permisos.js`, `src/guardia.js` | 5 · Aislamiento |
| `/usr/local/sbin/codex-v6-*`, `/etc/sudoers.d/codex-web-v6`, la unidad systemd | 5 · Aislamiento |
| `src/auth.js`, `src/auth-codex.js` | 6 · Identidad |
| `src/bridge/mcp-server.js`, `src/vault.js` | 7 · Puente MCP |
| `public/*` (todo), `src/iconos.js`, `src/iconos-datos.js`, `src/trazo.js`, `src/push.js` | 8 · Interfaz |
| `src/lilit.js`, `src/lilit-frases.js`, `src/lilit-groq.js`, `src/nombres-arquitecto.js` | 9 · LILIT |
| `src/actualizar.js`, `src/cli-vivo.js`, `src/actividad.js`, `src/actividad-ia.js`, `bin/v4ctl.js`, `install.sh`, `instalar-remoto.sh`, `tools/`, `systemd/`, `test/` | 10 · Operación |

**Fronteras que cruzan a dos dueños** (hay que leer ambos `.md`):

- `cfgDelProyecto` → lo define **Servidor**, pero **Identidad** y **Puente MCP** dependen de
  él. Su lógica está triplicada en tres archivos (ver `DEUDA.md` D-07).
- El prompt de sistema → lo construye **Proveedores** (`runner.js:buildSystemPrompt`), pero
  describe las herramientas de **Puente MCP** y el contrato de **Aislamiento**: cambiar uno
  sin el otro deja al modelo con instrucciones falsas.
- `agents.ctx_*` → lo escribe **Orquestador**, lo leen **Interfaz** y **LILIT**.
- La lista de rutas de escritura → la compone **Orquestador**/**Proveedores**
  (`runner.js`), la aplica **Aislamiento** (`jaula.js`), la autoriza **Puente MCP**
  (`actualizar_contrato`).

---

## 5. Cómo leer este `core/` según lo que vayas a hacer

| Tarea | Orden de lectura |
| --- | --- |
| Agregar un endpoint | `CONTRATOS.md` → `servidor.md` → `datos.md` |
| Agregar una herramienta MCP | `CONTRATOS.md` → `puente-mcp.md` → `servidor.md` (§ internos) |
| Tocar seguridad, sudo, systemd o la jaula | `CONTRATOS.md` → **`aislamiento.md` completo** → `DEUDA.md` |
| Agregar un proveedor de modelo | `proveedores.md` → `orquestador.md` (§ contexto y cuota) |
| Cambiar el prompt de los agentes | `proveedores.md` (§ `colaboracion` y `AHORRO`) → `docs/AHORRO.md` |
| Tocar la web | `interfaz.md` → `DEUDA.md` (hay varios botones ya roscados) |
| Arreglar el despliegue | `operacion.md` → `DEUDA.md` (D-01 a D-04) |
| Añadir una tabla o columna | `datos.md` (§ migraciones) → `CONTRATOS.md` (regla C-06) |

---

## 6. Las cinco cosas que más fácil se rompen

Resumen de lo que está detallado en `CONTRATOS.md`. Si te llevas solo esto:

1. **Todo lo que toque datos de un agente va scoped por piso.** El bug más caro del
   proyecto fue un vault que no lo estaba: una nota de un piso aparecía buscando desde
   otro. Patrón obligatorio: el proyecto se **deriva de la base** a partir de la identidad,
   nunca de un `projectId` que llegue del cliente o del modelo.
2. **La unidad systemd usa lista NEGRA a propósito.** `ProtectSystem=strict` y
   `NoNewPrivileges=true` se probaron y se **descartaron con motivo escrito**; volver a
   ponerlos rompe `sudo` y las ACL de forma silenciosa y dificilísima de diagnosticar.
3. **La jaula es un doble `unshare` anidado y cada pieza tiene una razón.** Quitar el
   `unshare` interno hace que el CLI de Claude se niegue a arrancar; quitar
   `--map-root-user` del externo impide montar.
4. **Las migraciones son solo `ADD COLUMN`.** El bloque `SCHEMA` de `db.js` **no describe el
   esquema real**: 21 columnas viven únicamente en el array `COLUMNAS_NUEVAS`.
5. **Verificar contra el servicio real, no en teoría.** Las decisiones de este sistema están
   anotadas con cómo se comprobaron (`nsenter`, `journalctl -t sudo`, leer el dueño del
   archivo desde fuera del proceso). Mantén esa práctica: un test de aislamiento corrido
   como root no prueba nada.

---

## 7. Comprobación mínima antes de dar por terminado cualquier cambio

```bash
# 1. sintaxis de todo lo tocado
node --check <archivo.js>

# 2. suite de regresión de v6  (NO test/selftest.js, que es de v4 y no aplica)
node /opt/codex-web-v6/test/selftest-proyectos.js    # esperado: 29 correctas, 0 fallidas

# 3. el servicio sigue vivo y los vecinos intactos
sudo -n systemctl restart codex-web-v6
systemctl is-active codex-web codex-web-v4 codex-web-v6   # los tres: active
curl -s http://127.0.0.1:3211/api/health
```

`node test/selftest.js` es la suite heredada de v4: usa otro esquema y **revienta en el
primer `createAgent`** porque `projectId` ahora es obligatorio. No la corras aquí esperando
que pase, y no "arregles" su rojo.

El número **29** no es arbitrario: el archivo tiene 31 llamadas a `check()`, y dos pares son
ramas `if/else` mutuamente excluyentes que dependen de que los dos helpers de
`/usr/local/sbin/` existan. Si cambias el número de checks, actualiza este README y
`proyecto.md`.

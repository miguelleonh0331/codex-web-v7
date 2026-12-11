# 10 · Operación

> **Área:** autoactualización, instalación, la unidad systemd del repo, el CLI de control, la
> consola del CLI en vivo y las pruebas.
> **Una línea:** es lo que pone el código en producción y lo que comprueba que sigue vivo —
> y es el área con **más deuda real** del proyecto.

> **⚠️ Advertencia de entrada:** la autoactualización de v6 **está roto por tres causas
> independientes** (D-01, D-02, D-03). No la uses, y no asumas que un "listo" en la web
> significa que se actualizó. Detalle abajo.

---

## Archivos que posee

| Archivo | Líneas | Qué es |
| --- | --- | --- |
| `src/actualizar.js` | 240 | Mira el repo y **lanza el actualizador fuera del servicio** |
| `tools/actualizar.sh` | 171 | El actualizador real, 7 pasos |
| `src/cli-vivo.js` | 242 | Anillo en memoria con la consola del CLI del turno en curso |
| `bin/v4ctl.js` | 167 | CLI de control por HTTP |
| `install.sh` | 325 | Instalador local |
| `instalar-remoto.sh` | 62 | Envía el repo por `git bundle` e instala por SSH |
| `systemd/codex-web-v4.service.template` | 27 | **Plantilla desactualizada** respecto al unit real |
| `config.example.json` | 25 | **10 claves de ~40** |
| `test/selftest-proyectos.js` | 197 | **La suite de v6**: 31 `check()`, 29 ejecutables |
| `test/selftest.js` | 2802 | Heredada de v4, **no aplica a v6** |
| `package.json` | 18 | Cero dependencias |
| `docs/ACTUALIZAR.md` | 137 | Documenta el flujo (con rutas de v4) |
| `docs/AGENTE-EXTERNO.md` | 120 | Canal para un agente de otra máquina |
| `docs/AHORRO.md` | 174 | Economía de contexto, con los datos medidos |

---

## 1 · La autoactualización: arquitectura

**El punto no evidente:** el módulo Node **solo mira y lanza**; el trabajo lo hace un script
bash **fuera del servicio**, porque `systemctl restart` mataría a quien debe verificar que la
versión nueva arrancó.

```js
const hijo = spawn('sudo', ['-n', 'systemd-run', '--unit=v4-actualizacion', '--collect',
  `--setenv=V4_REPO=${RAIZ}`, …, '/bin/bash', guion],
  { detached: true, stdio: 'ignore' });
```

**Detección de la unidad systemd** (`servicioDe()`), en 4 niveles: `$V4_SERVICIO` → el nombre
leído de `/proc/self/cgroup` → barrido de `/etc/systemd/system/*.service` buscando
`WorkingDirectory=`/`ExecStart=` que apunten a `RAIZ` → último recurso
`codex-web-<basename>`. El comentario documenta el fallo que lo motivó: con el método viejo,
el reinicio fallaba en silencio y quedaba *"código nuevo en disco, código viejo en memoria, y
nadie enterado"*.

### Los 7 pasos de `tools/actualizar.sh`

Diario en `$V4_DATA/actualizacion.log`, formato `estado<TAB>paso<TAB>mensaje`, estados
`curso|listo|error|revertido|aviso`.

| # | Paso | Si falla |
| --- | --- | --- |
| 1 | `git status --porcelain` no vacío → **aborta** | machacaría ediciones locales |
| 2 | **Copia en caliente de SQLite con `VACUUM INTO`** → `$DATA/backups/…` | **no sigue** |
| 3 | `timeout 120 git fetch origin` | aborta |
| 4 | Comprueba avance en línea recta (`git merge-base --is-ancestor`); guarda el commit anterior en `$DATA/version-anterior` | si divergió, aborta |
| 5 | **`node --check`** sobre todo `*.js` de `src/ public/ test/ tools/` (`-maxdepth 2`) | `git reset --hard` al anterior y **no reinicia** |
| 6 | `sudo -n systemctl restart` + `esperar_vivo()` (poll a `/api/health`, 90 s) | **`deshacer()`**: reset, restart, marca `revertido` |
| 7 | `node test/selftest.js`, parsea `N fallidas` / `N correctas` | **aquí NO deshace**, a propósito |

**Por qué el paso 7 no deshace:** el sistema está vivo y los datos están bien. Deshacer a
ciegas por un test en rojo sería peor que dejarlo y avisar.

**Por qué `VACUUM INTO` y no `cp`:** la base va en WAL y una copia a pelo saldría a medias
(el `v4.db-wal` está en varios MB en caliente).

**Guardas previas en `aplicar()`** → `409` si: ya hay una actualización en marcha, árbol
sucio, nada nuevo, o hay especialistas en `working`/`queued` (salvo `aunqueTrabajen: true`).
`revertir()` siempre pasa `aunqueTrabajen: true`: si hay que volver atrás, no se espera a
nadie.

**La garantía de reversibilidad depende de C-06:** las migraciones son aditivas, así que el
código viejo puede releer una base migrada.

---

## 2 · 🔴 Por qué la autoactualización NO funciona en esta instalación

Tres bloqueos **independientes**. Hay que arreglar los tres.

### D-01 · No hay remoto git, y la rama es `master`

```
.git/config  → solo [core] y [user].  NO existe [remote "origin"]
.git/HEAD    → ref: refs/heads/master   (proyecto.md dice "main": es incorrecto)
.git/FETCH_HEAD → no existe (nunca se hizo fetch)
```

Consecuencia: `git log HEAD..origin/master` falla en silencio (`hayNuevos: false` siempre) y
`buscar()` lanza `502 "No pude contactar con GitHub"`.

### D-02 · `sudo -n systemd-run` está denegado

`sudo -l -U codex-web-v6` da NOPASSWD **solo** para los dos helpers de
`/usr/local/sbin/codex-v6-*`. La otra entrada es `(ALL) ALL` **con `targetpw`**, es decir,
pide contraseña.

Así que fallan **tanto** `sudo -n systemd-run` (en `actualizar.js`) **como**
`sudo -n systemctl restart` (en `actualizar.sh`).

**Y el fallo es invisible:** el `spawn` lleva `stdio: 'ignore'`, así que se traga el error, la
API devuelve `{lanzada: true}` y la web se queda en *"Preparando la actualizacion"* para
siempre.

### D-03 · Corre la suite equivocada y reporta verde falso

`actualizar.sh` ejecuta `test/selftest.js`, que es **la de v4**. Peor: `systemd-run` **no
propaga `V4_CONFIG`**, así que esa suite leería su default `/etc/codex-web-v4/config.json`,
que el unit de v6 tiene en `InaccessiblePaths`. El `grep -oE '[0-9]+ fallidas'` no encuentra
nada, la variable queda vacía, y el script reporta **"Actualizado … 0 pruebas correctas"**:
un verde falso.

---

## 3 · 🔴 Instalación: lo que `install.sh` NO hace

```bash
grep -E 'conceder-acceso|reiniciar-servicio|sbin|sudoers' install.sh   # → 0 resultados
```

**`install.sh` no instala ningún helper de root, ni el sudoers.** Los dos helpers y la regla
existen en el host pero **fuera del repositorio**, sin copia:

| Pieza | Estado |
| --- | --- |
| `/usr/local/sbin/codex-v6-conceder-acceso` | existe, `750 root:root`, **no versionado** |
| `/usr/local/sbin/codex-v6-reiniciar-servicio` | existe, `750 root:root`, **no versionado** |
| `/etc/sudoers.d/codex-web-v6` | existe, `440`, **no versionado** |
| Unit `codex-web-v6.service` | **no deriva del template del repo** |

Consecuencia directa: en una instalación nueva con `install.sh`, `src/permisos.js` queda
inoperante, la jaula y los permisos de v6 no funcionan, y dos checks del selftest salen en
rojo. Y si alguien borra los scripts, **no hay de dónde recuperarlos**.

### Lo que `install.sh` SÍ hace

`sudo ./install.sh [--user|--port|--data-dir|--config-dir|--bind|--project-path|--name|--session-from|--session-dir|--node|--claude-bin|--codex-bin|--service-name|--https-port|--no-tailscale]`

1. **Comprobaciones:** EUID 0; busca `node` en rutas fijas porque sudo limpia el PATH; exige
   **Node ≥ 22.5** (por `node:sqlite`); **el usuario debe existir ya** (`id … || exit 1`) —
   *no crea usuario*; busca `claude` en 5 rutas y **aborta si no está**; `codex` opcional.
2. **Puerto:** aborta si `ss -ltn` lo ve ocupado.
3. **Directorios:** `mkdir -p $DATA_DIR/{session,agents,logs,backups}`; `chown -R` sobre
   `DATA_DIR`, `CONFIG_DIR` **y `APP_DIR`** (ojo: con `--user` distinto reasigna el dueño de
   todo el repo); `chmod 750 $DATA_DIR`.
4. **Config:** si `config.json` existe **lo conserva**. Un valor viejo gana sobre el default
   nuevo (es la trampa de `turnTimeoutMs: 900000`).
5. **Sesión:** `--session-dir` (compartida, sin copia) > `--session-from` (copia) > detecta
   una existente > aviso con el comando de login.
6. **Reserva de puerto:** `/etc/sysctl.d/90-<svc>-ports.conf` con
   `net.ipv4.ip_local_reserved_ports`, porque una conexión saliente podría robar el puerto si
   `ip_local_port_range` es amplio. **No quitarla.**
7. **systemd:** `sed` sobre el template → `/etc/systemd/system/<svc>.service`;
   `daemon-reload`; `enable --now`.
8. **Espera a `/api/health`** y luego **Tailscale**: si no hay un `serve` apuntando al
   puerto y Tailscale está `Running`, elige el **primer puerto libre de 8443-8499** sin pisar
   otras instalaciones. Razón documentada: **la PWA y las notificaciones web exigen origen
   seguro**; sin HTTPS el navegador ni registra el service worker. `funnel` no se toca a
   propósito: `serve` solo expone dentro de la tailnet.
9. **Diagnóstico final:** valida `expiresAt` de las credenciales.

### `instalar-remoto.sh`

`./instalar-remoto.sh <destino-ssh> [opciones]`. Manda el repo por **`git bundle --all`**
(toda la historia, **sin pasar por GitHub**), `scp`, y en el destino hace `fetch`/`clone` del
bundle y ejecuta `install.sh`.

🔴 **`-b main` y `paquete/main` están hardcodeados**, y este repo está en `master`: falla
contra v6 tal cual (D-04).

### 🔴 El template systemd del repo vs el unit real

| Aspecto | Template (repo) | Unit real de v6 |
| --- | --- | --- |
| `UMask` | `0027` | **`0077`** |
| `NODE_OPTIONS` | presente | ausente |
| Logs | `append:…/logs/service.log` | journal |
| **Aislamiento** | **ninguno** | `InaccessiblePaths` (8 rutas) + `ReadOnlyPaths` (2) |
| **Límites** | **ninguno** | `MemoryMax=1536M`, `CPUQuota=150%`, `TasksMax=256` |

**Regenerar el unit con `install.sh` ROMPE PRODUCCIÓN** (D-05): pierde el aislamiento de v4 y
v6, y el template no lleva las ~45 líneas de decisiones documentadas que viven **solo en el
host** (`ProtectSystem` descartado, `NoNewPrivileges` quitado, shadow/sudoers fuera de
`InaccessiblePaths`). Ver `aislamiento.md` §4.

---

## 4 · `cli-vivo.js` — la consola del turno en curso

**No es un ejecutable, es un módulo.** Anillo **en memoria**, por especialista, con **solo el
turno en curso**.

**Por qué no lee del log en disco:** `runner.js` lo escribe entero en el evento `close`,
justo cuando ya no sirve para ver dónde se atascó.

Topes: `LINEAS=120` (se sirven 100), `TOPE_DETALLE=2000` car/línea, `TOPE_TEXTO=600`,
`TOPE_ORDEN=4000`, `AGENTES=20` anillos vivos (al pasar de 20 se expulsa el menos reciente).
Techo: ~240 KB por especialista, ~5 MB total.

Detalles de diseño que no hay que deshacer:

- **`recortar()` conserva cabeza y cola:** en una salida larga el error suele estar al final.
- **No parte por `&&`:** rompería un `python -c` o un `grep "a && b"`, y saber si un `&&` está
  entrecomillado exigiría interpretar shell.
- `RUIDO = {rate_limit_event, tools_changed, stream_event}` se descarta; cualquier otro
  `ev.type` desconocido **se pinta en crudo** — *"en crudo antes que en blanco"*.
- **`solo='ordenes'` filtra en el servidor**, no en el navegador, para no mandar razonamiento
  y resultados enteros en cada sondeo.
- **`seq` NO se reinicia** entre turnos (`empezar()` solo vacía el anillo), porque el
  navegador pide "lo posterior a N".
- **`quietoMs` es el dato que de verdad dice si se atascó.**
- **Cada línea `herramienta` lleva `actividad`**, la frase de `src/actividad.js`
  («Editando index.html»). Ese módulo SÍ tokeniza la orden (comillas, `$(…)`, heredocs) y la
  parte por `&&`/`||`/`;`/`|` para resumirla, pero solo la lee: `orden` sigue intacta.
  `ahora(agentId)` da «qué hace ahora» (última acción del turno en curso, o «Pensando» /
  «Redactando») y las últimas `RECIENTES=10` frases; `terminar()` lo apaga al acabar el turno
  (`result`, `turn.completed`, o el orquestador tras el proceso). Ver CONTRATOS C-19.
- **Codex entra por el mismo sitio:** `item.*` de `codex exec --json` se traduce a líneas
  `herramienta`/`resultado`/`dice`/`pensando`; la orden se apunta una vez por `item.id`.
- `usarIA(fn)` instala el respaldo opcional (`src/actividad-ia.js`, `actividadIA: true`):
  nunca se espera por él; si responde, sustituye `actividad` en la misma fila.

---

## 5 · `bin/v4ctl.js` — CLI de control

Subcomandos: `health` · `agents` · `create` · `say` · `tell` · `askteam` · `chat` ·
`mailbox` · `turns` · `claims` · `wait`.

- Config: `process.env.V4_CONFIG || '/etc/codex-web-v4/config.json'` — ⚠️ **default v4**; en
  v6 hay que exportar la variable.
- `base()` prueba cada `cfg.bindHosts` contra `/api/health` hasta que uno responda.
- Auth: `x-v4-token` en todo, `x-v4-bridge-token` solo en `tell`.
- `resolve(ref)` acepta id **o** nombre (case-insensitive).
- `waitIdle()` sondea `/api/state` cada 3 s hasta `running === 0 && pending === 0`, timeout
  20 min.
- La ayuda **se autogenera leyendo sus propias líneas 4-17**: **mover ese bloque de
  comentario rompe el `--help`**.

🔴 **No tiene noción de piso** (D-06): ningún subcomando pasa `projectId`, así que `agents`
cae en `listAllAgents()` y **mezcla pisos** — rompe el aislamiento que justifica v6.

---

## 6 · `test/selftest-proyectos.js` — la suite de v6

```bash
node /opt/codex-web-v6/test/selftest-proyectos.js     # → 29 correctas, 0 fallidas
```

- Config: `process.env.V4_CONFIG || '/etc/codex-web-v6/config.json'` — **default correcto**,
  al contrario que `selftest.js` y `v4ctl.js`.
- **Requiere el servicio real en marcha.** *"Contra el servicio real, no contra un doble."*
  No es un test unitario y no corre en CI aislada.
- Usa `authToken` y `bridgeToken` del config.
- **No está en `package.json`**: hay que invocarlo a mano (`npm run selftest` apunta a la
  suite de v4 y falla siempre).

### De dónde sale el 29

**31 llamadas a `check()`**, de las que dos pares son ramas `if/else` mutuamente excluyentes
según existan los helpers de `/usr/local/sbin/`. Con los dos instalados: `31 − 1 − 1 = 29`.
**El "29 de 29" es exacto, y depende de que los helpers existan**: sin ellos salen 28
ejecutados con 1-2 en rojo, nunca 29.

### Los 9 grupos

| # | Grupo | Checks | Qué prueba |
| --- | --- | --- | --- |
| 1 | servicio responde | 1 | `GET /api/state` = 200 |
| 2 | creación de pisos | 5 | crea A y B; rechaza sin nombre, ruta relativa, nombre repetido |
| 3 | arquitecto automático | 5 | `es_arquitecto`, patrón del nombre, **cero turnos al nacer**, visible por el endpoint interno, contrato legible escrito con `# Contrato` |
| 4 | nombres únicos **por piso** | 2 | `Backend` vale en A y en B; duplicado dentro del mismo → `blocked` |
| 5 | solo el arquitecto crea | 1 | `createdBy` especialista normal → `blocked` |
| 6 | **aislamiento entre pisos** | 3 | `list_agents` no cruza; `send_message` con el **ID exacto** de otro piso → `blocked`; `ask_team` alcanza `total === 1` |
| 7 | **vault por piso** | 4 | escribe en A; invisible desde B; visible desde A; `listar` **sin `as`** → `400` |
| 8 | contrato y helpers de root | 1 + 3 | contrato por API; **y los helpers ejecutados de verdad con `sudo -n`**: rechaza una ruta de la lista negra, no se rodea con `..`, se niega a reiniciarse a sí mismo |
| 9 | `jaula.encerrar()` | 4 | antepone `unshare` con `--user`/`--mount`; cada ruta genera su `mount --bind` + `remount,bind,rw`; una comilla simple va escapada; el binario real queda en `$0` |

**Limpieza:** borra los 4 agentes con `?purgar=1`, y `rmSync` de `/tmp/__selftest_v6_*` y de
`<dataDir>/proyectos/<id>`. Si el script muere antes del final, **deja basura**: hay que
barrer a mano.

### Qué NO cubre (huecos a cerrar antes de tocar despliegue)

- **El montaje real de la jaula.** Solo valida la **construcción del comando** (*"sin
  privilegios de montaje aquí"*); no comprueba que la escritura se bloquee de verdad. Eso se
  verificó a mano.
- **Ejecución de turnos reales**, los dos proveedores, la selección de motor por piso, la
  concurrencia por piso.
- **`orchestrator.js` entero:** `deliverMail`, `esProbableRespuesta`, contexto, y **la guarda
  anti-bucle de compactación** — que `docs/AHORRO.md` afirma estar cubierta por el
  autodiagnóstico (lo estaba en la de v4). Romperla deja a un especialista **inservible en
  silencio**.
- **La autoactualización completa.** `selftest.js` sí tenía checks (`/systemd-run/` +
  `/detached: true/` en `actualizar.js`, los 6 `id="act-*"` del HTML): **conviene portarlos**.
- `cuota.js`, `guardia.js`, `push.js`, `lilit*`, `auth*`, `memoria.js`, `iconos*`,
  `bin/v4ctl.js`, `bridge/mcp-server.js`, las migraciones, y todo `public/`.
- `maxHops`, `dedupeWindowMs`, `maxAgents`, `topeGastoDiario`.
- **Nada de RTK**, pese a estar activo (`rtkBin: /usr/local/bin/rtk`).

---

## 7 · `config.example.json`: 10 claves de ~40

Lo que el ejemplo **no** documenta y existe en `DEFAULTS`:

`nombre` · `appDir` · `sessionDir` · `sessionSource` · `claudeBin` · **`rtkBin`** ·
`codexBin` (ni está en `DEFAULTS`) · `effort` · `inactivityTimeoutMs` · `reintentoCuotaMs` ·
`topeEsperaCuotaMs` · `groqKeyFile` · `ahorroContexto` · `iconoSemilla` ·
`compactarAlPorcentaje` · `avisoContextoPorcentaje` · `maxAgents` · `maxUploadMb` ·
`requireAuth` · `authToken` · `bridgeToken` · `dbPath`

Y dos claves del ejemplo que están **muertas o engañosas en v6**:

- **`project`** (bloque `{name, path, deployPath, validate}`): `grep cfg.project` en `src/` →
  **0 usos**. Sustituido por la tabla `projects`.
- **`vaultDir`**: inerte. `cfgDelProyecto` lo recalcula por piso en cada petición.
- **`turnTimeoutMs: 900000`**: valor **antiguo**. El default actual es `0` (sin tope total),
  porque el tope real es `inactivityTimeoutMs`. Quien copie el ejemplo arranca con cortes a
  los 15 minutos.

---

## 8 · Lo que documentan los `docs/`

- **`docs/ACTUALIZAR.md`** — el botón, los 7 pasos y sus fallos, la razón de `systemd-run`,
  el `VACUUM INTO`, la garantía de reversibilidad y "lo que NO se migra solo". ⚠️ **Todas sus
  rutas son de v4**, y recomienda `node test/selftest.js` como verificación — justo la suite
  que no aplica. Dice "395 pruebas" mientras `README.md` dice 27 para la misma suite.
- **`docs/AGENTE-EXTERNO.md`** — un agente de otra máquina trabaja sobre **sus** archivos y
  usa este canal **solo para hablar**. Credencial propia, estrecha y revocable, **no** el
  token del puente. Tres pasos de montaje, tres endpoints (`quien`, `mensaje`,
  `pendientes` — que **vacía la cola** al devolverla). **Límite arquitectónico declarado:**
  si un especialista de aquí le escribe, el turno se ejecutaría **en este servidor** porque
  el orquestador despacha en local. *"Hacia fuera funciona; hacia dentro, no."*
- **`docs/AHORRO.md`** — la economía de contexto con los datos medidos (ver C-17), las 4
  medidas por retorno, y **lo que NO se hizo**: autorregulación (que el especialista elija
  modelo). Razones: el proceso se lanza con `--model` ya fijado, así que cuando lee el
  encargo ya corre en el modelo que se quería evitar; la variación 5-10× venía del contexto
  acumulado, no de la dificultad; y un enrutador costaría un turno por decidir. **La regla
  que sí funciona: el modelo lo marca el ÁREA del especialista, que es estable; no la tarea,
  que es impredecible.**

---

## Contrato — PUEDO

- Arreglar los tres bloqueos de la autoactualización (D-01 a D-03).
- **Versionar los helpers de root, el sudoers y el unit real** en el repo, y hacer que
  `install.sh` los instale (D-01 de `aislamiento.md`). **Es la tarea más valiosa de esta
  área.**
- Portar checks de `selftest.js` a `selftest-proyectos.js`.
- Añadir `projectId` a `v4ctl`.
- Completar `config.example.json`.
- Actualizar `docs/ACTUALIZAR.md` a rutas de v6.

## Contrato — NO PUEDO

1. **Hacer que el actualizador corra DENTRO del servicio.** `systemctl restart` lo mataría a
   mitad y nadie quedaría para revertir. Debe seguir siendo `systemd-run` + `detached: true`.
   (`selftest.js` tenía un check de regresión con `/systemd-run/` y `/detached: true/`:
   **portarlo**.)
2. **Adivinar el nombre de la unidad** derivándolo de la carpeta. El fallo no es visible: el
   servicio viejo sigue vivo, el health pasa, el actualizador dice "listo".
3. **Copiar la base con `cp`.** `VACUUM INTO` o nada.
4. **Quitar el `node --check` previo al reinicio.** Y si se añaden subcarpetas de código,
   **ampliar el `-maxdepth 2`**: hoy `src/bridge/` y `src/proveedores/` entran, un tercer
   nivel no.
5. **Deshacer por un test en rojo en el paso 7.** Solo se deshace si **no arranca** (paso 6).
6. **Cambiar el formato del diario** (`estado<TAB>paso<TAB>mensaje`) sin cambiar `progreso()`
   y el pintado en `app.js`. No es JSON a propósito: para no escapar nada desde bash.
7. **Quitar `aunqueTrabajen: true` de `revertir()`.**
8. **Regenerar el unit de v6 desde el template del repo** sin portar antes las ~45 líneas de
   decisiones del host. **Rompe producción.**
9. **Hacer que `install.sh` cree el usuario** o corra `npm install`. El cero-dependencias es
   un invariante de facto (C-16).
10. **Quitar la reserva `net.ipv4.ip_local_reserved_ports`.**
11. **Cambiar `tailscale serve` por `funnel`.** `serve` solo expone dentro de la tailnet,
    igual que el bind.
12. **"Arreglar" el rojo de `test/selftest.js`.** O se porta al esquema nuevo, o se deja
    claro que es legado.
13. **Mover el bloque de comentario de las líneas 4-17 de `v4ctl.js`.** Rompe el `--help`.
14. **Hacer que `cli-vivo` lea del log en disco**, parta por `&&`, o descarte eventos
    desconocidos.
15. **Cambiar el número de checks sin actualizar** `core/README.md` y `proyecto.md`.

---

## Reglas al tocar instalación o systemd

```
[ ] ANTES y DESPUÉS: systemctl is-active codex-web codex-web-v4 codex-web-v6
    Los tres conviven en este host. /opt/codex-web y /opt/codex-web-v4 son producción.
[ ] Probar aislamiento como el uid REAL, sin privilegios:
      nsenter --mount --pid -t <pid> + setpriv --reuid=469 --regid=100 --clear-groups
    Sin setpriv el test corre como root y NO PRUEBA NADA.
[ ] /etc/sudoers.d/codex-web-v6 debe quedar en 440. Crearlo con `cat >` lo deja en 644
    (ya pasó una vez). Validar con visudo -c.
[ ] NO añadir NoNewPrivileges ni ProtectSystem=strict, ni devolver /etc/shadow ni
    /etc/sudoers{,.d} a InaccessiblePaths. Ver aislamiento.md §4: cada una rompe sudo
    de forma difícil de diagnosticar (sin rastro en journalctl -t sudo).
```

---

## Interfaces que expongo

```js
actualizar.estado(cfg, store)                      // sin red
actualizar.buscar(cfg, store)                      // consulta el remoto
actualizar.aplicar(cfg, store, {aunqueTrabajen})   // lanza fuera del servicio
actualizar.revertir(cfg, store)

cliVivo.empezar(agentId, turnId)
cliVivo.anotar(agentId, turnId, ev)                // en try/catch: nunca tumba el turno
cliVivo.leer(agentId, desde, limite, solo)         // → {lineas, seq, turno, quietoMs, …}
```

## Interfaces que consumo

`./config`, `./db`, `node:child_process`, `node:fs`. Y, desde fuera: `git`, `curl`,
`systemctl`, `systemd-run`, `sudo`, `node`, `ss`, `tailscale`, `timeout`.

---

## Deuda conocida en mi área

Las de esta área están al principio del archivo porque son lo primero que hay que saber:
**D-01** (sin remoto git, rama `master`), **D-02** (`sudo -n` denegado para `systemd-run`, con
el fallo tragado por `stdio: 'ignore'`), **D-03** (corre la suite de v4 y reporta verde
falso), **D-04** (`instalar-remoto.sh` hardcodea `main`), **D-05** (el unit real divergió del
template), **D-06** (`v4ctl` sin noción de piso).

Más, en `DEUDA.md`: los helpers de root sin versionar, `config.example.json` incompleto, el
bloque `project` muerto, `package.json` apuntando a la suite equivocada, y las
contradicciones entre documentos sobre el número de pruebas.

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Toqué actualizar.js/sh? → ¿sigue corriendo FUERA del servicio?
                                ¿sigue VACUUM INTO, node --check y el deshacer solo del paso 6?
[ ] ¿Añadí subcarpetas de código? → ampliar el -maxdepth del node --check
[ ] ¿Toqué install.sh? → ¿instala ya los helpers de root y el sudoers? (sería un arreglo)
                       → ¿regenera el unit? NO sin portar las decisiones del host
[ ] ¿Toqué el unit o el sudoers? → leer aislamiento.md §4 y §Contrato COMPLETOS
[ ] ¿Toqué v4ctl? → ¿moví el bloque de comentario 4-17? Rompe --help
[ ] ¿Añadí o quité un check? → actualizar core/README.md y proyecto.md (el número 29)
[ ] node --check sobre lo tocado
[ ] bash -n sobre los .sh tocados
[ ] node test/selftest-proyectos.js → 29/29
[ ] systemctl is-active codex-web codex-web-v4 codex-web-v6 → los tres active
```

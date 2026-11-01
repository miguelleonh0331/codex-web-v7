# 5 · Aislamiento

> **Área:** la jaula de escritura por contrato, los dos helpers de root, el sudoers, la
> unidad systemd y el guardia de rutas protegidas.
> **Una línea:** es la única capa que de verdad impide que un agente escriba donde no debe.
>
> **⚠️ Este es el archivo más crítico de `core/`. Léelo entero antes de tocar nada de su
> área.** Cada "NO" de aquí viene de un fallo real, verificado contra el servicio en marcha.
> Varias de las directivas de hardening que un agente añadiría "por buenas prácticas" ya se
> probaron y **rompen el sistema de forma silenciosa**.

---

## Archivos y piezas que posee

| Pieza | Ruta | Modo |
| --- | --- | --- |
| Jaula | `src/jaula.js` (134 líneas) | — |
| Capa de privilegio | `src/permisos.js` (38 líneas) | — |
| Guardia | `src/guardia.js` (132 líneas) | — |
| Helper de ACL | `/usr/local/sbin/codex-v6-conceder-acceso` | **`750 root:root`** |
| Helper de reinicio | `/usr/local/sbin/codex-v6-reiniciar-servicio` | **`750 root:root`** |
| Sudoers | `/etc/sudoers.d/codex-web-v6` | **`440 root:root`** |
| Unidad | `/etc/systemd/system/codex-web-v6.service` | — |

**Los tres últimos NO están versionados en el repo.** `install.sh` no los instala y no hay
copia en `/opt/codex-web-v6`. Si alguien los borra, no hay de dónde recuperarlos. Es la
deuda D-01 y la más urgente de esta área.

**Entorno verificado:** usuario del servicio `codex-web-v6`, `uid=469`, `gid=100(users)`,
grupos `460(codex-web), 100(users)`.

---

## 1 · La jaula: `jaula.encerrar(rutasEscritura, bin, args, {tmpDir})`

Devuelve `{bin: 'unshare', args: [...]}` listo para `spawn`. La cadena real es:

```
unshare --user --map-root-user --mount -- bash -euo pipefail -c '<GUION>' <bin> <args...>
```

y `<GUION>` es, en este orden exacto:

```sh
mount --make-rprivate /
mount -o remount,bind,ro /
  # por cada ruta r del contrato, escapada con comillas simples:
  mount --bind '<r>' '<r>'
  mount -o remount,bind,rw '<r>'
  # si hay tmpDir:
  mount --bind '<tmpDir>' /tmp
  mount -o remount,bind,rw /tmp
exec unshare --user --map-user=<uid> --map-group=<gid> -- "$0" "$@"
```

### Por qué cada pieza está ahí

| Pieza | Razón |
| --- | --- |
| `unshare --user --map-root-user --mount` (externo) | Crea user namespace + mount namespace. `--map-root-user` mapea 469→0 dentro del ns, lo que da **`CAP_SYS_ADMIN`**: requisito para ejecutar `mount` sin ser root real. |
| `mount --make-rprivate /` | Desacopla la propagación: sin esto los remontajes pueden filtrarse al namespace del servicio o al host. |
| `mount -o remount,bind,ro /` | **La base.** Toda la raíz pasa a solo-lectura. Es una barrera a nivel de **montaje**, que el kernel evalúa **antes** de permisos Unix y ACL — por eso da `Read-only file system` aunque `getfacl` diga `rwx`. |
| `mount --bind r r` + `remount,bind,rw` | Devuelve a escritura **solo** esas entradas. El bind sobre sí misma crea una entrada de montaje propia. |
| `unshare --user --map-user=<uid> --map-group=<gid>` (**interno, anidado**) | Devuelve la identidad al uid/gid **reales**. Sin esto, el CLI de Claude se **niega a arrancar** porque detecta uid 0, y los archivos escritos quedarían con el dueño equivocado. Los montajes ya están hechos y no se repiten. |
| `exec … "$0" "$@"` | `bash -c '<guion>' <bin> <args>` deja `bin` en `$0` y los args en `$@`. El `exec` los pasa intactos, sin pérdida ni reinterpretación. |
| `bash -euo pipefail` | Sin `-e`, un `mount` fallido no corta el turno y el proceso seguiría **creyéndose protegido cuando ya no lo está**. |
| `escapado(r)` → `'…'` con `'` → `'\''` | Comillado POSIX. Una ruta de contrato con `'` o `;` inyectaría pasos en un guion que corre con `CAP_SYS_ADMIN`. |

### El modelo: lee todo, escribe solo lo tuyo (modelo A)

| Clase | Qué |
| --- | --- |
| Read-only | **toda `/`** |
| Escribible | cada ruta del contrato, `agent.workspace`, `agent.home`, `agent.project.session_dir` |
| Escribible | `/tmp` ← `<workspace>/.tmp`, **borrado y recreado cada turno** |
| Inaccesible (heredado del unit) | `/var/lib/codex-web`, `/var/lib/codex-web-v4`, `-v5`, `/etc/codex-web-v4`, `-v5`, `/etc/codex-web.env`, `/etc/codex-webv2.env`, `/root` |
| Read-only (heredado del unit) | `/opt/codex-web`, `/opt/codex-web-v4` |

**La lectura NO se restringe.** No hay `pivot_root`, ni remontaje de `/proc`, ni ocultación
de `/etc`, ni restricción de red. Esto es deliberado (los agentes necesitan leer para
trabajar) pero tiene consecuencias: ver D-41 y D-42.

### Efecto secundario útil: `sudo` no funciona dentro de la jaula

`/usr/bin/sudo` es setuid root, pero dentro del user namespace el uid 0 del archivo **no está
mapeado**, así que el bit setuid se ignora. Consecuencia: los dos helpers de root **no son
alcanzables desde dentro de un turno enjaulado**. Solo lo son desde el proceso del servidor,
que no está enjaulado, vía API o herramienta MCP.

### `disponible()`

Cacheada **una vez por arranque** (`let soportado`). Prueba la **cadena entera**, externo +
anidado:

```
unshare --user --map-root-user --mount -- bash -c 'unshare --user --map-user=<uid> --map-group=<gid> -- true'
```

Probar solo el externo daría **falso positivo** y el turno moriría en caliente en el segundo
salto.

### Dos casos en que NO hay jaula

1. **Agente sin proyecto** (`if (agent.project)` en `runner.js`): agentes de prueba y
   autodiagnóstico. Único caso intencional.
2. **`disponible() === false`**: se escribe
   `==== AVISO: jaula no disponible en este host, turno sin aislar por contrato ====` en el
   log y **el turno corre igual**. Decisión explícita: no mentir diciendo que protege. Pero
   ver C-05: ese aviso solo está en el log, no en la UI.

---

## 2 · `permisos.js` y los dos helpers de root

`permisos.js` es una **capa fina sin lógica de autorización propia**:

```js
conceder(ruta)              → execFileSync('sudo', ['-n', '/usr/local/sbin/codex-v6-conceder-acceso', ruta],      {timeout: 15000})
reiniciarServicio(servicio) → execFileSync('sudo', ['-n', '/usr/local/sbin/codex-v6-reiniciar-servicio', servicio], {timeout: 30000})
```

`execFileSync` con array de argumentos: **no hay shell**, no hay inyección por metacaracteres.
El propio archivo lo declara: *"no confía en nada de lo que diga este archivo: si un agente
llamara a sudo él solo, se topa con la misma pared"*.

### `codex-v6-conceder-acceso`

`#!/bin/bash`, `set -euo pipefail`. Validación en cascada:

1. ruta no vacía · 2. **absoluta** (`[[ "$RUTA" = /* ]]`) ·
3. **`RUTA_REAL="$(realpath -m "$RUTA")"`** ← normaliza `..` y resuelve symlinks **antes** de
   comparar; es lo único que impide evadir la lista negra ·
4. **lista negra por prefijo** ·
5. `RUTA_REAL != "/"` · 6. `[ -e "$RUTA_REAL" ]`

**Lista negra (24 prefijos, hardcodeada en el script):**

```
/opt/codex-web  /opt/codex-web-v4  /opt/codex-web-v6  /opt/codex-webv2
/var/lib/codex-web  /var/lib/codex-web-v4  /var/lib/codex-web-v6  /var/lib/codex-webv2
/etc/codex-web  /etc/codex-web-v4  /etc/codex-web-v6  /etc/codex-webv2.env  /etc/codex-web.env
/etc/sudoers  /etc/sudoers.d  /etc/shadow  /etc/passwd  /etc/ssh
/root  /boot  /etc/systemd
/usr/local/sbin/codex-v6-conceder-acceso        ← se protege a sí mismo
/usr/local/sbin/codex-v6-reiniciar-servicio     ← y a su hermano
/proc  /sys  /dev
```

Acción concedida:

```sh
setfacl -R   -m u:codex-web-v6:rwX "$RUTA_REAL"
setfacl -R -d -m u:codex-web-v6:rwX "$RUTA_REAL" 2>/dev/null || true
```

ACL recursiva + default ACL (para lo que se cree después). **No usa `chown`/`chgrp`**: el
propietario real no cambia y es reversible con `setfacl -R -x`. La `X` mayúscula da ejecución
solo en directorios.

### `codex-v6-reiniciar-servicio`

1. no vacío · 2. **`[[ "$SERVICIO" =~ ^[A-Za-z0-9@._-]+\.service$ ]]`** ← nombre de unidad y
   nada más: sin rutas, sin espacios, sin `;`, `&&`, `|`, sin `.timer`/`.socket`/`--all` ·
3. **lista negra exacta** (igualdad, no prefijo)

```
codex-web.service  codex-web-v4.service  codex-web-v6.service  codex-webv2.service
sshd.service  systemd-logind.service  tailscaled.service  dbus.service
```

Luego `systemctl is-active --quiet || true` y `systemctl restart`.

**Lo que permite:** reiniciar cualquier otro `*.service`. La lista blanca **por piso**
(`project_services`) vive solo en Node, que es la capa confiada. Las dos capas son
obligatorias (C-10).

**Validación débil conocida:** `db.addProjectService` solo exige nombre no vacío, ni valida
el patrón `.service`. El rechazo del patrón lo hace **únicamente** el script de root.

---

## 3 · El sudoers

```
Defaults:codex-web-v6 !requiretty
codex-web-v6 ALL=(root) NOPASSWD: /usr/local/sbin/codex-v6-conceder-acceso, /usr/local/sbin/codex-v6-reiniciar-servicio
```

- **Exactamente dos comandos**, por ruta absoluta. Nada de `NOPASSWD: ALL`.
- Sin restricción de argumentos en sudoers: los argumentos los valida cada script **como
  root**.
- `!requiretty` es necesario porque el servicio es un demonio `Type=simple` sin terminal.
  Sin esa línea, `sudo` fallaba con "a password is required" al invocarse directo desde el
  proceso del servicio — pero **no** al probarlo a mano con `sudo -u`, porque la sesión propia
  aporta contexto. Es el tipo de fallo que se diagnostica mal.
- **Modo 440.** Se encontró en 644 por un descuido con `cat >` y se corrigió. No repetirlo:
  tras cualquier cambio, `visudo -c`.

---

## 4 · La unidad systemd: hardening por LISTA NEGRA, a propósito

```
Type=simple
User=codex-web-v6   Group=users
WorkingDirectory=/opt/codex-web-v6
Environment=V4_CONFIG=/etc/codex-web-v6/config.json
Environment=HOME=/var/lib/codex-web-v6
ExecStart=/usr/local/bin/node /opt/codex-web-v6/src/server.js
Restart=on-failure   RestartSec=5   TimeoutStopSec=25
UMask=0077
InaccessiblePaths=/var/lib/codex-web /var/lib/codex-web-v4 -/var/lib/codex-web-v5 \
                  -/etc/codex-web-v4 -/etc/codex-web-v5 -/etc/codex-web.env \
                  -/etc/codex-webv2.env /root
ReadOnlyPaths=/opt/codex-web /opt/codex-web-v4
MemoryAccounting=yes  MemoryMax=1536M
CPUAccounting=yes     CPUQuota=150%
TasksMax=256
```

### Lo que está AUSENTE está ausente a propósito

| Directiva | Por qué NO está |
| --- | --- |
| **`ProtectSystem=strict`** | Es lista blanca fija al arrancar, y bloquea a nivel de **montaje** — capa que el kernel comprueba **antes** que los permisos Unix. Una ACL concedida por el helper de root **no la puede revertir**: daría `Read-only file system` aunque la ACL diga `rwx`. Y con pisos que se dan de alta en caliente, una lista blanca fija exigiría **reiniciar el servicio y matar los turnos en marcha** en cada ruta nueva. **Probado y descartado, verificado con `nsenter` contra el servicio real.** |
| **`NoNewPrivileges=true`** | Bloqueaba **todo** uso de `sudo`, incluido el único intencional: `sudo: the no new privileges flag is set`. **Quitado a propósito, no es un olvido.** |
| `/etc/shadow`, `/etc/sudoers`, `/etc/sudoers.d` en `InaccessiblePaths` | **Se sacaron a propósito.** `sudo` es hijo del servicio y hereda su mount namespace, y los necesita internamente **incluso después de escalar a root** (la fase PAM `account` lee shadow; evaluar la política lee sudoers), porque `InaccessiblePaths` actúa sobre el montaje y ni el sudo escalado lo atraviesa. Sin esto, `sudo` fallaba con "a password is required" para cualquier invocación, **tan temprano que `journalctl -t sudo` mostraba cero intentos**. Esto amplía lo que el proceso puede **LEER**, no lo que puede escribir. |
| **`RestrictNamespaces=`** | **Mataría `jaula.js` por completo.** `disponible()` pasaría a `false` y **todos los turnos correrían sin aislamiento por contrato**, con solo una línea de aviso en el log. |
| **`PrivateTmp=true`** | Colisiona con el `mount --bind <tmpDir> /tmp` de la jaula. |
| `CapabilityBoundingSet=`, `SystemCallFilter=` | No verificados contra `unshare`, `mount` y `setfacl` vía sudo. |

### La protección real, en orden

1. El sudoers de **dos** comandos.
2. La lista negra interna de **cada script de root**.
3. `InaccessiblePaths` / `ReadOnlyPaths` para los hermanos v2/v4/v5 y `/root`. **Se hereda al
   mount namespace de cada turno**: es la última red bajo la jaula.
4. La jaula por contrato en `jaula.js`.

`/etc/shadow` sigue protegido por permisos Unix normales para cualquiera que no sea un sudo
ya escalado.

---

## 5 · El guardia: detecta, no bloquea

Decisión explícita: bloquear exigiría meterse dentro del CLI, y hay cambios legítimos. Lo
inaceptable es que algo cambie **sin que nadie se entere**.

- `MAX_COPIA = 512 KiB`, `MAX_FICHEROS = 4000`.
- `recorrer()`: recursivo con `lstatSync`, **no sigue symlinks**, excluye `.git` y
  `node_modules`.
- `fotografiar(cfg, destino)`: `sha256` truncado a 16 hex si cabe; si no, la huella es
  `tam:<size>:<mtimeMs>` y `copia: false` (se detecta el cambio pero no se puede deshacer, **y
  se dice**). Devuelve `null` si `rutasProtegidas` está vacío.
- `comparar(antes, despues)`: `{ruta, cambio: 'creado'|'modificado'|'borrado', reversible}`,
  donde `reversible = !!antes[f].copia`.
- `revertir(foto, cambios)`: solo toca **las rutas que salieron en la comparación**, nunca el
  árbol entero — pisaría cambios legítimos externos al turno.

Integración: foto previa en `<dataDir>/guardia/<turnId>`, comparación **después del turno
pase lo que pase** (incluido turno fallido o cortado: es justo cuando más probable es que algo
quedara a medio escribir). Si hay cambios: `manifiesto.json`, `registrarIncidente`, evento
`guardia.cambio`, notificación push. Si no: borra la carpeta de la foto.

**Está inactivo en producción:** `/etc/codex-web-v6/config.json` no define
`rutasProtegidas`, luego vale `[]`, luego `fotografiar` devuelve `null`. Hoy no vigila nada
(D-43).

---

## Contrato — PUEDO

- Añadir validaciones **más estrictas** a los helpers de root.
- Añadir prefijos a la lista negra de rutas o unidades a la lista negra de servicios.
- Añadir rutas a `InaccessiblePaths` / `ReadOnlyPaths`, **salvo las tres de la tabla de
  arriba**.
- Añadir una validación de que las rutas de contrato caigan dentro de `project_paths` (hoy no
  existe y es D-44).
- Mejorar el guardia: resolver la colisión de nombres, activar `rutasProtegidas`.
- Hacer que un fallo de jaula sea **más** visible, incluido negarse a lanzar el turno.

## Contrato — NO PUEDO

### En la unidad systemd

1. **NO añadir `ProtectSystem=strict`** (ni `=full` sobre rutas de pisos).
2. **NO añadir `NoNewPrivileges=true`.**
3. **NO añadir `/etc/shadow`, `/etc/sudoers` ni `/etc/sudoers.d` a `InaccessiblePaths`.**
4. **NO añadir `RestrictNamespaces=`** (ni `~user`, ni `~mount`).
5. **NO añadir `PrivateTmp=true`.**
6. **NO añadir `CapabilityBoundingSet=` restrictivo ni `SystemCallFilter`** sin verificar que
   `unshare`, `mount` y `setfacl` vía sudo siguen funcionando.
7. **NO reducir `InaccessiblePaths` ni `ReadOnlyPaths`.**
8. **NO quitar `UMask=0077`** ni los límites `MemoryMax` / `CPUQuota` / `TasksMax`.
9. **NO cambiar `User=codex-web-v6`.** Todas las ACL concedidas (`u:codex-web-v6:rwX`) y la
   regla sudoers están atadas a ese nombre exacto.
10. **NO regenerar el unit desde `systemd/codex-web-v4.service.template`.** El template del
    repo **no tiene nada de esto** y regenerarlo rompe producción (D-02 en `operacion.md`).

### En el sudoers

11. **NUNCA `NOPASSWD: ALL`**, ni comodines, ni un tercer comando sin su propio script de root
    con lista negra.
12. **Mantener modo `440 root:root`** y validar con `visudo -c`.
13. **NO quitar `Defaults:codex-web-v6 !requiretty`.**
14. **NO permitir vía sudo `systemctl`, `setfacl`, `chown`, `tee`, `sh`, `node` ni ningún
    intérprete.** La herramienta debe ser siempre un script cerrado.

### En los helpers de root

15. **Mantener `750 root:root`.** Si `codex-web-v6` pudiera escribirlos, toda la arquitectura
    cae.
16. **Mantener los dos scripts dentro de la lista negra de `conceder-acceso`.**
17. **NUNCA leer la lista negra de un archivo, variable, base de datos o config que
    `codex-web-v6` pueda escribir.** Hardcodeada en el script.
18. **NO quitar ninguna entrada de la lista negra.**
19. **NO quitar `realpath -m`.** Es lo único que impide evadir con `..` o con un symlink.
20. **NO quitar `RUTA_REAL != "/"` ni `[ -e "$RUTA_REAL" ]`.**
21. **NO sustituir `setfacl` por `chown`/`chgrp`/`chmod -R`.** La ACL es aditiva y reversible;
    un chown es destructivo.
22. **NO quitar `set -euo pipefail`.**
23. **NO relajar la regex `^[A-Za-z0-9@._-]+\.service$`.**
24. **NO quitar ninguno de los 8 servicios protegidos.** Reiniciar `codex-web-v6.service`
    desde dentro mataría el turno que lo pide; `sshd` o `tailscaled` cortarían el acceso al
    servidor.
25. **NO mover lógica de autorización de los scripts a Node.** Quien invoca `sudo -n` es el
    mismo usuario que ejecuta los turnos: un filtro en JavaScript es eludible.

### En la jaula

26. **NO quitar `mount --make-rprivate /`.**
27. **NO quitar `mount -o remount,bind,ro /`.**
28. **NO quitar el `unshare` interno anidado.** El CLI de Claude se niega a arrancar, y los
    archivos quedan con dueño equivocado.
29. **NO quitar `--map-root-user` del externo.** Sin `CAP_SYS_ADMIN`, `mount` falla.
30. **NO quitar `escapado()`** ni construir el guion sin comillado.
31. **NO quitar `bash -euo pipefail`.**
32. **NO quitar el filtro `typeof === 'string' && startsWith('/')`** de `encerrar`.
33. **NO quitar el `tmpDir`.** Sin él, ambos CLI fallan con `EROFS` antes de hacer nada útil.
    Y debe seguir siendo **privado por turno**, nunca el `/tmp` compartido: dos agentes no
    deben leerse los temporales.
34. **NO hacer que `disponible()` pruebe solo el `unshare` externo.**
35. **NO cachear `disponible()` en disco** ni invertir su semántica.
36. **NO hacer que un fallo de jaula sea silencioso.** Si se cambia, debe ser para
    **negarse a lanzar el turno**.
37. **NUNCA permitir `/`, `/etc`, `/usr` ni `/var/lib/codex-web-v6` como ruta de contrato.**
    Hoy **no hay validación de esto** (D-44): `setContract` acepta cualquier string absoluto y
    `encerrar` lo montaría `rw`, anulando la jaula.

### En el guardia

38. **El guardia comprueba SIEMPRE tras el turno**, incluso si falló o se canceló.
39. **`recorrer` no sigue symlinks.**
40. **No afirmar reversibilidad sin copia.** `reversible` deriva de `!!antes[f].copia`.
41. **`revertir` solo toca las rutas que salieron en `comparar`.**

---

## Flujo declarar → conceder (dos pasos, no fusionar)

```
1. El usuario DECLARA una ruta:   POST /api/projects/:id/paths     → project_paths.concedida = 0
2. El usuario CONCEDE acceso:     POST /api/projects/:id/paths/:rutaId/conceder
                                   → verifica pertenencia al piso
                                   → permisos.conceder → sudo -n → setfacl
                                   → marcarRutaConcedida(id, 1)
```

- `conceder` **solo acepta rutas ya presentes en `project_paths` de ESE piso**: el endpoint
  resuelve `rutaId` contra `listProjectPaths(pr.id)`. No añadir una variante que acepte una
  ruta arbitraria del body.
- **La ruta principal no se puede quitar**: `removeProjectPath` lanza si `fila.principal`
  (ahí viven los contratos).
- **Quitar una ruta declarada NO retira la ACL ya concedida.** Es irreversible desde la app,
  a propósito. No implementar una revocación que llame a `setfacl -x` sin pasar por un script
  de root con su propia lista negra.

## Contratos: quién puede cambiarlos

- **Solo el arquitecto del MISMO piso.** `/api/internal/contrato` valida
  `arq.es_arquitecto` y resuelve el especialista con `store.resolveAgent(arq.project_id, …)`.
- **El arquitecto nunca recibe un contrato.** Dos barreras: `POST /api/agents/:id/contract`
  devuelve 400 si `a.es_arquitecto`, y el endpoint interno devuelve `blocked`. Su contrato es
  fijo a `<ruta_principal>/contracts`.
- **La fila y el `.md` legible se escriben juntos** (C-03). La fila es la fuente de verdad de
  la jaula; el `.md` es lo que lee el equipo y lo que versiona git.

---

## Interfaces que expongo

```js
// jaula.js
jaula.disponible()                                      → boolean (cacheado por arranque)
jaula.encerrar(rutasEscritura, bin, args, {tmpDir})     → {bin, args}

// permisos.js
permisos.conceder(ruta)                                 → {ok, mensaje} | {ok:false, error}
permisos.reiniciarServicio(servicio)                    → {ok, mensaje} | {ok:false, error}

// guardia.js
guardia.fotografiar(cfg, destino)                       → foto | null
guardia.comparar(antes, despues)                        → cambios[]
guardia.revertir(foto, cambios)                         → {hecho, fallos}
guardia.recorrer(raiz, acc, tope)
```

## Interfaces que consumo

`node:child_process` (`execFileSync`, `spawnSync`), `node:fs`, `node:crypto`, `node:os`.
Nada de `src/`. Soy una capa de sistema, no de aplicación.

---

## Deuda conocida en mi área

- **D-01 (crítica)** Los dos helpers de root, el sudoers y el unit **no están versionados**
  y `install.sh` no los instala. Una instalación nueva queda sin barrera de root, con
  `permisos.js` inoperante y 2 checks del selftest en rojo. Y si alguien borra
  `/usr/local/sbin/codex-v6-*`, no hay copia.
- **D-41** `/etc/codex-web-v6/config.json` (`0600`, de `codex-web-v6`) **es legible desde
  dentro de cualquier turno enjaulado** (la jaula no restringe lectura). Expone `authToken` y
  `bridgeToken`, con lo que un turno puede hablar con `/api/internal/*` **suplantando el
  `agentId` de otro piso**.
- **D-42** Lectura cruzada entre pisos:
  `/var/lib/codex-web-v6/proyectos/*/session/{.credentials.json,auth.json}` y `*/vault` son
  legibles por cualquier turno. **El aislamiento por piso es de escritura, no de lectura.**
- **D-43** El guardia está inactivo: `rutasProtegidas` vacío en el config real.
- **D-44** **No hay validación de que las rutas de contrato caigan dentro de
  `project_paths`.** Un contrato con `/etc` o `/` se montaría `rw` y anularía la jaula.
- **D-45** Una ruta de contrato **inexistente aborta el turno**: `mount --bind <r> <r>` falla,
  `set -e` corta el guion, y el turno muere antes de arrancar el CLI. Un contrato que apunte a
  una ruta borrada mata **todos** los turnos de ese agente. No hay filtro `fs.existsSync`
  previo.
- **D-46** Colisión de nombres en el almacén de copias del guardia:
  `f.replace(/[^\w.-]/g, '_')` no es inyectivo (`/etc/a/b` y `/etc/a_b` colapsan a
  `_etc_a_b`). Con ambos protegidos, `revertir` restauraría contenido cruzado.

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Toqué el unit?     → ¿alguna de las 6 directivas prohibidas? → NO
[ ] ¿Toqué el sudoers?  → visudo -c && ls -l (debe decir 440 root:root)
[ ] ¿Toqué un helper?   → ls -l (750 root:root) && probarlo de verdad con sudo -n:
                            una ruta de la lista negra DEBE salir RECHAZADO
                            una ruta con .. DEBE salir RECHAZADO
                            codex-web-v6.service DEBE salir RECHAZADO
[ ] ¿Toqué la jaula?    → node test/selftest-proyectos.js (4 checks dedicados)
                        → y una prueba REAL: escribir dentro del contrato (debe funcionar)
                          y fuera (debe dar "Read-only file system")
[ ] La prueba real se corre como el uid REAL, sin privilegios:
      sudo -n nsenter --mount --pid -t <pid> setpriv --reuid=469 --regid=100 --clear-groups <cmd>
    Sin setpriv el test corre como root y NO PRUEBA NADA. Error ya cometido una vez.
[ ] systemctl is-active codex-web codex-web-v4 codex-web-v6  → los tres active, ANTES y DESPUÉS
[ ] ¿Hice una afirmación de seguridad? → ¿cómo la verifiqué, independientemente del agente?
```

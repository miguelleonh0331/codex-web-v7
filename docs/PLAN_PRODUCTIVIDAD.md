# Plan de trabajo: codex-web-v7 productivo

Fecha: 2026-12-11. Rama: `chat-sistema`.
Origen: comparación con Orca (`stablyai/orca` v1.4.305), MADRE / MADRE CORE y Claude Code.
Puntos elegidos por el usuario: 1, 2, 3, 7, 9, 10, 11, 12. El punto 8 (GitHub) queda al final como opcional.

Las fases van de la más sencilla a la más compleja. Cada fase se entrega sola, funciona sin las siguientes y no se empieza la siguiente sin cerrar la anterior.

## Reglas para todas las fases

- [ ] Cada fase lleva pruebas automáticas nuevas en `test/` y pasa la batería completa en Linux (zynervox), además de la de Windows salvo las que ya fallaban solo ahí.
- [ ] Cada fase lleva un recorrido real en el navegador local (PC 1280×760 y móvil 375×812) con clics y escritura de verdad.
- [ ] Un commit por fase (o por paso grande), con entrada en `docs/CHANGELOG_AGENT.md` y caché `sw.js` subida.
- [ ] Nada se instala en zynervox ni se sube a GitHub sin que el usuario escriba **procede**. Antes de instalar, backup `pre-<fase>-<fecha>` y anotación en `servers/zynervox/notes.md`.
- [ ] No se toca la autenticación de la app.
- [ ] Git lo ejecuta siempre el servidor, nunca el especialista. `.git` queda fuera del contrato, así que la jaula lo deja de solo lectura para los especialistas y no pueden borrar ni falsear el historial.
- [ ] Git se llama con `execFile` y argumentos en lista, nunca con una cadena de shell, para que una ruta o un mensaje no puedan inyectar comandos.

## Hallazgos que condicionan el plan

- Los proyectos de zynervox (`/srv/proyectos/test`, `demo`, `prueba-dev`) **no son repositorios git**. La fase 0 tiene que resolver esto antes que nada.
- En zynervox **no está instalado `gh`** (la CLI de GitHub). Solo afecta al punto 8.
- Ya existe dónde enganchar el antes y el después de cada turno: `src/orchestrator.js`, donde la Guardia toma su foto (líneas ~606-655).
- La jaula (`src/jaula.js`) monta todo de solo lectura y devuelve escritura solo a las rutas del contrato. Sirve para el modo plan (fase 2), pero complica las copias aisladas (fase 6), porque los contratos usan rutas absolutas del proyecto.
- Monaco ya está en `public/vendor` e incluye su editor de diferencias.
- La tabla `project_services` ya existe; puede servir de lista blanca para la vista previa (fase 4).

---

## Fase 0 — Base: git en cada proyecto (necesaria para 1, 2, 3, 10 y 12)

Tamaño: pequeño.

Qué verá el usuario: en el panel del proyecto, una línea «Historial: activo» o el botón «Activar historial».

- [x] Nuevo módulo `src/git.js`: `estado`, `iniciar`, `medir`, siempre con `execFile`, tiempo límite y `safe.directory`. `crearPunto`, `diferencias` y `restaurar` pasan a la fase 1, que es donde se usan.
- [x] «Activar historial» en un proyecto que no es repositorio:
  - `git init`;
  - un `.gitignore` razonable si no existe (`node_modules/`, `.env`, `*.log`, `dist/`, `build/`, `adjuntos/`);
  - primer commit con lo que hay.
  - Si el proyecto ya es repositorio, no se toca nada: ni su rama ni su índice.
- [x] Identidad de los commits: un autor fijo de la app («codex-web-v7 <app@codex-web-v7.local>»), para no usar la del usuario.
- [x] Aviso si la carpeta es muy grande (más de ~1 GB fuera de lo ignorado) antes de activarlo.
- [x] Pruebas (`test/git.test.js`, 5): proyecto nuevo, proyecto que ya era repositorio (queda intacto: rama, índice y commits), carpeta dentro de otro repositorio, ruta con espacios, comillas y `$(...)`, rutas inválidas y carpeta grande. La ruta nunca viene del cliente: la API solo usa la `ruta_principal` del proyecto.

Hecho cuando: los tres proyectos de prueba pueden activar el historial y nada de lo existente cambia. **Hecho en local el 2026-12-11** (recorrido real: «Activar historial» en el proyecto de demo, commit de la app y «1 cambio sin guardar» al tocar un archivo). Falta comprobarlo en zynervox al instalar.

## Fase 1 — Punto 2: puntos de restauración automáticos

Tamaño: pequeño-mediano. Depende de: fase 0.

Qué verá el usuario: una pestaña «Versiones» en la columna derecha, con una línea por turno: quién, cuándo, cuántos archivos cambió. Cada línea tiene el botón «Volver a este punto».

- [x] Antes y después de cada turno de un especialista en un proyecto con historial, una foto del estado de los archivos, junto a la de la Guardia.
- [x] La foto **no ensucia la rama del usuario ni su índice**:
  - se guarda como un commit suelto, usando un índice temporal (`GIT_INDEX_FILE`);
  - queda colgado de una referencia propia: `refs/codex-web/puntos/<id del punto>-antes` y `-despues` (solo la ve `git log --all`).
- [x] Si el turno no cambió nada, no se guarda el «después».
- [x] «Volver a este punto»:
  - primero guarda un punto del estado actual, para que el propio regreso se pueda deshacer;
  - después deja los archivos como estaban, borrando también los que se crearon después.
  - Pide confirmación con la lista de archivos que van a cambiar.
- [x] No se permite volver a un punto mientras un especialista está trabajando en ese proyecto. Además no arranca ningún turno del proyecto mientras dura la vuelta atrás.
- [x] Limpieza cada 6 horas: se guarda un punto si tiene menos de 14 días o está entre los 200 más nuevos del proyecto. Los valores están fijos en el código (`src/server.js`, `limpiarPuntos`), no en la interfaz.
- [x] Pruebas (`test/puntos.test.js`, 6): crear, modificar y borrar archivos y volver exacto (rama, índice, `git status` y lo ignorado intactos); bytes LF y CRLF exactos aunque git convierta finales de línea; turno sin cambios; vuelta atrás que se deshace; regla de limpieza; y de punta a punta con el servidor y un CLI falso (solo Linux: se ejecuta en zynervox).

Hecho cuando: un especialista rompe un archivo a propósito y con un clic queda como antes, sin tocar el historial normal del proyecto. **Hecho en local el 2026-12-11** (recorrido real en la pestaña «Versiones»: volver a antes de un turno, deshacer la vuelta atrás y volver otra vez, con los archivos comprobados en disco). El turno se simuló igual que lo hace el orquestador; el turno real lo cubre la prueba de punta a punta en zynervox.

## Fase 2 — Punto 9: modo plan

Tamaño: mediano. No depende de git.

Qué verá el usuario:
- un interruptor «Planear primero» al enviar una tarea (o fijo por especialista);
- el especialista responde con un plan en una tarjeta con «Aprobar y ejecutar», «Pedir cambios» y «Cancelar».

- [x] El turno de plan corre con la jaula **sin ninguna ruta del proyecto escribible**, también el de Jefe Maestro (que normalmente va sin jaula): puede leer todo, pero el sistema le impide escribir. No es una petición en el prompt.
  - Solo puede escribir lo que el CLI necesita para vivir: su espacio, su HOME, la carpeta de sesión y un `/tmp` propio del turno.
  - Las carpetas del proyecto se vuelven a montar de solo lectura una a una (`src/jaula.js`, `soloLectura`), por si alguna vive en otro disco: remontar `/` no alcanza a otro montaje.
  - Sin jaula (por ejemplo en Windows) el turno de plan **no se lanza**: avisa y no arriesga cambios.
- [x] Además, en Claude se usa `--permission-mode plan` y en Codex `-c sandbox_mode="read-only"` (`exec resume` no admite `-s`), como segunda capa. Probado en zynervox (codex-cli 0.166): dentro de la jaula el sandbox de Codex lee el proyecto y niega toda escritura.
- [x] Tercera capa, en el servidor: con un turno de plan en marcha se rechazan `task_create`, `task_update`, `server_exec`, `project_exec`, `send_message`, `ask_team`, crear especialistas, reservar archivos, contratos, reiniciar servicios y escribir en el vault. Las lecturas siguen abiertas.
- [x] El plan se guarda en la tarea (estado «plan», con aviso en «Trabajo y avisos» y en LILIT):
  - «Aprobar y ejecutar» lanza el turno de ejecución con el plan aprobado adjunto;
  - «Pedir cambios» devuelve tu comentario y pide otro plan, con el anterior delante;
  - «Cancelar» no ejecuta nada. Cerrar el aviso a mano desde el panel también cancela.
  - Un turno de plan que falla solo avisa: no despierta a Jefe Maestro con un turno normal, que podría hacer el trabajo sin aprobación.
- [x] Jefe Maestro también puede pedir «plan primero» al repartir una tarea grande (`planPrimero` en `task_create`). Se le dice que las tareas en estado «plan» no se tocan.
- [x] Pruebas (`test/plan.test.js`, 7): solo turnos de plan hasta aprobar; aprobar adjunta el plan; pedir cambios lo rehace con el comentario; cancelar no lanza nada; un plan fallido no despierta a nadie; respuestas desde LILIT o el panel; opciones de cada proveedor; guion de la jaula; y de punta a punta con el servidor y el CLI falso (solo Linux con jaula): el plan intenta escribir, delegar y mandar un mensaje, todo falla y no queda nada en disco; pedir cambios y aprobar ejecutan con el plan.
- [ ] Fijo por especialista (siempre «plan primero» para uno concreto): no hecho; el interruptor del compositor se queda puesto hasta que lo quitas.

Hecho cuando: una tarea con «Planear primero» no cambia ni un archivo hasta que pulsas «Aprobar». **Hecho en local el 2026-12-11**: tarjeta, «Pedir cambios» y «Aprobar y ejecutar» con clics reales; el turno de plan real (con jaula) lo cubre la prueba de punta a punta en zynervox.

## Fase 3 — Punto 1: revisar los cambios de cada especialista

Tamaño: mediano. Depende de: fase 1 (usa los puntos antes/después de cada turno).

Qué verá el usuario:
- en cada turno con cambios, un botón «Revisar cambios (N archivos)»;
- se abre el editor en modo diferencias (Monaco, a dos columnas o en línea), con la lista de archivos a la izquierda.

- [ ] Diferencias entre `<turno>-antes` y `<turno>-despues`, con estado por archivo (nuevo, modificado, borrado, binario).
- [ ] Comentarios por línea: haces clic en una línea, escribes «esto no, usa X» y se va acumulando.
  - «Enviar comentarios» se los manda todos juntos al especialista autor, con archivo y línea, como un mensaje normal suyo.
- [ ] Botones por turno:
  - «Aprobar»: queda marcado como revisado;
  - «Descartar este turno»: devuelve **solo los archivos de ese turno** a como estaban. Si un turno posterior tocó los mismos archivos, avisa y no lo hace a ciegas.
- [ ] Indicador «N turnos sin revisar» en la cabecera del proyecto.
- [ ] En el móvil: vista en línea de solo lectura, con «Aprobar» y «Descartar».
- [ ] Pruebas: diferencias correctas con archivos nuevos y borrados; comentarios que llegan al autor; descartar con y sin conflicto con un turno posterior.

Hecho cuando: puedes ver exactamente qué cambió un especialista, devolverle comentarios línea a línea y descartar su turno.

## Fase 4 — Punto 10: especialista revisor

Tamaño: mediano. Depende de: fase 3.

Qué verá el usuario: en la revisión de un turno aparecen, además de los tuyos, los hallazgos del revisor (gravedad, archivo, línea, explicación), con «Enviar al autor» o «Ignorar».

- [ ] Nuevo papel «Revisor» por proyecto: se elige qué especialista hace de revisor, o uno nuevo con un modelo distinto al del autor.
- [ ] Modos:
  - «a mano»: botón «Pedir revisión»;
  - «automático»: después de cada turno con cambios.
  - Se elige por proyecto.
- [ ] El revisor corre en modo de solo lectura (la misma jaula de la fase 2) y recibe solo las diferencias y los archivos tocados. Responde en un formato fijo (JSON) para poder pintar los hallazgos.
- [ ] Sin bucles infinitos: como mucho una ronda automática de revisión y corrección por turno. Lo demás lo decides tú.
- [ ] Cuenta en el uso y respeta los límites del proyecto. Si no queda cupo, no revisa y lo dice.
- [ ] Pruebas con proveedor falso: hallazgos bien pintados; «Enviar al autor» genera su turno; respuesta mal formada mostrada como texto sin romper nada.

Hecho cuando: un cambio con un error evidente sale marcado por el revisor antes de que tú lo veas.

## Fase 5 — Punto 7: tareas programadas y disparadores

Tamaño: mediano.

Qué verá el usuario: una pestaña «Programadas» en el proyecto con:
- prompt;
- especialista;
- cuándo (cada día a las HH:MM, cada N horas, ciertos días de la semana);
- última ejecución y resultado;
- botones «Ejecutar ahora», «Pausar» y «Borrar».

- [ ] Tabla nueva `programadas` y un reloj en el servidor que mira cada minuto qué toca. Zona horaria de Lima.
- [ ] Al tocar una tarea:
  - si el especialista está ocupado, se encola;
  - si el proyecto o la cuenta no tienen cupo, se salta y se anota el motivo;
  - no se lanza dos veces si el servidor se reinicia en ese minuto.
- [ ] El resultado llega como notificación push y queda en la conversación del especialista.
- [ ] Disparadores por evento:
  - «cuando un turno falla»;
  - «cuando la Guardia detecta un cambio»;
  - «cuando el revisor encuentra algo grave» (si existe la fase 4).
  - Cada disparador tiene un tope de ejecuciones por hora, para que no se dispare en cadena.
- [ ] Opcional, decidir antes: disparador por webhook. Solo sería alcanzable desde la red privada (tailnet), sin abrir nada a internet y sin tocar la autenticación.
- [ ] Pruebas: horario simulado con reloj falso; encolado si está ocupado; sin cupo se salta; reinicio sin ejecuciones dobles; tope de disparadores.

Hecho cuando: una tarea «cada día a las 03:00, corre las pruebas y avísame si algo falla» funciona sola varias noches seguidas.

## Fase 6 — Punto 11: vista previa en el navegador y modo diseño

Tamaño: mediano-grande.

Qué verá el usuario: en el modo editor, una pestaña «Vista previa» con la web del proyecto, y un botón «Seleccionar elemento». Haces clic en un botón de la página y el especialista recibe su HTML, sus estilos y su selector junto con tu petición: «hazlo más grande».

- [ ] Cada proyecto declara su puerto de vista previa (por ejemplo `localhost:5173`), solo puertos locales.
  - El servidor lo sirve a través de sí mismo en `/vista/<proyecto>/`, con el mismo origen y la misma protección que el resto de la app.
  - Nada se expone fuera.
- [ ] Si el servidor de desarrollo no está arrancado, botón «Arrancar» con el comando declarado del proyecto, en la consola del editor.
- [ ] Modo diseño:
  - un pequeño script inyectado solo en la vista previa resalta el elemento bajo el ratón y, al hacer clic, toma `outerHTML` (recortado), los estilos calculados relevantes y un selector único;
  - se añade como adjunto al cuadro de texto del chat.
- [ ] Recarga automática de la vista previa cuando un especialista termina un turno con cambios.
- [ ] Pruebas: proxy solo a puertos locales declarados (otro puerto, rechazado); script inyectado solo en la vista previa; selección que llega al chat.

Hecho cuando: puedes señalar un elemento de la web del proyecto y pedir el cambio sin explicar dónde está.

## Fase 7 — Punto 3: una copia aislada (worktree) por tarea

Tamaño: grande. Es la fase más delicada. Depende de: fases 0, 1 y 3.

Qué verá el usuario: cada tarea de un especialista trabaja en su propia copia del proyecto. Al terminar, en la revisión aparece «Unir al proyecto». Si dos tareas tocaron lo mismo, ves el conflicto y eliges.

- [ ] Interruptor por proyecto «Trabajar en copias aisladas», apagado por defecto. Sin él, todo sigue como hoy.
- [ ] Al empezar una tarea:
  - `git worktree add` en `/var/lib/codex-web-v7/copias/<proyecto>/<tarea>`, con una rama `tarea/<id>`;
  - el turno corre ahí (`cwd`).
- [ ] **Contratos y jaula:** las rutas de escritura del contrato se traducen de la carpeta del proyecto a la de la copia. Fuera del proyecto, la jaula sigue igual. Hay que probarlo contra el servicio real, como se hizo con la jaula original.
- [ ] Unir:
  - cola por proyecto, una unión cada vez, con `--no-ff`;
  - si hay conflicto, se cancela la unión y el proyecto queda limpio;
  - la tarea pasa a «conflicto», con las diferencias a la vista y las opciones «Pedir al especialista que lo resuelva» o «Descartar».
- [ ] Al unir o descartar, se borra la copia y su rama. Limpieza de copias huérfanas al arrancar.
- [ ] El editor y la vista previa pueden abrir la copia de una tarea, no solo la principal.
- [ ] La reserva de archivos (claims) sigue existiendo, pero pasa a ser un aviso: con copias aisladas ya no hace falta bloquear.
- [ ] Pruebas:
  - dos especialistas en paralelo tocando archivos distintos: unión limpia;
  - tocando la misma línea: conflicto controlado y proyecto limpio;
  - contrato traducido: dentro de la copia sí escribe, fuera no;
  - reinicio del servidor con copias abiertas.

Hecho cuando: dos especialistas trabajan a la vez en el mismo proyecto sin pisarse, y lo suyo entra solo cuando tú lo unes.

## Fase 8 — Punto 12: preparación automática de cada copia

Tamaño: pequeño-mediano. Depende de: fase 7.

Qué verá el usuario: en el panel del proyecto, un bloque «Preparación de copias» con:
- comando de preparación (por ejemplo `npm ci`);
- archivos ignorados que se copian (`.env`, `config.local.json`);
- comando de limpieza al borrar la copia.

- [ ] Se guarda en el proyecto (base de datos). Opcionalmente también se lee de un archivo `codex-web.yaml` en la raíz del proyecto.
- [ ] Al crear la copia:
  - se copian los archivos indicados, con tope de tamaño y solo desde dentro del proyecto;
  - se ejecuta la preparación con tiempo límite, mostrada en la pestaña «Avance»;
  - el especialista no arranca hasta que la preparación termina bien. Si falla, se ve el registro.
- [ ] Carpetas pesadas compartidas en vez de copiadas (por ejemplo una caché de `node_modules`), opcional.
- [ ] Pruebas: `.env` copiado y no subido a git; preparación que falla y bloquea el arranque; tope de tamaño.

Hecho cuando: una tarea en copia aislada arranca con dependencias y `.env` listos, sin pasos a mano.

## Fase 9 (opcional, decidir después) — Punto 8: GitHub

Tamaño: mediano. Depende de: fases 0, 3 y 7.

- [ ] Requisito que hace el usuario, no yo: instalar e iniciar sesión en `gh` en zynervox, o dar un acceso propio. Yo no manejo claves.
- [ ] Commit y *pull request* redactados desde las diferencias de una tarea, con «Subir» tras tu revisión.
- [ ] Estado de las comprobaciones automáticas (CI) en la tarea, con el registro del error y el botón «Arreglar» que se lo devuelve al especialista.
- [ ] *Issues* del repositorio como origen de tareas, enlazados al *pull request*.

---

## Orden y dependencias

| Fase | Punto | Tamaño | Depende de |
|---|---|---|---|
| 0 | Base git | pequeño | — |
| 1 | 2 · Puntos de restauración | pequeño-mediano | 0 |
| 2 | 9 · Modo plan | mediano | — |
| 3 | 1 · Revisar cambios | mediano | 1 |
| 4 | 10 · Revisor | mediano | 3 |
| 5 | 7 · Programadas | mediano | — (mejor tras 4) |
| 6 | 11 · Vista previa y diseño | mediano-grande | — |
| 7 | 3 · Copias aisladas | grande | 0, 1, 3 |
| 8 | 12 · Preparación de copias | pequeño-mediano | 7 |
| 9 | 8 · GitHub (opcional) | mediano | 0, 3, 7 |

## Decisiones del usuario (2026-12-11: GO con las recomendadas)

- [x] **Fase 0:**
  - ¿activo el historial git en los proyectos existentes de zynervox (`test`, `whatsappnometa`…) o solo cuando tú pulses «Activar historial» en cada uno?
  - Decidido: solo al pulsar.
- [x] **Fase 1:** cuánto tiempo guardar los puntos de restauración. Decidido: 14 días o 200 turnos.
- [x] **Fase 5:** ¿incluir el disparador por webhook (solo red privada) o dejarlo fuera? Decidido: fuera por ahora.
- [x] **Instalación:** se pregunta al cerrar cada fase; cada instalación necesita **procede**.

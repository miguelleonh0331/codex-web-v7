# Cambios de agentes

## 2026-12-11 — Backup y migración de sesiones del baúl

- En el baúl de sesiones (Orquestador → Cuentas) cada cuenta libre o asignada tiene «Descargar backup», y junto a «+ Crear sesión» está «Importar backup». Sirve para guardar copia de la sesión de ChatGPT/Codex o de Claude y para llevarla a otro servidor.
- El archivo lleva los tokens OAuth, así que sale **siempre cifrado** con una frase que se escribe dos veces (mínimo 12 caracteres): AES-256-GCM con clave scrypt, salt e IV aleatorios, metadatos autenticados (`src/cuentas-backup.js`, sin dependencias). Nombre: `sesion-<proveedor>-<etiqueta>-<fecha>.json`. Formato y reglas en `core/CONTRATOS.md` (C-20).
- Si la cuenta está asignada se exporta la credencial del proyecto, que es la más reciente (mismo criterio que «Liberar»).
- Importar crea siempre una cuenta nueva con su propia carpeta (si la etiqueta ya existe, «… (importada)»), escribe la credencial con tmp + 0600 + rename y comprueba si conecta: si sí queda «libre» con su email y plan; si no, queda para reconectar con «Continuar conexión» y se avisa. Frase incorrecta o archivo tocado: un único error genérico.
- API: `POST /api/cuentas/:id/exportar` `{frase}` y `POST /api/cuentas/importar` `{archivo, frase}` (tope 256 KB, 413 si se pasa), con la misma autenticación que el resto de `/api/cuentas`. La frase va en el cuerpo, no se guarda ni se registra; los eventos `cuenta.exportada`/`cuenta.importada` solo llevan id, etiqueta y proveedor.
- La interfaz avisa al exportar y al importar: no usar la misma sesión en dos servidores a la vez (al renovarse el token uno queda desconectado; tras migrarla, eliminarla del origen) y que el archivo es una credencial. Sin HTTPS, avisa además de que la descarga viaja sin cifrar por la red.
- `readBody(req, max)` acepta un tope propio (por defecto el de siempre, 2 MB).
- Pruebas: `test/cuentas-backup.test.js` (8: ida y vuelta, frase incorrecta, archivo manipulado, formato/versión/proveedor, frase corta, tamaño, nombre de descarga y prueba HTTP de exportar una cuenta asignada e importarla). Recorrido local en el navegador: descargar, importar con frase mala y buena.

## 2026-12-11 — «Qué hace ahora» en palabras bajo cada especialista

- Antes, mientras un especialista trabajaba solo se veía la animación. Ahora, debajo de ella, una línea dice qué está haciendo: «Editando xxx.html», «Copiando archivos a backup», «Modificando index.php y buscando coincidencias», «Instalando dependencias y compilando», «Reiniciando el servicio nginx». Orden completa en el título; al pulsar, las últimas 10 acciones del turno. `aria-live="polite"`.
- Dónde: lista de especialistas y aviso «está trabajando» del chat (`public/app.js`), celda bajo cada bot de `pool://specialists` y campo «HACIENDO AHORA» del inspector (`public/orquestador.*`), y etiqueta del nodo en marcha del mapa de tareas (`public/workflow.js`). Componente común `public/actividad.js`. Mismo sondeo que ya había. Service worker `v4-shell-v30`.
- `src/actividad.js` (puro, sin dependencias): herramientas de Claude (Read/Write/Edit/Grep/Glob/WebFetch/WebSearch/Task…), herramientas MCP del equipo (send_message, read_inbox, vault_*, task_*…) y órdenes de shell. Tokeniza respetando comillas, `$(…)` y heredocs; parte por `&&`, `||`, `;`, `|`; quita `sudo`, `VAR=x`, `timeout`, `nohup`, `rtk`, `npx`; entra en `bash -lc '…'` (Codex). Une las dos partes más relevantes sin repetir y recorta a 80 caracteres. Nunca pone secretos en la frase.
- `src/cli-vivo.js`: cada línea `herramienta` lleva `actividad`; nuevo `ahora(agentId)` y `terminar()`; los eventos de Codex (`item.*` command_execution/file_change/mcp_tool_call/web_search, `turn.completed`) ya no salen en crudo y acaban igual que los de Claude.
- API (campos nuevos, opcionales): `ahora` en `agents[]` de `/api/state` y `/api/orquestador`, en `/api/agents/:id/cli`, y mapa `ahora` en `/api/workflow/state`; `actividad` en las líneas. Contrato en `core/CONTRATOS.md` C-19.
- Respaldo con Groq opcional (`src/actividad-ia.js`), apagado por defecto: `actividadIA: true` (y `actividadIAPorMinuto`, 6). Solo órdenes largas que las reglas no saben leer; la frase por reglas sale primero; caché por hash; orden sin secretos (`limpiarSecretos`). Documentado en README.
- Pruebas: `test/actividad.test.js` (130: ~100 órdenes reales, secretos, herramientas, Codex, cli-vivo y respaldo sin red).

## 2026-12-11 — Versión de zynervox publicada como instalable

- `main` pasa a ser lo desplegado en zynervox (`chat-sistema` f338356): lo de contabo77 (baúl de cuentas, uso de Codex por cuenta, orquestador, métricas, colas por proyecto, `project_exec`) más el chat del sistema, LILIT por proyecto, PWA y el panel del proyecto.
- `install.sh`: crea `<data-dir>/cuentas` (750); `--chief-shell`, `--project-exec-helper` y `--project-executors` instalan los ayudantes root y sus reglas de sudoers (plantillas con `__USER__`, validadas con `visudo -cf` sobre un temporal, root:root 0440, idempotente). Nuevo `--system-chat`: el chat del sistema lanza cada turno con `sudo -n systemd-run` y su agente usa sudo libre, así que necesita `/etc/sudoers.d/<servicio>-sistema` (`systemd/codex-web-v7-sistema.sudoers`); sin la opción, el instalador comprueba si el usuario ya tenía ese sudo y lo dice. El resto (chat del sistema, LILIT, panel, PWA) se crea solo al arrancar.
- Lo propio de una instalación se sustituye por plantillas: `tools/project-exec.example.py` y `tools/project-executors.example.json` con marcadores `__…__` (en lugar del helper y la concesión de Zynerwaba) y se retira el manifiesto de hashes de su release. El instalador rechaza archivos con marcadores sin sustituir.
- Vuelve `test/board-datos.test.js`: `public/board-datos.js` sigue igual y la prueba pasa.

## 2026-12-10 — El panel muestra las skills sincronizadas de la cuenta

- En zynervox el panel salía sin skills aunque el proyecto «test» tiene las de la cuenta de Claude (docs, pdf, xlsx, deep-research, skill-creator…): el CLI las guarda en `skills/synced/<id>/<skill>/SKILL.md` y el panel solo miraba un nivel. Ahora baja hasta tres niveles y salta las carpetas ocultas del CLI (`.system`, `.bucket-*`). Las descripciones YAML entre comillas simples se leen bien (`''` → `'`).
- Prueba ampliada en `test/panel-proyecto.test.js`.

## 2026-12-10 — Tope de especialistas por proyecto

- `POST /api/internal/agents` (Jefe Maestro da de alta un especialista) contaba los especialistas de **toda la instalación** contra `cfg.maxAgents` (24). Ahora cuenta solo los del proyecto de quien lo pide: cada proyecto puede tener hasta 24 (o lo que diga `maxAgents`) y uno lleno no frena a los demás. Mensaje: «este proyecto ya tiene N especialistas y el tope por proyecto es M». Resuelve la deuda D-27.
- Lo que no cambia: crear especialistas a mano desde la web sigue sin tope (lo decides tú); los turnos simultáneos ya eran por proyecto (`max_turnos` o `maxConcurrentTurnsPerProject`) con el tope global `maxConcurrentTurns` protegiendo la máquina.
- Prueba en `test/mejoras.test.js` (con `maxAgents: 2`: el segundo alta en un proyecto se bloquea y otro proyecto sigue pudiendo crear).

## 2026-12-10 — Panel del proyecto en lugar del mapa de tareas

- Sobre el chat de Jefe Maestro ya no sale el mapa de tareas (sigue en «Trabajo y avisos», con el botón «Ver mapa»). En su lugar, el panel del proyecto (`src/panel-proyecto.js`, `GET /api/panel?projectId`), que solo lee:
  - Indicadores: **Te esperan** (pruebas + especialistas que preguntan o piden permiso; abre la checklist de LILIT), **Tareas abiertas** (en marcha, terminadas y falladas hoy; abre el mapa), **Gasto hoy** (7 días con barras y tope si lo hay; abre Gasto), **Éxito (7 días)** (% de tareas principales terminadas sin fallo y tiempo medio) y **Cuota** de la cuenta del proyecto (ventana más gastada y cuándo vuelve; abre Proveedor). Borde de color según estado.
  - Atajos: **Skills** del proyecto (leídas de `<session_dir>/skills`, `<ruta>/.claude/skills`, `<ruta>/.codex/skills` y `.claude/skills` del espacio de Jefe Maestro; solo nombre y descripción del SKILL.md), **Pedir a Jefe Maestro** (revisar fallos, qué falta, resumen de hoy, revisar el servidor) y **Operaciones** del proyecto (solo las concedidas en `/etc/codex-web-v7-project-executors.json`). Los atajos no envían nada: escriben el encargo en el cuadro para completarlo y mandarlo; las operaciones se piden a Jefe Maestro y siguen pasando por la concesión de `project_exec`.
  - Plegable a una línea con lo esencial (te esperan, abiertas, gasto, cuota); se recuerda en el navegador. En el teléfono empieza plegado. Si el chat es estrecho, los indicadores van en una fila que se desplaza.
- `teEsperaAgente()` en el servidor: misma regla para el anillo del avatar y para el panel.
- Service worker `v4-shell-v29`.
- Validación: `test/panel-proyecto.test.js` (3 pruebas) y comprobación HTTP en `test/mejoras.test.js`; recorrido local en escritorio y móvil con dos skills de prueba.

## 2026-12-10 — Mejoras gráficas y de productividad

Gráficas:
- Un solo nombre: `codex-web-v7` en título, manifest, notificaciones y por defecto en `config.js` (`cfg.nombre` sigue mandando). Cada servidor tiene color propio (`cfg.colorServidor`, o uno derivado del nombre) en `--servidor`: punto y franja de la marca, y franja superior en Sistema y Orquestador. `/sistema.html` y `/orquestador.html` se sirven con título «Sistema · <nombre>».
- Barra lateral de escritorio: la línea de estado va en su propia fila con tres cifras e icono (especialistas, trabajando/máximo, en cola); antes se partía en una columna estrecha.
- Estado de cada especialista en un anillo alrededor del avatar: verde trabajando, azul en cola, ámbar te espera (pide aprobación o pregunta) o sin cuota, rojo si falló su último trabajo, gris libre. `/api/state` añade `ultimo_turno` y `te_espera`. Ya no sale «sin area».
- Sistema y Orquestador usan la paleta y la letra de la página principal; comandos y salidas siguen en monoespaciada.
- Frases de LILIT con tildes, y los avisos dentro del parte ya no llevan su propio «Señor» (`frase(..., { sinTratamiento })`).
- Pantallas vacías útiles: sin chat abierto, «Hablar con Jefe Maestro»; proyecto sin especialistas, «Crear el primero».

Productividad:
- Responder desde la checklist (pestaña LILIT, «Pendiente de ti»): las pruebas que pide Jefe Maestro traen sus opciones (o «Probé y funciona» / «Falló») y una nota, y cierran el aviso (`POST /api/workflow/notice`). Los permisos y preguntas de un especialista se contestan con «Aprobar» / «Rechazar» o texto, que le llega como mensaje tuyo. «Ver lo que pide» muestra el contexto. El refresco no borra lo que estás escribiendo.
- Avisos al teléfono por proyecto: botón 🔔/🔕 en la pestaña LILIT. `push_subs.silenciados` guarda los proyectos silenciados de cada dispositivo; `avisar()` deduce el proyecto del aviso (o del especialista) y salta a quien lo silenció. API `GET /api/push/silenciados`, `POST /api/push/silenciar`.
- Dictado: botón 🎤 junto al de adjuntar, con el reconocimiento de voz del navegador; no aparece donde no existe.
- Encargos frecuentes: chips sobre el cuadro de escribir, por proyecto (tabla `atajos`, `GET/POST /api/atajos`, `DELETE /api/atajos/:id`). «＋ Guardar» guarda lo escrito; × lo borra. Sin guardados se ofrecen tres de ejemplo.
- Lo de hoy en el Estado: tareas terminadas hoy y gasto del día del proyecto, en la pestaña y de viva voz solo si cambió desde el último parte (`parte.hoy`, guardado en la marca).
- Resumen del día (`src/lilit-diario.js`, tabla `lilit_diario`): a la hora elegida (08:00 por defecto, «nunca» para apagarlo) deja por proyecto lo terminado, lo fallido, lo que te espera, lo que sigue en curso y el gasto de las últimas 24 h; sale arriba en la pestaña LILIT, con «Hacerlo ahora», y se avisa al teléfono solo de los proyectos con actividad. Empieza el día siguiente a la instalación (`diarioInicio`), para no mandar un aviso por proyecto de golpe al arrancar. Se redacta aquí, sin modelo externo. API `GET /api/lilit/diario`, `POST /api/lilit/diario/hora`, `POST /api/lilit/diario/generar`.
- Buscador: 🔍 en la barra lateral y en «Más». Busca en conversaciones y tareas (título, instrucciones y resultado) del proyecto abierto, con extracto resaltado; tocar un resultado abre el chat o la tarea. `GET /api/buscar?projectId&q` (mínimo 2 letras, `%` y `_` literales, 30 mensajes y 20 tareas).
- Service worker `v4-shell-v28`.
- Validación: `test/mejoras.test.js` (5 pruebas; la HTTP necesita Linux por las rutas absolutas) y recorrido en navegador local de escritorio y móvil: respuesta a una prueba cerrando el aviso, resumen del día, búsqueda, chips, dictado visible, anillos y nombre/color.

## 2026-12-10 — Estado por proyecto, solo novedades y checklist

- `src/lilit-parte.js` (nuevo): parte del proyecto abierto frente a lo ya contado, guardado en `lilit_visto` (por proyecto, en la base). Cuenta tareas que terminan, empiezan, fallan, te esperan o son nuevas; los pasos internos no. Avisos y quién trabaja solo si cambiaron. De otros proyectos, solo cuántas novedades y solo si crecieron.
- Checklist desde `work_tasks`: pendiente de ti (tareas que necesitan tu prueba y especialistas que piden aprobación o preguntan), en curso y hecho (últimas 15). Lo nuevo sale resaltado; tocar una fila abre la tarea o el chat.
- `lilit.auditar` y `lilit.actividad` aceptan `projectId`; lo de toda la máquina (gasto, sesión, máquinas de fuera) sale marcado como global. Resúmenes de Jefe Maestro filtrados por proyecto.
- API: `GET /api/lilit/parte?projectId`, `POST /api/lilit/parte/visto`; `GET /api/lilit?projectId` para la vigilancia automática.
- Validación: `test/lilit-parte.test.js` (6 pruebas) y recorrido en navegador: primer parte con todo lo del último día, segundo «Sin novedades», tarea terminada → solo «Terminó: …».

## 2026-12-10 — Móvil a una mano y PWA

- Página principal (≤900 px): barra inferior de 5 (Especialistas, Conversación, Equipo, Estado, Más); hoja «Más» con las acciones poco usadas, instalar la app y modo mano izquierda; pestañas del panel abajo; «Trabajo y avisos» a pantalla completa con Cerrar abajo; deslizar entre vistas; la barra se oculta con el teclado abierto.
- Sistema: barra inferior (Chats, Conversación, Registro, Ajustes); lista de chats y selectores como hojas inferiores; volver arriba a la izquierda; áreas seguras.
- Orquestador: barra inferior (Equipo, Costo, Cuentas, Actualizar); inspector como hoja al tocar un bot; Cuentas a pantalla completa con cerrar abajo.
- PWA: manifest con `id` y accesos directos; `sw.js` v27 cachea `movil.js`, `workflow.js`, Sistema y Orquestador; las tres páginas enlazan el manifest y registran el service worker.
- Validación: 360, 390, 768 y 1280 px sin desbordes horizontales; barra visible en móvil/tableta y oculta en escritorio; escritorio sin cambios visuales. Pruebas `sistema` + `lilit-resumen` 19/19.

## 2026-11-30 — Jefe Maestro autónomo

- Fuente: `/opt/codex-web-v7`, servicio del puerto 3213 / HTTPS 8446; alcance transversal autorizado por el usuario.
- Datos: migración aditiva de conversaciones, sesiones por canal, tareas/dependencias, checkpoints, avisos y salida por intento. Se conserva el historial previo.
- Orquestación: cola por tarea, resultados de dependencias, validación de cierre, reanudación tras pruebas humanas y recuperación mediante reconciliación de Jefe Maestro.
- MCP: `task_list`, `task_create`, `task_update` y `server_exec`; identidad y turno activo comprobados en la API.
- Interfaz: selector de conversaciones, bandeja persistente de atención/finalización, tareas con consola de comandos y resultados, sonido y navegación push al proyecto/tarea.
- Autoridad: Jefe Maestro automático para proyectos nuevos y migración del coordinador en proyectos existentes. Administración root mediante helper instalado y sudoers; especialistas por contrato.
- Pruebas: suite aislada `test/workflow.test.js` y recorrido HTTP/CLI determinista `test/workflow-http.test.js`; fixture visual independiente, sin credenciales productivas.

### Operación y reversión

Antes de actualizar se requiere copia SQLite consistente y árbol Git sin cambios versionados. La actualización se integra por avance directo conservando `encargos/`. El código puede revertirse con Git; las migraciones son aditivas. Para retirar la autoridad root se retira la regla sudoers y el helper. Para restaurar nombres/instrucciones anteriores se usa `work_chief_legacy` o la copia de seguridad. La restauración de la base requiere parar exclusivamente v7 y preservar primero el estado nuevo.

### Validación del despliegue

- Doce pruebas automatizadas correctas. La integración HTTP usa un CLI determinista, incluye tres especialistas, A y C independientes, B dependiente de A, entrega del resultado y cierre del trabajo padre.
- Navegador: selector de conversaciones, avisos naranja/verde, respuesta humana con reanudación y salida por tarea verificados sin errores JavaScript. Las pruebas visuales usaron una instancia y datos aislados.
- Despliegue de `0b1e801` en `/opt/codex-web-v7`; servicio activo en 3213 / HTTPS 8446. El servicio v6 permanece activo.
- Copia consistente anterior: `/var/backups/codex-web-v7/autonomy-20261130-131544` (19 proyectos, 29 agentes, 333 mensajes, 167 turnos). El directorio no se publica.
- Administración root del helper verificada con `id -u` ejecutado como el usuario de servicio.
- La autoprueba con el proveedor real falló por una sesión Claude caducada y no renovable. No se validó una ejecución real del modelo ni se declaró éxito; la tarea de autoprueba y su error quedan visibles en la bandeja. Hace falta reconectar la cuenta del proyecto desde Claudio. No se copian credenciales de otros servicios ni se sustituyen cuentas.
- La recepción push en un dispositivo físico no se probó. Requiere que el navegador/dispositivo esté suscrito; la bandeja persistente funciona sin esa suscripción.


## 2026-11-30 — Recuperar seleccion de proyecto eliminada
- /api/state recupera el primer proyecto activo si la seleccion guardada ya no existe o esta archivada, para que la interfaz actualice projectId antes de conectar proveedores.
- Validacion: peticion real con projectId eliminado, consulta de proveedores y sintaxis Node.


## 2026-11-30 — Prueba real de coordinacion con Codex
- Demo Hola Taller creada por Frontend y revisada por Verificador; tareas, conversaciones separadas y cierre automatico confirmados.
- Regresion: Jefe Maestro cierra el padre desde un turno workflow posterior; se exigen turno activo, subtareas completas y evidencia.
- HTML y boton comprobados con DOM simulado; renderizado visual no comprobado.


## 2026-11-30 — Bandeja lateral de conversaciones
- El botón Conversaciones reemplaza el desplegable y abre los chats del especialista en la barra lateral, con regreso a Especialistas y canales internos de solo lectura.
- Jefe Maestro permanece primero, antes de especialistas activos o con respuestas sin leer.
- La selección se reinicia al cambiar de especialista o proyecto.
- Validado en navegador real a 1440x1000 y 390x844: abrir bandeja, cambiar de chat, lectura interna, recuperar compositor, volver y cambiar especialista; sin errores JavaScript. Orden de Jefe Maestro comprobado frente a especialista trabajando.

## 2026-12-08 - Separacion de ejecucion por proyecto

- Planificador equilibrado, colas por proyecto y secuencialidad por agente.
- Limite por proyecto configurable, 10 por defecto; conserva limite global del VPS.
- Presupuesto diario por proyecto y validacion de limites en alta/edicion.
- Contadores sin truncar a 100 turnos; informes, gastos y cuotas por proyecto/proveedor.
- Migracion aditiva limites_proyecto; conserva registros anteriores.
- Validacion: 7 pruebas unitarias nuevas, 1 integracion HTTP nueva y 20 pruebas existentes, todas correctas en instancia aislada. CLI simulado, sin gasto de modelos.


## 2026-12-08 - Orquestador y metricas por proyecto

- Boton junto a Trabajo y avisos; panel independiente fijado al proyecto de origen.
- Seguimiento de agentes, tareas, cola, avisos, evidencias y salida; sin navegador remoto ni editor.
- Intentos persistentes con tiempos, uso y costes por proveedor/modelo; paralelismo sin duplicar total.
- Cache Codex normalizada; costes Claude por modelo; estimacion API Standard separada de datos informados y desconocidos.
- Los perfiles personalizados de Jefe Maestro sobreviven al reinicio.
- Validacion: 34 pruebas correctas en Linux aislado y revision visual desktop/mobile.


Despliegue verificado 2026-12-08: commit de codigo 7b2bfbe; 18 archivos contrastados por SHA-256, servicio activo, HTTPS y autenticacion comprobados. Reinicio tras drenar ejecuciones, sin cortar trabajos. Backup /var/lib/codex-web-v7/backups/orquestador-20261208-085706. Configuracion y 3 perfiles de jefe preservados. Lectura de metricas productivas validada para los 3 proyectos. Historico de USD incompleto marcado como parcial; no se inventan precios ni modelos.


## 2026-12-08 - Autonomia operativa de WhatsApp

Se incorpora project_exec con operaciones fijas y concesion por proyecto/agente/encargo, usando release revisado inmutable y helper root sin comandos libres. Jefe Maestro conserva su rol director. Reconciliacion administrativa acotada de tareas/perfiles, sin cambiar modelos ni borrar historial. Pruebas: 38 correctas en Linux, con permisos negativos e idempotencia; helper real UID 0 y preflight sin colisiones. Ver docs/WHATSAPP_AUTONOMIA.md.


## 2026-12-10 - Chat de sistema autonomo

- Boton Sistema junto a Orquestador: abre /sistema.html, un chat directo con un agente autonomo con root (sudo libre), sin proyecto ni especialistas.
- Por chat: proveedor (Claude o Codex), modelo, esfuerzo y cuenta; se guardan y se pueden cambiar entre mensajes. Historial de chats con renombrar y archivar.
- Cuentas: sesion de la instalacion, cuentas del pool y sesiones de proyectos. La conversacion vive en una carpeta fija del chat; la credencial se copia antes del turno y la renovada vuelve a su origen. Si una cuenta se queda sin cuota, el turno sigue con la siguiente del mismo proveedor (desactivable por chat).
- Cada turno corre en su propia unidad systemd-run, fuera del servicio: sobrevive a un reinicio de codex-web y se reengancha al arrancar.
- Registro: turnos (cuenta, modelo, esfuerzo, tokens, coste) y cada accion (comando, salida, codigo) en la base, JSONL diario en <dataDir>/sistema/registro y salida cruda por turno.
- Codex recibe el esfuerzo con -c model_reasoning_effort (solo en este chat; los especialistas no cambian).
- Pruebas: test/sistema.test.js, 11 correctas con un CLI falso (Claude y Codex, cambio de cuenta, credencial, detener, reenganche, HTTP).


## 2026-12-10 - LILIT resume en sencillo lo que responde Jefe Maestro

- Cada respuesta final de Jefe Maestro (fin de turno, no el correo a sus especialistas) se apunta en `lilit_resumenes` y se resume en segundo plano con Groq (gpt-oss-20b) en lenguaje no tecnico: que se hizo, como quedo y si necesita algo del usuario.
- Antes de enviarla se le quitan claves, tokens y contrasenas y se recorta. Sin clave, o si Groq falla tres veces, se guarda un extracto limpio del propio texto; el boton "Resumir con Groq" lo rehace.
- Boton Estado: tras la actividad, cuenta las respuestas nuevas de Jefe Maestro desde la ultima vez y las da por contadas. Con la voz de LILIT activa, las cuenta sola al llegar.
- Pestana LILIT: seccion "Jefe Maestro, en sencillo" con los ultimos resumenes. Al instalar no se resume el historial.
- Pruebas: test/lilit-resumen.test.js (6).

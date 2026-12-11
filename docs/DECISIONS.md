# Decisiones de desarrollo

## 2026-11-30 — Coordinación autónoma y conversaciones

Por instrucción del usuario, cada proyecto tiene Jefe Maestro como interlocutor único y coordinador autónomo. Los arquitectos existentes conservan su identidad e historial; si ya existe un especialista con ese nombre se promueve y se conserva el arquitecto anterior como especialista. El nombre y las instrucciones originales del coordinador se conservan en `work_chief_legacy` antes de aplicar el nuevo rol.

Jefe Maestro administra el servidor mediante `server_exec`, sin confirmaciones. El helper root `codex-v7-chief-shell` y su sudoers se instalan explícitamente; este permiso amplía la autoridad del usuario de servicio. La API expone la herramienta únicamente a un coordinador con un turno activo. Los especialistas siguen sujetos a sus contratos. La jaula anterior deja de aplicarse a Jefe Maestro. Es un cambio autorizado del modelo de autoridad, no aislamiento entre usuarios de sistema hostiles.

Las conversaciones entre parejas comparten un canal visible, pero cada participante tiene su propia sesión del proveedor por canal. El chat con el usuario y el historial interno ambiguo permanecen separados. La migración no elimina mensajes ni reutiliza la antigua sesión mezclada. `recordar` consulta el historial del usuario, y el vault sigue siendo del proyecto.

Las tareas y los intentos son distintos: encolar no es ejecutar y terminar un proceso no equivale a completar un trabajo. El cierre requiere resultado, evidencia y subtareas terminadas, y se confirma solamente cuando el proceso termina correctamente. Las dependencias son referencias a tareas preexistentes del mismo trabajo; no se pueden editar después, evitando ciclos. Encolar un intento y asociarlo a la tarea se realiza en una transacción.

Tras un reinicio, los intentos interrumpidos se remiten a Jefe Maestro para reconciliar sus efectos antes de repetirlos. Los permisos humanos no forman parte de este flujo; una solicitud de atención es una acción que requiere un dispositivo o intervención física. Su respuesta se persiste y reanuda la tarea. Los avisos destacados y push de finalización pertenecen a trabajos validados, no a turnos individuales.

La salida se conserva por intento en SQLite, con una cola de hasta 400 fragmentos de 16.000 caracteres por turno. El navegador pagina por cursor y conserva hasta 600 fragmentos en pantalla. Es un seguimiento acotado; los registros originales del CLI permanecen disponibles. No se implementan worktrees ni integración de PR en este cambio.

## 2026-12-08 - Colas independientes por proyecto

Cada proyecto usa su cola, limite de turnos (10 por defecto, configurable) y presupuesto diario. El limite global de la instalacion protege el VPS. El planificador prioriza proyectos con menos turnos activos y rota los empates. Selecciona un candidato por agente para evitar que mensajes repetidos oculten trabajo de otros equipos. Cada agente sigue ejecutando sus turnos de forma secuencial.

Los limites del proveedor se guardan por proyecto y proveedor en una tabla nueva. Los registros globales antiguos se conservan sin atribuirlos a cuentas que no pueden identificarse. Las sesiones, mensajes, tareas y credenciales existentes no cambian. Estado, gasto, informes y esperas de cuota siguen el proyecto seleccionado. La instalacion conserva un proceso compartido: no se aislan reinicios ni recursos del VPS.


## 2026-12-08 - Medicion por intento y vista de orquestacion

Se reutilizan los derivadores y nodos visuales del upstream cfe32e3, con un panel de seguimiento acotado al proyecto. Una API autenticada exige projectId valido y filtra en servidor. No se integra Chromium ni el editor: no son necesarios para orquestacion y metricas.

turn_runs es aditiva: conserva lanzamientos y esperas sin reescribir el historico. Se separan tiempo transcurrido de trabajo, union de ejecucion y suma de horas de agentes. Padres incluyen descendientes; el total se calcula directamente sobre intentos. El consumo puede llegar solo al final; la ausencia de dato no significa cero. Las membresias muestran USD equivalentes de API, no cargos, con tarifas fechadas por modelo exacto. Los perfiles personalizados no se reemplazan por instrucciones genericas al arrancar.


Despliegue verificado 2026-12-08: commit de codigo 7b2bfbe; 18 archivos contrastados por SHA-256, servicio activo, HTTPS y autenticacion comprobados. Reinicio tras drenar ejecuciones, sin cortar trabajos. Backup /var/lib/codex-web-v7/backups/orquestador-20261208-085706. Configuracion y 3 perfiles de jefe preservados. Lectura de metricas productivas validada para los 3 proyectos. Historico de USD incompleto marcado como parcial; no se inventan precios ni modelos.


## 2026-12-08 - Autonomia operativa de WhatsApp

Se incorpora project_exec con operaciones fijas y concesion por proyecto/agente/encargo, usando release revisado inmutable y helper root sin comandos libres. Jefe Maestro conserva su rol director. Reconciliacion administrativa acotada de tareas/perfiles, sin cambiar modelos ni borrar historial. Pruebas: 38 correctas en Linux, con permisos negativos e idempotencia; helper real UID 0 y preflight sin colisiones. Ver docs/WHATSAPP_AUTONOMIA.md.


## 2026-12-10 - Chat de sistema con root sin confirmaciones

Peticion expresa del usuario: un chat fuera de proyectos y especialistas, autonomo y con control total del servidor; la autenticacion se deja como esta porque solo se entra por la red privada. El agente corre como el usuario del servicio con sudo libre, sin jaula, en una unidad systemd-run propia para no cortarse si reinicia codex-web. Todo queda registrado en la base, en un JSONL diario y en la salida cruda de cada turno; un agente con root puede borrar registros locales, asi que el registro deja constancia pero no es a prueba de manipulacion. La sesion vive en una carpeta fija por chat y la credencial de la cuenta se copia y se devuelve, para cambiar de cuenta sin perder el hilo. Ver src/sistema.js.


## 2026-12-10 - LILIT envia a Groq la respuesta de Jefe Maestro

LILIT tenia como regla no mandar a Groq contenido del trabajo. El usuario pidio que el boton Estado explique en lenguaje sencillo lo que responde Jefe Maestro, y eso exige enviar su texto. Se hace solo con la respuesta final de Jefe Maestro, pasada antes por ocultarSecretos (claves privadas, tokens conocidos, Bearer, password=..., credenciales en URL y cadenas largas aleatorias) y recortada a 9000 caracteres. Rutas, nombres de servidores y detalles tecnicos si salen: es lo que se resume. Sin clave LILIT sigue funcionando con un extracto. Ver src/lilit-resumen.js.


## 2026-12-10 - Movil a una mano y PWA

Peticion del usuario: usar la web desde el telefono, instalada como app y con una sola mano. Por debajo de 900 px lo que se toca a menudo baja al tercio inferior: barra de navegacion abajo (Especialistas, Conversacion, Equipo, Estado, Mas), las acciones poco usadas van a una hoja "Mas" que sube desde abajo, y en Sistema y Orquestador la lista de chats, los ajustes, el inspector y Cuentas tambien son hojas inferiores con Cerrar abajo. Mano derecha por defecto; la opcion de mano izquierda refleja botones y se guarda en el navegador. Deslizar cambia de vista; la barra se esconde solo cuando el teclado esta abierto de verdad (el area visible encoge), porque en iPhone un foco por codigo no abre el teclado. El escritorio no cambia. Sistema y Orquestador se abren en la misma ventana cuando la app esta instalada o en movil, con boton de volver arriba. Manifest con id y accesos directos (Estado, Chat, Trabajo, Sistema); el service worker cachea las tres paginas para abrir sin red, pero /api/ nunca. Ver public/movil.js.


## 2026-12-10 - Estado de LILIT por proyecto y sin repetir

Peticion del usuario: el aviso de estados por proyecto, con checklist, y sin dar las mismas noticias siempre. Lo ya contado se guarda en la base por proyecto (lilit_visto) y no en el navegador, para que valga en el movil y en el ordenador y tras recargar. Solo se marca como contado cuando se pulsa Estado o "Marcar como visto"; abrir la pestana no. La checklist sale de las tareas de Jefe Maestro (work_tasks) y no de una lista aparte, para no tener que mantener dos cosas. De los otros proyectos solo se dice una cifra y solo cuando crece: con trece proyectos, contarlos todos seria volver al ruido. Ver src/lilit-parte.js.


## 2026-12-10 - Mejoras graficas y de productividad

Peticion del usuario: aplicar las trece mejoras propuestas, documentadas y con commit. Decisiones: el color de cada servidor sale de cfg.colorServidor o, si no esta, de un tono derivado del nombre, para distinguir instalaciones sin configurar nada. El resumen del dia se redacta en el propio servidor con los recuentos (sin Groq): es un recuento, y asi no sale contenido del trabajo. Los avisos por proyecto se silencian por dispositivo (push_subs.silenciados) y no por usuario, porque no hay usuarios: el telefono decide lo que quiere oir. Las respuestas desde la checklist usan los caminos que ya existian (resolver el aviso de Jefe Maestro, o un mensaje normal al especialista), sin estados nuevos. El dictado usa el reconocimiento del navegador: en Chrome el audio lo transcribe Google; donde no existe, el boton no aparece. La autenticacion no se toca.


## 2026-12-10 - Panel del proyecto en lugar del mapa en el chat

El usuario vio que el mapa de tareas sobre el chat de Jefe Maestro no le servia y eligio indicadores y atajos (opcion A). El mapa no se borra: se queda en Trabajo y avisos. Los atajos escriben el encargo en el cuadro en vez de enviarlo, porque cada envio arranca un turno con coste y asi se puede completar o descartar. Las operaciones del proyecto no se ejecutan desde el boton: se le piden a Jefe Maestro, y siguen pasando por la concesion de project_exec del administrador; el panel solo muestra las concedidas. Las skills se leen de disco (nombre y descripcion) en cada consulta, sin cache ni tabla: instalar o quitar una skill se ve al momento.


## 2026-12-10 - El tope de especialistas es por proyecto

El usuario pidio que el limite de especialistas se aplique por proyecto: se contaba en toda la instalacion (deuda D-27). Se mantiene una sola clave, maxAgents (24 por defecto), ahora con sentido por proyecto, sin tope global adicional: lo que protege la maquina es el limite de turnos simultaneos, no el numero de especialistas dados de alta. Las altas a mano desde la web siguen sin tope.


## 2026-12-11 - Exportar el baul de sesiones con credenciales, cifrado

El usuario trabaja con unas 15 cuentas y necesita llevarlas a otro servidor sin volver a iniciar sesion en cada una; confirma que los dos servidores nunca usan la misma cuenta a la vez (si lo hicieran, al renovarse una el otro podria perder el acceso). El archivo da acceso a todas las cuentas, asi que siempre va cifrado (scrypt + AES-256-GCM) con una contrasena que elige el usuario y que no se guarda; no hay opcion de exportar sin cifrar. Importar nunca pisa una cuenta existente salvo que se elija, y nunca una asignada a un proyecto. Como la web no pide autenticacion (decision del usuario: solo se entra por su red privada), cualquiera en esa red podria exportar con una contrasena suya; queda registrado como evento baul.exportado. Las conversaciones no van en el baul.


## 2026-12-11 - Resumen en vivo con Groq de lo que hace el especialista

El usuario pidio ver, junto a la animacion de "esta trabajando", un resumen del analisis tecnico en curso; eligio la opcion de un modelo barato (Groq) frente a traducir comandos por reglas o pedirselo al propio agente. Amplia la excepcion de 2026-12-10: ademas de la respuesta de Jefe Maestro, a Groq salen los ultimos comandos que lanza un especialista (nunca su salida), pasados por ocultarSecretos. Solo mientras alguien mira y con ritmo acotado (8 s por especialista).


## 2026-12-11 - Pestaña Avance: % real solo cuando se mide, si no estimado y dicho

El usuario quiere saber si esperar o intervenir durante descargas, compilaciones y copias. Claude y Codex no entregan la salida de un comando hasta que termina, asi que el progreso que pintan curl o git no llega. Se mide por fuera con /proc (solo lectura): % real cuando se ve un archivo recorriendose, actividad de CPU y disco para detectar atascos (2 min quieto), y una estimacion por tiempo segun lo que tardo ese tipo de comando antes, marcada como estimada y con tope del 95 %. Avance pasa a ser la pestaña por defecto, como pidio el usuario.


## 2026-12-11 - Respuestas sugeridas por Groq en vez de encargos fijos

El usuario prefiere respuestas que se escriban segun la pregunta del agente y que no aparezca nada si no pregunta. Groq recibe el ultimo mensaje del agente (con ocultarSecretos), una vez por mensaje. Las respuestas solo se escriben en el cuadro: enviar sigue siendo decision del usuario. Los encargos guardados no se borran, solo dejan de mostrarse. El banner de trabajo queda solo para lo que exige intervenir (pruebas pendientes).

## 2026-12-11 - Consola libre en el modo editor

El usuario pidio una consola interactiva sin restricciones ("el terminal es libre"). Se le aviso de que el servicio corre como rocky con sudo sin contraseña, asi que la consola equivale a root para quien llegue a la pagina por la red privada; lo acepto. Lo que si se impone: los archivos del editor no salen de la carpeta del proyecto, y el WebSocket solo se acepta si el Origin es la propia aplicacion (evita que otra web abra una consola desde el navegador del usuario). No se toco la autenticacion de la aplicacion.

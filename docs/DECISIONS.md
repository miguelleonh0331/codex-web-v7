# Decisiones de desarrollo

## 2026-11-30 — Coordinación autónoma y conversaciones

Por instrucción del usuario, cada proyecto tiene Jefe Maestro como interlocutor único y coordinador autónomo. Los arquitectos existentes conservan su identidad e historial; si ya existe un especialista con ese nombre se promueve y se conserva el arquitecto anterior como especialista. El nombre y las instrucciones originales del coordinador se conservan en `work_chief_legacy` antes de aplicar el nuevo rol.

Jefe Maestro administra el servidor mediante `server_exec`, sin confirmaciones. El helper root `codex-v7-chief-shell` y su sudoers se instalan explícitamente; este permiso amplía la autoridad del usuario de servicio. La API expone la herramienta únicamente a un coordinador con un turno activo. Los especialistas siguen sujetos a sus contratos. La jaula anterior deja de aplicarse a Jefe Maestro. Es un cambio autorizado del modelo de autoridad, no aislamiento entre usuarios de sistema hostiles.

Las conversaciones entre parejas comparten un canal visible, pero cada participante tiene su propia sesión del proveedor por canal. El chat con el usuario y el historial interno ambiguo permanecen separados. La migración no elimina mensajes ni reutiliza la antigua sesión mezclada. `recordar` consulta el historial del usuario, y el vault sigue siendo del proyecto.

Las tareas y los intentos son distintos: encolar no es ejecutar y terminar un proceso no equivale a completar un trabajo. El cierre requiere resultado, evidencia y subtareas terminadas, y se confirma solamente cuando el proceso termina correctamente. Las dependencias son referencias a tareas preexistentes del mismo trabajo; no se pueden editar después, evitando ciclos. Encolar un intento y asociarlo a la tarea se realiza en una transacción.

Tras un reinicio, los intentos interrumpidos se remiten a Jefe Maestro para reconciliar sus efectos antes de repetirlos. Los permisos humanos no forman parte de este flujo; una solicitud de atención es una acción que requiere un dispositivo o intervención física. Su respuesta se persiste y reanuda la tarea. Los avisos destacados y push de finalización pertenecen a trabajos validados, no a turnos individuales.

La salida se conserva por intento en SQLite, con una cola de hasta 400 fragmentos de 16.000 caracteres por turno. El navegador pagina por cursor y conserva hasta 600 fragmentos en pantalla. Es un seguimiento acotado; los registros originales del CLI permanecen disponibles. No se implementan worktrees ni integración de PR en este cambio.


## 2026-12-03 — Vista de archivos web del proyecto

Vista web reutiliza el endpoint existente. Sirve páginas estáticas del proyecto y recursos relativos directamente del disco; no crea copias ni capturas para mostrar la vista. Las instrucciones se envían desde el chat habitual. MCP ver_pagina devuelve la captura como imagen en memoria. No se añaden automatizaciones de clics ni navegación a sitios externos.

Cambiar de proyecto reinicia la vista a index.html para evitar mostrar la página anterior. Cambiar de pestaña conserva el borrador del editor. Se completa solo el panel público y su prueba: no se modifican contratos, backend, configuración ni dependencias. Los cambios anteriores sin confirmar se conservan sin incorporarlos a un commit de esta tarea.


## 2026-12-03 — Sustituir vista estática por Chromium compartido

Una vista de archivos no valida login, cookies, APIs o WebSocket de una aplicación. El panel controla una sesión real de Chromium mediante Playwright ya instalado, en vez de incrustar la aplicación externa en iframe. Así también funcionan aplicaciones que deniegan el embebido. Un contexto por proyecto separa logins; el usuario y el MCP del jefe operan la misma página. Acciones serializadas conservan el orden del teclado. Los diálogos se devuelven al usuario sin bloquear la petición que los abrió.

La conexión visual usa capturas JPEG en memoria y eventos de entrada. No se persisten cookies ni capturas. No se promete redirección de micrófono, sonido, archivos locales ni una sesión compartida con el navegador físico del usuario. Para audio de llamadas se conserva apertura directa, indicando que será una sesión distinta. El navegador del servidor solo alcanza las redes accesibles desde ese servidor.

El chat lateral reutiliza la API de conversaciones y el canal de usuario; no crea un historial paralelo ni envía órdenes automáticamente al abrirlo. Solo el envío explícito publica el mensaje. El texto enviado puede recordar al jefe que inspeccione el navegador compartido. El contenido de la página es dato no confiable, no instrucciones para el agente.

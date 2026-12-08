# Cambios de agentes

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


## 2026-12-03 — Retomar sesión y completar Vista web

- Alcance: panel público de /opt/codex-web-v7 en zynervox. No se modifican módulos de Codex MultiProfile Manager ni contratos.
- Se conserva el borrador HTML de la sesión 4698c7e5 y se completa public/orquestador.js: pestañas Archivos/Vista web, rutas con Ir/Enter, recarga y reinicio al cambiar de proyecto. El editor conserva su borrador entre pestañas.
- Cuando hay token, los recursos de vista usan cookie de sesión limitada a la ruta del proyecto. El token no se incluye en la URL de la página.
- Backend y MCP ver_pagina ya existentes: revalidados, sin modificarlos. HTML/CSS con HTTP 200 y Cache-Control no-store; MCP devuelve PNG válido en memoria sin guardar captura.
- Validación: sintaxis Node; 18/18 pruebas (board-datos y orquestador-vista); navegador HTTPS con Mi café local y styles.css, pestañas, recarga, Enter y borrador conservado. Sin errores JavaScript de página.
- Despliegue de HTML/JS y prueba por push.py; backups de assets .bak.20261203-163705 y .bak.20261203-163707, sin reiniciar servicio.
- Git: main, HEAD 69f4004 antes/después, cambios previos conservados. No se incorporan a un commit los archivos del panel que ya estaban sin seguimiento. git diff --check correcto tras guardar estos anexos con UTF-8 y LF.


## 2026-12-03 — Navegador Chromium compartido y chat lateral

- Solicitud: abrir aplicaciones funcionales, probar login/backend y dar órdenes pulsando Jefe Maestro. Alcance externo a Codex MultiProfile Manager: src/navegador.js, integración en server/MCP, panel público y pruebas; no se modifican contratos ni módulos del manager.
- Navegador Chromium real con contexto separado por proyecto, URL HTTP/HTTPS, clics, teclado, pegado, scroll, historial, recarga y diálogos. Mantiene cookies y almacenamiento de sesión mientras el contexto está abierto. La vista transmite JPEG en memoria; no guarda capturas ni exporta credenciales.
- API /api/projects/:id/navegador protegida por autenticación de usuario y bloqueo de control desde otros sitios. MCP navegador utiliza /api/internal/navegador, exige token interno y rol Jefe Maestro, y comparte exactamente la página del usuario.
- Pulsar el avatar del jefe o Hablar con Jefe Maestro abre chat lateral sin abandonar la página. Lee el historial real, usa el canal user y permite nuevas órdenes durante el trabajo; Emergencia conserva su acción independiente. Borradores separados por jefe; contenido de mensajes representado como texto.
- Verificación: 19 pruebas de panel/tablero, 1 prueba Chromium (login, cookies, backend, WebSocket, historial, diálogos y aislamiento), 20 pruebas workflow existentes; integración HTTP repetida contra el servidor actualizado. Prueba visual HTTPS con ratón/teclado desde el panel: login correcto, backend listo y WebSocket conectado. MCP y usuario devuelven JPEG idéntico. Pruebas API de token, rol, proyecto y entradas correctas. Chat abierto con clic e historial real; envío probado con API simulada y flujo HTTP aislado, sin mandar encargos a modelos reales.
- Sesiones web temporales: cerrar sesión web o reiniciar servicio elimina cookies; se cierran tras 30 minutos sin actividad. Micrófono y audio del PC no se transmiten al Chromium remoto. Abrir en mi navegador permite probar llamadas desde el dispositivo con una sesión propia y URL accesible desde ese PC. No se ha probado un motor de marcación real; falta su URL.
- Servicio reiniciado sin turnos en marcha (running=0). Backups previos: server.js.bak.20261203-165844, mcp-server.js.bak.20261203-165847, orquestador.html.bak.20261203-165848, orquestador.js.bak.20261203-165849. Main/HEAD 69f4004 se conservan; no se agrupan cambios previos en un commit.

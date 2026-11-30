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

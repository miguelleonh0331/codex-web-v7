# Cómo trabajar en codex-web-v7

Instrucciones para Claude Code en este repo. Breves a propósito: se leen en cada turno.

## Qué es
Sistema agéntico web: Orquestador, Jefe Maestro, especialistas con contrato y jaula, y el modo
Sistema (agente con acceso total y navegador propio). Node puro (≥22.5, CommonJS, `node:sqlite`),
**sin dependencias**: no añadas paquetes npm. Producto: `README.md`, `proyecto.md`, `ENTREGA.md`.
Historial de cambios: `docs/CHANGELOG_AGENT.md`.

## Memoria del proyecto
Si existe el skill **documentador** (PC del usuario), su ficha `codex-web-v7` tiene el estado
actual, los pendientes y las instalaciones: léela al empezar («documentador, retoma codex-web-v7»)
y actualízala al terminar una tarea.

## Vocabulario
- **MADRE FUENTE**: el GitHub con el código fuente (`origin`, `miguelleonh0331/codex-web-v7`).
  Este repo es su copia de trabajo.
- **MADRE LOCAL**: la instalación de este PC (`C:\Users\migue\codex-web-local`, puerto 3300).
Usa siempre estos dos nombres al hablar con el usuario.

## Flujo: local → GitHub → instalaciones
1. Cambia aquí, con pruebas y una entrada en `docs/CHANGELOG_AGENT.md`.
   Si cambia la interfaz, sube la versión de caché en `public/sw.js` (`v4-shell-vNN`).
2. Pruebas: `node --test`. En Windows excluye `test/workflow-http*` y `test/project-queues-http*`.
   `test/puntos.test.js` puede fallar bajo carga: repítelo solo antes de darlo por roto.
3. Commit y push a `main` solo con las pruebas en verde.
4. Instalaciones (siempre `--ff-only` y con respaldo de la base antes):
   - **MADRE LOCAL: siempre al día con MADRE FUENTE, sin preguntar** (autorización permanente del
     usuario). Tras subir un cambio, actualízala y reiníciala en la misma tarea. Ambas deben
     quedar iguales.
   - Servidores: solo tras la palabra exacta «procede», que vale para esa acción.

## En el PC del usuario (Windows)
- Antes de node/npm en PowerShell: `. E:\MADRE\CORE\tools\dev-env.ps1`. En Bash no hay node.
- **MADRE LOCAL**: `C:\Users\migue\codex-web-local` (http://127.0.0.1:3300/). Su `app\` es un
  clon de ESTE repo local y tiene un cambio propio sin commit en `public/workflow.js` que hay
  que conservar (stash → pull --ff-only → stash pop).
  Para actualizarla: respaldo de `datos\v4.db` (`VACUUM INTO` en `datos\respaldos\`), comprueba
  que ningún chat trabaja (si trabaja, espera o avisa), actualiza y reinicia solo su `node.exe`
  (el de `node\node.exe`, con `V4_CONFIG` y logs como en `abrir.ps1`, sin abrir ventana).
  **Arráncalo fuera del árbol de procesos de Claude** (`Invoke-CimMethod Win32_Process Create`
  con `cmd /c set V4_CONFIG=… && node src/server.js >> logs`): si lo lanzas con `Start-Process`
  desde tu sesión queda como hijo de la app de Claude y muere cuando la app se cierra o se
  actualiza (pasó el 2026-12-19). Comprueba que su padre/abuelo sea `WmiPrvSE.exe`.
  Para probar, levanta otra instancia en otro puerto (p. ej. 3299) con datos temporales.

## Reglas
- Commits: con la identidad de los commits anteriores (`git log -1 --format='%an <%ae>'`),
  añadiendo solo los archivos tocados (nunca `git add -A`), y el mensaje termina con
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Comandos de red (push, SSH) siempre con tiempo máximo (en PowerShell: `Start-Job` +
  `Wait-Job -Timeout`). No dejes al usuario esperando minutos sin avisar.
- Secretos: nunca muestres ni subas `config.json` (authToken, bridgeToken), credenciales de
  cuentas ni llaves SSH. Escribe dónde están, no lo que valen. La clave de administrador
  (Cuentas y modo Sistema) vive solo como hash en `<datos>/secretos/admin.json` de cada
  instalación (`node src/admin-clave.js`): nunca en el repo, tests, changelog ni memoria.
- Producción: no borrar nada, no tocar la autenticación, no usar Tailscale funnel.
- Navegador de Sistema: el agente nunca escribe contraseñas (el usuario inicia sesión con
  «🔑 Iniciar sesión»); nada de trucos contra la detección de bots ni CAPTCHAs.

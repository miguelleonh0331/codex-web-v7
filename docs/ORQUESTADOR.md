# Orquestador por proyecto

El botón junto a Trabajo y avisos abre `/orquestador.html?projectId=<id>` en otra pestaña. El ID queda fijo aunque el usuario cambie de proyecto en la pestaña principal. La API autenticada `GET /api/orquestador` exige un proyecto válido, sin recurrir al primero de la lista.

El panel muestra agentes por estado, trabajos y subtareas, cola, avisos, evidencias y salida registrada. Es una vista de seguimiento: no incorpora navegador remoto, editor de archivos ni instalación de Chromium. `board-datos.js`, `node3d.js` y Three.js proceden de codex-web-v7 cfe32e3554bac2c21b5920bafee3f8fe4bd47601; la vista y métricas se adaptan a esta instalación. Three.js se sirve localmente con su licencia incluida.

## Tiempo

- Cada lanzamiento crea un registro `turn_runs`. Los reintentos conservan registros separados; la espera de cuota no cuenta como ejecución.
- Tiempo activo del proyecto: unión de intervalos de ejecución, sin duplicar agentes simultáneos.
- Horas de agentes: suma de todos los intervalos.
- Cada trabajo: primera ejecución propia o de sus descendientes hasta `done`/`cancelled`; mientras siga abierto incluye espera, revisión y pruebas humanas. Antes de ejecutar muestra Sin iniciar. El cierre usa la fecha persistente del cambio de estado, no la hora de consulta.
- Los trabajos incluyen subtareas; el total del proyecto se calcula directamente sobre ejecuciones, no sumando las filas de trabajos.
- El histórico anterior usa los tiempos disponibles en `turns`. Reintentos anteriores, consumo no informado y turnos interrumpidos pueden ser parciales. No se reconstruyen datos ausentes.

## Tokens y dinero

Claude conserva `modelUsage` del proveedor con consumo y coste por modelo, incluidos resultados con error si el CLI informa el uso. Codex descuenta la caché del total de entrada antes de almacenarlo para evitar contarla dos veces.

Las tarifas Codex son Standard en USD por millón de tokens, consultadas el 2026-12-08. Se aplican solo a modelos exactos con tokens separados de entrada, salida, lectura y escritura de caché. Los modelos desconocidos, defaults no confirmados y caché histórica sin desglose quedan sin valoración. Las tarifas se mantienen explícitamente en `src/orquestador-metricas.js`; no se actualizan por scraping ni se equiparan alias.

Fuentes: https://developers.openai.com/api/docs/pricing?latest-pricing=standard&latest-pricing-expanded=true&site_locale=en y https://developers.openai.com/api/docs/models/gpt-6-sol .

El panel distingue USD informados por el CLI de USD estimados. Son equivalentes de API, no cargos de la membresía. Un total parcial usa ≥ e informa los registros sin datos; cero informado es distinto de un coste desconocido. El consumo aparece al cerrar cada intento, mientras el contador de tiempo sí avanza durante la ejecución. Las estimaciones no incluyen herramientas facturables, otros niveles de servicio, impuestos ni suplementos por contexto largo. El planificador y los presupuestos existentes conservan su semántica.

## Despliegue y reversión

Preparación local, pruebas aisladas en Linux, validación de hashes previos, pausa de nuevos lanzamientos y espera de las ejecuciones activas. Backup de código, configuración y SQLite consistente antes de sustituir archivos. Mantener perfiles y sesiones: el arranque deja de sobrescribir instrucciones personalizadas del jefe.

Para revertir: drenar, restaurar solamente los archivos anteriores del backup y reiniciar. La tabla `turn_runs` es aditiva y puede permanecer. No restaurar la base antigua sobre actividad posterior.

Pruebas: métricas de paralelismo, caché, costes desconocidos, múltiples modelos, reintentos, cierre, aislamiento HTTP, autenticación, persistencia de perfiles, regresiones de workflow/colas y revisión visual en escritorio/móvil con agent-browser.

# Delegación operativa de Zynerwaba

El usuario autorizó instalar y publicar Zynerwaba, manteniendo a Jefe Maestro como director sin programación. La herramienta administrativa anterior era exclusiva del jefe, por lo que el especialista no podía ejecutar lo que el jefe debía delegar. Los avisos y la memoria convirtieron ese bloqueo técnico en peticiones repetidas de un operador y un custodio externos.

`project_exec` permite al especialista Despliegue Nativo ejecutar exclusivamente `preflight`, `install`, `publish`, `start` y `status`. La autorización exige identidad y turno activos, mismo proyecto, tarea propia y pertenencia al encargo autorizado o a sus descendientes. No se amplía `server_exec` a especialistas ni se permiten comandos libres. La concesión administrativa vive en `/etc/codex-web-v7-project-executors.json`, fuera del alcance de la API de perfiles.

El helper root `/usr/local/sbin/codex-v7-project-exec` comprueba IDs y acciones, usa entorno limpio, excluye credenciales y restauraciones, bloquea operaciones concurrentes y comprueba hashes/propiedad del release revisado en `/opt/codex-web-project-exec/<release>/release`. El release se prepara localmente, se publica como artefacto y permanece root:root sin escritura de agentes. `npm_config_ignore_scripts=true` impide hooks de instalación de dependencias. Los cambios posteriores del repositorio no modifican el release privilegiado; requieren una nueva revisión técnica.

El preflight conserva el destino SQL, CREATE estricto, ausencia de colisiones y protección de recursos ajenos. El recuento de cuentas administrativas ajenas no permite modificarlas ni es una nueva solicitud de autorización para los recursos dedicados ya encargados. El helper no ofrece una terminal root, SQL libre, credenciales, eliminación de datos ni restauraciones.

## Instalación en otro servidor

El repositorio solo trae plantillas: `tools/project-exec.example.py` (helper con marcadores `__PROJECT_ID__`, `__AGENT_ID__`, `__RELEASE__`, `__SERVICE__`, `__RUNTIME_DIR__`, `__APP__`) y `tools/project-executors.example.json` (concesión con `__TASK_ID__`). Los identificadores reales, el release y su manifiesto de hashes son propios de cada servidor y no se versionan. Una vez sustituidos y revisados:

```bash
sudo ./install.sh ... --project-exec-helper /ruta/helper-revisado.py \
                      --project-executors /ruta/project-executors.json
```

El instalador rechaza archivos con marcadores sin sustituir, instala el helper en `/usr/local/sbin/codex-v7-project-exec` (root:root 0755), la regla `tools/codex-web-project-exec.sudoers` para el usuario del servicio (validada con `visudo`) y la concesión en `/etc/codex-web-v7-project-executors.json` (root:root 0644). Sin ellos `project_exec` responde «sin delegación operativa» y el resto del sistema funciona igual.

`tools/reconcile-whatsapp-autonomy.js --apply` es una reparación administrativa puntual con transacción e idempotencia, ligada a los identificadores de la instalación donde se aplicó; no forma parte de la instalación y en otro servidor se detiene con «Identidad de proyecto discrepante». Exige cero ejecuciones activas, verifica las identidades, conserva rutas/modelos e historial, añade la referencia de autorización a tres perfiles, inicia contextos nuevos y reconcilia únicamente los avisos y tareas afectados. No simula una prueba humana ni marca el despliegue como completado. Las memorias y el contrato documental se actualizan por el flujo local-first y se respaldan antes del despliegue.

Validación: 37 pruebas de regresión/autorización en Linux, más una prueba de reconciliación e idempotencia en Linux y Windows. Pruebas reales del helper: UID 0, rechazo de otro proyecto y de `credentials`, preflight sin colisiones y ninguna modificación de bases o servicios de WhatsApp durante esa comprobación.

Reversión: drenar, retirar la concesión/sudoers y restaurar el código previo. Conservar SQLite actual e historial; la reanudación de tareas no se revierte restaurando una base antigua sobre actividad posterior. La política anterior y la base consistente se guardan en el backup del despliegue. Esta reparación no supone que las verificaciones HTTPS/login/Meta del producto ya estén terminadas.

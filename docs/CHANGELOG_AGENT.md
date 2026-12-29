# Cambios de agentes

## 2026-12-29 — quotum.org a prueba en Sistema (apagado por defecto)

- Proveedor nuevo «quotum (prueba)» en el chat de Sistema, con cuenta por API key. Solo aparece si `config.json` tiene `"quotum": true`; los especialistas no pueden usarlo y la cuenta no se asigna a proyectos.
- `src/quotum-puente.js`: traductor entre Claude Code y el formato «chat» de OpenAI, solo en 127.0.0.1. No guarda la clave, manda las llamadas de una en una, espera si quotum está ocupado y, si se acaban los tokens gratis, lo dice sin insistir.
- **Acotado:** el agente trabaja en `<datos>/pruebas-quotum` con herramientas de archivos, sin shell, sin navegador y sin configuración de proyecto. Comprobado con el Claude Code real y un quotum falso que intentaba salir: leer y escribir fuera, leer la clave y ejecutar comandos quedan denegados.
- El gasto se calcula con su precio normal desde el 2027-01-01, aunque los tokens gratis no se cobran.
- **Pruebas:** `test/quotum.test.js`. Caché `v4-shell-v93`.

## 2026-12-25 — «La copia de aquí caducó» en vez de «sesión caducada»

- El aviso habla de la sesión guardada en esa instalación, no de la cuenta, que puede seguir funcionando en otra. Al pasar el ratón dice qué hacer. Si la usa otra instalación solo sale «en uso en …».
- **Equipo, quién la usa:** al entrar en un equipo, las cuentas libres de aquí ya no tapan con una fecha más reciente el «en uso» de otra instalación, y de lo que usa cada una manda lo que dice ella misma. Antes una cuenta en uso podía verse libre y acabar usándose en dos sitios. Comprobado también contra `32c5d7f`, la versión de los servidores.
- **Pruebas:** `test/sincronizar-cuentas.test.js` y `test/cuentas-reconectar.test.js`. Caché `v4-shell-v92`.

## 2026-12-25 — «Probar cuentas» dice con quién se sincroniza

- El resultado indica con qué instalaciones se ha puesto al día y cuáles no respondieron. Si no está unida a ninguna, lo dice y señala «⇄ Equipo»: antes parecía que había buscado en los servidores.
- **Pruebas:** `test/sincronizar-cuentas.test.js`. Caché `v4-shell-v91`.

## 2026-12-25 — Sistema: borrar chats

- **🗑 en cada chat** de la lista de Sistema, también en los archivados. Pide confirmación y borra para siempre la conversación, los turnos, los adjuntos y la carpeta del chat. Mientras el agente trabaja no se puede: hay que detenerlo antes.
- **Lo que queda:** el registro diario (con textos recortados), los respaldos de la base y el gasto de las cuentas por API key, para que borrar no reinicie el límite del día. Lo que el agente hizo en el equipo no se deshace.
- `DELETE /api/sistema/chats/:id`.
- **Pruebas:** `test/sistema.test.js` y recorrido en el navegador con chats inventados. Sin probar en Linux. Caché `v4-shell-v90`.

## 2026-12-25 — Cuentas: saber cuál funciona y sincronizar solo esa

- **Causa de las cuentas caducadas a la vez:** la consulta de cuota de Codex (cada 2 minutos) renovaba las sesiones vencidas. El permiso de renovación es de un solo uso: con la misma cuenta en varias instalaciones, todas competían y solo una se quedaba con la buena. Ahora se consulta con una copia sin ese permiso y nunca se renueva; solo lo hace el CLI al trabajar.
- **«Probar cuentas»** en Orquestador → Cuentas: cada una sale como «funciona», «caducada» o «sin comprobar», sin gastar cuota. También lo anotan los turnos. En Sistema, las caducadas y las que usa otra instalación se ven en la lista y no se eligen solas.
- **Equipo:** la sesión que funciona sustituye a la caducada en las demás, nunca al revés; la anterior se guarda como `.anterior`. Una cuenta usada desde Sistema queda reservada mientras dura el turno. Al quitar una instalación, sus cuentas dejan de verse «en uso» allí. Detalle: `docs/SYNC_BAUL.md`.
- **Compatible** con instalaciones sin actualizar, pero esas siguen renovando al consultar: para que el arreglo valga del todo, hay que actualizar todas las que comparten cuentas.
- **Pruebas:** `test/sincronizar-cuentas.test.js` y recorrido con dos instalaciones y el Codex real contra un proveedor falso (0 renovaciones). Sin probar con cuentas reales ni en Linux. Caché `v4-shell-v89`.

## 2026-12-25 — El gasto de Claude ya no se cuenta varias veces

- **Fallo:** al continuar una conversación, el CLI de Claude (desde 2.1.277) informa del coste de toda ella, no del turno. MADRE lo sumaba entero en cada mensaje: el gasto por especialista y proyecto salía inflado y los topes diarios saltaban antes de tiempo.
- **Arreglo** (`src/consumo.js`): se guarda el último total de cada conversación (`sesion_consumo`) y se resta. Vale para especialistas y Sistema, con suscripción o con API key, y también para el reparto por modelo de las métricas.
  - Las conversaciones que ya estaban abiertas parten de su último turno guardado.
  - A un CLI anterior, que ya informaba de un solo turno, no se le resta nada: se distingue por los tokens del turno.
  - Un turno que falla e informa de cero no borra el total.
- **No se corrige lo ya guardado:** los turnos anteriores conservan su coste inflado. El tope diario queda bien al día siguiente.
- **Pruebas:** `test/consumo.test.js` y conversaciones de tres mensajes con el CLI real contra un servidor falso. Sin cambios de pantalla: sigue la caché `v4-shell-v88`.

## 2026-12-25 — Cuentas por API key: Claude y DeepSeek de pago

- **Qué hay:** en Orquestador → Cuentas se crean cuentas «API key (de pago)» de Claude y de DeepSeek. Se asignan a un proyecto o se eligen en Sistema como las demás. DeepSeek es un proveedor nuevo (`src/proveedores/deepseek.js`) que usa el mismo programa Claude Code contra su dirección compatible.
- **La clave** (`src/claves.js`) se escribe en un campo oculto y queda en `cuentas/<id>/session/clave.json`. No se devuelve por la API, no se copia al proyecto ni al chat y no sale al exportar el baúl ni en el equipo.
  - El CLI la pide con `apiKeyHelper` (`src/leer-clave.js`): así no está en el entorno de los comandos del agente ni en la línea de órdenes. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` no sirve: fuerza el modo de permisos «default» y el agente deja de ser autónomo.
  - Si el agente llega a leer el archivo, se tapa en chats, registros y salida cruda. **No es una barrera:** un agente con consola puede leerla. Conviene una clave solo para MADRE y con poco saldo.
- **Límites, siempre puestos:** por turno y por día. Al lanzar se aparta el máximo del turno (`gasto_claves`) y al terminar se cambia por lo real; varios turnos a la vez no se saltan el límite. Un turno puede pasarse en lo que cueste su última respuesta.
- **Nunca de suscripción a pago sin pedirlo:** ni al agotarse la cuota, ni si la cuenta elegida desaparece, ni por defecto. Desde una de pago tampoco se cambia sola.
- **Coste real por turno:** al continuar una conversación, el CLI (desde 2.1.277) informa del total de toda ella; para estas cuentas se resta lo anterior (`sesion_consumo`). El de DeepSeek se calcula con su tarifa (hora punta incluida), porque el CLI le pone un precio inventado.
- **Pruebas:** `test/claves.test.js` y recorrido con el CLI real contra un servidor falso, con claves inventadas. No se ha usado ninguna clave real ni se ha llamado a DeepSeek o Anthropic. Sin probar en Linux. Caché `v4-shell-v88`.

## 2026-12-25 — Sesión de una cuenta caducada: aviso claro y «Reconectar»

- **Fallo:** en una instalación dejaron de funcionar todas las cuentas a la vez. Tenían copias de sesiones que otra instalación ya había renovado; el permiso de renovación es de un solo uso y las demás copias dejan de valer. En pantalla salía el error del CLI, en inglés y repetido, y la única salida era borrar la cuenta y crearla otra vez.
- **Aviso:** en especialistas y en Sistema dice qué cuenta es, qué pasó y qué hacer, con un botón que lleva a Cuentas. El error original va al final. Lo escribe `explicarSesion` (`src/cuentas.js`); los dos chats reconocen su primera línea para poner el botón.
- **«↻ Reconectar» en Cuentas:** vuelve a iniciar sesión sin soltar la cuenta de su proyecto.
  - Se hace en una carpeta limpia (`session-nueva`): si se cancela no se pierde nada, y el CLI no ve la credencial anterior.
  - Al terminar, la sesión nueva se copia a la cuenta y al proyecto que la usa. Si se entra con otro correo, no se cambia nada y se dice.
  - Con equipo activo, la cuenta que usa otra instalación se reconecta allí.
- Las cuentas que parecen caducadas salen marcadas con ⚠.
- **Error repetido:** si lo caducado es la cuenta de Jefe Maestro, ya no se le despierta para revisar el fallo (repetía el mismo error); se avisa al usuario. Si cae un especialista, sí se le avisa.
- **Para que no vuelva a pasar:** cada instalación con su propio inicio de sesión, o el baúl en equipo. Exportar el baúl y usar las dos copias a la vez acaba así.
- **Pruebas:** `test/cuentas-reconectar.test.js`, `test/workflow.test.js` y recorrido en el navegador con cuentas inventadas (el enlace y el código salen; el último paso, autorizar una cuenta real, no se probó). Caché `v4-shell-v87`.

## 2026-12-24 — CLI de Sistema con clave y avisos del dictado

- **CLI de Sistema:** con clave de administrador puesta y la sesión cerrada (o caducada a los 30 min), la consola decía «conexión cerrada» sin más. Ahora pide la clave antes de conectar; si se cancela, lo dice y Enter la vuelve a pedir.
- **Dictado 🎤:** solo avisaba de dos errores y los demás se callaban. Ahora explica cada uno: sin micrófono conectado, sin permiso, sin https, sin servicio de transcripción o sin sonido.
- El dictado sigue dependiendo del navegador; no está comprobado dentro de una ventana WebView2 (Centro de control).
- **Pruebas:** `test/dictado.test.js`. Caché `v4-shell-v86`.

## 2026-12-24 — La CLI en Windows es una consola real

- **Fallo:** en Windows la consola era `cmd.exe` con tuberías. `claude` no arrancaba y, al borrar una letra, desaparecía de la pantalla pero se ejecutaba igual (`UNODOS` salía `UNOXDOS`). Tampoco había flechas, Ctrl+C ni tildes.
- **Arreglo:** `src/pty-puente.ps1` abre una consola real (ConPTY, incluida en Windows 10 1809 o posterior) con el PowerShell 5.1 del sistema. Sin módulos nativos ni nada que instalar. Habla con node por una tubería con nombre, no por stdin: `powershell.exe` se queda con lo que le llega por ahí.
  - Se quita el «ignorar Ctrl+C» que la consola heredaba de quien arrancó node.
  - Se quitan el eco local y el aviso «consola sin pty».
- **Teclas (Windows y Linux, CLI y modo editor):** Ctrl+V pega y Ctrl+C copia si hay texto seleccionado; si no, corta el programa.
- Si la conexión se corta de golpe, el shell se cierra al momento.
- **Linux tras Apache:** la CLI da 404 si el `ProxyPass` no lleva `upgrade=websocket` (Apache 2.4.47 o posterior). No es un fallo de este código.
- **Pruebas:** `test/pty-windows.test.js` (solo corre en Windows). Caché `v4-shell-v85`.

## 2026-12-23 — Diagramas dibujados en el chat

- **Para qué:** el usuario pide «grafícame el flujo de la llamada» y ve un dibujo, no un texto largo. Vale para especialistas, Jefe Maestro y Sistema, con Claude y con Codex.
- **Cómo:**
  - skill `assets/skills/diagramas` y una regla corta en `src/habitos.js`: el agente responde con un bloque `mermaid`, leyendo antes el código real, diciendo las fuentes y marcando lo no confirmado;
  - `public/diagramas.js` dibuja esos bloques en los dos chats, con los colores del tema, y añade Ampliar, Copiar, PNG y Código. Si el diagrama está mal escrito, se ve un aviso y el texto.
- **Seguridad:** el texto viene de un modelo. Mermaid va en modo `strict` y el resultado se pone como imagen (`<img>`), donde el navegador no ejecuta nada.
- **Librería:** Mermaid 13.0.0 (MIT) en `public/vendor/`, sin CDN; se carga solo con el primer diagrama. Guarda los colores en el `style` del SVG: si se quita, sale en negro.
- **Quitarlo:** `skillsBase: ['ponytail']` en la configuración deja a los agentes sin la skill nueva ni la regla (la copia ya sembrada en la carpeta de sesión se borra a mano).
- **Pruebas:** `test/diagramas.test.js` y recorrido en el navegador: flujo, secuencia, tablas, estados, uno mal escrito y uno malicioso. Caché `v4-shell-v84`.

## 2026-12-21 — Permisos de contrato: solo se cambia el dueño de lo que el servicio no puede escribir

- **Qué pasaba:** al empezar el turno de un especialista, todo lo de root dentro de sus rutas de contrato pasaba al usuario del servicio, aunque ya se pudiera escribir por ACL. En soundhound habría cambiado 1822 elementos de `/opt/zynervoxv2-source-soundhound`, carpeta que comparten dos MADRE por ACL.
- **Ahora:** `src/permisos-contrato.js` busca solo lo de root que el servicio no puede escribir (`find ! -writable`, que cuenta grupos y ACL), y la orden de root filtra igual con `setpriv` antes del `chown`.
- **Pruebas:** `test/permisos-contrato.test.js`, y en Linux real (Rocky 9) con una carpeta temporal: lo cerrado se repara, lo que tiene ACL y lo de otros usuarios queda igual, y los enlaces no se siguen.

## 2026-12-20 — Mando: un corte suelto de la red ya no deja la MADRE desconectada 5 minutos

- **Qué pasaba:** al primer fallo al hablar con el mando (un corte de Tailscale de unos segundos), la MADRE olvidaba la dirección y no la volvía a buscar hasta pasados 5 minutos. Mientras, no enviaba ni recibía nada. Se vio en MADRE LOCAL el 2026-12-20.
- **Ahora:** un fallo suelto conserva la dirección y se reintenta a los 30 s. Solo tras 3 fallos seguidos se vuelve a buscar el mando, y enseguida.
- **Pruebas:** `test/mando.test.js` comprueba las dos cosas, y que tras el corte vuelve a conectar en la vuelta siguiente.


## 2026-12-20 — Conexión con el «mando»: las aprobaciones de todas las MADRE en el móvil

- **Para qué:** el mando es una PWA aparte, en amd_detecter y solo por Tailscale, que reúne en una bandeja lo que cada instalación espera de ti. Desde el móvil apruebas, rechazas o escribes, y la respuesta se aplica en su MADRE como si la hubieras dado aquí.
- **Qué se envía (solo aprobaciones):**
  - la prueba o el plan de Jefe Maestro que encabeza cada proyecto (se contestan de una en una, como en la web, y se indica cuántos quedan en cola);
  - un especialista que pide permiso y sigue esperando (las frases de LILIT, `PIDE_APROBACION`);
  - un chat de Sistema que pide permiso.
- **Cómo se aplica:** por la misma vía que los botones de la web:
  - `workflow.resolveNotice` para pruebas y planes;
  - un mensaje tuyo al especialista (`POST /api/agents/:id/messages`);
  - `sistema.enviar` para el chat de Sistema.
- **Cómo se conecta:** `src/mando.js` sincroniza cada 8 s.
  - Modo `mando: 'auto'`: solo si la máquina está en una red Tailscale; la dirección es `https://<mandoHost>.<red>.ts.net:<mandoPuerto>` (por defecto `amdetecter`, `8444`).
  - `mandoUrl` fija la dirección y `mando: false` lo apaga.
  - Sin red o sin mando no hace nada y vuelve a buscar cada 5 min.
  - En las pruebas automáticas nunca busca el mando real.
- **Seguridad:**
  - Cada instalación crea su token en `<datos>/secretos/mando.json` (0600). La primera vez queda «por aceptar» hasta que la aceptas desde el móvil.
  - Lo interno (ids para aplicar) no sale de la máquina.
- **Estado:** `/api/health` incluye `mando: {conectado, estado, ultima}`.
- **Pruebas:**
  - Nuevo `test/mando.test.js`: qué se recolecta, las palabras de cada respuesta, la dirección, el token, el ciclo completo con un mando falso y que sin mando no rompe nada.
  - Recorrido con el mando real en local y una MADRE de prueba: alta aceptada desde el móvil, petición de aprobación en la bandeja y «Aprobar» con nota. Al Jefe Maestro le llegó «Aprobado, adelante. …» y el mando lo marcó como hecho.

## 2026-12-20 — «✓ Aprobar todos» en «Versiones»

- **Para qué:** dar por revisados de una vez todos los turnos pendientes de un proyecto, en vez de abrir y aprobar uno por uno.
- **Cómo:**
  - El botón está junto al contador «n turnos sin revisar» y pide confirmación.
  - Solo cambia la marca a «✓ revisado»: no toca archivos ni hace commit.
  - Los turnos descartados siguen descartados. Las vueltas atrás y los otros proyectos no cambian.
  - Al terminar se refrescan «Versiones», los botones «Revisar cambios» del chat y la barra «Historial» del proyecto.
- **Por dentro:**
  - Ruta `POST /api/puntos/revisar-todos {projectId}`, con el acceso normal. Devuelve `{aprobados, sinRevisar}` y deja el evento `punto.revisado` con `accion: 'aprobar-todos'`.
  - Método `Store.aprobarPuntosPendientes`.
  - Caché `v4-shell-v83`.
- **Pruebas:**
  - Dos casos nuevos en `test/revision.test.js`: la base y la ruta HTTP.
  - Recorrido en una instancia aparte con 3 turnos pendientes: confirmación, los 3 en «✓ revisado», sin contador y la barra del proyecto actualizada.

## 2026-12-20 — Borradores: lo escrito sin enviar se guarda en el servidor

- **Para qué:** lo que escribes en el chat de Sistema o en el de un especialista (Jefe Maestro incluido) ya no se pierde al recargar o cerrar la página. Además te sigue entre dispositivos: empiezas en el PC y lo terminas en el móvil.
- **Cómo funciona:**
  - Hay un borrador por chat. Se guarda 0,7 s después de dejar de escribir, y también al ocultar o cerrar la página (`keepalive`).
  - Al abrir un chat se carga el suyo.
  - **Otros dispositivos:** al volver a la pestaña o a la ventana, o al pulsar en el cuadro, trae la última versión si no has tocado el tuyo. Nunca pisa lo que estás escribiendo.
  - Lo escrito en Sistema sin chat abierto pasa a ser el borrador del chat que se crea al enviar.
  - **Al enviar:** el servidor borra el borrador en cuanto acepta el mensaje, para que no reaparezca en el otro dispositivo.
- **Cambio de comportamiento:** en el chat de los especialistas, el texto ya no pasa de un especialista a otro al cambiar. Cada uno conserva el suyo.
- **Por dentro:**
  - Tabla `borradores` (clave `agente:<id>` o `sistema:<id>`, máximo 100 KB, solo texto; los adjuntos sin enviar no se guardan).
  - Rutas: `GET/PUT /api/agents/:id/borrador` con el acceso normal, y `GET/PUT /api/sistema/chats/:id/borrador`, detrás de la clave de administrador como el resto de Sistema.
  - `public/borradores.js` es común a las dos páginas. Caché `v4-shell-v82`.
- **Pruebas:**
  - Nuevo `test/borradores.test.js`: base, HTTP, y la lógica del navegador (cargar, guardar al escribir, cambiar de chat, otro dispositivo, no pisar, al salir, enviar, chat creado al enviar).
  - Un caso nuevo en `test/sistema.test.js`.
  - **Recorrido en una instancia aparte**, con dos pestañas como dos dispositivos:
    - en Sistema: escribir, recargar, verlo en la otra pestaña, cambiarlo allí, que aparezca aquí al pulsar en el cuadro, y enviar con el borrador vacío en las dos;
    - en Jefe Maestro: escribir y recargar.
  - En ese recorrido se vio que dos pestañas visibles a la vez no avisan de que «vuelves», y por eso se añadieron también el foco de la ventana y el del cuadro.

## 2026-12-20 — Hábitos comunes: rtk, búsqueda con rg, ponytail y estilo cavernícola para todos

- **Por qué:** la auditoría de herramientas, hecha en solo lectura en MADRE LOCAL, contabo77, contabo44 y soundhound, encontró lo siguiente:
  - **`rg`:** Codex ya trae el suyo (`.../codex-path/rg`) y lo usa mucho; en contabo77, 3.821 veces con 5 fallos. No hace falta instalarlo.
  - **fd:** los agentes lo intentaban y no existe (31 veces en contabo77).
  - **rtk:** solo funcionaba en soundhound. En MADRE LOCAL está instalado, pero `detectRtk` solo miraba rutas de Linux, y el modo Sistema nunca lo mencionaba.
  - **ponytail y caveman ultra:** no estaban activos por defecto en ningún sitio.
- **Nuevo `src/habitos.js`:** reglas comunes a especialistas y Sistema.
  - **Reconocimiento con rtk:** en Windows sin `rtk ls`, porque allí no hay `ls`. Porcentajes medidos en soundhound: `ls` −77 %, `read -m 80` −95 %, `read -l aggressive` −82 %.
  - **Búsqueda:** Codex con `rg -n <patrón> <ruta>` y `rg --files`, siempre con una ruta (sin ella, `rg` lee la entrada estándar y se cuelga). Se avisa de que no hay `fd` ni ast-grep y de que no se escriba python para buscar o leer. Claude usa sus herramientas Grep y Glob.
  - **Estilo cavernícola ultra** (`cfg.cavernicola`, activo por defecto): las reglas de la skill `ultracave`, que solo se activa a mano, con sus excepciones (seguridad, acciones irreversibles, preguntas y todo lo que queda escrito).
  - **Skills por defecto** (`cfg.skillsBase`, por defecto `['ponytail']`): se copian de `assets/skills` a la carpeta de sesión del CLI (`CLAUDE_CONFIG_DIR` o `CODEX_HOME`). No pisan una copia que ya exista.
- **Especialistas:** el bloque de economía de contexto suma la regla D (búsqueda) y después el estilo. Las skills se siembran al empezar cada turno.
- **Sistema:**
  - Con Claude, los hábitos van en `--append-system-prompt`.
  - Con Codex van en el `AGENTS.md` de su `CODEX_HOME`, reescrito en cada turno: el prompt de sistema solo le llega en el primer mensaje, y así también lo ven los chats ya empezados.
  - rtk va delante en el PATH.
- **rtk en Windows:** `detectRtk` busca en la carpeta de winget (`WinGet\Packages\rtk-ai.rtk_*`, `WinGet\Links`) y en el PATH.
- **Bug corregido:** en Windows, el PATH se unía con `:` en `runner.js` (rtk) y en `proveedores/codex.js`. Rompía la primera entrada del PATH de cada turno de Codex; ahora usa `path.delimiter`.
- **Pruebas:**
  - nuevo `test/habitos.test.js`;
  - un caso nuevo en `test/sistema.test.js` (AGENTS.md de Codex, prompt de Claude, ponytail);
  - las comprobaciones de rtk de `test/selftest.js` apuntan a `habitos.js`.

## 2026-12-20 — Sistema: botón «🗜 Compactar», también con Codex

- **Para qué:** el chat de Sistema no podía compactarse de ninguna forma. Ahora el botón **🗜 Compactar** de la barra (junto a Renombrar) resume la conversación para liberar contexto. El agente conserva lo importante y sigue en el mismo hilo.
- **Cómo:**
  - **Claude:** `/compact` sobre la sesión del chat, como en los especialistas, sin el navegador.
  - **Codex:** `codex exec` no sabe compactar (un `/compact` lo tomaría como un mensaje normal). Por eso se usa su **app-server** (`initialize` → `thread/resume` → `thread/compact/start`) con la credencial de la cuenta del chat, el mismo protocolo que ya usa la consulta de cuota. Corre dentro del servicio y se espera al aviso de que el turno terminó, con un máximo de 15 min.
  - Probado contra el Codex real 0.174 con un `CODEX_HOME` vacío y sin cuenta: los métodos existen y aceptan los parámetros (con un hilo inventado responde «no encontrado»).
- **Mientras compacta:** el chat cuenta como trabajando y no admite mensajes. Lo tapa la misma capa animada que la de los especialistas. La barra de estado dice **COMPACTANDO mm:ss** y queda por encima de la capa con **Detener**, que también para la de Codex. Al terminar sale «Conversación compactada», o «No se pudo compactar: motivo» si falla. El hilo nunca se pierde.
- **El botón está apagado** si el chat no tiene conversación con su proveedor actual, si el agente trabaja o si el chat está archivado.
- Si el servicio se reinicia en mitad de una compactación de Codex, esta queda como interrumpida y el chat se libera.
- **Por dentro:**
  - Columna `tipo` en `sistema_turnos`; las bases anteriores se migran solas.
  - `Sistema.compactar()` y `_compactarCodex()`; ruta `POST /api/sistema/chats/:id/compactar`.
  - Los estilos de la capa pasan a `public/compactando.css`, compartido por las dos páginas.
  - Caché `v4-shell-v81`.
- **Pruebas:**
  - En `test/sistema.test.js`: Claude, Codex, fallo, hilo perdido, rechazos, Detener, reinicio, migración y HTTP. El CLI falso ahora imita también el app-server.
  - En `test/compactando.test.js`: la interfaz.
  - Recorrido en una instancia aparte (3299) con el CLI falso: botón, capa, contador, Detener por encima, fin y botón de vuelta.
- **Pendiente:** con este mismo camino se puede arreglar que los especialistas de Codex no se compacten solos (deuda D-41). Su app-server informa la ventana de contexto (`modelContextWindow`).

## 2026-12-20 — El chat de un especialista se bloquea mientras compacta

- **Para qué:** al compactar, el especialista resume su conversación y durante ese rato no responde. Antes no se notaba nada más que un mensaje suelto.
- **Cómo se ve:** mientras corre la compactación, su chat queda tapado por una capa animada con el texto «Compactando la memoria». La animación es un anillo que gira y unas líneas de conversación que se aprietan hacia el centro. Debajo dice cuánto lleva y de cuántos tokens venía.
  - Sirve igual para la compactación automática (al pasar el umbral) y para la del botón.
  - Lo de debajo no se puede tocar, tampoco con el teclado (`inert`). Lo escrito sin enviar no se pierde.
  - La cabecera queda fuera de la capa, así que **Parar** sigue a mano.
  - Al terminar, la capa se va sola y aparece el mensaje «Contexto compactado: X → Y».
  - Con «reducir movimiento» activado en el sistema, la animación queda quieta.
- **Límite:** solo bloquea la compactación **en marcha**. Una que espera cupo o cuota puede tardar mucho y no bloquea el chat.
- **Corregido de paso:** el botón Compactar borraba su propio icono al pulsarlo.
- Servidor: `store.compactacionDe(agentId)` y el campo `compactando` en cada especialista del estado. Interfaz: `pintarCompactando` en `public/app.js`, la capa en `index.html` y los estilos `.compactando`/`cmp-*`. Caché `v4-shell-v80`.
- Pruebas: `test/compactando.test.js`. Recorrido en una instancia aparte (3299) con una compactación simulada: la capa aparece y bloquea, el contador avanza, la capa desaparece al terminar y el chat vuelve. Comprobado en escritorio y en móvil.

## 2026-12-19 — Sistema: «🖥 Vista web», tu web a la derecha del chat

- **Para qué:** la parte derecha de Sistema quedaba vacía. Ahora puedes ver y navegar ahí la web que estás desarrollando, al lado del chat, sin abrir otra ventana.
- **Cómo se usa:** el botón **🖥 Vista web** de la barra abre un panel a la derecha.
  - Escribe la dirección y pulsa Ir: vale `localhost:5173`, solo `5173`, `http://127.0.0.1:8080` o `https://miweb.com`. Lo local va por http y lo demás por https.
  - **↻** vuelve a cargar, **↗** abre la web en una pestaña nueva y **×** cierra el panel.
  - El separador se arrastra, o se mueve con las flechas, para cambiar el ancho.
  - **Cada chat recuerda su web.** El panel abierto y su ancho valen para todos y se recuerdan al recargar.
  - En móvil no aparece.
- **Seguridad:** solo carga la dirección que escribes tú; el agente no la cambia.
  - Solo `http`/`https`: se rechazan `javascript:`, `data:`, `file:` y similares.
  - El iframe va aislado (`sandbox` sin `allow-top-navigation`), así que la web no puede sacar a Sistema de su página. Comprobado con una web que lo intenta.
- **Límites:**
  - Las webs que prohíben mostrarse dentro de otra página (Google, Gmail, bancos…) salen en blanco: para esas está **↗**.
  - Si Sistema va por https (por ejemplo contabo77 por su dominio), el navegador bloquea dentro una web `http`, y se avisa de ello.
  - En una web de otro origen, **↻** vuelve a la dirección escrita, porque la página en la que estés no se puede leer.
- Todo está en la interfaz: `public/sistema-vista.js` y `public/sistema.html`, más dos líneas en `sistema.js`. El servidor no cambia. Caché `v4-shell-v79`.
- Pruebas: `test/sistema-vista.test.js`. Recorrido en una instancia aparte (3299) con una web de prueba de dos páginas: carga, navegación interna, ancho guardado, reapertura al recargar, una web por chat, dirección peligrosa rechazada y panel oculto en móvil.

## 2026-12-19 — Los modelos de Codex salen de tu cuenta: aparecen los astra y el sol nuevo

- **El problema:** la lista de modelos de Codex estaba escrita a mano (`gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6.2-sol`). No salían `gpt-6.3-astra`, `gpt-6.2-astra` ni `gpt-6-astra`. Además el modelo por defecto era `gpt-6.1-sol`, y Sistema lo enviaba tal cual al crear un chat, así que los chats nuevos usaban un sol viejo.
- **La solución:** `src/proveedores/codex.js`, con `modelosPara(cfg)`.
  - El propio Codex CLI descarga los modelos que la cuenta puede usar en `<CODEX_HOME>/models_cache.json`.
  - Se lee el cache más reciente de las sesiones de la instalación: la propia, las de las cuentas del pool y las de los proyectos.
  - Se ofrecen los visibles (`visibility: "list"`), en el orden de prioridad que da OpenAI.
  - **Por defecto: el `sol` de versión más alta**, hoy `gpt-6.2-sol`.
  - Un modelo nuevo aparece solo, sin tocar el código.
  - Si no hay ningún cache, se usa una lista de respaldo. Un cache roto se ignora.
- Lo usan las dos interfaces, el selector de modelo del especialista y el de Sistema, a través de `proveedores.disponibles(cfg)`.
- Los chats y especialistas que ya tenían `gpt-6.1-sol` guardado lo conservan hasta que se cambie en su selector.
- Pruebas: `test/codex-modelos.test.js`, más `selftest.js` actualizado.

## 2026-12-18 — Las aprobaciones salen dentro del chat y de una en una

- **Dentro del chat.** La prueba (o el plan) que Jefe Maestro espera de ti sale en una tarjeta **debajo de la conversación**, encima del cuadro de escribir: la pregunta, los botones de respuesta cerrada («Funciona», «Da error 500»…), un cuadro para escribir otra respuesta y «Enviar y continuar». Para un plan: «Aprobar y ejecutar», «Pedir cambios» (con su texto) y «Cancelar». Ya no hace falta abrir «Trabajo y avisos». Lo que estás escribiendo no se pierde cuando el panel se refresca. El panel viejo sigue ahí, con las mismas respuestas.
- **De una en una.** Por proyecto, solo **la aprobación más antigua sin responder** está activa; las demás esperan detrás y salen cuando contestas la anterior. Antes llegaban hasta tres a la vez y cada respuesta chocaba con las otras (cada una decidida sin conocer el resultado de la anterior). Lo impone el servidor (`src/workflow.js`: `cabeza`, `empujarCabeza`, `en_espera`): contestar una que no es la primera da error, y el aviso al teléfono (push) y el sonido solo salen para la que toca contestar. Cancelar o parar la tarea de la primera pasa a la siguiente. «Cerrar avisos atascados» (mantenimiento) sigue pudiendo cerrar cualquiera. Los avisos de error o de bloqueo no hacen cola.
- Cambios menores: el banner dice «Una prueba necesita tu respuesta (y N más en cola)»; en el panel las que esperan salen atenuadas, sin botones; el plan que está en cola lo dice bajo su mensaje y no muestra botones hasta su turno. Columna nueva `pushed_at` en `work_notices` (lo anterior queda como ya avisado). Cache `v4-shell-v78`.
- Pruebas: cuatro nuevas en `test/workflow.test.js` (cola, planes, proyectos distintos, migración) y `test/aprobacion-chat.test.js`.

## 2026-12-18 — Tareas «una sola vez» y Jefe Maestro puede parar a un especialista

- **Programadas «una sola vez, dentro de N minutos»** (1 a 10080, es decir 7 días): «revisa el servicio en 10 minutos», «lanza el análisis en 5». Sale en el primer minuto en que ya toca (el reloj mira cada minuto), una sola vez, y queda en la lista del panel *Programadas* como historial («ya se ejecutó»). Si el servidor estaba parado y pasó más de 1 h de su hora, no se lanza y se anota. «Ejecutar ahora» sobre una pendiente la gasta. Respeta cupo y topes de gasto como las demás; el resultado llega como aviso y queda en el chat. Máximo 10 pendientes por proyecto. Columnas nuevas `ejecutar_en` y `creada_por` en `programadas` (migración automática).
- **Herramientas nuevas de Jefe Maestro** (solo él; el servidor lo comprueba y lo bloquea en turnos de plan o de revisión): `programar_una_vez`, `programar_lista`, `programar_cancelar` (solo las de una sola vez de su proyecto) y `parar_especialista`. Un turno lanzado por una programada no puede programar otras (regla de siempre: sin cadenas).
- **`parar_especialista`** (nombre o id, con motivo obligatorio): detiene el turno en curso del especialista, descarta lo que tenía en cola y su tarea queda cancelada (igual que el botón *Parar* del usuario). Límites: solo su proyecto, no a sí mismo ni a Jefe Maestro, máximo 10 paradas por hora y proyecto. **Siempre deja rastro y avisa**: mensaje de sistema en el chat del especialista, evento `agente.parado_por_jefe` con el motivo y notificación push urgente «Jefe Maestro paró a X».
- El panel *Programadas* tiene la opción «una sola vez, dentro de…» y marca las que pidió Jefe Maestro. El prompt de Jefe Maestro y las etiquetas de actividad conocen las herramientas. Cache `v4-shell-v77`.
- Pruebas: `test/programadas.test.js` (dos nuevas), `test/jefe-herramientas.test.js` (herramientas, permisos, topes y la ruta `/api/internal/workflow` con un turno en marcha) y `test/jefe-http.test.js` (de punta a punta con el servidor real; solo Linux, como `workflow-http`).

## 2026-12-18 — Clave de administrador: cuentas y modo Sistema

- Nueva capa sobre el token de la API (`src/admin.js`): lo que solo debe hacer el administrador pide una clave. Cubre el botón **Cuentas** (lista, crear, borrar, asignar, iniciar sesión, baúl exportar/importar) y el **equipo** de instalaciones (menos `hola`/`sync`, que son entre servidores y van cifrados), el modo **Sistema** entero (`/api/sistema/*`) y su consola (WebSocket `/api/terminal` y `/api/terminal/ventana` sin proyecto). La consola de cada proyecto no cambia.
- La comprueba el **servidor**, no la interfaz. Al acertarla se abre una sesión de administrador: cookie `v4admin` (HttpOnly, SameSite=Strict, solo en `/api`) con un valor al azar que vive en la memoria; caduca tras 1 h sin uso, al pulsar «🔒 bloquear» o al reiniciar. Cinco fallos seguidos bloquean con espera creciente (30 s a 15 min). Los intentos quedan en el registro (`admin.entrada`, `admin.fallo`).
- **La clave no está en el código ni en el repo**: solo su hash (scrypt con sal) en `<dataDir>/secretos/admin.json`, que se escribe en cada instalación con `node src/admin-clave.js` (pide la clave sin mostrarla; `--estado`, `--quitar`, o `V4_ADMIN_CLAVE` sin teclado). Sin ese archivo la protección está apagada y todo funciona como antes, así que los servidores no cambian hasta que alguien la ponga allí.
- **Dos sesiones separadas** (2026-12-18, a petición): «cuentas» (cookie `v4admin`, 1 h sin uso) y «sistema» (cookie `v4sistema`, 30 min sin uso). Entrar en una no abre la otra. La página Sistema descarta su sesión al abrirse y pide la clave **cada vez** (también tiene un candado 🔒 en la barra). Cache `v4-shell-v76`.
- Interfaz: `public/admin.js` (cuadro de la clave); Orquestador lo pide al pulsar Cuentas y tiene «🔒 bloquear»; Sistema lo pide al abrir y si la sesión caduca. Cache `v4-shell-v75`. Pruebas en `test/admin.test.js` (módulo, script y servidor real con consola WebSocket).

## 2026-12-18 — Nueve temas nuevos, con animaciones de fondo

- Temas nuevos: **Nórdico**, **Drácula**, **Papel** (claro cálido), **Brasas**, **Sakura** (claro), **Aurora**, **Espacio**, **Synthwave** y **Océano**. Son 12 con Oscuro, Claro y Matrix; el selector de Ajustes pasa a una rejilla y marca con ✦ los que llevan animación.
- Animaciones en el lienzo de detrás de la conversación (`public/fondos.js`): lluvia de letras (los tres de siempre), chispas (Brasas), pétalos (Sakura), cortinas de luz (Aurora), estrellas y fugaces (Espacio), horizonte con cuadrícula (Synthwave) y burbujas (Océano). Nórdico, Drácula y Papel son quietos. Se pausan con la pestaña oculta, no arrancan con «reducir movimiento» y se apagan con el interruptor ▚ de siempre. Cada tema fija su opacidad con `--fondo-opacidad`.
- Una sola fuente de colores: `public/temas.css` (variables de todos los temas, también las de Oscuro/Claro/Matrix, que salen de `style.css`) y `public/temas.js` (nombre, muestra, si es claro, animación). Un tema nuevo se escribe con una docena de colores y el resto se deriva con `color-mix`. Para añadir uno: bloque en `temas.css`, entrada en `temas.js` y, si anima, sus `--fondo-a/b/c`.
- Sistema ya no copia paletas: carga `temas.css`, deriva sus colores extra con `color-mix`, tiene la animación de fondo (sin lluvia, como antes) y un interruptor ✦ en la barra. La consola (xterm) y el editor (Monaco) toman los colores de las variables en los temas sin tabla propia.
- Cache `v4-shell-v74`. Pruebas en `test/temas.test.js` (paleta completa, contraste mínimo del texto, efectos sin errores, archivos cargados) y `test/sistema-tema.test.js`.

## 2026-12-18 — Sistema respeta el tema (oscuro, claro, matrix)

- La página Sistema (`sistema.html`) tenía todos los colores escritos a mano en oscuro e ignoraba el tema escogido. Ahora lee `v4-tema` de `localStorage` antes de pintar, igual que la página principal, y sigue los cambios hechos en otra pestaña (evento `storage`). Su CSS usa variables (`--bg`, `--fg`, `--accent2`…) con la paleta de los tres temas, y en Matrix también la tipografía monoespaciada. El CLI ya seguía `data-tema` y ahora coincide. Si cambia un color base del tema en `style.css`, hay que cambiarlo también en la paleta de `sistema.html`.
- Cache `v4-shell-v73`. Pruebas en `test/sistema-tema.test.js` (incluye que no queden colores fijos).

## 2026-12-18 — Widget flotante de uso más compacto y rojo palpitante

- El botón flotante de uso pierde el icono y la barra: queda solo `60% · 18 dic, 14:54` (lo que queda de la ventana principal y cuándo se reinicia). El detalle completo sigue en la tarjeta al pulsarlo. Sin porcentaje informado: `sin %` o `agotado`, más la fecha.
- Pasado el 90 % usado (o agotada la cuenta) el botón se pone rojo y palpita (`.critico`, animación `uso-palpita`); con «reducir movimiento» en el sistema queda rojo fijo.
- Cache `v4-shell-v72` (sin la palabra «queda»). Pruebas en `test/uso-widget.test.js`.

## 2026-12-18 — Botón «Full»: el chat de Jefe Maestro a pantalla completa

- Botón «⛶ Full» al costado de «Ver mapa», en la cabecera del panel del proyecto (solo se ve con el chat de Jefe Maestro abierto). Al pulsarlo el chat ocupa el 100 % de la ventana: desaparecen la columna de especialistas, el panel derecho (y sus asas) y la barra inferior del móvil; del panel del proyecto queda solo su cabecera, con el mismo botón convertido en «⤡ Salir». También sale con Esc (salvo que haya un diálogo o la lista de @ abiertos) y se sale solo si dejas de tener a Jefe Maestro abierto. No se recuerda al recargar. También se oculta la cabecera del chat (nombre, Ajustes, A−/A+, Conversaciones e iconos): solo quedan la franja del proyecto con «Salir» y el chat. Clase `body.chat-full` (`ponerChatFull` en `app.js`).
- Cache `v4-shell-v70`. Pruebas en `test/chat-full.test.js`.

## 2026-12-18 — CLI en Sistema y botones ▶ en los bloques de código

- **CLI en la página Sistema.** El mismo botón «⌨ CLI» y la misma consola del tercio de arriba que en la pantalla principal (`public/cli.js`, ahora compartido; `<body data-cli="sistema">`). No hay proyecto: el shell arranca en la carpeta del usuario del servicio y el título la dice. Mismo `/api/terminal` (token por cookie, origen propio); `window.prepararTerminal` también en `sistema.js`. Funciona en Linux (pty real con `pty-puente.py`) y en Windows (`cmd.exe` con tuberías; ahora con `PYTHONUNBUFFERED=1` para que los `input()` de Python se vean).
- **Bloques de código con botones**, en el chat principal y en Sistema, para cualquier bloque ```: **▶ Ejecutar** (abre el CLI si estaba cerrado o escondido, reconecta si su shell había terminado y manda el bloque con un Enter por línea; quita el `$ ` de prompt), **⌨ Pegar** (lo deja escrito sin Enter, para revisarlo o cambiarlo), **↗ Ventana** y **Copiar**. Nueva librería sin DOM `public/bloques.js` (partir, `**negrita**`/`` `código` ``, normalizar comando). En Sistema los mensajes del agente ahora pintan los bloques y el formato en línea (antes salían los ``` crudos).
- **↗ Ventana (solo si el servidor corre en Windows).** `POST /api/terminal/ventana` abre una consola de Windows de verdad con el comando (un `.cmd` temporal en `%TEMP%\codex-web-consola`, que se limpia a diario): para lo que pide contraseña con `getpass` o dibuja la pantalla, que la consola de la app en Windows no soporta. Exige token y que la petición venga de la propia página (Origin), como el WebSocket. `/api/health` publica `plataforma`; `cli.js` solo muestra el botón si es `win32`.
- Arreglo: al reconectar la consola, los avisos de la conexión anterior ya no la marcaban como terminada. Sistema deja de repintar la conversación si no cambió nada (los botones de los bloques se movían justo al pulsarlos).
- Cache `v4-shell-v68`. Pruebas en `test/cli-bloques.test.js` (el recorrido real del shell con pty solo corre en Linux; en Windows se probó el de `cmd.exe`).

## 2026-12-17 — Especialistas con permisos en su contrato y aviso claro del chat de sistema

- Los especialistas recibían EACCES en rutas de su propio contrato cuando Jefe Maestro las había creado como root con server_exec. Caso real: /opt/at-clientes, entero root:root. La jaula abre el contrato, pero el kernel sigue exigiendo los permisos del usuario del servicio.
- `src/permisos-contrato.js`: al empezar el turno de un especialista, lo que sea de root dentro de sus rutas de contrato pasa al usuario del servicio, mediante el helper `codex-v7-chief-shell` (`find -uid 0 -exec chown -h`).
  - Solo cambia lo que es de root, no lo de otros usuarios.
  - Nunca toca rutas del sistema ni raíces (/, /opt, /etc, /var/lib…).
  - Una ruta ya revisada no se vuelve a mirar en 10 min.
  - Queda anotado en el registro del turno.
- Jefe Maestro recibe además la instrucción de dejar del usuario del servicio lo que cree para los especialistas.
- Chat de sistema: sin la regla sudo de `--system-chat`, el error era «systemd-run fallo (1): sudo: a password is required». Ahora dice que el chat no está activado en ese servidor y cómo se activa.
- Pruebas: `test/permisos-contrato.test.js`.

## 2026-12-17 — Navegador de Sistema: modo «iniciar sesión»

- Google rechaza iniciar sesión («el navegador o la aplicación no son seguros») en un Chrome abierto con puerto de depuración. Botón «🔑 Iniciar sesión»: cierra el Chrome controlado y abre el mismo perfil como un Chrome normal, sin puerto, en accounts.google.com. El usuario entra en sus cuentas y cierra la ventana; las cookies quedan en el perfil y el agente lo vuelve a abrir con control.
- Mientras esa ventana sigue abierta, el agente y el botón 🌐 reciben un aviso claro (409) en vez de esperar 15 s. Recién cerrada, esperan hasta 6 s a que Chrome suelte el perfil. Se detecta con el `lockfile` del perfil, que Chrome mantiene bloqueado mientras corre.
- `GET /api/sistema/navegador/estado` (cerrado, controlado o sesion) y `POST /api/sistema/navegador/sesion`. Cache `v4-shell-v67`.

## 2026-12-17 — Chat de sistema: navegador web con perfil propio

- El agente de Sistema tiene un navegador: un Chrome (o Edge) aparte del personal, con su perfil en `datos/navegador/perfil`. Las cookies y las sesiones quedan: el usuario inicia sesión una vez (correo, universidad, sus webs) y el agente entra con ellas. Es una ventana normal del escritorio: el usuario la ve mientras el agente trabaja y puede usarla a la vez.
- Herramientas MCP `navegador_*` (`src/bridge/mcp-navegador.js`, sin dependencias; CDP con el WebSocket de Node): abrir, ver (título, dirección, elementos numerados y texto visible; las contraseñas nunca se leen), clic (por número, por texto o por coordenadas), escribir, tecla, desplazar, seleccionar, captura (imagen), pestañas, atrás y esperar. Actúan sobre la pestaña activa; si Chrome está cerrado, lo abren. Codex las recibe con `-c mcp_servers.navegador.*` y Claude con `--mcp-config`. El prompt de sistema las explica.
- Botón «🌐 Navegador» en Sistema: abre ese Chrome o lo trae al frente (en Windows, minimizar y restaurar es lo que deja ponerla delante).
- Solo con Chrome o Edge en el equipo; en Windows va solo, en un servidor sin pantalla hay que pedirlo (`navegador: true`) y `navegador: false` lo apaga. Puerto de depuración aleatorio y solo en 127.0.0.1.
- Cache `v4-shell-v66`. Pruebas en `test/navegador.test.js` (recorrido real con Chrome sin ventana) y `test/sistema.test.js`.
## 2026-12-17 — Chat de sistema: Codex reanuda sin error y se pueden adjuntar imágenes

- Codex en el chat de sistema: desde el segundo mensaje todo turno fallaba con «unexpected argument '-C' found» (codex-cli 0.174 no admite `-C` en `exec resume`). Es el mismo arreglo que el de los especialistas del 15/12, que no llegó a `src/sistema.js`: `-C` va solo al abrir la conversación y la carpeta la fija `cwd`, ahora la raíz del disco también en Windows (antes, la carpeta temporal).
- Adjuntos en el chat de sistema: botón 📎, pegar con Ctrl+V (capturas) o arrastrar sobre el cuadro de escribir. Se suben en cuanto se eligen (`POST /api/sistema/chats/:id/adjuntos`, cabecera `x-v4-filename`, hasta 50 MB) a `sistema/chats/<id>/adjuntos/`; sin chat abierto, el primero crea uno. Al enviar viajan solo los nombres y el servidor solo acepta archivos de la carpeta de ese chat. El prompt lista sus rutas; a Codex las imágenes van además con `--image`. El mensaje muestra «📎 nombres» y miniaturas de las imágenes. Se puede enviar solo con adjuntos.
- Cache `v4-shell-v65`. Pruebas en `test/sistema.test.js`.
## 2026-12-15 — Orquestador: cerrar tareas olvidadas en revisión

- La sección «mantenimiento://» del Orquestador solo ofrecía cerrar tareas con error, esperando tu prueba o bloqueadas. Ahora también las que llevan más de 30 minutos sin cambios «en revisión» o «interrumpidas»: Jefe Maestro no las validó, no dejaron aviso y solo inflaban «Tareas abiertas» (en madre había 5 desde el 12/12). La fila dice «en revisión sin cerrar · sin cambios desde …». Cerrar es la misma cancelación de siempre (cascada a subtareas, conserva el historial).
## 2026-12-15 — Chat de sistema: escoger proveedor antes del primer chat

- Sin ningún chat, los selectores de proveedor, modelo, esfuerzo y cuenta salían vacíos y bloqueados, porque pertenecen a cada chat. Ahora editan un borrador (guardado en el navegador, `sistema.borrador`) que se aplica al crear el chat con «+ Nuevo chat» o al enviar el primer mensaje, que crea el chat solo. Renombrar y Archivar siguen bloqueados hasta que hay chat. Cache `v4-shell-v64`.
## 2026-12-15 — Botones flotantes como iconos

- Sistema, Orquestador y Trabajo y avisos pasan a ser iconos redondos de 38 px (🖥️, 🧭, 📋, los mismos del menú «Más»); el nombre va en la ayuda. Trabajo y avisos lleva el número de avisos en una insignia, que se pone naranja cuando hay una prueba esperando tu respuesta. Siguen siendo movibles. Su texto (también el del menú «Más» del móvil) vive en `data-texto`. El medidor de uso no cambia. Cache `v4-shell-v63`.
## 2026-12-15 — Tablas del chat como imagen o para Excel, letra del chat y asas con solo el signo

- Cada tabla del chat tiene, arriba a la derecha (al pasar el ratón; siempre en pantallas táctiles), «📷» y «⧉ Excel». 📷 copia la tabla como imagen PNG con estilo de informe (fondo blanco, cabecera gris, cebra), entera aunque tenga scroll y a doble resolución; si el navegador no deja copiar imágenes, la descarga como .png. ⧉ Excel copia HTML y texto con tabuladores: cada dato cae en su celda. Probado dentro del Centro de control (WebView2): la imagen llega al portapapeles de Windows. `public/tablas.js`; la imagen se dibuja en un canvas, sin librerías. Los botones no entran en «Copiar este mensaje».
- A− / A+ en la cabecera del chat: cambia solo el tamaño de los mensajes (80 %, 90 %, 100 %, 110 %, 125 %), con `zoom` en cada mensaje para escalar también tablas y bloques de código. Se recuerda por servidor (`v4-chat-letra`). Si estabas al final de la conversación, sigues al final.
- Las asas de las columnas ocultas solo llevan ▶ / ◀ (el texto queda en la ayuda) y son más estrechas.
- Cache `v4-shell-v62`.
## 2026-12-15 — CLI en el tercio de arriba, ocultar la columna izquierda y terminal con token

- Botón «CLI» entre Buscar y Exportar (en el móvil, en «Más»): una consola del servidor en el tercio de arriba de la ventana, de lado a lado; la aplicación y el modo editor bajan a los dos tercios de abajo, sin taparse. El mismo botón la esconde sin cerrarla: el shell sigue vivo y al volver se ve lo que pasó. «↻ Nueva» abre otro shell; al recargar la página termina, como en el editor. Es el terminal del editor (`/api/terminal`), en la carpeta del proyecto activo al abrirla. `public/cli.js`; solo carga xterm, sin Monaco.
- Botón ⇤ arriba en la columna izquierda: la oculta y el chat gana el espacio; el asa «▶ Mostrar especialistas» del borde izquierdo la devuelve. Se recuerda por servidor (`v4-sin-lateral`). Se combina con ocultar la derecha. En el móvil no aplica.
- Seguridad: `/api/terminal` exige el token como el resto de la API. Antes solo comprobaba Origin, que un cliente que no sea navegador falsea: con la web publicada (contabo77, Apache en la IP pública) cualquiera podía pedir un shell. El navegador lo manda en la cookie `v4token` limitada a `/api/terminal` (`window.prepararTerminal`); se borra al salir.
- El editor y la revisión de cambios mandan la cabecera `x-v4-token`: con requireAuth el árbol de archivos respondía «token invalido».
- Cache `v4-shell-v61`. Prueba en `test/terminal-auth.test.js`.
## 2026-12-15 — Cambiar de proveedor sin romper la conversación

- Codex: `exec resume` ya no recibe `-C` (codex-cli 0.174 lo rechaza: «unexpected argument '-C'»). Cada reanudación fallaba, la sesión se reiniciaba y el especialista perdía el hilo; en contabo77, unas 860 veces desde el 7 de diciembre. La carpeta la fija `cwd`; `-C` queda solo al abrir conversación.
- Al cambiar el proveedor efectivo de un especialista (el suyo o, si no tiene, el del proyecto), todas sus conversaciones empiezan de cero, como con «Reiniciar contexto», y queda un evento `session.reset`. Antes conservaba el id del hilo del proveedor anterior y Claude fallaba en cada turno. Cambiar solo el modelo no la toca.
- Claude: si el resultado viene con `result` vacío, el error muestra `errors` o el `subtype` en vez de solo «error reportado por Claude».
- Prueba en `test/cambio-proveedor.test.js`.
## 2026-12-12 — Lo que termina bien no avisa

- Una tarea que Jefe Maestro cierra al 100 % ya no crea el aviso «Trabajo completado al 100 %»: sin tarjeta en «Trabajo y avisos», sin «🟢 Completado al 100 %» en el botón, sin sonido y sin notificación al móvil. La tarea sigue en «done» en el mapa y queda el evento `work.completed`. Solo avisan las pruebas que esperan respuesta, los planes y los errores. Los avisos «completed» antiguos no se borran: `notices()` deja de devolverlos. Cache `v4-shell-v60`.
## 2026-12-12 — El editor sigue el tema de la app

- El modo editor (Monaco, lista de archivos, pestañas, vista previa), sus consolas y la revisión de cambios toman el tema de la app (oscuro, claro o Matrix) al abrirse y cambian al momento al cambiar de tema, sin recargar. Antes el editor y las consolas se quedaban siempre en oscuro. Monaco: `vs` / `vs-dark` / un tema «codex-matrix»; colores del armazón en variables (`--em-fondo`, `--em-panel`, `--em-activa`, `--em-velo`) por tema.
## 2026-12-12 — Chat de Sistema: Enter envía

- En `/sistema.html`, Enter envía el mensaje y Mayús+Enter salta de línea, como en el chat principal (antes solo Ctrl+Enter, que sigue funcionando). Mientras se compone un carácter (acentos, IME) Enter no envía.
## 2026-12-12 — Elegir la ruta principal de un proyecto

- En la ficha del proyecto, cada ruta secundaria tiene «Hacer principal»: pasa a ser la carpeta donde trabajan los especialistas, la que abre el editor y donde se escriben los contratos legibles (se regeneran allí; los datos de los contratos no cambian). La anterior queda como una ruta más y se puede quitar. Solo si la carpeta existe en esa máquina y nadie del proyecto está trabajando. El historial de la carpeta anterior se queda en ella. `store.hacerPrincipal`, `POST /api/projects/<id>/paths/<ruta>/principal`; prueba en `test/rutas.test.js`.
## 2026-12-12 — Equipo de instalaciones: el baúl compartido entre iguales

- Sustituye al baúl sincronizado con principal y cliente: ahora cada instalación es igual. En el baúl, «⇄ Equipo» muestra **Mi enlace** (dirección en Tailscale + id + clave pública); para formar equipo cada una pega el enlace de la otra (o acepta su solicitud). Cualquiera sincroniza con todas cada 2 minutos y tras cada cambio; se pueden sumar varias (PC, zynervox, contabo77…) y los cambios llegan también de paso por otra.
- Sin clave que escribir: X25519 + HKDF por pareja (la clave nunca viaja), sobres AES-256-GCM con hora y número de un solo uso. No toca la autenticación.
- Un dueño por cuenta con hora de cambio (`cuentas.uso_at`): la asignada en una se ve «en uso en …» en las demás. Credencial del dueño o la más reciente; huellas por miembro (`equipo_huellas`) para no reenviar. Al formar equipo no se borra nada.
- `src/equipo.js`, rutas `/api/equipo/*`, tablas `equipo`, `equipo_ajustes`, `equipo_huellas`; diseño en `docs/SYNC_BAUL.md`; 6 pruebas en `test/equipo.test.js` (tres instalaciones, una de ellas de puente). Retirados `src/sync-baul.js` y sus rutas.
## 2026-12-12 — Proyectos con rutas de Windows (app en el PC)

- Al crear un proyecto o añadirle una ruta se acepta la ruta absoluta del sistema donde corre la app: `C:\Proyectos\mi-web` en Windows, `/srv/...` en Linux (antes solo rutas que empezaban por `/`). En el VPS no cambia nada. Ejemplos de los formularios con los dos casos. Prueba en `test/rutas.test.js`; en Windows la batería pasa de 22 fallos a 1.
## 2026-12-12 — Baúl sincronizado entre instalaciones (PC local ↔ VPS)

- Nuevo `src/sync-baul.js` (diseño en `docs/SYNC_BAUL.md`): una cuenta añadida, renovada o eliminada en una instalación aparece igual en la otra. El VPS es el principal (`POST /api/cuentas/sync`); el PC, el cliente: sincroniza cada 2 minutos y al momento tras cada cambio del baúl.
- Cada intercambio va cifrado con una clave que el usuario escribe en el baúl de cada instalación («⇄ Sincronizar este baúl con otra instalación»): scrypt + AES-256-GCM, con hora y número de un solo uso. Se guarda en su `config.json` y la API nunca la devuelve. No toca la autenticación de la app.
- Un dueño por cuenta: la asignada en una instalación se ve «en uso en …» en la otra, que no puede asignarla ni eliminarla. La credencial buena es la del dueño (la renovada en su proyecto) y sube sola; si nadie la usa, gana la más reciente. Solo el dueño consulta su uso; la otra recibe sus límites.
- Eliminar se propaga (tabla `cuentas_borradas`), salvo si en la otra está asignada: entonces se conserva y queda un aviso. Columnas nuevas `cuentas.remota`, `cred_huella`, `cred_at`, `huella_sync`.
- Pruebas en `test/sync-baul.test.js` (la de punta a punta por HTTP, solo en Linux).
## 2026-12-12 — Uso de Codex cada 2 minutos

- El servidor consulta la ventana de uso de Codex cada 2 minutos (antes 10), igual que la de Claude, para que el widget de escritorio y el baúl muestren datos frescos. Se cambia con `codexUsoCadaMin` en la configuración.
- Una sola ronda a la vez: si la anterior sigue en marcha (cada consulta puede tardar hasta 20 s), la siguiente se salta. Prueba en `test/codex-usage.test.js`.
## 2026-12-11 — Plan de productividad, fase 6: vista previa en el navegador y modo diseño

- En el modo editor, pestaña «🌐 Vista previa» con la web del proyecto. Cada proyecto declara el puerto local de su servidor de desarrollo (solo localhost, 1024–65535, nunca el de la app) y el comando que lo arranca. La app lo sirve a través de sí misma en `/vista/<proyecto>/<llave>/`: nada se abre fuera.
- Aislamiento: todo lo que sale por `/vista/` lleva `Content-Security-Policy: sandbox …` sin `allow-same-origin`, así que la web corre en un origen opaco: no ve cookies ni almacenamiento de la app, no toca su página y la API rechaza `Origin: null`. La llave de la ruta (HMAC del token) hace de credencial. No se usa el atributo `sandbox` del iframe porque el navegador integrado del escritorio bloquea esos marcos. Al servidor del proyecto no le llegan la cookie ni el token de la app, y sus `set-cookie` y `X-Frame-Options` se quitan.
- Rutas: el HTML, el JS y el CSS se reescriben para que `/src/main.js`, `import "/x"` o `url(/x)` pasen por el prefijo; el script inyectado pone el prefijo a `fetch`, `XMLHttpRequest`, `EventSource` y `sendBeacon`, porque desde un origen opaco no hay Referer. Las respuestas de la vista llevan CORS (`*`); la API de la app, no.
- «▶ Arrancar» abre una consola nueva del editor con el comando del proyecto. La vista se recarga sola cuando el servidor arranca y cuando un turno termina con cambios.
- Modo diseño (`public/vista-diseno.js`, inyectado solo en la vista previa): «🎯 Seleccionar elemento» resalta lo que está bajo el ratón; el clic no llega a la página y manda su HTML (recortado), sus estilos calculados relevantes y un selector único. Va como adjunto `.md` al chat del especialista abierto (o de Jefe Maestro), con tu petición; «Enviar a …» lo manda ya.
- Sin WebSocket de recarga en caliente (HMR) por ahora: la recarga es la de fin de turno. Rutas `/api/vista`; `src/vista.js`; columnas `projects.vista_puerto`/`vista_comando`. Pruebas en `test/vista.test.js` (la de punta a punta, solo en Linux).
## 2026-12-11 — Plan de productividad, fase 5: tareas programadas y disparadores

- Pestaña «Programadas» en el panel derecho: encargo, especialista y cuándo (cada día a las HH:MM, cada N horas, ciertos días de la semana o «cuando pase algo»), con la última ejecución y su resultado, la próxima (en hora de Lima), «Ejecutar ahora», «Pausar»/«Reanudar», «Borrar» y las últimas ejecuciones.
- `src/programadas.js`: un reloj mira cada minuto qué toca en la hora de Lima (`cfg.zonaHoraria`). Cada ejecución lleva una clave (día, hueco de horas, instante) única por programada en `programadas_ejecuciones`: un reinicio en el mismo minuto no la lanza dos veces. Hasta 1 h tarde todavía sale (servidor parado un rato); una creada después de su hora empieza al día siguiente; «cada N horas» cuenta desde la última, sin ráfagas tras un apagón.
- El turno va a la cola normal del especialista (si está ocupado, espera). Antes se mira el cupo con `uso.cupo` (tope de gasto diario y del proyecto, ventana de uso del proveedor), ahora compartido con el revisor: sin cupo se salta y se anota el motivo. Una que tarda más que su intervalo no se apila sobre sí misma.
- El resultado queda en el chat del especialista y llega como notificación push (urgente si falló).
- Disparadores: «cuando un turno falla», «cuando la Guardia detecta un cambio» y «cuando el revisor encuentra algo grave», con lo que lo disparó añadido al encargo. Tope de ejecuciones por hora (3 por defecto); los turnos de una programada no disparan otros. El webhook queda sin hacer, pendiente de decidir.
- Ruta `/api/programadas` (GET; POST crea, o con `accion` ejecutar|pausar|reanudar|borrar). Pruebas en `test/programadas.test.js` con reloj falso; la de punta a punta por HTTP, solo en Linux.
## 2026-12-11 — Plan de productividad, fase 4: especialista revisor

- Arriba de «Versiones» se elige quién revisa y si lo hace «a mano» (botón «Pedir revisión» en la revisión del turno) o «automático» (tras cada turno con cambios). Conviene un especialista con otro modelo que el autor.
- La revisión es un turno de modo `revision`: la misma jaula de solo lectura que el modo plan, Claude con `--permission-mode plan` / Codex en `read-only`, y el puente cerrado. Recibe solo el diff del turno (hasta 60 KB) y la lista de archivos tocados, y responde con un JSON fijo `{resumen, hallazgos:[{gravedad, archivo, linea, explicacion}]}`. Si no es ese JSON, se guarda y se enseña como texto.
- Los hallazgos salen en la revisión del turno (gravedad, archivo:línea que lleva a la línea, explicación) con «Enviar al autor» (una tarea para quien hizo el turno), «Ignorar» y «Enviar los N al autor»; marcados con ⚠ en la lista de archivos y en el editor. En «Versiones» y en el botón del chat, «⚠ N hallazgos» antes de que lo abras. Jefe Maestro recibe un aviso al terminar cada revisión.
- Sin bucles: la corrección que sale de unos hallazgos no se vuelve a revisar sola; un especialista no se revisa a sí mismo. Antes de lanzar, respeta el tope de gasto diario y el del proyecto y la ventana de uso del proveedor; si no hay cupo, no revisa y lo dice.
- Tablas `revisiones` y `hallazgos`, columnas `projects.revisor_id`/`revisor_modo`; rutas `/api/revisor`, `/api/puntos/pedir-revision`, `/api/puntos/hallazgos`, `/api/puntos/hallazgo`. Pruebas en `test/revisor.test.js` (la de punta a punta, con la jaula, solo en Linux).
## 2026-12-11 — Plan de productividad, fase 3: revisar los cambios de cada especialista

- Cada turno que cambió archivos tiene «🔍 Revisar cambios (N)» en «Versiones» y debajo de su respuesta en el chat. Se abre un editor de diferencias (Monaco, dos columnas o en línea) con la lista de archivos (A/M/B; binarios y grandes solo con tamaño).
- Pulsando el número de una línea se deja un comentario; se acumulan y «Enviar comentarios» se los manda todos juntos al especialista que hizo el turno como una tarea (archivo:línea, la línea citada y el texto). Si el autor ya no existe, van a Jefe Maestro.
- «Aprobar» marca el turno como revisado. «Descartar este turno» devuelve solo sus archivos a como estaban (`restaurar` con `solo`). Si algo posterior cambió alguno de esos archivos, no toca nada y dice cuáles. Antes guarda el estado actual, así que también se deshace desde «Versiones».
- «N turnos sin revisar» en la fila «Historial» del panel del proyecto y arriba de «Versiones». En el móvil, la revisión es el diff en línea de solo lectura, con Aprobar y Descartar.
- API: `GET /api/puntos/archivo`, `GET /api/puntos/unificado`, `POST /api/puntos/revisar`, `/descartar` y `/comentarios`; columnas `puntos.revision` y `revisado_at`. Pruebas en `test/revision.test.js`.
- Tras probarla en zynervox: entrando por HTTP (sin contexto seguro) Monaco pinta mal el diff, así que ahí se usa la vista en línea con un aviso; «Cargando el editor de diferencias…» mientras llega Monaco; los botones desactivados se ven apagados; textos en singular («su archivo», «se cambió uno de sus archivos»).
## 2026-12-11 — Plan de productividad, fase 2: modo plan

- Botón 📝 «Planear primero» en el compositor (se queda puesto; «Enviar» pasa a decir «Planear»). La tarea sale con un turno de **solo lectura** que termina en un plan; en el chat aparece con una tarjeta «Aprobar y ejecutar», «Pedir cambios» (con comentario) y «Cancelar». También llega como aviso a «Trabajo y avisos» y a LILIT; cerrarlo a mano desde el panel lo cancela.
- Tres capas, ninguna en el prompt: la jaula sin ninguna ruta del proyecto escribible (también para Jefe Maestro), con las carpetas del proyecto remontadas de solo lectura una a una (`src/jaula.js` `soloLectura`); Claude con `--permission-mode plan` y Codex con `-c sandbox_mode="read-only"`; y el servidor, que con un turno de plan en marcha rechaza toda acción con efectos por el puente (tareas, `server_exec`, mensajes, especialistas, reservas, contratos, reinicios, vault). Sin jaula el turno de plan no se lanza.
- Aprobar lanza la ejecución con el plan adjunto; pedir cambios rehace el plan con el anterior y tu comentario. Un turno de plan que falla solo avisa: no despierta a Jefe Maestro con un turno normal. Jefe Maestro puede pedir `planPrimero` en `task_create` y se le dice que no toque las tareas en estado «plan».
- Datos: `work_tasks.plan_primero/plan/plan_estado/plan_comentario`, `turns.modo`. API: `POST /api/workflow/plan`. `readBody` guarda el cuerpo en la petición para poder leerlo dos veces. Caché `v4-shell-v45`.
- Validación: 7 pruebas en `test/plan.test.js` (la de la jaula y la de punta a punta, solo Linux); Codex en solo lectura probado dentro de la jaula en zynervox; recorrido local con clics reales en la tarjeta (pedir cambios, aprobar) y en 📝.

## 2026-12-11 — Plan de productividad, fase 1: puntos de restauración

- Antes y después de cada turno de un especialista, si el proyecto tiene historial git, el orquestador hace una foto de sus archivos (`src/git.js` `foto`: índice temporal `GIT_INDEX_FILE`, commit suelto, `core.autocrlf=false` para bytes exactos). Si cambió algo, queda un punto en la tabla `puntos` y en `refs/codex-web/puntos/<id>-antes|despues`. Anota qué otros especialistas trabajaban a la vez. Un fallo nunca impide el turno (evento `puntos.error`).
- Pestaña «Versiones» (columna derecha): por turno, quién, cuándo y qué archivos (nuevo/cambiado/borrado), con «Volver a antes de este turno» y «Volver a como quedó». Antes de volver se ve la lista de archivos que cambian y se guarda el estado actual, así que cada vuelta atrás aparece en la lista con «Deshacer esta vuelta atrás». No se puede volver mientras un especialista trabaja en el proyecto, y no arranca ningún turno suyo mientras dura. Lo ignorado por git no se toca nunca; rama, índice y commits del usuario tampoco.
- API: `GET /api/puntos`, `POST /api/puntos/vista`, `POST /api/puntos/volver`. Limpieza cada 6 h: se guarda lo de 14 días o los 200 más nuevos, lo que guarde más. Caché `v4-shell-v44`.
- Validación: 6 pruebas en `test/puntos.test.js` (la de punta a punta, con servidor y CLI falso, solo en Linux); recorrido local con clics reales en «Versiones» (volver, deshacer, volver) y archivos comprobados en disco. Un fallo encontrado en el recorrido y corregido: con `core.autocrlf=true` (Windows) un archivo LF volvía como CRLF.

## 2026-12-11 — Plan de productividad, fase 0: historial git por proyecto

- Nuevo `src/git.js` (git siempre ejecutado por el servidor, `execFile` con argumentos en lista, tiempo límite, `safe.directory`). `GET /api/historial?projectId` da el estado de la carpeta principal del proyecto; `POST /api/historial/activar` hace `git init` (rama `main`), crea `.gitignore` si falta (node_modules, .env, logs, dist, build, adjuntos) y el primer commit con autor propio «codex-web-v7 <app@codex-web-v7.local>».
- Un proyecto que ya era repositorio no se toca (ni rama, ni índice, ni commits), y dentro de otro repositorio no se crea uno anidado. Por encima de 1 GB fuera de lo ignorado pide confirmación. La ruta nunca viene del cliente.
- Panel del proyecto (chat de Jefe Maestro): fila «Historial» con «● Activo · rama · cambios sin guardar · último commit», o el botón «Activar historial». Caché `v4-shell-v42`.
- Validación: 5 pruebas en `test/git.test.js`; recorrido local con clic real en el proyecto de demo; en Windows, los mismos 22 fallos de siempre.

## 2026-12-11 — Tab escribe tu último mensaje

- En el PC, con el cuadro del chat vacío, el texto gris es tu último mensaje enviado («⇥ Tab: …», en una línea). Tab lo escribe entero, con el cursor al final; al escribir otra cosa el gris desaparece. Con texto ya escrito, o con Mayús+Tab, Tab mueve el foco como siempre. Con la lista de menciones abierta, Tab sigue eligiendo la mención.
- Es uno solo, el último a quien fuera (los mensajes a un especialista acaban en el chat de Jefe Maestro), y se guarda en el navegador (`localStorage` `v4-ultimo-enviado`), así que sobrevive a recargar. En el móvil, sin tecla Tab, se mantiene la ayuda normal. Caché `v4-shell-v41`.
- Validación: recorrido local con escritura, Enter y Tab reales; recarga; móvil 375×812.

## 2026-12-11 — El widget muestra siempre el uso de Claude (5 horas y 7 días)

- Nuevo `src/claude-usage.js`: cada 2 minutos (primera ronda a los 35 s) pide a `https://api.anthropic.com/api/oauth/usage` el mismo dato de la página de uso de claude.ai, con el token de cada sesión de Claude (proyectos y cuentas del baúl). Antes el % solo llegaba en los turnos cerca del límite y el widget decía «sin %».
- Solo lectura: nunca renueva el token (lo hace Claude Code al trabajar); con el token caducado se salta y queda el último dato. El token solo va a api.anthropic.com y no se guarda ni se registra. Una cuenta con dos copias de sesión (proyecto y baúl) se consulta una vez por ronda; un 429 la deja descansar 10 min; un fallo no tumba la ronda.
- `limites_proyecto`: un `rate_limit_event` del turno sin % ya no borra el % leído si es la misma ventana (reinicio a menos de 5 min).
- Validación: consulta real en zynervox (HTTP 200, 5 h 0 %, 7 días 18 %); 5 pruebas nuevas en `test/claude-usage.test.js`; en Windows, los mismos 22 fallos de siempre antes y después.

## 2026-12-11 — Editor: botón «Guardar» y autoguardado

- Barra superior del editor: botón «💾 Guardar» (azul cuando la pestaña abierta tiene cambios, apagado si no) y casilla «Autoguardado», activada por defecto y recordada en `localStorage` (`v4-em-autoguardado`). Ctrl+S sigue funcionando.
- El autoguardado guarda 1,5 s después de la última tecla. Nunca pisa un cambio de un especialista: si el archivo cambió en el disco, no guarda y deja el aviso con «Cargar la versión del disco» / «Guardar la mía encima». Lo que se escribe mientras viaja el guardado sigue marcado como pendiente. Al recargar del disco no se programa ningún autoguardado; al apagar la casilla se cancelan los pendientes (fallo encontrado en el recorrido y corregido). Mientras se guarda, el vigilante de cambios no confunde el mtime nuevo con un cambio ajeno. Caché `v4-shell-v40`.
- Validación, recorrido local con escritura y clics reales: autoguardado en disco; cambio del «especialista» respetado con aviso; con la casilla apagada no se guarda nada y el botón guarda.

## 2026-12-11 — «Claudio» pasa a ser «Ajustes», en la cabecera del chat

- El botón «🔌 Claudio · 12:15 para reiniciar» de la barra lateral se llama ahora «⚙ Ajustes», sin el tiempo, y está en la cabecera del chat a la izquierda de «Conversaciones» (en el móvil, en la fila de botones de encima del cuadro de texto). Abre el mismo diálogo de siempre (proveedor, sesión, tema, icono, versión). Si una sesión falla se lee «Ajustes ⚠» en rojo y el detalle va en el title. El tiempo de reinicio ya está en el widget de uso. Caché `v4-shell-v39`.
- Validación: recorrido local a 1280×760 (clic real abre el diálogo) y a 375×812.

## 2026-12-11 — Fuera la tarjeta «Cuota»

- La tarjeta «Cuota Claude · OK · allowed» solo miraba el proveedor por defecto del proyecto y, con Claude, casi nunca tenía porcentaje. El consumo real ya lo da el widget flotante de uso, así que se retira a petición del usuario. Quedan cuatro indicadores a lo ancho de la fila. Caché `v4-shell-v38`.

## 2026-12-11 — Fuera la fila «Pedir a Jefe Maestro» y la cara repetida en la cabecera

- Retirada a petición del usuario la fila de atajos «Pedir a Jefe Maestro» (Revisar fallos, Qué falta, Resumen de hoy, Revisar el servidor, A todo el equipo). Con ella, en PC ya no hay botón para preguntar a todo el equipo (en el móvil sigue «Equipo»). `PANEL_ACCIONES` queda en el código por si vuelve.
- En PC la cabecera del chat ya no repite la cara del especialista: ya se ve resaltado en la lista. En el móvil sí se muestra, porque allí la lista no está a la vista. Caché `v4-shell-v37`.

## 2026-12-11 — Gráfico de gasto de 7 días más grande

- En la tarjeta «Gasto hoy», las barras de los 7 días ocupaban 46×16 px en la esquina. Ahora ocupan la parte derecha de la tarjeta de arriba abajo (38 % del ancho, máx. 150 px), con barras más anchas y el SVG estirado al hueco (`preserveAspectRatio="none"`). El título y «7 días $…» se limitan al 61 % para no pisarlas. Caché `v4-shell-v36`.
- Validación: recorrido local a 1280×760 con los importes del usuario ($2.92 hoy, $10.57 en 7 días): sin texto cortado.

## 2026-12-11 — Las sesiones conectadas desde un proyecto entran en el baúl

- Antes, conectar Claude o Codex desde la ventana «Proveedor de modelo» de un proyecto solo dejaba la credencial en la carpeta de sesión del proyecto: no aparecía en el baúl, no se podía reasignar ni exportar y el widget no veía su cuenta. Ahora `cuentas.registrarDelProyecto` la da de alta en el baúl, asignada a ese proyecto, con copia de la credencial en `<dataDir>/cuentas/<id>/session`. Nombre por defecto: el correo de la cuenta.
- Sin duplicados: con el mismo correo se refresca la ficha que ya hay o se enlaza una libre; si está asignada a otro proyecto no se toca. Si en el proyecto se conecta una cuenta distinta, la anterior queda libre conservando su propia credencial.
- Cuándo: al terminar el login en la ventana del proyecto, a los 20 s de arrancar el servicio (así entran las sesiones que ya existían) y cada 10 min, cuando se refresca la copia del baúl con el token renovado. Al cerrar la sesión del proyecto, la cuenta del baúl se libera antes, guardando su credencial.
- Validación: `test/baul-proyecto.test.js` (4).

## 2026-12-11 — «Mostrar panel» como asa propia, visible y clicable

- La pestaña de la versión anterior era el icono de la cabecera movido con CSS: la cabecera lo recortaba y otros elementos quedaban encima, así que casi no se veía y no se podía pulsar. Ahora es un botón propio (`.panel-asa`) colgado del body, a la derecha y a media altura, con z-index por encima de todo (menos el modo editor, donde no aparece). El icono de la cabecera sigue igual. Caché `v4-shell-v35`.
- Validación: recorrido local a 1280×760 con clic real del ratón; `elementFromPoint` confirma que nada lo tapa.

## 2026-12-11 — El widget de uso lee todos los proveedores del proyecto

- En zynervox el widget decía «sin %» aunque había datos: solo miraba el proveedor por defecto del proyecto (Claude), y el Jefe Maestro de «whatsappnometa» usa Codex (5 h 0 %, 7 días 38 %). Ahora `src/uso.js` devuelve un bloque por proveedor en uso (el del proyecto y el de cada especialista) y, si hay una cuenta del baúl asignada, toma la vista más reciente entre la de la sesión del proyecto y la de la cuenta.
- La barra sigue al especialista abierto (`/api/uso?agentId=`); sin ninguno abierto, al proveedor que tenga un % que enseñar. Con dos proveedores, el texto dice cuál («Codex · 0% · queda 100% · …»). La tarjeta muestra cada proveedor, su cuenta y quién la usa.
- Claude sigue sin dar % lejos del límite: se indica así en la tarjeta. Validación: `test/uso.test.js` (2) y recorrido local.

## 2026-12-11 — Modo editor (PC): archivos del proyecto, Monaco y consola interactiva

- **Botón «🗂 Editor»** en lugar de «📣 Equipo» en la barra lateral (PC; en el móvil sigue «Equipo»). Preguntar a todo el equipo pasa a un botón «📣 A todo el equipo» en «Pedir a Jefe Maestro».
- **Pantalla completa tipo VS Code**: árbol de la carpeta del proyecto (crear, renombrar, borrar, refrescar), búsqueda de texto, pestañas con ● sin guardar, Ctrl+S, binarios y archivos de más de 5 MB no se abren. Si un especialista cambia el archivo abierto: sin cambios propios se recarga solo; con cambios, aviso con «Cargar la versión del disco» / «Guardar la mía encima» (409 en el servidor).
- Archivos **solo dentro de `ruta_principal`** (`src/editor.js`: realpath, también contra enlaces simbólicos). API `/api/editor/{raiz,listar,leer,buscar,guardar,crear,renombrar,borrar}`.
- **Consola interactiva libre** (decisión del usuario): WebSocket `/api/terminal` (`src/terminal.js`, sin dependencias) + pseudo-terminal con `src/pty-puente.py` (Python 3, sin módulos nativos). Arranca en la carpeta del proyecto con los permisos del servicio; varias consolas, redimensionables; se cierran al cerrar la pestaña del navegador. Solo acepta conexiones cuyo `Origin` es la propia aplicación (si no, cualquier web visitada podría abrir una consola).
- Librerías locales en `public/vendor/`: monaco-editor 0.58.0 y @xterm/xterm 6.0.0 + addon-fit 0.11.0 (MIT), cargadas solo al abrir el editor.
- Con la columna derecha oculta, «Mostrar panel» es ahora una pestaña azul visible en el borde derecho. Caché `v4-shell-v34`.
- Validación: `test/editor.test.js` (rutas fuera del proyecto, enlaces, conflicto al guardar, búsqueda, tramas WebSocket, clave del RFC, origen y shell real por pty en Linux) y recorrido local.

## 2026-12-11 — Pestañas en desplegable, widget de uso, Conversaciones en la cabecera y reiniciar como clear

- **Pestañas del panel derecho como desplegable** (`#tab-select`): con 9 pestañas no cabían y los botones ⛶ y ⇥ quedaban fuera de la vista. Los botones `.tab` siguen debajo, ocultos; el desplegable los pulsa y refleja el contador de Avance (borde ámbar/rojo) y los avisos ●.
- **Widget flotante de uso** (`#uso-open`, movible como los demás botones): barra y «37% · queda 63% · 11 dic, 15:40» de la ventana de 5 horas de la cuenta asignada al proyecto; clic abre una tarjeta con todas las ventanas, cuenta, plan y cuenta atrás al reinicio. Sin % informado (Claude a veces), muestra el estado y la hora. API `GET /api/uso?projectId=` (solo base de datos).
- **«Conversaciones» y «Tú ↔ …» en la cabecera del chat**, a la izquierda de los iconos; desaparece su fila y el chat gana altura.
- **Reiniciar contexto funciona como un clear**: pide confirmación, el especialista olvida el contexto y el chat se repinta desde una marca de sistema (`meta.corte`); lo anterior no se borra y vuelve con «cargar mensajes anteriores». Las respuestas sugeridas ignoran lo anterior a la marca y se leen solo de la conversación con el usuario.
- Caché `v4-shell-v33`. Validación: `test/respuestas.test.js` (5) y recorrido local a 1280×760.
- Respuestas sugeridas: la instrucción a Groq cuenta también los ofrecimientos («si quieres X, te lo paso»), que antes devolvían `[]` (visto en zynervox con el mensaje real); si aun así no devuelve nada en una pregunta de sí o no, se usa el respaldo Sí/No. Comprobado con Groq real: «Sí, pásame la lista completa» / «No, gracias».

## 2026-12-11 — Respuestas según la pregunta, columna derecha ocultable, botones movibles, sin skills ni banner de completados

- **Respuestas rápidas dinámicas** encima del cuadro de escribir (sustituyen a los encargos fijos y a «＋ Guardar»; los guardados siguen en la base de datos y en `/api/atajos`, solo dejaron de mostrarse). Si el último mensaje de la conversación es del agente y pregunta algo o pide una decisión, Groq propone 2 o 3 respuestas para esa pregunta, una sola vez por mensaje (`src/respuestas.js`, `GET /api/agents/:id/respuestas`, sin secretos). Si no pregunta nada, o el agente está trabajando, no aparece nada. Sin clave o si Groq falla: solo «Sí, adelante.» / «No, por ahora no.» en preguntas de sí o no. Tocar una la escribe en el cuadro; no se envía sola.
- **Ocultar la columna derecha**: botón ⇥ en la barra de pestañas; el chat se queda el espacio y un botón en la cabecera del chat la vuelve a mostrar. Se recuerda por servidor (`v4-sin-panel`). Solo en escritorio.
- **Sistema, Orquestador y Trabajo y avisos movibles**: se arrastran a cualquier sitio; la posición se guarda en proporción a la ventana (sigue en su sitio al cambiar el tamaño, p. ej. con DisplayFusion), por servidor (`v4-pos-botones`). Soltar no abre el panel; clic derecho lo devuelve a su sitio.
- **Fila de skills retirada** del panel del proyecto (la API la sigue devolviendo).
- **El banner de trabajo solo aparece cuando hay que intervenir** (pruebas que esperan tu respuesta). Lo completado al 100 % y lo que Jefe Maestro está revisando sigue en «Trabajo y avisos».
- Caché `v4-shell-v32`. Validación: `test/respuestas.test.js` (4 pruebas con Groq simulado) y recorrido local a 1280×760: respuestas para la pregunta, columna oculta y recordada tras recargar, botón arrastrado, recordado y devuelto con clic derecho, clic normal que sigue abriendo el Orquestador, banner oculto sin pruebas pendientes.

## 2026-12-11 — Pestaña «Avance»: descargas, compilaciones y copias en marcha

- Nueva pestaña **Avance**, la primera del panel derecho y abierta por defecto (antes era «Entre agentes»), con contador en la pestaña (ámbar si algo va lento, rojo si parece atascado). Por cada comando largo en marcha del proyecto: tipo (descarga, compilación, copia, instalación, pruebas), quién, el comando, una barra, cuánto lleva, cuánto suele tardar, cuánto falta y el estado: 🟢 avanzando, 🟡 más lento de lo normal (>1,5× lo habitual), 🔴 parece atascado (2 min sin CPU ni disco). Botones «Ver chat» y «Detener». Debajo, los terminados hace poco con su duración frente a la habitual.
- Los CLI solo entregan la salida al terminar, así que el % se saca por fuera (`src/medir-procesos.js`, Linux /proc, solo lectura): procesos del comando (hijos del CLI nacidos tras empezar, no los MCP), CPU, bytes de E/S, RAM y archivos abiertos. **% real** cuando un archivo grande se está recorriendo (pos/tamaño: copias, empaquetados); en descargas, lo escrito y la velocidad. **% estimado** (rayado, «≈») por lo que tardó la mediana de las últimas 10 veces del mismo tipo de comando en el proyecto (`<dataDir>/avance-duraciones.json`), con tope del 95 %. Sin historial ni archivo: barra indeterminada.
- `src/avance.js` sigue los comandos con los eventos del CLI (tool_use/tool_result de Claude, item.started/completed de Codex) y el fin de turno; API `GET /api/avance?projectId=`; caché `v4-shell-v31`.
- Validación: `test/avance.test.js` (clasificación y firma, Claude y Codex, aprendizaje y estimación, % real, actividad y atasco, y medición real de /proc solo en Linux) y recorrido local de la pestaña con datos de ejemplo.

## 2026-12-11 — Resumen en vivo de lo que está haciendo el especialista

- Debajo de «<nombre> está trabajando…» aparece una o dos frases (🔍) con el análisis técnico en curso y para qué, p. ej. «Revisando RAM, disco, procesos y servicios fallidos (free, df, ps, systemctl)». Se actualiza con cada paso nuevo; la tira EJECUTANDO sigue mostrando el comando tal cual.
- Lo escribe Groq (el mismo modelo y clave que LILIT) a partir de los últimos 4 pasos lanzados y de lo último que dijo el especialista. Nunca se manda la salida de los comandos, y lo que se manda pasa antes por `ocultarSecretos`.
- Coste acotado: solo se llama mientras alguien mira a ese especialista y hay pasos nuevos; como mucho una llamada cada 8 s por especialista y una cada 1,5 s en total. Si Groq falla o tarda, se queda el último resumen; sin clave, el aviso lo dice.
- `src/narrador.js`; API `GET /api/agents/:id/narracion`; `lilit-groq.js` exporta `clave`; caché `v4-shell-v30`.
- Validación: `test/narrador.test.js` (2 pruebas con Groq simulado: entrada sin secretos ni salidas, ritmo, turno nuevo, sin clave, fallo) y recorrido local del aviso.

## 2026-12-11 — Llevar el baúl de sesiones a otro servidor

- Orquestador → 🗄️ Cuentas → «⇄ Llevar el baúl a otro servidor»: **Exportar baúl** descarga un archivo con todas las cuentas que tienen sesión iniciada (proveedor, etiqueta, correo, plan y el archivo de credencial tal cual: `.credentials.json` de Claude, `auth.json` de Codex). **Importar baúl** lo carga en otro servidor sin volver a iniciar sesión.
- Cifrado con una contraseña que escribe el usuario (mín. 10 caracteres): scrypt (N=2^15) + AES-256-GCM, que también detecta un archivo alterado. A la vista solo va el formato, la instalación de origen, la fecha y cuántas cuentas hay. La contraseña viaja en el cuerpo de la petición, no se guarda y se borra de los campos al terminar; en el servidor no queda copia del archivo.
- De una cuenta asignada a un proyecto se exporta la credencial del proyecto, que es la que se renueva al trabajar. Las cuentas sin sesión iniciada no van y se nombran.
- Importar revisa primero: tabla con qué pasará con cada cuenta (se crea / no se toca / se le pone la sesión del archivo), y solo aplica al confirmar. Una cuenta «ya existe» si coincide proveedor y correo (o etiqueta si no hay correo). Modo por defecto: no tocar las existentes; con «poner la sesión del archivo», nunca a una asignada a un proyecto. Las nuevas quedan libres, con su carpeta y la credencial con permisos 600.
- `src/baul.js`; API `POST /api/cuentas/baul/exportar {clave}` y `POST /api/cuentas/baul/importar {sobre, clave, modo, aplicar}`; eventos `baul.exportado` / `baul.importado` sin datos de las cuentas.
- Validación: `test/baul.test.js` (2 pruebas: nada en claro, credencial vigente de la asignada, contraseña errónea, archivo alterado, parámetros de cifrado abusivos, vista previa sin credenciales, crear/no pisar/reemplazar, permisos) y recorrido local en Orquestador con dos cuentas de prueba.
## 2026-12-11 — Versión de zynervox publicada como instalable

- `main` pasa a ser lo desplegado en zynervox (`chat-sistema` f338356): lo de contabo77 (baúl de cuentas, uso de Codex por cuenta, orquestador, métricas, colas por proyecto, `project_exec`) más el chat del sistema, LILIT por proyecto, PWA y el panel del proyecto.
- `install.sh`: crea `<data-dir>/cuentas` (750); `--chief-shell`, `--project-exec-helper` y `--project-executors` instalan los ayudantes root y sus reglas de sudoers (plantillas con `__USER__`, validadas con `visudo -cf` sobre un temporal, root:root 0440, idempotente). Nuevo `--system-chat`: el chat del sistema lanza cada turno con `sudo -n systemd-run` y su agente usa sudo libre, así que necesita `/etc/sudoers.d/<servicio>-sistema` (`systemd/codex-web-v7-sistema.sudoers`); sin la opción, el instalador comprueba si el usuario ya tenía ese sudo y lo dice. El resto (chat del sistema, LILIT, panel, PWA) se crea solo al arrancar.
- Lo propio de una instalación se sustituye por plantillas: `tools/project-exec.example.py` y `tools/project-executors.example.json` con marcadores `__…__` (en lugar del helper y la concesión de Zynerwaba) y se retira el manifiesto de hashes de su release. El instalador rechaza archivos con marcadores sin sustituir.
- Vuelve `test/board-datos.test.js`: `public/board-datos.js` sigue igual y la prueba pasa.
## 2026-12-11 — «Qué hace ahora» en palabras bajo cada especialista

- Antes, mientras un especialista trabajaba solo se veía la animación. Ahora, debajo de ella, una línea dice qué está haciendo: «Editando xxx.html», «Copiando archivos a backup», «Modificando index.php y buscando coincidencias», «Instalando dependencias y compilando», «Reiniciando el servicio nginx». Orden completa en el título; al pulsar, las últimas 10 acciones del turno. `aria-live="polite"`.
- Dónde: lista de especialistas y aviso «está trabajando» del chat (`public/app.js`), celda bajo cada bot de `pool://specialists` y campo «HACIENDO AHORA» del inspector (`public/orquestador.*`), y etiqueta del nodo en marcha del mapa de tareas (`public/workflow.js`). Componente común `public/actividad.js`. Mismo sondeo que ya había. Service worker `v4-shell-v30`.
- `src/actividad.js` (puro, sin dependencias): herramientas de Claude (Read/Write/Edit/Grep/Glob/WebFetch/WebSearch/Task…), herramientas MCP del equipo (send_message, read_inbox, vault_*, task_*…) y órdenes de shell. Tokeniza respetando comillas, `$(…)` y heredocs; parte por `&&`, `||`, `;`, `|`; quita `sudo`, `VAR=x`, `timeout`, `nohup`, `rtk`, `npx`; entra en `bash -lc '…'` (Codex). Une las dos partes más relevantes sin repetir y recorta a 80 caracteres. Nunca pone secretos en la frase.
- `src/cli-vivo.js`: cada línea `herramienta` lleva `actividad`; nuevo `ahora(agentId)` y `terminar()`; los eventos de Codex (`item.*` command_execution/file_change/mcp_tool_call/web_search, `turn.completed`) ya no salen en crudo y acaban igual que los de Claude.
- API (campos nuevos, opcionales): `ahora` en `agents[]` de `/api/state` y `/api/orquestador`, en `/api/agents/:id/cli`, y mapa `ahora` en `/api/workflow/state`; `actividad` en las líneas. Contrato en `core/CONTRATOS.md` C-19.
- Respaldo con Groq opcional (`src/actividad-ia.js`), apagado por defecto: `actividadIA: true` (y `actividadIAPorMinuto`, 6). Solo órdenes largas que las reglas no saben leer; la frase por reglas sale primero; caché por hash; orden sin secretos (`limpiarSecretos`). Documentado en README.
- Pruebas: `test/actividad.test.js` (130: ~100 órdenes reales, secretos, herramientas, Codex, cli-vivo y respaldo sin red).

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

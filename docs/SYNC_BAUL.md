# Equipo de instalaciones: el baúl compartido

Objetivo: varias instalaciones de codex-web (el PC, zynervox, contabo77…)
comparten el baúl de cuentas por la red Tailscale. Una cuenta añadida en una
aparece en las demás sin volver a iniciar sesión, y nunca se usa en dos sitios
a la vez. Código: `src/equipo.js`. Pruebas: `test/equipo.test.js`.

## Iguales, sin principal

- Cada instalación muestra **Mi enlace** en el baúl («⇄ Equipo»):
  `https://zynervox-ovh.tail4f0d24.ts.net:8446/#equipo:<id>:<clave pública>`.
  Lleva su dirección en Tailscale (la que pones en «Dirección de esta
  instalación»; se propone sola desde `tailscale status`), su id y su clave
  pública X25519.
- Para formar equipo, **cada una añade el enlace de la otra**. Si solo una lo
  hizo, la otra ve una **solicitud** («quiere formar equipo contigo») que puede
  aceptar o ignorar. Hasta entonces no se comparte nada.
- Cualquiera inicia un intercambio con cada miembro: cada 2 minutos
  (`equipoCadaSeg`) y a los 2 segundos de cualquier cambio de su baúl. Un cambio
  llega a todas aunque no todas se conozcan entre sí (pasa por las demás).
- Si una está apagada, las otras lo anotan («No responde») y siguen; al volver
  se ponen al día solas.

## Sin clave que escribir

Cada instalación guarda su par de claves X25519 (`equipo_ajustes`). La clave de
cada pareja sale de un intercambio Diffie-Hellman (HKDF-SHA256): nunca viaja.
Con ella va cifrado cada sobre (AES-256-GCM, con quién lo manda y a quién en
los datos autenticados), con hora (±5 min) y número de un solo uso. El `hola`
demuestra que quien manda tiene la clave privada de su enlace. No toca la
autenticación de la app: las rutas `/api/equipo/*` son las de la API.

## Un dueño por cuenta

- La cuenta **asignada** a un proyecto en una instalación es de esa
  instalación; las demás la ven «en uso en <nombre>» (`cuentas.remota`) y no la
  asignan ni la eliminan. Cada cambio de dueño lleva su hora (`cuentas.uso_at`)
  y gana el más reciente, también de paso por otras instalaciones. De lo que usa
  ella misma manda siempre su palabra, y al entrar en un equipo sus cuentas
  libres no opinan (`olvidarUsos`): si no, un «libre» más nuevo taparía un uso real.
- Antes de asignar una cuenta se sincroniza con todo el equipo en ese momento.
- Un turno de Sistema también la hace suya mientras dura (`cuentas.reserva`):
  antes de lanzarlo se pone al día con el equipo (5 s como mucho) y, si la usa
  otra, no se lanza. Al terminar la suelta y la sesión renovada llega a todas.
- La credencial buena es la del dueño (la del proyecto, que se renueva al
  trabajar) y sube sola cuando cambia (huella SHA-256). Si nadie la usa, gana la
  que se renovó más tarde (lo dice la propia credencial; si no, `cred_at`). Cada instalación recuerda qué huella tiene cada
  miembro (`equipo_huellas`) para no reenviar credenciales sin necesidad.
- Solo el dueño consulta el uso de la cuenta; las demás reciben sus límites.
- Si dos la asignaron a la vez (sin conexión), cada una conserva la suya y queda
  un aviso en el baúl: hay que liberarla en una.

## Qué sesión funciona

`src/salud-cuentas.js` guarda con la huella de cada credencial lo último que se
vio de ella: **funciona**, **caducada** o **sin comprobar**. Se sabe por la
consulta de cuota, por el botón «Probar cuentas» (`POST /api/cuentas/probar`) y
por los turnos: uno que acaba bien, o uno que falla por la sesión.

- Una caducada ni se manda ni sustituye a nadie, y deja paso a la de otra
  instalación aunque aquí esté en uso.
- Una que funciona solo cede ante otra comprobada. Si no vale en ninguna, hay que
  reconectarla en una; llega sola a las demás.
- La sustituida queda al lado como `.anterior`.
- **Consultar nunca renueva.** El permiso de renovación es de un solo uso y el
  app-server de Codex lo gasta por su cuenta si el temporal venció, aunque se le
  pida `refreshToken: false`. Se le da una copia sin ese permiso. Con el temporal
  vencido no se pregunta: queda «sin comprobar» hasta que se use.

## Qué viaja y qué no se pierde

Por cuenta: id (el mismo en todas), proveedor, etiqueta, correo, plan, quién la
usa y desde cuándo, huella y fecha de la credencial, límites de uso, y la
credencial solo cuando el otro no la tiene ya. Las cuentas «conectando» no
viajan. Las eliminadas viajan como borradas (`cuentas_borradas`) y se eliminan
en las demás, salvo donde estén asignadas.

Al formar equipo no se borra nada: lo único que viaja de entrada son las cuentas
que la otra no tiene. Una eliminación antigua solo afecta a una cuenta con ese
mismo id.

## Rutas

| Ruta | Para |
| --- | --- |
| `GET /api/equipo` | Mi enlace, los miembros y su estado, conflictos |
| `POST /api/equipo/yo` | Guardar la dirección de esta instalación |
| `POST /api/equipo/miembros` | Añadir (o aceptar) el enlace de otra |
| `DELETE /api/equipo/miembros/<id>` | Quitarla del equipo (las cuentas no se borran y dejan de verse en uso allí) |
| `POST /api/equipo/ahora` | Sincronizar ya con todas |
| `POST /api/equipo/hola`, `POST /api/equipo/sync` | Entre instalaciones |

Sustituye al baúl sincronizado con principal y cliente (`src/sync-baul.js`,
`baulSync` en config.json), que se retira.

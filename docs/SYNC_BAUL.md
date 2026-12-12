# Baúl sincronizado entre instalaciones (PC local ↔ VPS)

Objetivo: una cuenta añadida en el PC aparece en el VPS y al revés, sin volver
a iniciar sesión, y una cuenta nunca se usa en dos sitios a la vez.

## Papeles

- **Principal** (el VPS, zynervox): guarda el estado de referencia y atiende
  `POST /api/cuentas/sync`. Se activa con `baulSync.clave` en su `config.json`.
- **Cliente** (la app en el PC): cada 2 minutos, y al momento cuando cambia
  algo de su baúl, manda su estado al principal y aplica la respuesta. Se activa
  con `baulSync.url` (la dirección del principal por la red privada) y la misma
  `baulSync.clave`.

```json
"baulSync": { "clave": "…la misma en los dos…", "url": "https://…:8446", "cadaSeg": 120 }
```

La clave la pone el usuario en los dos `config.json`; no aparece en la interfaz
ni viaja nunca: cifra cada intercambio (scrypt + AES-256-GCM, el mismo cifrado
que «Llevar el baúl a otro servidor») y quien no la tiene no puede leer ni
escribir. Cada sobre lleva la hora y un número de un solo uso: uno de más de
5 minutos o repetido se rechaza. No toca la autenticación de la app.

## Un dueño por cuenta

Una sesión no puede usarse en dos máquinas a la vez: al renovar el acceso, el
anterior deja de valer. Por eso:

- La cuenta **asignada** a un proyecto en una instalación es de esa instalación.
  La otra la ve como «en uso en <instalación>» (`cuentas.remota`) y no puede
  asignarla ni eliminarla hasta que se libere allí.
- La credencial buena es la del dueño (la del proyecto, que es la que se
  renueva al trabajar). El dueño la sube cuando cambia (huella SHA-256).
- Una cuenta libre en las dos: gana la credencial más reciente (`cred_at`).
- Antes de asignar una cuenta en el cliente se sincroniza en ese momento, para
  no asignar una que el VPS acaba de tomar.
- Si las dos la asignaron a la vez (sin conexión), cada una conserva la suya y
  queda un aviso: hay que liberarla en una.
- Solo el dueño consulta el uso de la cuenta; la otra instalación recibe sus
  límites por la sincronización (consultar con una copia vieja podría forzar
  una renovación y dejar al dueño sin acceso).

## Qué viaja

Por cuenta: id (el mismo en las dos), proveedor, etiqueta, correo, plan,
asignada sí/no, huella y fecha de la credencial, sus límites de uso, y la
credencial solo cuando la otra parte no la tiene ya. Las cuentas «conectando»
(inicio de sesión a medias) no viajan. Las eliminadas viajan como «borradas»
(`cuentas_borradas`) para que se eliminen también en la otra parte, salvo que
allí estén asignadas.

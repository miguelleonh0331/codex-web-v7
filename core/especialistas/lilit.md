# 9 · LILIT

> **Área:** la auditora del equipo, su diccionario de frases, la mejora opcional con Groq y
> los nombres de arquitecto.
> **Una línea:** vigila el sistema **sin usar un modelo de lenguaje para detectar nada**, y lo
> cuenta en voz alta.

---

## Archivos que posee

| Archivo | Líneas | Qué es |
| --- | --- | --- |
| `src/lilit.js` | 257 | Detección por SQL: 14 tipos de hallazgo |
| `src/lilit-frases.js` | 334 | Diccionario de ~8-10 variantes por tipo |
| `src/lilit-groq.js` | 251 | Reescritura opcional de avisos y resumen en sencillo de Jefe Maestro |
| `src/lilit-resumen.js` | 220 | Apunta y resume cada respuesta de Jefe Maestro (tabla `lilit_resumenes`) |
| `src/nombres-arquitecto.js` | 35 | Nombre determinista del arquitecto de cada piso |

---

## Por qué no usa un modelo para vigilar

Las dos razones están escritas en la cabecera de `lilit.js` y son el diseño entero:

1. **Un especialista cuesta un turno cada vez que mira.** Vigilar cada minuto saldría más
   caro que el trabajo vigilado.
2. **Si dependiera de la cuota, se quedaría muda justo cuando se agota la cuota** — que es
   uno de los avisos que más falta hacen.

Así que LILIT detecta con **consultas SQL directas** y habla con un **diccionario de frases**.
Groq es una mejora opcional, y **solo para redactar**, nunca para detectar.

---

## `lilit.js` — los 14 tipos de hallazgo

`auditar(store, cfg, extra)` devuelve hallazgos con **clave estable** (`tipo:id:marca`) para
no repetir avisos.

| Tipo | Cómo se detecta | Nivel |
| --- | --- | --- |
| `aprobacion` | coincidencia léxica contra `PIDE_APROBACION` (17 frases) en el último mensaje `assistant` de un agente `idle`, **comparada sin tildes** | normal |
| `duda` | igual, contra `PREGUNTA` (11 frases) | normal |
| `atascado` | turno `running` > 45 min, o `pending` > 10 min | urgente / normal |
| `cuota` | turnos en `esperando_cuota` | urgente |
| `conexion` | turnos `error`/`timeout` de los últimos 30 min **cuyo error casa** `/econn\|network\|socket\|…/` | urgente |
| `error` | el resto de errores recientes | normal |
| `guardia` | filas `guardia` con `visto = 0` | urgente |
| `externo_pendiente` | externos con cola | normal |
| `externo_mudo` | externo callado > 6 h, **solo si tiene algo esperándole** | normal |
| `correo_bloqueado` | `mailbox` con `status='blocked'` en la última hora | normal |
| `contexto` | agentes por encima de `CONTEXTO_ALTO = 85 %` | bajo |
| `contexto_pese_a_todo` | igual, pero con la compactación automática activa y aun así no bastó | bajo |
| `compactado` | eventos `contexto.compactar_auto` de las últimas 6 h | bajo |
| `gasto` / `sesion` | pasados por `extra` desde `server.js` | urgente |

El tipo `compactado` existe **para que el usuario sepa por qué el especialista no recuerda
igual**. Es información, no alarma: de ahí el nivel `bajo`.

`actividad(store)` y `decirActividad(act)` son **el parte a petición**, deliberadamente fuera
de la vigilancia automática: anunciar quién empieza y quién termina sería ruido constante.

---

## `lilit-frases.js` — por qué hay un diccionario

Razón declarada: *"un aviso repetido palabra por palabra deja de oírse a los tres días: el
oído lo filtra como filtra el ruido de un ventilador"*.

- `FRASES` con 18 claves, ~8-10 variantes cada una.
- Plantillas con `{n}`, `{quien}` y **concordancia `{singular|plural}`** — para no decir "hay
  1 mensajes".
- `APERTURAS`, `APERTURAS_URGENTES` y `TRATAMIENTOS`, que `conTratamiento()` inserta al final
  sobre el texto ya montado, **respetando mayúsculas y nombres propios**.

**Reglas de escritura, documentadas:** frases cortas, sin cifras largas ni rutas, **sin
emojis ni markdown** — el sintetizador de voz los lee en alto.

---

## `lilit-groq.js` — la mejora opcional

Llama a `POST https://api.groq.com/openai/v1/chat/completions`, modelo
**`openai/gpt-oss-20b`**, `max_tokens: 220`, `temperature: 0.8`,
`AbortSignal.timeout(6000)`.

> Nota del propio archivo: *gpt-oss razona antes de escribir y ese razonamiento gasta
> presupuesto; con menos margen devuelve el campo de texto vacío.* De ahí los 220.

**Su único trabajo es reescribir varios avisos en una sola frase hablada.** Tres reglas que
el archivo marca como no negociables:

1. **Si no hay clave, no responde o tarda → `return null`** y el llamante usa el diccionario.
   **LILIT nunca se queda muda por esto.**
2. **Nunca se le manda contenido del trabajo**: solo `tipo (quien) xN`. Lo que hablas con tu
   equipo no sale de ahí.
3. **Límite de ritmo propio:** `MIN_ENTRE_LLAMADAS = 20000` ms.

Además descarta respuestas vacías o de más de 240 caracteres.

### La clave de Groq

`clave(cfg)` por este orden:

1. `process.env.GROQ_API_KEY` — **manda sobre todo**; `guardarClave` se niega a escribir el
   archivo si existe.
2. `cfg.groqKeyFile`.
3. Por omisión `<dataDir>/secretos/groq.key`, creado con `mkdir mode 0700` +
   `writeFile mode 0600` + `chmodSync 0600`.

`estadoClave(cfg)` devuelve **solo** `{configurada, cola: k.slice(-4), origen}` — *"devolverla
entera sería regalar en cada carga de la página lo que se guardó con permisos 600"*.

`guardarClave()` **valida antes de persistir** (`probar()` contra `/v1/models`, comprobando
que el modelo esté disponible), porque una clave mala dejaría a LILIT con el diccionario para
siempre **sin explicación**.

---

## `nombres-arquitecto.js`

```js
nombreArquitecto(nombreProyecto, semilla) → `Arqui ${nombreDeterminista(semilla)} de ${nombreProyecto}`
```

Tabla `NOMBRES` de 40 nombres propios latinoamericanos. **Propósito:** el arquitecto es el
jefe inamovible del piso y debe **distinguirse a simple vista** del resto del equipo, que
lleva nombres de área ("Backend", "Telefonia").

`nombreDeterminista(semilla)` es un hash `h = (h*31 + c) >>> 0`. **Tres motivos para que sea
determinista y no aleatorio:** el mismo proyecto genera siempre el mismo arquitecto si se
recalcula; dos proyectos creados a la vez no chocan; y **`Math.random` está prohibido en este
runtime**.

Se consume al crear un piso (`POST /api/projects`), y el frontend muestra el resultado.

---

## Lado cliente (vive en `app.js`, pero la política es mía)

- Interruptor `#lilit-on` (`localStorage['v4-lilit']`), **oculto si `!VOZ.soportado`**. Al
  encenderlo fuerza `VOZ.activa = true` y limpia `lilitDichos`.
- `lilitMirar()` cada 60 s:
  - filtra hallazgos nuevos contra el `Set lilitDichos`,
  - **retira del Set los que dejaron de aparecer** — si vuelve a pasar, vuelve a avisar,
  - **descarta el nivel `bajo` salvo que haya urgentes**,
  - si hay más de uno, pide `POST /api/lilit/redactar`.
- Botón `#lilit-estado`: parte **completo bajo petición** (incluye `bajo`), empieza por
  `"Señor. …"`, usa `VOZ.anunciaSiempre` (ignora el interruptor, porque si no parecería roto),
  marca todo como dicho y abre la pestaña LILIT.

---

## Contrato — PUEDO

- Añadir tipos de hallazgo con su consulta SQL y su entrada en `FRASES`.
- Añadir variantes de frase, aperturas y tratamientos.
- Ajustar umbrales (`MIN_ATASCADO`, `MIN_ENCOLADO`, `CONTEXTO_ALTO`).
- Cambiar el modelo de Groq o el prompt de redacción.

## Contrato — NO PUEDO

- **Usar un modelo de lenguaje para DETECTAR.** La detección es SQL. Es el diseño, no una
  limitación temporal.
- **Hacer que LILIT dependa de Groq para hablar.** Sin clave, con error o con timeout, el
  diccionario tiene que funcionar.
- **Mandar a Groq contenido del trabajo del equipo**, salvo la respuesta final de Jefe Maestro
  para resumirla (decisión del usuario, 2026-12-10), y siempre pasada por `ocultarSecretos`.
  Para redactar avisos, solo `tipo (quien) xN`.
- **Quitar el límite de ritmo de 20 s.**
- **Devolver la clave de Groq entera** por ninguna vía.
- **Guardar una clave sin validarla antes.**
- **Meter emojis, markdown, rutas o cifras largas en las frases.** Las lee un sintetizador.
- **Romper la concordancia `{singular|plural}`.**
- **Avisar en cada sondeo.** El `Set lilitDichos` y la retirada selectiva son la política:
  un aviso por aparición, no por tick.
- **Anunciar quién empieza y quién termina automáticamente.** Eso es el parte a petición.
- **Usar `Math.random`.** Está prohibido en este runtime; usa hash determinista.
- **Hacer aleatorio el nombre del arquitecto.**

---

## Interfaces que expongo

```js
lilit.auditar(store, cfg, {gasto, sesion})  → hallazgos[]  con clave estable
lilit.actividad(store)                      → {texto, …}   parte a petición
lilit.decir(hallazgo)                       → frase del diccionario
lilit.decirActividad(act)                   → frase

lilitGroq.disponible(cfg)                   → boolean
lilitGroq.MODELO
lilitGroq.redactar(cfg, hallazgos)          → string | null   ← null = usa el diccionario
lilitGroq.estadoClave(cfg)                  → {configurada, cola, origen}   nunca la clave
lilitGroq.guardarClave(cfg, clave)          → valida antes de persistir
lilitGroq.borrarClave(cfg)
lilitGroq.resumir(cfg, texto, {proyecto})  → {texto} | {error}   nunca lanza
lilitGroq.ocultarSecretos(texto)            → texto sin claves, tokens ni contraseñas

new ResumenesJefe({cfg, store}).iniciar()   → ronda cada 15 s: descubrir() + procesar()
  .noOidos() .marcarOidos(ids) .listar() .rehacer(id) .pendientes()
GET /api/lilit → + resumenes (no oídos), resumenesPendientes
GET /api/lilit/resumenes · POST /api/lilit/resumenes/oidos · POST /api/lilit/resumenes/:id/rehacer

nombreArquitecto(nombreProyecto, semilla)   → 'Arqui <Nombre> de <Proyecto>'
NOMBRES                                     → 40 nombres
```

## Interfaces que consumo

`store` (consultas SQL directas, de solo lectura), `cfg`, `fetch` global, `node:fs`,
`node:path`.

---

## Invariantes

1. **La detección no usa modelo.** SQL y coincidencia léxica.
2. **Groq es opcional y falla a `null`.**
3. **A Groq solo sale contenido del trabajo en `resumir()`**: la respuesta de Jefe Maestro, sin
   secretos y recortada. Sin clave o si falla 3 veces, LILIT da un extracto propio.
4. **La clave nunca se devuelve entera.** Solo los 4 últimos y el origen.
5. **`GROQ_API_KEY` del entorno manda** y bloquea la escritura del archivo.
6. **La clave se valida antes de persistir.**
7. **Las frases son para una voz:** sin emojis, sin markdown, con concordancia.
8. **Un aviso por aparición**, con retirada selectiva del `Set`.
9. **El nivel `bajo` se descarta salvo que haya urgentes.**
10. **El parte de actividad es a petición**, nunca automático.
11. **Los nombres de arquitecto son deterministas.** `Math.random` prohibido.

---

## Deuda conocida en mi área

- **D-61** `/api/lilit` usa el **`cfg` global**: `sesion.estado(sesion.archivoSesion(cfg))` y
  `lilit.auditar(store, cfg, …)`. LILIT audita con la sesión y el gasto **de la instalación,
  no del piso abierto**. Con varios pisos, informa la caducidad de una cuenta que ya nadie
  usa para trabajar.
- **D-62** Todas las consultas de `auditar` son **globales**: LILIT habla de agentes de pisos
  que el usuario no está mirando. Es el síntoma más visible de D-53 (el panel sin scoping).
- **D-63** `/api/lilit`, `/api/lilit/redactar` y los tres endpoints de la clave **no reciben
  `projectId`** desde el frontend.

Nota: estos tres son el mismo problema visto desde tres sitios. El arreglo correcto es
decidir primero **si LILIT es de la instalación o del piso**. Hoy el código dice
"instalación" y la UI sugiere "piso". Esa decisión es del usuario, no se asume.

---

## Checklist antes de cerrar un cambio aquí

```
[ ] ¿Tipo de hallazgo nuevo? → consulta SQL + entrada en FRASES + nivel asignado
[ ] ¿Frase nueva? → sin emojis, sin markdown, sin rutas; con {singular|plural} si lleva {n}
[ ] ¿Toqué Groq? → ¿sigue devolviendo null ante cualquier problema?
[ ] ¿Toqué la clave? → ¿sigue sin salir entera? ¿se valida antes de guardar?
[ ] ¿Usé Math.random? → NO. Hash determinista.
[ ] node --check src/lilit*.js src/nombres-arquitecto.js
[ ] Prueba REAL: encender el interruptor y escuchar un aviso de verdad
[ ] Prueba REAL sin clave de Groq: debe hablar igual, con el diccionario
```

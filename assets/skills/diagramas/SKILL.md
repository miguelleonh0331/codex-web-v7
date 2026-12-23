---
name: diagramas
description: >
  Dibuja diagramas en el chat (flujos, secuencias, tablas y relaciones, estados)
  con un bloque mermaid que MADRE convierte en dibujo. Usar cuando el usuario pida
  "grafica", "graficame", "dibuja", "diagrama", "flujo de...", "esquema",
  "mapa de...", "como se relacionan las tablas", o cuando un proceso con varios
  pasos o decisiones se entienda mejor viendolo.
---

# Diagramas

El chat dibuja los bloques ```mermaid. Escribe el diagrama en tu respuesta final, en un bloque ```mermaid cerrado con ```. No hagas dibujos con caracteres, no crees archivos SVG o HTML y no instales nada.

## Antes de dibujar

Lee lo real: codigo, configuracion, dialplan, esquema de la base. No dibujes de memoria ni completes huecos con lo que suele haber.
- Lo que no pudiste comprobar va con linea de puntos `-.->` y la etiqueta "sin confirmar".
- Debajo del dibujo, una linea con las fuentes: `Fuentes: ruta/archivo:linea, ...`.

## Que tipo usar

| Piden | Tipo |
|---|---|
| Pasos y decisiones de un proceso | `flowchart TD` |
| Quien llama a quien y en que orden | `sequenceDiagram` |
| Tablas y sus relaciones | `erDiagram` |
| Estados de una llamada, tarea o pedido | `stateDiagram-v2` |

## Reglas para que salga bien

- Entre 4 y 12 cajas. Si hay mas, un diagrama general y otro por cada parte.
- En `flowchart`, el texto de cajas y flechas va SIEMPRE entre comillas: `A["Contesta (Asterisk)"]`, `A -->|"si"| B`.
- Identificadores cortos sin espacios ni acentos: `A`, `ivr`, `cola1`. Nunca `end` como identificador.
- Textos cortos y en el idioma del usuario, con palabras que entienda. Nombres tecnicos solo si ayudan.
- Para partir una linea dentro de una caja: `<br/>`.
- Sin colores ni estilos (`style`, `classDef`, `%%{init}%%`) y sin `click`: los colores los pone el tema.
- Para agrupar: `subgraph id["Titulo"]` ... `end`.

## Ejemplo

```mermaid
flowchart TD
  entra["Entra la llamada"] --> central["Central: contesta y graba"]
  central --> menu{"¿Que marca el cliente?"}
  menu -->|"1"| bot["Bot de voz"]
  menu -->|"2"| agente["Agente humano"]
  menu -.->|"nada: sin confirmar"| cuelga["Se corta"]
```

## Al responder

Primero el dibujo, luego una o dos frases con lo importante. No repitas en texto cada caja.
En avisos y peticiones de prueba (`attention`) no pongas diagramas: ahi se leen como texto.

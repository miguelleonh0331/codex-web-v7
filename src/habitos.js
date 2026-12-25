'use strict';
/*
 * Habitos de trabajo comunes a todos los agentes de MADRE (especialistas y
 * chat de Sistema), para que Codex trabaje como Claude: reconocer con rtk,
 * buscar con rg, responder comprimido y tener ponytail a mano.
 *
 * Por que (auditoria 2026-12-20, docs/CHANGELOG_AGENT.md): Codex ya trae su
 * propio rg y lo usa; lo que faltaba era rtk fuera de soundhound, avisar de que
 * fd y ast-grep no existen (intentos fallidos) y las skills por defecto.
 */
const fs = require('node:fs');
const path = require('node:path');

const ASSETS_SKILLS = path.join(__dirname, '..', 'assets', 'skills');
const WIN = process.platform === 'win32';

/** Reconocimiento del terreno: con rtk si lo hay. En Windows «rtk ls» no sirve (no hay ls). */
function reconocimiento(cfg, win = WIN) {
  if (!cfg.rtkBin) {
    return `A. RECONOCE ANTES DE LEER ENTERO.
   Para orientarte usa busquedas y listados acotados, no volcados completos:
   grep con contexto corto, listados sin -l, lecturas por rango de lineas.
   Lee un archivo entero solo cuando ya sabes que vas a editarlo.`;
  }
  return `A. RECONOCE CON FILTRO, LEE ENTERO SOLO LO QUE VAS A TOCAR.
   Tienes "rtk" instalado, que recorta salidas antes de que lleguen a tu
   contexto. Medido sobre este codigo:
${win ? '' : '     rtk ls <dir>              en vez de ls -la      -> 77% menos\n'}     rtk git status            en vez de git status  -> 51% menos
     rtk read -m 80 <archivo>  vista estructural     -> 95% menos
     rtk read -l aggressive <archivo>  firmas sin cuerpos -> 82% menos
   Uso correcto: rtk para ORIENTARTE (que hay, donde esta, que forma tiene).
   Cuando ya sabes que archivo vas a editar, leelo entero con tu herramienta
   normal: para editar necesitas el texto exacto.
   Aviso: "rtk read" sin banderas NO filtra nada, es un paso a traves. El
   ahorro esta en -m y en -l aggressive.`;
}

/** Como buscar. Claude tiene sus herramientas Grep y Glob; Codex, el rg que trae consigo. */
function busqueda(proveedor) {
  if (proveedor === 'claude' || proveedor === 'deepseek') {
    return `D. BUSCA CON TUS HERRAMIENTAS, NO CON LA SHELL.
   Para buscar texto usa Grep y para encontrar archivos Glob: ya respetan
   .gitignore y acotan la salida. No uses grep -r ni find para eso.`;
  }
  return `D. BUSCA CON rg.
   - Texto o patron: rg -n <patron> <ruta>. Respeta .gitignore: devuelve
     casi la mitad de lineas que grep -r. Acota con -t js, -g '*.py' o -m 20.
   - Archivos: rg --files <ruta> -g '<patron>'.
   - Pasa SIEMPRE una ruta a rg: sin ruta lee la entrada estandar y se queda
     esperando.
   - Aqui no hay fd ni ast-grep: no los intentes. «sg» no es ast-grep.
   - No escribas scripts de python para buscar o leer: rg y lecturas por
     rango de lineas bastan.`;
}

/** Estilo cavernicola ultra (la skill «ultracave», que solo se activa a mano: aqui va por defecto). */
function estilo(cfg) {
  if (cfg.cavernicola === false) return '';
  return `ESTILO DE RESPUESTA: cavernicola ultra (por defecto)
Respuestas comprimidas al maximo: fragmentos, una palabra si basta, cada dato
una sola vez. Toda la sustancia tecnica se queda; solo muere el relleno.
- Nunca recortes: codigo, comandos, rutas, nombres de API, errores (literales),
  negaciones (no, nunca, solo, excepto), numeros y unidades. Idioma del usuario.
  Sin abreviaturas inventadas ni flechas.
- Sin prefacios ni anuncios de lo que vas a hacer; sin resumen tras una lista.
- Entre herramientas, nada de texto salvo cambio de rumbo o algo que confirmar.
- Prosa normal para: avisos de seguridad, acciones irreversibles, frases con dos
  lecturas, preguntas al usuario con sus opciones, y todo lo que quede escrito
  fuera del chat (codigo, comentarios, commits, documentacion, memoria,
  mensajes a otros agentes).
- Si el usuario pide «modo normal», deja este estilo.`;
}

/** El chat dibuja los bloques mermaid (public/diagramas.js); el detalle esta en la skill «diagramas». */
function diagramas(cfg) {
  if (!(cfg.skillsBase || []).includes('diagramas')) return '';
  return `DIAGRAMAS: si el usuario pide graficar, dibujar o ver un flujo, un esquema o
relaciones, responde con un bloque \`\`\`mermaid cerrado: el chat lo dibuja. Nada de
dibujos con caracteres ni archivos de imagen. Antes lee la skill «diagramas» y
el codigo o la configuracion real; di las fuentes y marca lo no confirmado.`;
}

/**
 * Copia las skills por defecto (cfg.skillsBase: ponytail y diagramas) a <dir>/skills, la
 * carpeta que leen tanto Claude (CLAUDE_CONFIG_DIR) como Codex (CODEX_HOME).
 * No pisa una que ya este: si alguien la cambio, manda su version.
 * shortcut: una version nueva de la skill no llega a las carpetas que ya la
 * tienen; para actualizarla, borrar esa copia.
 */
function sembrarSkills(dir, cfg) {
  const hechas = [];
  if (!dir) return hechas;
  for (const nombre of cfg.skillsBase || []) {
    const origen = path.join(ASSETS_SKILLS, nombre, 'SKILL.md');
    const destino = path.join(dir, 'skills', nombre, 'SKILL.md');
    try {
      if (fs.existsSync(destino) || !fs.existsSync(origen)) continue;
      fs.mkdirSync(path.dirname(destino), { recursive: true });
      fs.copyFileSync(origen, destino);
      hechas.push(nombre);
    } catch { /* ayuda, no requisito: el turno sigue */ }
  }
  return hechas;
}

/** PATH con la carpeta de rtk delante, con el separador de la plataforma. */
function pathConRtk(cfg, actual) {
  const base = actual || '';
  if (!cfg.rtkBin) return base;
  const dir = path.dirname(cfg.rtkBin);
  const partes = base.split(path.delimiter);
  const igual = WIN ? (d) => d.toLowerCase() === dir.toLowerCase() : (d) => d === dir;
  return partes.some(igual) ? base : [dir, base].filter(Boolean).join(path.delimiter);
}

module.exports = { reconocimiento, busqueda, estilo, diagramas, sembrarSkills, pathConRtk, ASSETS_SKILLS };

'use strict';
/**
 * Proveedor A PRUEBA: quotum.org, con el programa Claude Code.
 *
 * Solo existe en el chat de Sistema y solo si config.json tiene `quotum: true`.
 * quotum habla el formato «chat» de OpenAI: entre medias esta quotum-puente.js.
 *
 * Quien controla ese servicio decide que herramientas pide usar el modelo. Por
 * eso aqui el agente no tiene shell ni navegador y trabaja en su carpeta.
 */
const fs = require('node:fs');
const path = require('node:path');
const claude = require('./claude');
const puente = require('../quotum-puente');

const MODELO = 'officina-deepseek-v4-1-flash';
const HERRAMIENTAS = 'Read,Edit,Write,Glob,Grep';

const carpeta = (cfg) => path.join(cfg.dataDir, 'pruebas-quotum');

module.exports = {
  ...claude,
  nombre: 'quotum',
  etiqueta: 'quotum (prueba)',
  modelos: [MODELO],
  modeloPorDefecto: MODELO,
  esfuerzos: ['low', 'medium'],     // lo que admite una llamada gratis
  modeloCli: () => MODELO,
  carpeta,

  entorno() {
    const url = puente.url();
    if (!url) throw new Error('El traductor de quotum no está en marcha. Reinicia MADRE.');
    return {
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_MODEL: MODELO,
      ANTHROPIC_DEFAULT_OPUS_MODEL: MODELO,
      ANTHROPIC_DEFAULT_SONNET_MODEL: MODELO,
      ANTHROPIC_DEFAULT_FABLE_MODEL: MODELO,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: MODELO,
      CLAUDE_CODE_SUBAGENT_MODEL: MODELO,
      // Limites de una llamada gratis: 128.000 tokens de entrada y 8.192 de salida.
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '110000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
    };
  },

  /** Lo que sustituye al control total de Sistema: su carpeta y herramientas de archivos. */
  limites(cfg, adjuntos) {
    const cwd = carpeta(cfg);
    fs.mkdirSync(cwd, { recursive: true });
    return {
      cwd,
      args: ['--permission-mode', 'acceptEdits', '--tools', HERRAMIENTAS, '--strict-mcp-config',
        // Lo que el modelo deje escrito en su carpeta no puede ser configuracion del CLI.
        '--setting-sources', 'user',
        ...(fs.existsSync(adjuntos) ? ['--add-dir', adjuntos] : [])]
    };
  },

  prompt(cfg) {
    return [
      'Eres un asistente a prueba en el chat de Sistema de codex-web. Responde en espanol, breve y claro.',
      `Trabajas solo dentro de la carpeta ${carpeta(cfg)}: ahi puedes leer, crear, editar y buscar archivos.`,
      'No tienes shell ni navegador y no puedes tocar nada fuera de esa carpeta. Si te piden algo que lo necesite, dilo en vez de inventar el resultado.',
      'Al terminar, resume que hiciste y que archivos cambiaste.'
    ].join('\n');
  }
};

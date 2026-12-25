'use strict';
/**
 * Proveedor: DeepSeek, a traves del mismo programa Claude Code.
 *
 * DeepSeek ofrece una entrada compatible con la API de Anthropic. Solo cambian
 * la direccion, los modelos y la clave; el resto es claude.js. Siempre es de
 * pago: necesita una cuenta por API key (src/claves.js).
 */
const claude = require('./claude');

const MODELOS = ['deepseek-flash', 'deepseek-v4-pro'];
const POR_DEFECTO = MODELOS[0];

/** Un modelo heredado de otro proveedor («sonnet») no vale aqui: se usa el de defecto. */
const modeloPara = (elegido) => (/^deepseek-/.test(elegido || '') ? elegido.replace('[1m]', '') : POR_DEFECTO);
/** El CLI solo usa la ventana de un millon de tokens si el nombre lo pide. */
const modeloCli = (elegido) => `${modeloPara(elegido)}[1m]`;

module.exports = {
  ...claude,
  nombre: 'deepseek',
  etiqueta: 'DeepSeek',
  modelos: MODELOS,
  modeloPorDefecto: POR_DEFECTO,
  niveles: {
    rapido: { model: 'deepseek-flash', effort: 'low' },
    normal: { model: 'deepseek-flash', effort: 'high' },
    profundo: { model: 'deepseek-v4-pro', effort: 'max' }
  },
  modeloPara,
  modeloCli,

  /** Lo que cambia respecto a Claude. Los nombres que el CLI use por su cuenta caen en el modelo barato. */
  entorno() {
    return {
      ANTHROPIC_BASE_URL: process.env.V4_DEEPSEEK_URL || 'https://api.deepseek.com/anthropic',
      ANTHROPIC_MODEL: `${POR_DEFECTO}[1m]`,
      ANTHROPIC_DEFAULT_OPUS_MODEL: `${POR_DEFECTO}[1m]`,
      ANTHROPIC_DEFAULT_SONNET_MODEL: `${POR_DEFECTO}[1m]`,
      ANTHROPIC_DEFAULT_FABLE_MODEL: `${POR_DEFECTO}[1m]`,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: POR_DEFECTO,
      CLAUDE_CODE_SUBAGENT_MODEL: POR_DEFECTO,
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '786432'
    };
  },

  preparar(cfg, agent, turn, systemPrompt) {
    return claude.preparar(cfg, { ...agent, model: modeloCli(agent.model) }, turn, systemPrompt);
  }
};

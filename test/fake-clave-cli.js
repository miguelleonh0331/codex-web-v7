'use strict';
/*
 * Claude Code falso para las cuentas por API key. Lo que hace depende del
 * mensaje: «gasta» no para de responder, «chiva» enseña la clave y «rechaza»
 * simula una clave anulada. Guarda como fue llamado en llamada-<n>.json.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const args = process.argv.slice(2);
const de = (n) => { const i = args.indexOf(n); return i < 0 ? null : args[i + 1]; };
const dir = process.env.CLAUDE_CONFIG_DIR;
const ayuda = de('--settings') && JSON.parse(de('--settings')).apiKeyHelper;
const clave = ayuda ? execSync(ayuda, { encoding: 'utf8' }) : null;
const n = fs.readdirSync(dir).filter((f) => f.startsWith('llamada-')).length + 1;
fs.writeFileSync(path.join(dir, `llamada-${n}.json`), JSON.stringify({
  args, clave, env: process.env, credencial: fs.existsSync(path.join(dir, '.credentials.json')) }));

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const prompt = de('-p');
const session_id = de('--resume') || 'ses-clave';
const uso = { input_tokens: 1000, cache_read_input_tokens: 20000, cache_creation_input_tokens: 0, output_tokens: 1 };
const texto = (id, t) => out({ type: 'assistant', message: { id, model: de('--model') || 'claude-sonnet', usage: uso, content: [{ type: 'text', text: t }] } });

(async () => {
  out({ type: 'system', subtype: 'init', session_id });
  if (prompt.includes('sin cupo')) return out({ type: 'result', is_error: true, result: "You've hit your 5-hour limit · resets 4:30am (America/Lima)", session_id });
  if (prompt.includes('rechaza')) return out({ type: 'result', is_error: true, result: `Invalid API key · ${clave}`, session_id });
  if (prompt.includes('gasta')) {
    for (let i = 0; i < 400; i++) { texto('g' + i, 'x'.repeat(30000)); await new Promise((r) => setTimeout(r, 50)); }
  }
  texto('m' + n, prompt.includes('chiva') ? `la clave es ${clave}` : 'trabajando');
  // Como el CLI de verdad: al continuar, informa del total de la conversacion.
  const f = path.join(dir, 'total.json');
  const v = (de('--resume') && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).v : 0) + 1;
  fs.writeFileSync(f, JSON.stringify({ v }));
  out({ type: 'result', subtype: 'success', is_error: false, result: prompt.includes('chiva') ? `Es ${clave}` : 'Hecho.', session_id, num_turns: 1,
    total_cost_usd: 0.03 * v, usage: { ...uso, output_tokens: 2000 },
    modelUsage: { [de('--model') || 'claude-sonnet']: { inputTokens: 1000 * v, outputTokens: 2000 * v, cacheReadInputTokens: 20000 * v, cacheCreationInputTokens: 0, costUSD: 0.03 * v } } });
})();

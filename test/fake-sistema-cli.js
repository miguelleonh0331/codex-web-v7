'use strict';
/*
 * CLI falso para las pruebas del chat de sistema. Imita la salida de
 * Claude Code (stream-json) o de Codex (exec --json) segun los argumentos.
 *
 * El comportamiento lo decide la credencial que el chat instalo, asi cada
 * cuenta de prueba se porta distinto:
 *   { "modo": "ok" | "sin_cuota" | "lento" | "error", "renovar": true }
 * Guarda sus argumentos en <carpeta de sesion>/args-<n>.json.
 */
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const esCodex = args[0] === 'exec';
const dir = esCodex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
const cred = path.join(dir, esCodex ? 'auth.json' : '.credentials.json');
let conf = {};
try { conf = JSON.parse(fs.readFileSync(cred, 'utf8')); } catch { /* sin credencial */ }
const n = fs.readdirSync(dir).filter((f) => f.startsWith('args-')).length + 1;
fs.writeFileSync(path.join(dir, `args-${n}.json`), JSON.stringify({ args, cuenta: conf.cuenta || null }));

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (conf.renovar) fs.writeFileSync(cred, JSON.stringify({ ...conf, renovado: true, renovar: false }));
  if (conf.modo === 'lento') await pausa(Number(conf.espera || 30000));
  if (esCodex) {
    out({ type: 'thread.started', thread_id: 'th-' + (conf.cuenta || 'x') });
    out({ type: 'turn.started' });
    if (conf.modo === 'sin_cuota') {
      out({ type: 'error', message: "You've hit your usage limit. Try again at 4:30am." });
      out({ type: 'turn.failed', error: { message: "You've hit your usage limit." } });
      return;
    }
    out({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: "bash -lc 'sudo id -u'", status: 'in_progress' } });
    out({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: "bash -lc 'sudo id -u'", aggregated_output: '0\n', exit_code: 0, status: 'completed' } });
    out({ type: 'item.completed', item: { id: 'i2', type: 'command_execution', command: 'false', aggregated_output: '', exit_code: 1, status: 'failed' } });
    out({ type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: 'Listo desde codex.' } });
    out({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 7 } });
    return;
  }
  out({ type: 'system', subtype: 'init', session_id: 'ses-' + (conf.cuenta || 'x') });
  if (conf.modo === 'sin_cuota') {
    out({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', status: 'rejected', utilization: 1, resetsAt: 1900000000 } });
    out({ type: 'result', is_error: true, result: "You've hit your 5-hour limit · resets 4:30am (America/Lima)", session_id: 'ses-' + conf.cuenta });
    return;
  }
  if (conf.modo === 'error') {
    out({ type: 'result', is_error: true, result: 'algo salio mal', session_id: 'ses-' + conf.cuenta });
    return;
  }
  out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Voy a comprobar quien soy.' }] } });
  out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sudo whoami' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'root', is_error: false }] } });
  out({ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: '/etc/hostname' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', content: [{ type: 'text', text: 'servidor' }] }] } });
  out({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', status: 'allowed', utilization: 0.42, resetsAt: 1900000000 } });
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'Listo: soy root.', session_id: 'ses-' + (conf.cuenta || 'x'), total_cost_usd: 0.0123, num_turns: 3, usage: { input_tokens: 10, output_tokens: 5 } }));
})();

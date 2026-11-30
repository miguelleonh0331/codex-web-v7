#!/usr/bin/env node
'use strict';
// Deterministic CLI used only by workflow integration tests; no model or production account.
const fs = require('node:fs');
const args = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.v4.env;
const prompt = args[args.indexOf('-p') + 1] || '';
const text = /NEEDS_HUMAN/.test(prompt) && !/Resultado aportado/.test(prompt) ? 'attention' : 'complete';
async function main() {
  console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',input:{command:'printf workflow-test'}}]}}));
  console.log(JSON.stringify({type:'user',message:{content:[{type:'tool_result',content:'workflow-test'}]}}));
  const r = await fetch(config.V4_API + '/api/internal/workflow', { method:'POST',
    headers:{'content-type':'application/json','x-v4-bridge-token':config.V4_BRIDGE_TOKEN},
    body:JSON.stringify({agentId:config.V4_AGENT_ID,turnId:Number(config.V4_TURN_ID),operation:'task_update',
      action:text,result:text==='attention'?'Confirma en tu dispositivo que hay audio.':'Entrega de integración',evidence:'Prueba determinista: output workflow-test'}) });
  if (!r.ok) throw new Error(await r.text());
  console.log(JSON.stringify({type:'result',result:'Entrega de integración',session_id:'fixture-session',usage:{input_tokens:10,output_tokens:5}}));
}
main().catch(e => {console.error(e.message);process.exitCode=1;});

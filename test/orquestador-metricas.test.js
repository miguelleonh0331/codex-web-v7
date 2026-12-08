'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/db');
const { informe, resumir, valorar } = require('../src/orquestador-metricas');
const codex = require('../src/proveedores/codex');
const claude = require('../src/proveedores/claude');
const iso = n => new Date(Date.UTC(2026, 11, 8, 0, 0, n)).toISOString();
function fixture(t) {
  const store = new Store(':memory:'); t.after(() => store.db.close());
  for (const id of ['a','b']) {
    store.createProject({ id,name:id,sessionDir:'/sessions/'+id,rutaPrincipal:'/sources/'+id });
    store.createAgent({ id,projectId:id,name:id,instructions:'test',home:'/test',workspace:'/test',esArquitecto:true });
  }
  function task(id,parentId) { return store.workflow.create(store.getAgent('a'), { owner:'a',title:id,instructions:'test',acceptance:'test',parentId }); }
  function run(taskId, start, end, extra={}) {
    const id=store.enqueueTurn({agentId:'a',origin:'user',prompt:'test',taskId});
    store.markTurnRunning(id,{proveedor:'codex',modelo:'gpt-6.1-sol'});
    store.finishTurn(id,{status:'done',uso:{input_tokens:100,output_tokens:20,cache_read_input_tokens:50},...extra});
    store.db.prepare('UPDATE turn_runs SET started_at=?,ended_at=? WHERE turn_id=?').run(iso(start),iso(end),id);
    return id;
  }
  return {store,task,run};
}
test('paralelismo: tiempo unido, horas de agentes y padres sin duplicar total',t=>{
  const {store,task,run}=fixture(t); const padre=task('padre'),hijo=task('hijo',padre.id);
  run(padre.id,0,10);run(hijo.id,5,15);
  store.db.prepare("UPDATE work_tasks SET status='done',updated_at=?").run(iso(20));
  const r=informe(store,'a',Date.parse(iso(40)));
  assert.equal(r.total.ejecucionMs,15000);assert.equal(r.total.agentesMs,20000);
  assert.equal(r.total.entrada+r.total.salida+r.total.cache,340);
  assert.equal(r.trabajos.find(x=>x.id===padre.id).agentesMs,20000);
  assert.equal(r.trabajos.find(x=>x.id===hijo.id).agentesMs,10000);
  assert.equal(r.trabajos.find(x=>x.id===padre.id).transcurridoMs,20000);
  assert.equal(informe(store,'b').total.intentos,0);
});
test('contador activo y cierre congelado; cuota no cuenta como ejecución',t=>{
  const {store,task}=fixture(t);const tarea=task('trabajo');
  const id=store.enqueueTurn({agentId:'a',origin:'user',prompt:'test',taskId:tarea.id});
  store.markTurnRunning(id,{proveedor:'codex',modelo:'gpt-6.1-terra'});
  store.db.prepare('UPDATE turn_runs SET started_at=? WHERE turn_id=?').run(iso(0),id);
  let r=informe(store,'a',Date.parse(iso(10)));assert.equal(r.total.agentesMs,10000);assert.equal(r.total.enCurso,1);assert.equal(r.total.sinCoste,1);
  store.esperarCuota(id,iso(30),'quota');
  store.db.prepare('UPDATE turn_runs SET ended_at=? WHERE turn_id=?').run(iso(10),id);
  r=informe(store,'a',Date.parse(iso(20)));assert.equal(r.total.agentesMs,10000);assert.equal(r.total.enCurso,0);
  store.markTurnRunning(id,{proveedor:'codex',modelo:'gpt-6.1-terra'});
  store.db.prepare('UPDATE turn_runs SET started_at=? WHERE turn_id=? AND ended_at IS NULL').run(iso(30),id);
  store.finishTurn(id,{status:'done',uso:{input_tokens:0,output_tokens:0}});
  store.db.prepare('UPDATE turn_runs SET ended_at=? WHERE turn_id=? AND started_at=?').run(iso(40),id,iso(30));
  store.db.prepare("UPDATE work_tasks SET status='done',updated_at=? WHERE id=?").run(iso(40),tarea.id);
  r=informe(store,'a',Date.parse(iso(50)));assert.equal(r.total.intentos,2);assert.equal(r.total.agentesMs,20000);assert.equal(r.trabajos[0].transcurridoMs,40000);
  assert.equal(informe(store,'a',Date.parse(iso(59))).trabajos[0].transcurridoMs,40000);
});
test('Codex: caché es subconjunto de entrada; coste estimado separado del informado',()=>{
  const out=codex.resultado(null,{bolsa:{texto:'ok',uso:{input_tokens:1000,cached_input_tokens:800,output_tokens:10}},stdout:'',stderr:'',code:0});
  assert.equal(out.uso.input_tokens,200);
  const v=valorar({proveedor:'codex',modelo:'gpt-6.1-sol',uso:out.uso})[0];
  assert.equal(v.entrada+v.cache,1000);assert.equal(v.fuente,'estimado');
  assert.ok(Math.abs(v.usd-0.00058)<1e-10);
  assert.equal(valorar({proveedor:'codex',modelo:'desconocido',uso:out.uso})[0].usd,null);
});
test('Claude: cada modelo conserva consumo y coste, incluso si termina con error',()=>{
  const modelUsage={'claude-opus-5-5':{inputTokens:100,outputTokens:20,cacheReadInputTokens:30,costUSD:2},'claude-haiku-5-5':{inputTokens:10,outputTokens:2,costUSD:0.1}};
  const out=claude.resultado({is_error:true,result:'limit',usage:{input_tokens:110},total_cost_usd:2.1,modelUsage},{});
  const r=resumir([{proveedor:'claude',modelo:'opus',uso:out.uso,modelUsage:out.modelUsage,cost_usd:out.cost}],Date.now());
  assert.equal(r.modelos.length,2);assert.equal(r.informadoUsd,2.1);assert.equal(r.estimadoUsd,0);assert.equal(r.entrada,110);
});
test('histórico sin inventar modelo/coste, agente archivado y persistencia de intentos',t=>{
  const {store,task,run}=fixture(t);const tarea=task('histórico');const id=run(tarea.id,0,10);
  store.db.prepare('DELETE FROM turn_runs WHERE turn_id=?').run(id);
  store.db.prepare('UPDATE turns SET started_at=?,ended_at=?,proveedor=NULL,modelo=NULL,cost_usd=NULL WHERE id=?').run(iso(0),iso(10),id);
  store.updateAgent('a',{archived:1});
  let r=informe(store,'a',Date.parse(iso(20)));
  assert.equal(r.historicoParcial,true);assert.equal(r.total.sinCoste,1);assert.equal(r.total.modelos[0].modelo,'no informado');
  assert.equal(r.total.agentesMs,10000);
  const pending=store.enqueueTurn({agentId:'b',origin:'user',prompt:'test'});store.markTurnRunning(pending);
  store.recoverStaleTurns();assert.equal(store.db.prepare('SELECT status FROM turn_runs WHERE turn_id=?').get(pending).status,'interrupted');
});

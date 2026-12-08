 'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Store}=require('../src/db');
const {Orchestrator}=require('../src/orchestrator');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
function fixture(t,global=4,perProject=2){
 const store=new Store(':memory:');t.after(()=>store.db.close());
 for(const id of ['a','b'])store.createProject({id,name:id,sessionDir:'/isolated/'+id,rutaPrincipal:'/source/'+id});
 const o=new Orchestrator({maxConcurrentTurns:global,maxConcurrentTurnsPerProject:perProject,zonaHoraria:'UTC'},store);
 o.compactarSiHaceFalta=()=>false;
 o.execute=(turn)=>{o.active.set(turn.id,turn.agent_id);store.markTurnRunning(turn.id);};
 function agent(id,p){store.createAgent({id,projectId:p,name:id,instructions:'test',home:'/tmp',workspace:'/tmp'});return id;}
 function enqueue(id){return store.enqueueTurn({agentId:id,prompt:'test',origin:'user'});}
 return {store,o,agent,enqueue};
}
test('colas separadas, un candidato por agente y sin bloqueo por una cola antigua grande',t=>{
 const {store,o,agent,enqueue}=fixture(t,2,2);
 const a=agent('a1','a'),b=agent('b1','b');
 for(let i=0;i<150;i++)enqueue(a);enqueue(b);
 assert.equal(store.queueCounts('a').pending,150);
 assert.equal(store.queueCounts('b').pending,1);
 assert.equal(store.nextPendingForProject('a',100).length,1);
 o.dispatch();assert.equal(store.runningCountForProject('a'),1);assert.equal(store.runningCountForProject('b'),1);
 assert.equal(o.active.size,2);
 o.dispatch();assert.equal(o.active.size,2);
});
test('respeta cap global, limite de cada proyecto y rotacion al liberar un hueco',t=>{
 const {store,o,agent,enqueue}=fixture(t,1,3);
 for(const p of ['a','b'])for(let i=0;i<4;i++)enqueue(agent(p+i,p));
 o.dispatch();assert.equal(store.runningCountForProject('a'),1);
 const id=[...o.active.keys()][0];store.finishTurn(id,{status:'done'});o.active.delete(id);
 o.dispatch();assert.equal(store.runningCountForProject('b'),1);assert.equal(o.active.size,1);
 o.cfg.maxConcurrentTurns=6;store.updateProject('a',{max_turnos:1});o.dispatch();
 assert.equal(store.runningCountForProject('a'),1);assert.equal(store.runningCountForProject('b'),3);
});
test('cuota de una cuenta no frena otro proyecto y los reintentos vuelven cuando corresponde',t=>{
 const {store,o,agent,enqueue}=fixture(t);
 const id=enqueue(agent('a1','a'));enqueue(agent('b1','b'));
 store.db.prepare("UPDATE turns SET status='esperando_cuota',proximo_intento=? WHERE id=?").run('2999-01-01T00:00:00.000Z',id);
 o.dispatch();assert.equal(store.runningCountForProject('a'),0);assert.equal(store.runningCountForProject('b'),1);
 assert.equal(store.queueCounts('a').waiting,1);assert.equal(store.queueCounts('a').pending,0);
 store.db.prepare('UPDATE turns SET proximo_intento=? WHERE id=?').run('2000-01-01T00:00:00.000Z',id);
 o.dispatch();assert.equal(store.runningCountForProject('a'),1);
});
test('presupuesto y reportes solo incluyen el proyecto, sin bloquear otra cuenta',t=>{
 const {store,o,agent,enqueue}=fixture(t);
 const a=agent('a1','a'),b=agent('b1','b');const old=enqueue(a);
 store.finishTurn(old,{status:'done',cost:3,proveedor:'claude'});
 enqueue(a);enqueue(b);store.updateProject('a',{tope_gasto:2});
 o.dispatch();assert.equal(store.runningCountForProject('a'),0);assert.equal(store.runningCountForProject('b'),1);
 assert.equal(store.gastoDelDia('UTC',undefined,'a').total,3);assert.equal(store.gastoDelDia('UTC',undefined,'b').total,0);
 assert.equal(store.informeUso({projectId:'b'}).length,0);assert.equal(store.gastoPorDia(14,'b').length,0);
 assert.equal(store.informeUso({projectId:'a'}).length,1);
});
test('limites del proveedor aislados por proyecto y proveedor; legacy no se atribuye a cuentas',t=>{
 const {store}=fixture(t);
 store.guardarLimite({rateLimitType:'five_hour',utilization:0.99});
 assert.deepEqual(store.listarLimites('a','claude'),[]);
 store.guardarLimite({rateLimitType:'five_hour',utilization:0.4},'a','claude');
 store.guardarLimite({rateLimitType:'five_hour',utilization:0.8},'b','claude');
 store.guardarLimite({rateLimitType:'five_hour',utilization:0.2},'a','codex');
 assert.equal(store.listarLimites('a','claude')[0].utilizacion,0.4);
 assert.equal(store.listarLimites('b','claude')[0].utilizacion,0.8);
 assert.equal(store.listarLimites('a','codex')[0].utilizacion,0.2);
});
test('candidatos excluyen agentes/proyectos archivados y conversacion ocupada',t=>{
 const {store,o,agent,enqueue}=fixture(t);
 const first=enqueue(agent('busy','a'));store.markTurnRunning(first);o.active.set(first,'busy');enqueue('busy');
 enqueue(agent('archived','a'));store.updateAgent('archived',{archived:1});
 enqueue(agent('b1','b'));store.updateProject('b',{archived:1});
 o.dispatch();assert.equal(o.active.size,1);assert.equal(store.nextPendingForProject('a',10).length,0);
});
test('migracion aditiva conserva colas, datos anteriores y limites por cuenta al reabrir',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-reopen-'));const file=path.join(dir,'test.db');
 let s=new Store(file);
 try{
  s.createProject({id:'p',name:'p',sessionDir:'/s',rutaPrincipal:'/p'});
  s.createAgent({id:'x',projectId:'p',name:'x',instructions:'x',home:'/tmp',workspace:'/tmp'});
  s.enqueueTurn({agentId:'x',prompt:'original',origin:'user'});
  s.guardarLimite({rateLimitType:'five_hour',utilization:0.5},'p','codex');s.db.close();s=new Store(file);
  assert.equal(s.queueCounts('p').pending,1);assert.equal(s.nextPendingForProject('p',10)[0].prompt,'original');
  assert.equal(s.listarLimites('p','codex')[0].utilizacion,0.5);
 }finally{s.db.close();fs.rmSync(dir,{recursive:true,force:true});}
});

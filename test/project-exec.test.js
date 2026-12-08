'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { plan } = require('../src/project-exec');
const { internal } = require('../src/workflow-http');

const actor = { id:'deploy',project_id:'project',es_arquitecto:false };
const tasks = new Map([
  ['install',{id:'install',owner_id:'deploy',project_id:'project',turn_id:2,status:'running'}],
  ['child',{id:'child',owner_id:'deploy',project_id:'project',parent_id:'install',turn_id:3,status:'running'}],
  ['other',{id:'other',owner_id:'deploy',project_id:'project',turn_id:4,status:'running'}]
]);
const workflow = {get:(id, projectId)=>projectId === 'project' ? tasks.get(id) : null};
const grants = [{agentId:'deploy',projectId:'project',taskId:'install',operations:['preflight','install','publish','start','status']}];
test('despliegue delegado solo en su encargo y descendientes, sin shell libre',()=>{
  for(const action of grants[0].operations){
    const p=plan(actor,{id:2,task_id:'install'},workflow,action,grants);
    assert.deepEqual(p.args,['-n','/usr/local/sbin/codex-v7-project-exec','project','deploy',action]);
    assert.equal(p.timeoutMs,600000);
  }
  assert.ok(plan(actor,{id:3,task_id:'child'},workflow,'status',grants));
  for(const action of ['bash','install; id','credentials','restore','/etc/passwd',''])assert.throws(()=>plan(actor,{id:2,task_id:'install'},workflow,action,grants));
});
test('rechaza otro agente/proyecto, tarea ajena, intento antiguo y tarea cerrada',()=>{
  assert.throws(()=>plan({...actor,id:'chief',es_arquitecto:true},{id:2,task_id:'install'},workflow,'install',grants));
  assert.throws(()=>plan({...actor,project_id:'other'},{id:2,task_id:'install'},workflow,'install',grants));
  assert.throws(()=>plan(actor,{id:4,task_id:'other'},workflow,'install',grants));
  assert.throws(()=>plan(actor,{id:1,task_id:'install'},workflow,'install',grants));
  assert.throws(()=>plan(actor,{id:2},workflow,'install',grants));
  const closed={get:()=>({...tasks.get('install'),status:'done'})};
  assert.throws(()=>plan(actor,{id:2,task_id:'install'},closed,'install',grants));
});
test('API exige identidad de turno activo y conserva la prohibición de shell root para especialistas',async()=>{
  for(const [operation,status] of [['project_exec','done'],['server_exec','running']]){
    let response;
    const store={getAgent:()=>actor,getTurn:()=>({id:2,agent_id:actor.id,status}),workflow};
    await internal({req:{},res:{},url:new URL('http://test/api/internal/workflow'),store,
      readBody:async()=>({operation,agentId:actor.id,turnId:2,action:'install',command:'id -u'}),json:(_r,code,body)=>{response={code,body};}});
    assert.equal(response.code,400);assert.ok(response.body.error);
  }
});

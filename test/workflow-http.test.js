'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');

const pause = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn) { for(let i=0;i<120;i++){const r=await fn();if(r)return r;await pause(100);}throw new Error('timeout'); }
async function freePort() { const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p; }

test('HTTP → tarea → CLI → evidencia → aviso; prueba humana y reanudación', async t => {
  // Specialists mount a private /tmp. Their fixture and CLI must remain outside it.
  const dir=fs.mkdtempSync(path.join(process.platform === 'linux' ? '/var/tmp' : os.tmpdir(),'workflow-http-'));
  const port=await freePort();
  const app=path.resolve(__dirname,'..');
  const cli=path.join(dir,'fake-workflow-provider.js'); fs.copyFileSync(path.join(__dirname,'fake-workflow-provider.js'),cli); fs.chmodSync(cli,0o755);
  const config=path.join(dir,'config.json');
  fs.writeFileSync(config,JSON.stringify({appDir:app,dataDir:dir,port,bindHosts:['127.0.0.1'],
    claudeBin:cli,authToken:'integration-auth',bridgeToken:'integration-bridge',requireAuth:true,
    maxConcurrentTurns:2,rtkBin:null}));
  const child=spawn(process.execPath,[path.join(app,'src/server.js')],{env:{...process.env,V4_CONFIG:config},stdio:['ignore','pipe','pipe']});
  let log='';child.stdout.on('data',x=>log+=x);child.stderr.on('data',x=>log+=x);
  t.after(async()=>{child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('close',r)),pause(3000)]);fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+port;
  async function api(p,body,token='integration-auth'){
    const r=await fetch(base+p,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-v4-token':token},body:body?JSON.stringify(body):undefined});
    return {status:r.status,data:await r.json()};
  }
  await waitFor(async()=>{try{return(await fetch(base+'/api/health')).ok;}catch{return false;}}).catch(e=>{throw new Error(e.message+log);});
  assert.equal((await api('/api/workflow/state?projectId=x',null,'wrong')).status,401);
  const pr=await api('/api/projects',{name:'Prueba aislada',rutaPrincipal:path.join(dir,'source')});
  assert.equal(pr.status,201,JSON.stringify(pr.data));
  const chief=pr.data.arquitecto;
  assert.equal(chief.name,'Jefe Maestro');assert.equal(chief.es_arquitecto,true);
  const pid=pr.data.id;
  const state=()=>api('/api/workflow/state?projectId='+pid);
  const response=await api('/api/agents/'+chief.id+'/messages',{text:'Valida integración'});
  assert.equal(response.status,202,JSON.stringify(response));
  const taskId=response.data.task_id;
  const done=await waitFor(async()=>{const s=(await state()).data;return s.tasks?.find(x=>x.id===taskId)?.status==='done'?s:false;});
  assert.equal(done.notices.filter(n=>n.kind==='completed').length,1);
  const output=await api('/api/workflow/output?projectId='+pid+'&taskId='+taskId);
  assert.ok(output.data.output.some(x=>x.text.includes('workflow-test')));
  const messages=await api('/api/agents/'+chief.id+'/messages');
  assert.equal(messages.data.conversations[0].id,'user');
  assert.ok(messages.data.messages.some(x=>x.role==='assistant'));
  const human=await api('/api/agents/'+chief.id+'/messages',{text:'NEEDS_HUMAN'});
  const attention=await waitFor(async()=>{const s=(await state()).data;return s.notices?.find(x=>x.kind==='attention');});
  assert.equal((await api('/api/workflow/notice?projectId='+pid,{id:attention.id,response:''})).status,400);
  assert.equal((await api('/api/workflow/notice?projectId='+pid,{id:attention.id,response:'Audio correcto'})).status,200);
  await waitFor(async()=>{const s=(await state()).data;return s.tasks?.find(x=>x.id===human.data.task_id)?.status==='done';});
  assert.equal((await api('/api/agents/'+chief.id+'/messages',{text:'no',conversation:'legacy'})).status,400);
  const graph = await api('/api/agents/'+chief.id+'/messages',{text:'MULTI_AGENT_DEPENDENCY_TEST'});
  const graphState = await waitFor(async()=>{const s=(await state()).data;return s.tasks?.find(x=>x.id===graph.data.task_id)?.status==='done'?s:false;});
  const children = graphState.tasks.filter(x=>x.parent_id===graph.data.task_id);
  assert.equal(children.length,3);
  assert.ok(children.every(x=>x.status==='done'));
  const { DatabaseSync }=require('node:sqlite');const db=new DatabaseSync(path.join(dir,'v4.db'),{readOnly:true});
  const a=db.prepare('SELECT * FROM turns WHERE id=?').get(children.find(x=>x.title==='Worker A').turn_id);
  const b=db.prepare('SELECT * FROM turns WHERE id=?').get(children.find(x=>x.title==='Worker B').turn_id);
  assert.ok(b.started_at >= a.ended_at,'B debe esperar el final de A'); db.close();
  console.log('Server, task tools, output, notices and resume verified against isolated service.');
});

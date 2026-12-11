'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {spawn}=require('node:child_process');const {Store}=require('../src/db');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
test('HTTP: autenticación, proyecto explícito, consumo aislado y recursos del panel',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'orquestador-http-'));
  const sock=net.createServer();await new Promise(r=>sock.listen(0,'127.0.0.1',r));const port=sock.address().port;await new Promise(r=>sock.close(r));
  const app=path.resolve(__dirname,'..'),config=path.join(dir,'config.json');let log='',db;
  fs.writeFileSync(config,JSON.stringify({appDir:app,dataDir:dir,port,bindHosts:['127.0.0.1'],claudeBin:'/no-provider',requireAuth:true,authToken:'test-auth',bridgeToken:'test-bridge',rtkBin:null}));
  const child=spawn(process.execPath,[path.join(app,'src/server.js')],{env:{...process.env,V4_CONFIG:config},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>log+=x);child.stderr.on('data',x=>log+=x);
  t.after(async()=>{if(child.exitCode===null){const exited=new Promise(r=>child.once('close',r));child.kill('SIGTERM');await exited;}db?.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+port;
  async function api(p,body,token='test-auth'){const r=await fetch(base+p,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-v4-token':token},body:body?JSON.stringify(body):undefined});return{status:r.status,data:await r.json()};}
  let listo=false;for(let i=0;i<100;i++){try{if((await fetch(base+'/api/health')).ok){listo=true;break;}}catch{}await pause(50);}assert.ok(listo,log);
  assert.equal((await api('/api/orquestador?projectId=x',null,'wrong')).status,401);
  assert.equal((await api('/api/orquestador')).status,404);
  const a=(await api('/api/projects',{name:'Proyecto A',rutaPrincipal:path.join(dir,'a')})).data;
  const b=(await api('/api/projects',{name:'Proyecto B',rutaPrincipal:path.join(dir,'b')})).data;
  db=new Store(path.join(dir,'v4.db'));
  for(const [p,cost] of [[a,2],[b,99]]){
    const tarea=db.workflow.create(db.getAgent(p.arquitecto.id),{title:p.name,owner:p.arquitecto.id,instructions:'test',acceptance:'test'});
    db.db.prepare("UPDATE work_tasks SET status='done' WHERE id=?").run(tarea.id);
    const turn=db.enqueueTurn({agentId:p.arquitecto.id,taskId:tarea.id,prompt:'test',origin:'user'});
    db.markTurnRunning(turn,{proveedor:'claude',modelo:'claude-sonnet-5-5'});
    db.finishTurn(turn,{status:'done',cost,uso:{input_tokens:100,output_tokens:20}});
  }
  const r=await api('/api/orquestador?projectId='+a.id);assert.equal(r.status,200);assert.equal(r.data.project.id,a.id);
  assert.equal(r.data.metricas.total.totalUsd,2);assert.equal(r.data.agents.length,1);
  assert.ok(r.data.tasks.every(x=>x.project_id===a.id));assert.ok(!JSON.stringify(r.data).includes('Proyecto B'));
  assert.equal((await api('/api/orquestador?projectId=invalid')).status,404);
  for(const file of ['/orquestador.html','/orquestador.js','/orquestador.css','/board-datos.js','/node3d.js','/vendor/three.module.js'])assert.equal((await fetch(base+file)).status,200,file);
  const html=await(await fetch(base+'/')).text();assert.ok(html.includes('id="orquestador-open"'));
});

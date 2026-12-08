 'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {spawn}=require('node:child_process');const {Store}=require('../src/db');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
test('HTTP: contadores, gastos y cuentas por proyecto; validacion y persistencia',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'project-http-'));const app=path.resolve(__dirname,'..');
 const socket=net.createServer();await new Promise(r=>socket.listen(0,'127.0.0.1',r));const port=socket.address().port;await new Promise(r=>socket.close(r));
 const config=path.join(dir,'config.json');fs.writeFileSync(config,JSON.stringify({appDir:app,dataDir:dir,port,bindHosts:['127.0.0.1'],maxConcurrentTurns:0,maxConcurrentTurnsPerProject:10,requireAuth:true,authToken:'test-auth',bridgeToken:'test-bridge',claudeBin:'/not-installed',codexBin:'/not-installed',rtkBin:null}));
 let child,log='';let db;
 async function start(){child=spawn(process.execPath,[path.join(app,'src/server.js')],{env:{...process.env,V4_CONFIG:config},stdio:['ignore','pipe','pipe']});child.stdout.on('data',x=>log+=x);child.stderr.on('data',x=>log+=x);for(let i=0;i<100;i++){try{if((await fetch(base+'/api/health')).ok)return;}catch{}await pause(50);}throw Error(log);}
 async function stop(){if(!child)return;const exited=new Promise(r=>child.once('close',r));child.kill('SIGTERM');await exited;child=null;}
 t.after(async()=>{await stop();db?.db.close();fs.rmSync(dir,{recursive:true,force:true});});
 const base='http://127.0.0.1:'+port;
 async function api(p,body,method){const r=await fetch(base+p,{method:method||(body?'POST':'GET'),headers:{'content-type':'application/json','x-v4-token':'test-auth'},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
 await start();
 const a=(await api('/api/projects',{name:'A',rutaPrincipal:path.join(dir,'a')})).data;
 const b=(await api('/api/projects',{name:'B',rutaPrincipal:path.join(dir,'b'),maxTurnos:3})).data;
 assert.ok(a.id&&b.id);db=new Store(path.join(dir,'v4.db'));
 const ta=db.enqueueTurn({agentId:a.arquitecto.id,prompt:'A',origin:'user'});db.markTurnRunning(ta);
 db.enqueueTurn({agentId:a.arquitecto.id,prompt:'A pending',origin:'user'});
 for(let i=0;i<105;i++)db.enqueueTurn({agentId:b.arquitecto.id,prompt:'B pending',origin:'user'});
 db.guardarLimite({rateLimitType:'five_hour',utilization:0.2},a.id,'codex');
 db.guardarLimite({rateLimitType:'five_hour',utilization:0.9},b.id,'codex');
 let sa=(await api('/api/state?projectId='+a.id)).data,sb=(await api('/api/state?projectId='+b.id)).data;
 assert.equal(sa.running,1);assert.equal(sa.pending,1);assert.equal(sa.capacity.project,10);
 assert.equal(sb.running,0);assert.equal(sb.pending,105);assert.equal(sb.capacity.project,3);
 for(const [p,percent] of [[a,20],[b,90]]){
  const r=(await api('/api/providers?projectId='+p.id)).data;
  assert.equal(r.proveedores.find(v=>v.proveedor==='codex').limites[0].usado_pct,percent);
 }
 assert.equal((await api('/api/projects/'+b.id,{maxTurnos:-1},'PATCH')).status,400);
 assert.equal((await api('/api/projects/'+b.id,{maxTurnos:1.5},'PATCH')).status,400);
 assert.equal((await api('/api/projects',{name:'bad',rutaPrincipal:'/bad',topeGasto:-1})).status,400);
 assert.equal((await api('/api/projects/'+b.id,{maxTurnos:7,topeGasto:2},'PATCH')).status,200);
 db.finishTurn(ta,{status:'done',cost:5,proveedor:'claude'});
 sa=(await api('/api/state?projectId='+a.id)).data;sb=(await api('/api/state?projectId='+b.id)).data;
 assert.equal(sa.gasto.total,5);assert.equal(sb.gasto.total,0);assert.equal(sb.gasto.tope,2);assert.equal(sb.capacity.project,7);
 const report=(await api('/api/informe?projectId='+b.id)).data;assert.equal(report.total.coste,0);assert.equal(report.porAgente.length,0);
 db.updateAgent(a.arquitecto.id,{instructions:'Director: delegar, no programar.'});
 await stop();await start();assert.equal(db.getAgent(a.arquitecto.id).instructions,'Director: delegar, no programar.');sb=(await api('/api/state?projectId='+b.id)).data;
 assert.equal(sb.pending,105);assert.equal(sb.capacity.project,7);
 const account=(await api('/api/projects/'+b.id)).data;assert.equal(account.session_dir,b.session_dir);
});

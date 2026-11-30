'use strict';
// Isolated visual fixture. No production data or provider credentials are loaded.
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../src/db');
const dir = process.env.PREVIEW_DATA;
if (!dir || !dir.startsWith('/tmp/codex-v7-autonomy-')) throw new Error('Set an isolated PREVIEW_DATA under /tmp/codex-v7-autonomy-.');
fs.mkdirSync(dir,{recursive:true});
const store = new Store(path.join(dir,'v4.db'));
const projectId = 'preview-project';
if (!store.getProject(projectId)) {
  store.createProject({id:projectId,name:'Prueba de coordinación',proveedor:'claude',sessionDir:dir+'/session',rutaPrincipal:dir+'/source'});
  const chief = store.createAgent({id:'preview-chief',projectId,name:'Jefe Maestro',instructions:'fixture',home:dir+'/chief/home',workspace:dir+'/chief/workspace',esArquitecto:true});
  const specialist = store.createAgent({id:'preview-backend',projectId,name:'Backend',instructions:'fixture',home:dir+'/backend/home',workspace:dir+'/backend/workspace'});
  store.addMessage(chief.id,'user','Prepara el cambio y avísame cuando necesites la prueba de llamada.');
  store.addMessage(chief.id,'assistant','El backend está validado. La prueba desde tu teléfono está en la bandeja de atención.');
  const mail=store.queueMail({fromAgent:chief.id,toAgent:specialist.id,body:'Valida la API antes de la prueba de llamada.',chainId:'preview',hop:0});
  store.addMessage(specialist.id,'assistant','API validada: las pruebas pasan.',{mailbox_id:mail});
  const wf=store.workflow;
  for (const [title,attention] of [['Validación del backend',false],['Prueba de llamada desde tu teléfono',true]]) {
    const task=wf.create(chief,{owner:chief.id,title,instructions:attention?'NEEDS_HUMAN':'Prueba determinista',acceptance:'Llamada con audio bidireccional y pruebas correctas.'});
    const turn=store.enqueueTurn({agentId:chief.id,prompt:title,origin:'task',taskId:task.id});
    wf.attach(task,turn);store.markTurnRunning(turn);
    wf.output(chief.id,turn,'command','node --test test/workflow.test.js');
    wf.output(chief.id,turn,'output','9 tests passed; 0 failed');
    wf.update(chief,task.id,{action:attention?'attention':'complete',result:attention?'Realiza una llamada desde tu teléfono y confirma si escuchas audio en ambos sentidos. Esta prueba requiere tu dispositivo.':'Backend validado',evidence:'Pruebas automatizadas correctas'},turn);
    store.finishTurn(turn,{status:'done',result:'Validación registrada'});
  }
}
store.db.close();
const cli=path.resolve(__dirname,'fake-workflow-provider.js');fs.chmodSync(cli,0o755);
const config=path.join(dir,'config.json');
fs.writeFileSync(config,JSON.stringify({appDir:path.resolve(__dirname,'..'),dataDir:dir,port:13213,bindHosts:['127.0.0.1','100.92.146.21'],claudeBin:cli,
  authToken:'preview-only',bridgeToken:'preview-bridge-only',requireAuth:false,maxConcurrentTurns:2}));
process.env.V4_CONFIG=config;
require('../src/server');

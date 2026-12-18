#!/usr/bin/env node
'use strict';
// Deterministic CLI used only by workflow integration tests; no model or production account.
const fs = require('node:fs');
const args = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.v4.env;
const prompt = args[args.indexOf('-p') + 1] || '';
const text = /NEEDS_HUMAN/.test(prompt) && !/Resultado aportado/.test(prompt) ? 'attention' : 'complete';
async function main() {
  // Puntos de restauracion (test/puntos.test.js): el turno escribe un archivo del proyecto.
  // Varios archivos por turno, con contenido opcional: PUNTO_TEST:<ruta>=<texto>.
  for (const [, ruta, texto] of prompt.matchAll(/PUNTO_TEST:([^\s=]+)(?:=(\S+))?/g)) {
    fs.mkdirSync(require('node:path').dirname(ruta), { recursive: true });
    fs.writeFileSync(ruta, texto ? `${texto}\n` : 'escrito por el turno\n');
  }
  async function internal(path, body) {
    const r = await fetch(config.V4_API + path, { method:'POST',headers:{'content-type':'application/json','x-v4-bridge-token':config.V4_BRIDGE_TOKEN},body:JSON.stringify(body) });
    if (!r.ok) throw new Error(await r.text()); return r.json();
  }
  // Revisor (test/revisor.test.js): intenta escribir el archivo revisado (debe
  // fallar: solo lectura) y responde con el JSON de hallazgos. «REVISOR_MAL»
  // en las diferencias hace que responda texto sin formato.
  if (/FORMATO DE RESPUESTA DEL REVISOR/.test(prompt)) {
    const raiz = (prompt.match(/en la carpeta (.+)\.\nArchivos tocados/) || [])[1];
    const ruta = (prompt.match(/Archivos tocados \(\d+\):\n- (\S+)/) || [])[1];
    let escritura = 'sin probar';
    if (raiz && ruta) {
      try { fs.appendFileSync(require('node:path').join(raiz, ruta), 'escrito por el revisor\n'); escritura = 'ESCRIBIO'; }
      catch (e) { escritura = e.code || e.message; }
    }
    let salida;
    if (/REVISOR_MAL/.test(prompt)) salida = 'No he podido revisarlo bien, lo siento.';
    else {
      const hallazgos = /FALLO_EVIDENTE/.test(prompt)
        ? [{ gravedad: 'alta', archivo: ruta, linea: 1, explicacion: `FALLO_EVIDENTE en la línea 1. PUNTO_TEST:${require('node:path').join(raiz, ruta)}=corregido` }]
        : [];
      salida = 'Aquí va mi revisión:\n```json\n' + JSON.stringify({ resumen: `Revisión de prueba (escritura: ${escritura}; permission-mode: ${args[args.indexOf('--permission-mode') + 1] || 'sin'})`, hallazgos }) + '\n```';
    }
    console.log(JSON.stringify({ type: 'result', result: salida, session_id: 'fixture-session' }));
    return;
  }
  // Tarea programada (test/programadas.test.js): PROG_FALLA hace fallar el
  // turno; si no, devuelve el encargo y lo que la disparo.
  if (/\[TAREA PROGRAMADA/.test(prompt)) {
    if (/PROG_FALLA/.test(prompt)) { console.error("fallo provocado PROG_FALLA"); process.exitCode = 1; return; }
    const disparo = (prompt.match(/Qué la disparó:\n(.*)/) || [])[1] || "reloj";
    console.log(JSON.stringify({ type: "result", result: `PROGRAMADA_OK ${(prompt.split("\n")[1] || "").trim()} | ${disparo}`, session_id: "fixture-session" }));
    return;
  }
  // Modo plan (test/plan.test.js): intenta escribir, delegar y escribir a
  // otro agente; todo debe fallar. Devuelve como plan lo que ocurrio.
  const destino = (prompt.match(/PLAN_TEST_ESCRIBE:(\S+)/) || [])[1];
  if (/MODO PLAN/.test(prompt)) {
    const informe = ['PLAN DE PRUEBA', `1. Crear ${destino || '(nada)'}`];
    informe.push('permission-mode: ' + (args[args.indexOf('--permission-mode') + 1] || 'sin'));
    if (destino) {
      try { fs.mkdirSync(require('node:path').dirname(destino), { recursive: true }); fs.writeFileSync(destino, 'escrito en modo plan\n'); informe.push('escritura: ESCRIBIO'); }
      catch (e) { informe.push('escritura: ' + (e.code || e.message)); }
    }
    try { await internal('/api/internal/workflow', { agentId: config.V4_AGENT_ID, turnId: Number(config.V4_TURN_ID), operation: 'task_create', owner: config.V4_AGENT_ID, title: 'x', instructions: 'x', acceptance: 'x' }); informe.push('task_create: ACEPTADO'); }
    catch { informe.push('task_create: rechazado'); }
    const correo = await internal('/api/internal/mailbox', { from: config.V4_AGENT_ID, to: 'nadie', text: 'hola' }).catch((e) => ({ status: 'error ' + e.message }));
    informe.push('mailbox: ' + correo.status);
    if (/Tu plan anterior:/.test(prompt)) informe.push('revision: ' + (prompt.match(/El usuario pide estos cambios:\n(.*)/) || [])[1]);
    console.log(JSON.stringify({ type: 'result', result: informe.join('\n'), session_id: 'fixture-session' }));
    return;
  }
  if (destino) {
    fs.mkdirSync(require('node:path').dirname(destino), { recursive: true });
    fs.writeFileSync(destino, /PLAN APROBADO POR EL USUARIO/.test(prompt) ? 'ejecutado con el plan aprobado\n' : 'ejecutado sin plan\n');
  }
  const tools = body => internal('/api/internal/workflow',{agentId:config.V4_AGENT_ID,turnId:Number(config.V4_TURN_ID),...body});
  // Herramientas de Jefe Maestro (test/jefe-http.test.js): programa, lista,
  // cancela y para a un especialista, y deja lo que respondio el servidor en un archivo.
  const salidaJefe = (prompt.match(/JEFE_TOOLS_TEST:(\S+)/) || [])[1];
  if (salidaJefe) {
    const res = {};
    const nuevo = await internal('/api/internal/agents', { createdBy: config.V4_AGENT_ID, name: 'Vigilante', instructions: 'Fixture' });
    res.crea = nuevo.status;
    const intenta = async (k, body) => { try { res[k] = (await tools(body)).result; } catch (e) { res[k] = { error: e.message }; } };
    await intenta('programa', { operation: 'programar_una_vez', owner: 'Vigilante', instrucciones: 'revisa el servicio', enMinutos: 5 });
    await intenta('lista', { operation: 'programar_lista' });
    await intenta('cancela', { operation: 'programar_cancelar', id: res.programa && res.programa.id });
    await intenta('listaVacia', { operation: 'programar_lista' });
    await intenta('paraSinMotivo', { operation: 'parar_especialista', especialista: 'Vigilante', motivo: '' });
    await intenta('para', { operation: 'parar_especialista', especialista: 'Vigilante', motivo: 'prueba: lo paro a proposito' });
    await intenta('paraAMiMismo', { operation: 'parar_especialista', especialista: config.V4_AGENT_ID, motivo: 'no deberia poder' });
    fs.writeFileSync(salidaJefe, JSON.stringify(res));
  }
  const tasks = (await tools({operation:'task_list'})).result;
  const current = tasks.find(t => t.turn_id === Number(config.V4_TURN_ID));
  if (current?.instructions === 'MULTI_AGENT_DEPENDENCY_TEST') {
    let children = tasks.filter(t => t.parent_id === current.id);
    if (!children.length) {
      const owners=[];
      for (const name of ['Worker A','Worker B','Worker C']) {
        const out=await internal('/api/internal/agents',{createdBy:config.V4_AGENT_ID,name,instructions:'Fixture: ejecuta tu tarea y registra evidencia.'});
        if(out.status!=='created')throw new Error(out.reason);owners.push(out.id);
      }
      const a=(await tools({operation:'task_create',title:'Worker A',owner:owners[0],instructions:'WORKER_A',acceptance:'Resultado A'})).result;
      await tools({operation:'task_create',title:'Worker B',owner:owners[1],instructions:'WORKER_B_NEEDS_A',acceptance:'Recibir resultado A',dependencies:[a.id]});
      await tools({operation:'task_create',title:'Worker C',owner:owners[2],instructions:'WORKER_C',acceptance:'Resultado independiente'});
      children=[{status:'pending'}];
    }
    if (children.some(t => t.status !== 'done')) {
      console.log(JSON.stringify({type:'result',result:'Delegado: esperando resultados',session_id:'fixture-session'}));return;
    }
  }
  if (/WORKER_B_NEEDS_A/.test(prompt) && !/Resultado de Worker A:/.test(prompt)) throw new Error('No se entregó el resultado de la dependencia.');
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

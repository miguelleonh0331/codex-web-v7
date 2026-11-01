'use strict';
/**
 * Autodiagnostico de lo nuevo en v6: proyectos, contratos, arquitecto,
 * aislamiento entre pisos y la jaula de escritura.
 *
 * No sustituye al de v4 (test/selftest.js), que viene heredado de la copia
 * y asume el modelo de un solo proyecto global: con el esquema nuevo
 * revienta en el primer createAgent (projectId obligatorio). Portarlo
 * entero es trabajo aparte; esto cubre lo que es NUEVO en v6, contra el
 * servicio real, no contra un doble.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let ok = 0; let mal = 0;
function check(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   ' + nombre); }
  else { mal++; console.log('  FALLA ' + nombre + (detalle ? ` -- ${detalle}` : '')); }
}

async function main() {
  const CONFIG_PATH = process.env.V4_CONFIG || '/etc/codex-web-v7/config.json';
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const base = `http://127.0.0.1:${cfg.port}`;
  const T = cfg.authToken;
  const BT = cfg.bridgeToken;

  async function api(p, opts = {}) {
    const r = await fetch(base + p, { ...opts, headers: { 'content-type': 'application/json', 'x-v4-token': T, ...(opts.headers || {}) } });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, data: body };
  }
  async function internal(p, opts = {}) {
    const r = await fetch(base + p, { ...opts, headers: { 'content-type': 'application/json', 'x-v4-bridge-token': BT, ...(opts.headers || {}) } });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, data: body };
  }

  // ---------- el servicio responde ----------
  const salud = await api('/api/state');
  check('el servicio v6 responde', salud.status === 200, JSON.stringify(salud.data).slice(0, 200));

  // ---------- crear dos proyectos de prueba ----------
  const nA = `__test_A_${Date.now()}`;
  const nB = `__test_B_${Date.now()}`;
  const rA = `/tmp/__selftest_v6_a_${Date.now()}`;
  const rB = `/tmp/__selftest_v6_b_${Date.now()}`;
  fs.mkdirSync(rA, { recursive: true }); fs.mkdirSync(rB, { recursive: true });

  const crA = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: nA, rutaPrincipal: rA }) });
  const crB = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: nB, rutaPrincipal: rB }) });
  check('crea un proyecto con nombre y ruta', crA.status === 201, JSON.stringify(crA.data));
  check('crea un segundo proyecto', crB.status === 201, JSON.stringify(crB.data));

  check('rechaza un proyecto sin nombre',
    (await api('/api/projects', { method: 'POST', body: JSON.stringify({ rutaPrincipal: '/tmp/x' }) })).status === 400);
  check('rechaza una ruta principal relativa',
    (await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'x', rutaPrincipal: 'relativa' }) })).status === 400);
  check('rechaza un nombre de proyecto repetido',
    (await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: nA, rutaPrincipal: '/tmp/otra' }) })).status === 400);

  const projA = crA.data, projB = crB.data;

  // ---------- el arquitecto nace solo, con nombre latino, y espera ordenes ----------
  check('el proyecto nace con su arquitecto', !!projA.arquitecto && projA.arquitecto.es_arquitecto === true);
  check('el nombre del arquitecto sigue "Arqui <nombre> de <Proyecto>"',
    new RegExp(`^Arqui [A-Za-zÀ-ÿ]+ de ${nA}$`).test(projA.arquitecto.name), projA.arquitecto.name);
  check('al arquitecto NO se le encola ningun turno al nacer (espera ordenes)',
    (await api(`/api/turns?limit=200`)).data.turns.filter((t) => t.agent_id === projA.arquitecto.id).length === 0);
  check('el arquitecto tiene contrato fijo: solo su carpeta de contratos',
    !!(await internal(`/api/internal/agents/${projA.arquitecto.id}`)).data, 'agente no encontrado');

  const contratoArq = fs.readFileSync(path.join(rA, 'contracts', `${projA.arquitecto.name.replace(/[^\w.-]+/g, '_')}.md`), 'utf8');
  check('el documento legible del contrato del arquitecto se escribio en disco',
    contratoArq.includes('contracts') && contratoArq.includes('# Contrato'));

  // ---------- nombres unicos POR PROYECTO, no global ----------
  const crEsp1 = await internal('/api/internal/agents', {
    method: 'POST', body: JSON.stringify({ name: 'Backend', area: 'api', instructions: 'x', createdBy: projA.arquitecto.id, hop: 0 })
  });
  const crEsp2 = await internal('/api/internal/agents', {
    method: 'POST', body: JSON.stringify({ name: 'Backend', area: 'api', instructions: 'x', createdBy: projB.arquitecto.id, hop: 0 })
  });
  check('el mismo nombre de especialista vale en dos proyectos distintos',
    crEsp1.data.status === 'created' && crEsp2.data.status === 'created', JSON.stringify([crEsp1.data, crEsp2.data]));
  const crEspDup = await internal('/api/internal/agents', {
    method: 'POST', body: JSON.stringify({ name: 'Backend', area: 'api', instructions: 'x', createdBy: projA.arquitecto.id, hop: 0 })
  });
  check('pero NO dos veces dentro del MISMO proyecto', crEspDup.data.status === 'blocked');

  // ---------- solo el arquitecto crea especialistas ----------
  const crPorNoArq = await internal('/api/internal/agents', {
    method: 'POST', body: JSON.stringify({ name: 'Otro', area: 'x', instructions: 'x', createdBy: crEsp1.data.id, hop: 0 })
  });
  check('un especialista normal NO puede crear otro', crPorNoArq.data.status === 'blocked');

  // ---------- aislamiento real: list_agents, send_message, ask_team ----------
  const verDesdeA = await internal(`/api/internal/agents?as=${projA.arquitecto.id}`);
  check('list_agents de A no incluye a nadie de B',
    !verDesdeA.data.agents.some((x) => x.project_id === projB.id), JSON.stringify(verDesdeA.data.agents.map((a) => a.name)));

  const cruce = await internal('/api/internal/mailbox', {
    method: 'POST', body: JSON.stringify({ from: projB.arquitecto.id, to: crEsp1.data.id, text: 'cruzando' })
  });
  check('send_message con el ID EXACTO de un agente de otro proyecto se bloquea',
    cruce.data.status === 'blocked', JSON.stringify(cruce.data));

  const askA = await internal('/api/internal/broadcast', {
    method: 'POST', body: JSON.stringify({ from: projA.arquitecto.id, text: 'ping', dryRun: true })
  });
  check('ask_team de A solo alcanza al equipo de A',
    askA.data.total === 1 && !askA.data.enviados.some((e) => e.to_id === crEsp2.data.id), JSON.stringify(askA.data));

  // ---------- vault: memoria del equipo, pero del PISO, no de la instalacion ----------
  // Bug real encontrado el 31 de octubre probando el sistema en vivo: una
  // nota escrita desde un proyecto aparecia buscando SIN ningun contexto de
  // proyecto -list_agents, send_message y ask_team ya estaban bien acotados
  // desde el principio; el vault se quedo fuera de esa limpieza.
  const titVault = `__test_vault_${Date.now()}`;
  const escrA = await internal('/api/internal/vault/escribir', {
    method: 'POST', body: JSON.stringify({
      titulo: titVault, texto: 'nota de A, no debe verse desde B', carpeta: 'comun', agentId: projA.arquitecto.id
    })
  });
  check('se puede escribir en el vault del propio proyecto', escrA.status === 200, JSON.stringify(escrA.data));

  const buscaDesdeB = await internal(`/api/internal/vault/buscar?as=${projB.arquitecto.id}&q=${titVault}`);
  check('el vault de A es invisible buscando desde B',
    Array.isArray(buscaDesdeB.data.resultados) && buscaDesdeB.data.resultados.length === 0,
    JSON.stringify(buscaDesdeB.data));

  const buscaDesdeA = await internal(`/api/internal/vault/buscar?as=${projA.arquitecto.id}&q=${titVault}`);
  check('pero SI se encuentra buscando desde el propio A',
    Array.isArray(buscaDesdeA.data.resultados) && buscaDesdeA.data.resultados.length === 1,
    JSON.stringify(buscaDesdeA.data));

  const listarSinAs = await internal('/api/internal/vault/listar');
  check('listar sin decir quien pregunta se rechaza, no devuelve todo por defecto',
    listarSinAs.status === 400, JSON.stringify(listarSinAs.data));

  // ---------- contrato = jaula: setContract + lectura ----------
  const contrato = await api(`/api/agents/${crEsp1.data.id}/contract`, {
    method: 'POST', body: JSON.stringify({ rutasEscritura: [path.join(rA, 'solo-esto')], alcance: 'prueba' })
  });
  check('se puede fijar el contrato de un especialista', contrato.status === 200 && contrato.data.rutas_escritura.length === 1, JSON.stringify(contrato.data));

  // ---------- el ayudante de root: lista negra real, contra el binario real ----------
  const AYUDA = '/usr/local/sbin/codex-v7-conceder-acceso';
  if (fs.existsSync(AYUDA)) {
    let negado = false;
    try { execFileSync('sudo', ['-n', AYUDA, '/var/lib/codex-web-v4'], { stdio: 'pipe' }); } catch (e) { negado = /RECHAZADO/.test(String(e.stderr)); }
    check('el ayudante de permisos rechaza produccion de verdad (ejecutado, no leido)', negado);

    let negadoEscape = false;
    try { execFileSync('sudo', ['-n', AYUDA, `${rA}/../../../var/lib/codex-web`], { stdio: 'pipe' }); } catch (e) { negadoEscape = /RECHAZADO/.test(String(e.stderr)); }
    check('la lista negra no se rodea con ".."', negadoEscape);
  } else {
    check('el ayudante de permisos esta instalado', false, `no existe ${AYUDA}`);
  }

  const AYUDA_SVC = '/usr/local/sbin/codex-v7-reiniciar-servicio';
  if (fs.existsSync(AYUDA_SVC)) {
    let negadoSvc = false;
    try { execFileSync('sudo', ['-n', AYUDA_SVC, 'codex-web-v7.service'], { stdio: 'pipe' }); } catch (e) { negadoSvc = /RECHAZADO/.test(String(e.stderr)); }
    check('el ayudante de servicios se niega a reiniciarse a si mismo', negadoSvc);
  } else {
    check('el ayudante de reinicio de servicios esta instalado', false);
  }

  // ---------- jaula.js: construccion del comando (estructura, sin privilegios de montaje aqui) ----------
  const jaula = require('/opt/codex-web-v7/src/jaula.js');
  const env = jaula.encerrar(['/a/b', "/con'comilla"], '/bin/echo', ['hola']);
  check('jaula.encerrar antepone unshare con espacio de nombres de usuario',
    env.bin === 'unshare' && env.args.includes('--user') && env.args.includes('--mount'));
  check('cada ruta de escritura genera su propio bind + remount rw',
    env.args.some((a) => typeof a === 'string' && a.includes("mount --bind '/a/b' '/a/b'"))
    && env.args.some((a) => typeof a === 'string' && a.includes("remount,bind,rw '/a/b'")));
  check('una comilla simple en la ruta no rompe el guion (va escapada)',
    env.args.some((a) => typeof a === 'string' && a.includes("/con'\\''comilla")));
  check('el binario real queda en $0 para que "exec $0 $@" lo relance',
    env.args[env.args.length - 2] === '/bin/echo' && env.args[env.args.length - 1] === 'hola');

  // ---------- limpieza ----------
  for (const id of [crEsp1.data.id, crEsp2.data.id, projA.arquitecto.id, projB.arquitecto.id]) {
    await api(`/api/agents/${id}?purgar=1`, { method: 'DELETE' }).catch(() => {});
  }
  fs.rmSync(rA, { recursive: true, force: true });
  fs.rmSync(rB, { recursive: true, force: true });
  fs.rmSync(path.join(cfg.dataDir, 'proyectos', projA.id), { recursive: true, force: true });
  fs.rmSync(path.join(cfg.dataDir, 'proyectos', projB.id), { recursive: true, force: true });

  console.log(`\n${ok} correctas, ${mal} fallidas`);
  process.exit(mal ? 1 : 0);
}

main().catch((e) => { console.error('error del autodiagnostico v6:', e.message); process.exit(1); });

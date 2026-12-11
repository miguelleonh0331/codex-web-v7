'use strict';
// «Que hace ahora»: traduccion de acciones a frases (src/actividad.js), su
// paso por la consola en vivo (src/cli-vivo.js) y el respaldo con modelo
// (src/actividad-ia.js, sin red: la llamada se sustituye).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const act = require('../src/actividad');
const cliVivo = require('../src/cli-vivo');
const actividadIA = require('../src/actividad-ia');

const frase = (orden) => act.deOrden(orden).frase;

// ------------------------------------------------------------ ordenes

const CASOS = [
  // Ejemplos del encargo
  ['cp -r src/ /var/backups/app/', 'Copiando src a app'],
  ["sed -i 's/foo/bar/g' index.php && grep -rnE \"(foo|bar)\\(.*\\)\" .", 'Modificando index.php y buscando coincidencias'],
  // Archivos
  ['cp config.json config.json.bak', 'Copiando config.json a config.json.bak'],
  ['cp a.txt b.txt dist/', 'Copiando archivos a dist'],
  ['rsync -avz dist/ deploy@web1.example.com:/var/www/app/', 'Copiando dist a web1.example.com'],
  ['scp -i ~/.ssh/id_ed25519 backup.tar.gz root@10.0.0.5:/root/', 'Copiando backup.tar.gz a 10.0.0.5'],
  ['mv src/viejo.js src/nuevo.js', 'Renombrando src/viejo.js a src/nuevo.js'],
  ['mv informe.pdf /srv/archivo/', 'Moviendo informe.pdf a archivo'],
  ['rm -rf node_modules dist', 'Borrando node_modules y dist'],
  ['mkdir -p public/img', 'Creando carpeta public/img'],
  ['touch .env.example', 'Creando .env.example'],
  ['chmod +x tools/deploy.sh', 'Cambiando permisos de tools/deploy.sh'],
  ['sudo chown -R www-data:www-data /var/www/html/app', 'Cambiando permisos de app'],
  ['ln -sf /etc/nginx/sites-available/app /etc/nginx/sites-enabled/app', 'Enlazando app'],
  // Leer
  ['cat /var/www/html/app/index.php', 'Leyendo index.php'],
  ['head -n 50 src/server.js', 'Leyendo src/server.js'],
  ['tail -f /var/log/nginx/error.log', 'Siguiendo error.log'],
  ['sed -n 1,80p public/app.js', 'Leyendo public/app.js'],
  ['less README.md', 'Leyendo README.md'],
  ['ls -la /var/www/html', 'Revisando la carpeta html'],
  ['ls', 'Revisando la carpeta actual'],
  ['tree -L 2 src', 'Revisando la carpeta src'],
  ['wc -l src/*.js', 'Contando líneas de src/*.js'],
  ['du -sh /var/lib/codex-web-v6', 'Midiendo el tamaño de codex-web-v6'],
  ['df -h', 'Revisando el sistema'],
  // Buscar
  ['grep -rn "TODO" src/', 'Buscando "TODO" en src'],
  ['rg -l "createAgent" src test', 'Buscando archivos con "createAgent" en src y test'],
  ['find . -name "*.log" -mtime +7 -delete', 'Buscando archivos "*.log"'.replace('Buscando', 'Borrando')],
  ['find /etc/nginx -name "*.conf"', 'Buscando archivos "*.conf" en nginx'],
  ['ps aux | grep node', 'Revisando procesos y filtrando por "node"'],
  // Modificar y escribir
  ['perl -pi -e "s/a/b/" config.yml', 'Modificando config.yml'],
  ['for f in *.js; do sed -i "s/var /let /g" "$f"; done', 'Modificando varios archivos'],
  ['echo "hola" > saludo.txt', 'Escribiendo saludo.txt'],
  ['echo listo | tee -a /var/log/app.log', 'Escribiendo app.log'],
  ['cat > /etc/nginx/sites-available/app.conf <<EOF\nserver { listen 80; }\nEOF', 'Escribiendo app.conf'],
  ['nano /etc/hosts', 'Editando hosts'],
  // Git
  ['git status && git diff --stat', 'Revisando cambios en git'],
  ['git log --oneline -5', 'Revisando el historial de git'],
  ['git add -A && git commit -m "arreglo" && git push origin main', 'Guardando y subiendo cambios a git'],
  ['git pull --rebase', 'Bajando cambios de git'],
  ['git -C /opt/app checkout -b arreglo-login', 'Cambiando a la rama arreglo-login'],
  // Paquetes, compilar, pruebas
  ['cd /opt/app && npm install && npm run build', 'Instalando dependencias y compilando'],
  ['npm ci', 'Instalando dependencias'],
  ['npm install express', 'Instalando express'],
  ['pnpm add -D vitest', 'Instalando vitest'],
  ['yarn', 'Instalando dependencias'],
  ['npm test', 'Ejecutando pruebas'],
  ['timeout 30 npm test', 'Ejecutando pruebas'],
  ['node --test test/actividad.test.js', 'Ejecutando pruebas'],
  ['pytest -q tests/', 'Ejecutando pruebas'],
  ['python3 -m pytest -x', 'Ejecutando pruebas'],
  ['npx tsc --noEmit', 'Comprobando los tipos'],
  ['npm run lint', 'Revisando el código'],
  ['npm run dev', 'Arrancando la aplicación'],
  ['pip install -r requirements.txt', 'Instalando dependencias de Python'],
  ['composer install --no-dev', 'Instalando dependencias de PHP'],
  ['make -j4', 'Compilando'],
  ['node --check src/server.js', 'Comprobando la sintaxis de src/server.js'],
  ['php -l /var/www/html/public/index.php', 'Comprobando la sintaxis de index.php'],
  // Scripts
  ['FOO=1 BAR=2 node scripts/build.js', 'Ejecutando el script scripts/build.js'],
  ['python3 tools/migrar.py --dry-run', 'Ejecutando el script tools/migrar.py'],
  ['python app.py -c produccion.cfg', 'Ejecutando el script app.py'],
  ['./deploy.sh', 'Ejecutando el script deploy.sh'],
  ['bash scripts/backup.sh', 'Ejecutando el script scripts/backup.sh'],
  ['sudo -u www-data php artisan migrate --force', 'Ejecutando artisan migrate'],
  ["python3 - <<'EOF'\nimport json\nwith open('/tmp/x.json','w') as f:\n  f.write(json.dumps({}))\nEOF", 'Ejecutando un script de Python que escribe archivos'],
  ['node -e "require(\'fs\').writeFileSync(\'a.txt\',\'x\')"', 'Ejecutando un script de Node que escribe archivos'],
  ['python3 -c "import requests; print(requests.get(\'https://x.io\').status_code)"', 'Ejecutando un script de Python que consulta la web'],
  // Red
  ['curl -s https://api.github.com/repos/x/y', 'Consultando api.github.com'],
  ['curl -s -o /dev/null -w "%{http_code}" http://localhost:3211/api/health', 'Consultando localhost:3211'],
  ['curl -X POST -d \'{"a":1}\' https://hooks.example.com/x', 'Enviando datos a hooks.example.com'],
  ['wget https://example.com/a.zip && unzip a.zip', 'Descargando de example.com y descomprimiendo a.zip'],
  ['ssh root@10.0.0.5 "systemctl status app"', 'Conectando a 10.0.0.5'],
  ['ping -c 3 google.com', 'Comprobando la conexión con google.com'],
  // Servicios y registros
  ['sudo systemctl restart nginx', 'Reiniciando el servicio nginx'],
  ['systemctl status codex-web-v6.service', 'Revisando el servicio codex-web-v6'],
  ['sudo -n systemctl stop php8.2-fpm', 'Parando el servicio php8.2-fpm'],
  ['nginx -t && systemctl reload nginx', 'Comprobando la configuración de nginx y recargando el servicio nginx'],
  ['journalctl -u codex-web-v6 -n 50 --no-pager', 'Leyendo registros de codex-web-v6'],
  ['journalctl -xe', 'Leyendo registros'],
  ['docker compose up -d', 'Levantando contenedores'],
  ['docker ps -a', 'Revisando contenedores'],
  ['docker logs -f --tail 100 web', 'Leyendo registros de web'],
  ['pm2 restart api', 'Reiniciando api'],
  ['pkill -f "node server.js"', 'Parando el proceso node server.js'],
  // Bases de datos
  ['psql -h localhost -U app -d ventas -c "select count(*) from pedidos"', 'Consultando la base de datos ventas'],
  ['sqlite3 /var/lib/app/v4.db "SELECT * FROM agents"', 'Consultando la base de datos v4.db'],
  ['mysql -u root ventas -e "UPDATE x SET y=1"', 'Modificando la base de datos ventas'],
  ['mysqldump ventas > ventas.sql', 'Exportando la base de datos'],
  // Empaquetar
  ['tar -xzf backup.tar.gz -C /tmp', 'Descomprimiendo backup.tar.gz'],
  ['tar czf respaldo.tgz public src', 'Empaquetando respaldo.tgz'],
  ['zip -r web.zip public', 'Empaquetando web.zip'],
  // Envoltorios y estructura de shell
  ["bash -lc 'cd /x && rg -n \"TODO\" src'", 'Buscando "TODO" en src'],
  ["/bin/bash -lc \"grep -n 'a && b' src/app.js\"", 'Buscando "a && b" en src/app.js'],
  ['grep -rn "a && b" src/ | head -20', 'Buscando "a && b" en src'],
  ["echo 'uno; dos && tres' && ls docs", 'Revisando la carpeta docs'],
  ['nohup node server.js > salida.log 2>&1 &', 'Ejecutando el script server.js'],
  ['cd /opt/app\nnpm ci\nnpm run build', 'Instalando dependencias y compilando'],
  ['(cd web && npm test)', 'Ejecutando pruebas'],
  ['if [ -f package.json ]; then npm install; fi', 'Instalando dependencias'],
  ['find src -type f -exec grep -l "x" {} \\;', 'Buscando archivos en src'],
  ['cat package.json | jq .scripts', 'Leyendo package.json'],
  ['xargs -0 grep -l "foo"', 'Buscando archivos con "foo"'],
  ['echo hola', 'Mostrando un mensaje'],
  ['cd /var/www', 'Entrando en www'],
  ['rtk git status', 'Revisando cambios en git'],
  // Desconocido
  ['misterioso --flag valor', 'Ejecutando `misterioso`']
];

for (const [orden, esperada] of CASOS) {
  test(`orden: ${orden.split('\n')[0].slice(0, 60)}`, () => {
    assert.equal(frase(orden), esperada);
  });
}

test('genérica solo cuando las reglas no saben', () => {
  assert.equal(act.deOrden('misterioso --x').generica, true);
  assert.equal(act.deOrden('python3 -c "x = 1"').generica, true);
  assert.equal(act.deOrden('npm test').generica, false);
  assert.equal(act.deOrden('').frase, 'Ejecutando una orden');
});

test('rutas largas: solo el nombre; relativas cortas, tal cual', () => {
  assert.equal(frase('cat /home/usuario/proyectos/cliente/muy/profundo/config/settings.production.json'), 'Leyendo settings.production.json');
  assert.equal(frase('cat src/app.js'), 'Leyendo src/app.js');
  assert.equal(frase('cat ./src/proveedores/claude-de-verdad/adaptador-extremo.js'), 'Leyendo adaptador-extremo.js');
});

test('la frase nunca pasa de 80 caracteres', () => {
  const r = frase('rm -rf ' + Array.from({ length: 30 }, (_, i) => `archivo-con-nombre-largo-${i}.txt`).join(' ') + ' && git push');
  assert.ok(r.length <= act.MAX_FRASE, r);
  const larga = frase('cp ' + 'x'.repeat(200) + '.txt /tmp/' + 'y'.repeat(200));
  assert.ok(larga.length <= act.MAX_FRASE, larga);
});

test('tokenizador: comillas, heredoc, redirecciones y tuberías', () => {
  const t = act.tokenizar('grep "a && b" f.txt && echo \'x; y\' | wc -l > n.txt 2>&1');
  assert.deepEqual(t.map((c) => c.palabras), [['grep', 'a && b', 'f.txt'], ['echo', 'x; y'], ['wc', '-l']]);
  assert.equal(t[2].tuberia, true);
  assert.deepEqual(t[2].redir.map((r) => r.destino), ['n.txt']);
  const h = act.tokenizar("cat > a.txt <<'FIN'\nlinea && 1\nFIN\nls");
  assert.equal(h[0].heredoc, 'linea && 1');
  assert.deepEqual(h[1].palabras, ['ls']);
});

// ------------------------------------------------------------ secretos

const SECRETOS = [
  'mysql -u root -pS3cretoMuy ventas -e "select 1"',
  'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" https://api.x.com/v1',
  'curl -u admin:hunter2 https://user:pass@example.com/api?token=abc123def',
  'export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123 && gh pr list',
  'PGPASSWORD=supersecreta psql -U app -d sk-abcdefghijklmnop',
  'grep -rn "sk-abcdefghijklmnopqrstu" .',
  'misterioso --password hunter2 --token=abcd1234',
  'npm install sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
  'cat /etc/app/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.firma'
];

for (const orden of SECRETOS) {
  test(`sin secretos en la frase: ${orden.slice(0, 50)}`, () => {
    const f = frase(orden);
    for (const s of ['S3cretoMuy', 'abcdefghijklmnopqrstuvwxyz', 'hunter2', 'abc123def', 'ghp_', 'supersecreta', 'sk-', 'eyJ', 'abcd1234']) {
      assert.ok(!f.includes(s), `«${f}» contiene ${s}`);
    }
    assert.ok(f.length > 0);
  });
}

test('limpiarSecretos tapa lo que se mandaría fuera', () => {
  const sucio = 'PGPASSWORD=x1y2z3 psql -h db -c "select 1" && curl -H "Authorization: Bearer tok123456789" '
    + 'https://u:p4ss@h.com/?api_key=zzz && mysql -pClave1 && mi-cli --token abc --password=def sk-abcdefghijklmnopqrst';
  const limpio = act.limpiarSecretos(sucio);
  for (const s of ['x1y2z3', 'tok123456789', 'p4ss', 'zzz', 'Clave1', ' abc ', 'def', 'sk-abcdefghijklmnopqrst']) {
    assert.ok(!limpio.includes(s), `quedó ${s}: ${limpio}`);
  }
  assert.ok(limpio.includes('psql'));
});

// --------------------------------------------------------- herramientas

test('herramientas propias de Claude', () => {
  const h = (n, i) => act.deHerramienta(n, i).frase;
  assert.equal(h('Read', { file_path: '/opt/app/src/server.js' }), 'Leyendo server.js');
  assert.equal(h('Write', { file_path: 'public/nuevo.html' }), 'Escribiendo public/nuevo.html');
  assert.equal(h('Edit', { file_path: '/var/www/html/xxx.html' }), 'Editando xxx.html');
  assert.equal(h('Grep', { pattern: 'createAgent', path: 'src' }), 'Buscando "createAgent" en src');
  assert.equal(h('Glob', { pattern: '**/*.test.js' }), 'Buscando archivos **/*.test.js');
  assert.equal(h('WebFetch', { url: 'https://docs.python.org/3/library/re.html' }), 'Consultando la web docs.python.org');
  assert.equal(h('WebSearch', { query: 'node test runner' }), 'Buscando en internet "node test runner"');
  assert.equal(h('Task', { description: 'Revisar el login' }), 'Delegando: Revisar el login');
  assert.equal(h('Bash', { command: 'npm test' }), 'Ejecutando pruebas');
  assert.equal(h('TodoWrite', {}), 'Actualizando su lista de pendientes');
  assert.equal(h('RaraHerramienta', {}), 'Usando RaraHerramienta');
});

test('herramientas MCP del equipo', () => {
  const h = (n, i) => act.deHerramienta(n, i).frase;
  assert.equal(h('mcp__v4__send_message', { to: 'Frontend', text: 'hola' }), 'Enviando un mensaje a Frontend');
  assert.equal(h('mcp__v4__read_inbox', {}), 'Leyendo su buzón');
  assert.equal(h('mcp__v4__ask_team', { text: '¿quién?' }), 'Preguntando al equipo');
  assert.equal(h('mcp__v4__vault_buscar', { texto: 'despliegue' }), 'Buscando en el baúl "despliegue"');
  assert.equal(h('mcp__v4__task_create', { title: 'Arreglar login', owner: 'Cuentas' }), 'Encargando «Arreglar login» a Cuentas');
  assert.equal(h('mcp__v4__task_update', { action: 'complete' }), 'Cerrando su tarea');
  assert.equal(h('mcp__v4__claim_files', { paths: ['/opt/app/src/a.js'] }), 'Reservando a.js');
  assert.equal(h('mcp__v4__server_exec', { command: 'systemctl restart nginx' }), 'Reiniciando el servicio nginx');
  assert.equal(h('mcp__playwright__browser_navigate', { url: 'x' }), 'Usando browser navigate (playwright)');
});

test('cambios de archivos de Codex', () => {
  assert.equal(act.deCambios([{ path: '/opt/app/a.js', kind: 'update' }, { path: '/opt/app/b.js', kind: 'update' }]).frase, 'Editando a.js y b.js');
  assert.equal(act.deCambios([{ path: 'nuevo.css', kind: 'add' }, { path: 'viejo.css', kind: { type: 'delete' } }]).frase, 'Creando nuevo.css y borrando viejo.css');
});

// ------------------------------------------------------------ cli-vivo

test('cli-vivo guarda la frase y expone «qué hace ahora»', () => {
  const id = 'prueba-ahora';
  cliVivo.olvidar(id);
  assert.equal(cliVivo.ahora(id), null);
  cliVivo.empezar(id, 7);
  assert.equal(cliVivo.ahora(id).frase, 'Empezando el turno');
  cliVivo.anotar(id, 7, { type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Edit', input: { file_path: '/srv/web/index.html' } }] } });
  cliVivo.anotar(id, 7, { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } });
  let ah = cliVivo.ahora(id);
  assert.equal(ah.frase, 'Editando index.html');
  cliVivo.anotar(id, 7, { type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Bash', input: { command: 'cp -r dist/ /var/www/' } }] } });
  ah = cliVivo.ahora(id);
  assert.equal(ah.frase, 'Copiando dist a www');
  assert.equal(ah.orden, 'cp -r dist/ /var/www/');
  assert.deepEqual(ah.recientes.map((r) => r.frase), ['Editando index.html', 'Copiando dist a www']);
  cliVivo.anotar(id, 7, { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'mmm' }] } });
  assert.equal(cliVivo.ahora(id).frase, 'Pensando');
  // La tira (solo=ordenes) lleva la frase de cada orden.
  const tira = cliVivo.leer(id, 0, 100, 'ordenes');
  assert.deepEqual(tira.lineas.map((l) => l.actividad), ['Editando index.html', 'Copiando dist a www']);
  assert.equal(tira.ahora.frase, 'Pensando');
  // Fin del turno: ya no hace nada, pero lo ultimo sigue para desplegar.
  cliVivo.anotar(id, 7, { type: 'result', subtype: 'success' });
  ah = cliVivo.ahora(id);
  assert.equal(ah.frase, '');
  assert.equal(ah.enCurso, false);
  assert.equal(ah.recientes.length, 2);
  // Solo las ultimas diez.
  cliVivo.empezar(id, 8);
  for (let i = 0; i < 14; i++) cliVivo.apuntar(id, 8, 'herramienta', `x ${i}`, null, { orden: `cat f${i}.txt` });
  ah = cliVivo.ahora(id);
  assert.equal(ah.recientes.length, cliVivo.RECIENTES);
  assert.equal(ah.frase, 'Leyendo f13.txt');
  cliVivo.terminar(id);
  assert.equal(cliVivo.ahora(id).frase, '');
  cliVivo.olvidar(id);
});

test('los eventos de Codex acaban igual en cli-vivo', () => {
  const id = 'prueba-codex';
  cliVivo.olvidar(id);
  cliVivo.empezar(id, 3);
  cliVivo.anotar(id, 3, { type: 'thread.started', thread_id: 't' });
  cliVivo.anotar(id, 3, { type: 'turn.started' });
  const cmd = { id: 'item_1', type: 'command_execution', command: "bash -lc 'sed -i s/a/b/ index.php && grep -n b index.php'", status: 'in_progress' };
  cliVivo.anotar(id, 3, { type: 'item.started', item: cmd });
  assert.equal(cliVivo.ahora(id).frase, 'Modificando index.php y buscando "b" en index.php');
  cliVivo.anotar(id, 3, { type: 'item.completed', item: { ...cmd, aggregated_output: '1:b', exit_code: 0, status: 'completed' } });
  cliVivo.anotar(id, 3, { type: 'item.completed', item: { id: 'item_2', type: 'file_change', changes: [{ path: '/srv/app/estilos.css', kind: 'update' }], status: 'completed' } });
  assert.equal(cliVivo.ahora(id).frase, 'Editando estilos.css');
  cliVivo.anotar(id, 3, { type: 'item.started', item: { id: 'item_3', type: 'mcp_tool_call', server: 'v4', tool: 'read_inbox', arguments: {} } });
  assert.equal(cliVivo.ahora(id).frase, 'Leyendo su buzón');
  // Grafia del protocolo app-server (camelCase).
  cliVivo.anotar(id, 3, { type: 'item.started', item: { id: 'item_4', type: 'commandExecution', command: 'npm test' } });
  assert.equal(cliVivo.ahora(id).frase, 'Ejecutando pruebas');
  const lineas = cliVivo.leer(id).lineas;
  assert.equal(lineas.filter((l) => l.clase === 'herramienta').length, 4, 'la orden no se duplica entre started y completed');
  assert.ok(lineas.some((l) => l.clase === 'resultado' && l.texto === '1:b'));
  assert.ok(!lineas.some((l) => l.clase === 'otro'), 'nada en crudo');
  cliVivo.anotar(id, 3, { type: 'turn.completed', usage: {} });
  assert.equal(cliVivo.ahora(id).frase, '');
  cliVivo.olvidar(id);
});

test('workflow-http: la ejecucion administrativa también lleva frase', () => {
  const id = 'prueba-admin';
  cliVivo.olvidar(id);
  cliVivo.empezar(id, 1);
  cliVivo.apuntar(id, 1, 'herramienta', 'journalctl -u nginx', 'journalctl -u nginx', { orden: 'journalctl -u nginx' });
  assert.equal(cliVivo.ahora(id).frase, 'Leyendo registros de nginx');
  cliVivo.olvidar(id);
});

// ------------------------------------------------------- respaldo con IA

const SCRIPT_LARGO = "python3 - <<'EOF'\nimport os\nx = 1\nfor i in range(10):\n    x += i\nEOF";

test('IA apagada por defecto: no se llama a nada', async () => {
  let llamadas = 0;
  const r = actividadIA.crear({}, { llamar: async () => { llamadas++; return 'Calculando una suma'; } });
  assert.equal(r(SCRIPT_LARGO, () => {}), null);
  await new Promise((ok) => setImmediate(ok));
  assert.equal(llamadas, 0);
});

test('IA: no bloquea, sustituye al llegar, cachea, limita y no manda secretos', async () => {
  const enviados = [];
  const cfg = { actividadIA: true, actividadIAPorMinuto: 2 };
  const r = actividadIA.crear(cfg, { llamar: async (orden) => { enviados.push(orden); return '«Calculando la suma de una serie.»'; } });
  // Orden corta: no merece la pena.
  assert.equal(r('misterioso --x', () => {}), null);

  const id = 'prueba-ia';
  cliVivo.olvidar(id);
  cliVivo.usarIA(r);
  try {
    cliVivo.empezar(id, 1);
    const conSecreto = SCRIPT_LARGO.replace('x = 1', 'x = 1\nTOKEN = "sk-abcdefghijklmnopqrstuvwx"');
    cliVivo.anotar(id, 1, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: conSecreto } }] } });
    // Primero la frase por reglas, sin esperar.
    assert.equal(cliVivo.ahora(id).frase, 'Ejecutando un script de Python');
    await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(cliVivo.ahora(id).frase, 'Calculando la suma de una serie');
    assert.equal(enviados.length, 1);
    assert.ok(!enviados[0].includes('sk-abcdefghijklmnopqrstuvwx'), 'el secreto no sale');
    // Misma orden: cache, sin otra llamada, y la frase llega al momento.
    cliVivo.anotar(id, 1, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: conSecreto } }] } });
    assert.equal(cliVivo.ahora(id).frase, 'Calculando la suma de una serie');
    assert.equal(enviados.length, 1);
    // Tope por minuto: 2.
    r(SCRIPT_LARGO + '\n#a', () => {});
    r(SCRIPT_LARGO + '\n#b', () => {});
    await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(enviados.length, 2);
  } finally {
    cliVivo.usarIA(null);
    cliVivo.olvidar(id);
  }
});

test('IA: respuestas inservibles se descartan', () => {
  assert.equal(actividadIA.sanear(''), null);
  assert.equal(actividadIA.sanear('Usando la clave sk-abcdefghijklmnopqrstuv'), null);
  assert.equal(actividadIA.sanear('una frase demasiado larga que no para de hablar de cosas que nadie ha preguntado nunca jamas'), null);
  assert.equal(actividadIA.sanear('**actualizando precios**.'), 'Actualizando precios');
});

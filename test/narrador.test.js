'use strict';
/** Resumen en vivo de lo que hace un especialista (Groq simulado). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cliVivo = require('../src/cli-vivo');
const narrador = require('../src/narrador');

const CFG = { dataDir: '/no-existe' };
const espera = () => new Promise((r) => setImmediate(r));

function conClave(t) {
  const antes = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'clave-de-prueba';
  t.after(() => { if (antes == null) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = antes; });
}

function paso(agente, turno, comando) {
  cliVivo.anotar(agente, turno, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: comando } }] } });
}

test('Resume los ultimos pasos sin mandar secretos ni salidas, y respeta el ritmo', async (t) => {
  conClave(t);
  narrador._reiniciar();
  const ag = 'agente-narra-1';
  cliVivo.empezar(ag, 'turno-1');
  cliVivo.anotar(ag, 'turno-1', { type: 'assistant', message: { content: [{ type: 'text', text: 'Voy a revisar la memoria del servidor.' }] } });
  paso(ag, 'turno-1', 'free -h; ps -eo pid,rss --sort=-rss | head');
  cliVivo.anotar(ag, 'turno-1', { type: 'user', message: { content: [{ type: 'tool_result', content: 'SALIDA-PRIVADA Mem: 14G' }] } });
  paso(ag, 'turno-1', 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" http://x; systemctl --failed');

  const enviados = [];
  let reloj = 100000;
  const llamar = async (cfg, texto) => { enviados.push(texto); return '**Revisando** servicios caídos (systemctl) tras medir la RAM.'; };
  const opts = { trabajando: true, llamar, ahora: () => reloj };

  const r1 = narrador.leer(CFG, ag, opts);
  assert.equal(r1.texto, null);
  assert.equal(r1.pendiente, true);
  assert.equal(r1.resumiendo, true);
  await espera(); await espera();
  assert.equal(enviados.length, 1);
  const enviado = enviados[0];
  assert.match(enviado, /Lo que dijo: Voy a revisar la memoria/);
  assert.match(enviado, /\[antes \(1\)\] \$ free -h/);
  assert.match(enviado, /\[AHORA\] \$ curl .*systemctl --failed/);
  assert.ok(!enviado.includes('abcdefghijklmnopqrstuvwxyz123456'), 'el token no sale');
  assert.ok(!enviado.includes('SALIDA-PRIVADA'), 'la salida de los comandos no sale');

  const r2 = narrador.leer(CFG, ag, opts);
  assert.equal(r2.texto, 'Revisando servicios caídos (systemctl) tras medir la RAM.');
  assert.equal(r2.pendiente, false);

  // Paso nuevo enseguida: no se llama hasta que pase el intervalo.
  paso(ag, 'turno-1', 'df -h');
  reloj += 2000;
  narrador.leer(CFG, ag, opts);
  await espera();
  assert.equal(enviados.length, 1);
  reloj += narrador.MIN_AGENTE_MS;
  narrador.leer(CFG, ag, opts);
  await espera(); await espera();
  assert.equal(enviados.length, 2);

  // Sin trabajar no se llama; turno nuevo borra el resumen anterior.
  paso(ag, 'turno-1', 'uptime');
  reloj += narrador.MIN_AGENTE_MS;
  narrador.leer(CFG, ag, { ...opts, trabajando: false });
  await espera();
  assert.equal(enviados.length, 2);
  cliVivo.empezar(ag, 'turno-2');
  assert.equal(narrador.leer(CFG, ag, { ...opts, trabajando: false }).texto, null);
});

test('Sin clave no llama y lo dice; un fallo de Groq no borra el ultimo resumen', async (t) => {
  narrador._reiniciar();
  const antes = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  const ag = 'agente-narra-2';
  cliVivo.empezar(ag, 't1');
  paso(ag, 't1', 'ls');
  let llamadas = 0;
  const sin = narrador.leer(CFG, ag, { trabajando: true, llamar: async () => { llamadas += 1; return 'x'; } });
  assert.equal(sin.disponible, false);
  assert.equal(llamadas, 0);
  if (antes != null) process.env.GROQ_API_KEY = antes;

  conClave(t);
  let reloj = 500000;
  let respuesta = async () => 'Listando la carpeta de trabajo (ls).';
  const opts = { trabajando: true, llamar: (c, x) => respuesta(c, x), ahora: () => reloj };
  narrador.leer(CFG, ag, opts);
  await espera(); await espera();
  assert.equal(narrador.leer(CFG, ag, opts).texto, 'Listando la carpeta de trabajo (ls).');
  respuesta = async () => { throw new Error('caido'); };
  paso(ag, 't1', 'pwd');
  reloj += narrador.MIN_AGENTE_MS;
  narrador.leer(CFG, ag, opts);
  await espera(); await espera();
  const r = narrador.leer(CFG, ag, opts);
  assert.equal(r.texto, 'Listando la carpeta de trabajo (ls).');
  assert.equal(r.error, 'sin respuesta de Groq');
  assert.equal(narrador.limpiar('a'.repeat(400)).length <= 260, true);
});

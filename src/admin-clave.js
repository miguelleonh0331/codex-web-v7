#!/usr/bin/env node
'use strict';
/* Pone, cambia o quita la clave de administrador de ESTA instalacion.
 *
 *   node src/admin-clave.js            pide la clave dos veces (no se ve al escribir)
 *   node src/admin-clave.js --quitar   apaga la proteccion
 *   node src/admin-clave.js --estado   dice si hay clave puesta
 *
 * Usa la misma configuracion que el servidor (V4_CONFIG). La clave no se guarda
 * en ninguna parte: solo su hash, en <dataDir>/secretos/admin.json. Para
 * automatizarlo sin teclado: variable de entorno V4_ADMIN_CLAVE. */
const readline = require('node:readline');
const { load } = require('./config');
const admin = require('./admin');

function preguntaOculta(texto) {
  return new Promise((ok) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(texto)) rl.output.write(s); };   // no repite lo que se teclea
    rl.question(texto, (r) => { rl.output.write('\n'); rl.close(); ok(r); });
  });
}

(async () => {
  const cfg = load();
  const a = admin.crear(cfg);
  const arg = process.argv[2];
  if (arg === '--estado') {
    console.log(a.configurada() ? `Clave de administrador puesta (${a.archivo}).` : 'Sin clave de administrador: la proteccion esta apagada.');
    return;
  }
  if (arg === '--quitar') { a.quitarClave(); console.log('Clave de administrador quitada: la proteccion esta apagada.'); return; }
  let clave = process.env.V4_ADMIN_CLAVE;
  if (!clave) {
    if (!process.stdin.isTTY) { console.error('Sin teclado: pasa la clave en la variable V4_ADMIN_CLAVE.'); process.exit(2); }
    clave = await preguntaOculta('Clave nueva de administrador: ');
    const otra = await preguntaOculta('Repite la clave: ');
    if (clave !== otra) { console.error('No coinciden.'); process.exit(1); }
  }
  a.fijarClave(clave);
  console.log(`Clave de administrador guardada (solo su hash, en ${a.archivo}). Reinicia el servidor: cierra las sesiones de administrador abiertas.`);
})().catch((e) => { console.error(e.message); process.exit(1); });

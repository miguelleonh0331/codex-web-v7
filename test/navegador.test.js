'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { NavegadorProyectos } = require('../src/navegador');
const { crearFixture } = require('./navegador-fixture');

test('navegador real: login, backend, WebSocket, controles y aislamiento por proyecto', { timeout: 60000 }, async () => {
  const fixture = crearFixture();
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const navegador = new NavegadorProyectos(async () => browser);
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  try {
    await assert.rejects(navegador.actuar('uno', { accion: 'ir', url: 'file:///etc/passwd' }), /http o https/);
    await assert.rejects(navegador.actuar('uno', { accion: 'ir', url: 'https://usuario:clave@example.com' }), /credenciales/);
    assert.deepEqual(await navegador.ver('uno'), { abierto: false });
    // Las aperturas concurrentes deben compartir el mismo contexto.
    const [a, b] = await Promise.all([navegador.sesion('uno', true), navegador.sesion('uno', true)]);
    assert.equal(a, b);
    assert.equal(browser.contexts().length, 1);
    await navegador.actuar('uno', { accion: 'ir', url });
    console.log('abierta aplicación con frame-ancestors none');
    const pagina = a.pagina;
    async function click(selector) {
      const box = await pagina.locator(selector).boundingBox();
      await navegador.actuar('uno', { accion: 'click', x: box.x + box.width / 2, y: box.y + box.height / 2 });
    }
    await click('[name=usuario]');
    await navegador.actuar('uno', { accion: 'texto', texto: 'demo' });
    await navegador.actuar('uno', { accion: 'tecla', tecla: 'Tab' });
    await navegador.actuar('uno', { accion: 'texto', texto: 'prueba' });
    await click('button');
    await pagina.getByText('Sesión iniciada', { exact: true }).waitFor();
    await pagina.getByText('motor de prueba listo', { exact: true }).waitFor();
    await pagina.getByText('WebSocket conectado', { exact: true }).waitFor();
    console.log('login, cookies, backend y WebSocket correctos');
    const captura = await navegador.ver('uno');
    assert.equal(captura.abierto, true);
    assert.equal(captura.mimeType, 'image/jpeg');
    assert.equal(Buffer.from(captura.imagenBase64, 'base64').readUInt16BE(0), 0xffd8);
    await click('#probar');
    assert.equal(await pagina.locator('#resultado').textContent(), 'Acción recibida');
    await click('button:has-text("Confirmar")');
    console.log('diálogo visible sin bloquear los controles');
    assert.equal((await navegador.ver('uno')).dialogo.tipo, 'confirm');
    await navegador.actuar('uno', { accion: 'dialogo', aceptar: true });
    assert.equal(await pagina.locator('#resultado').textContent(), 'Confirmado');
    await navegador.actuar('uno', { accion: 'recargar' });
    await pagina.getByText('Sesión iniciada', { exact: true }).waitFor();
    await navegador.actuar('uno', { accion: 'ir', url: url + '?otra=1' });
    await navegador.actuar('uno', { accion: 'atras' });
    assert.equal(pagina.url(), url);
    await navegador.actuar('uno', { accion: 'adelante' });
    console.log('recarga e historial conservan la sesión');
    assert.equal(pagina.url(), url + '?otra=1');
    await navegador.actuar('dos', { accion: 'ir', url });
    const otro = await navegador.sesion('dos');
    assert.equal(await otro.pagina.locator('h1').textContent(), 'Login de prueba');
    assert.equal((await otro.contexto.cookies()).length, 0);
    await assert.rejects(navegador.actuar('uno', { accion: 'click', x: -1, y: 1 }), /fuera de rango/);
    await assert.rejects(navegador.actuar('uno', { accion: 'tecla', tecla: 'eval(1)' }), /no admitida/);
    await navegador.actuar('uno', { accion: 'cerrar' });
    assert.deepEqual(await navegador.ver('uno'), { abierto: false });
    await navegador.actuar('uno', { accion: 'ir', url });
    assert.equal(await (await navegador.sesion('uno')).pagina.locator('h1').textContent(), 'Login de prueba');
  } finally {
    console.log('cerrando contextos de prueba');
    await navegador.cerrarTodo();
    await browser.close();
    await new Promise(resolve => fixture.close(resolve));
  }
});

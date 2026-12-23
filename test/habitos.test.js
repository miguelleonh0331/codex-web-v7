'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const habitos = require('../src/habitos');
const { buildSystemPrompt } = require('../src/runner');
const { detectRtk, DEFAULTS } = require('../src/config');

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'habitos-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('rtk: con rtk se ensenan las banderas que ahorran; en Windows sin «rtk ls»', () => {
  const lin = habitos.reconocimiento({ rtkBin: '/usr/local/bin/rtk' }, false);
  assert.match(lin, /rtk ls <dir>/);
  assert.match(lin, /rtk read -m 80/);
  assert.match(lin, /NO filtra nada/);
  const win = habitos.reconocimiento({ rtkBin: 'C:\\rtk\\rtk.exe' }, true);
  assert.doesNotMatch(win, /rtk ls/, 'en Windows no hay ls: rtk ls falla');
  assert.match(win, /rtk git status/);
  const sin = habitos.reconocimiento({ rtkBin: null });
  assert.doesNotMatch(sin, /rtk/, 'sin rtk no se pide un comando que no existe');
});

test('busqueda: Codex con rg y ruta; Claude con sus herramientas Grep y Glob', () => {
  const cx = habitos.busqueda('codex');
  assert.match(cx, /rg -n <patron> <ruta>/);
  assert.match(cx, /rg --files/);
  assert.match(cx, /SIEMPRE una ruta/);
  assert.match(cx, /no hay fd ni ast-grep/);
  const cl = habitos.busqueda('claude');
  assert.match(cl, /Grep/);
  assert.match(cl, /Glob/);
  assert.doesNotMatch(cl, /rg -n/);
});

test('estilo cavernicola: activo por defecto, con sus excepciones; false lo quita', () => {
  assert.equal(DEFAULTS.cavernicola, true);
  const e = habitos.estilo({});
  assert.match(e, /cavernicola ultra/);
  assert.match(e, /Nunca recortes: codigo, comandos, rutas/);
  assert.match(e, /Prosa normal para: avisos de seguridad, acciones irreversibles/);
  assert.equal(habitos.estilo({ cavernicola: false }), '');
});

test('skills: ponytail por defecto, se copia una vez y no pisa la version de nadie', (t) => {
  assert.deepEqual(DEFAULTS.skillsBase, ['ponytail', 'diagramas']);
  assert.ok(fs.existsSync(path.join(habitos.ASSETS_SKILLS, 'ponytail', 'SKILL.md')), 'la skill viene con el codigo');
  const d = tmp(t);
  assert.deepEqual(habitos.sembrarSkills(d, DEFAULTS), ['ponytail', 'diagramas']);
  const f = path.join(d, 'skills', 'ponytail', 'SKILL.md');
  assert.match(fs.readFileSync(f, 'utf8'), /^---\nname: ponytail/);
  fs.writeFileSync(f, 'mi version');
  assert.deepEqual(habitos.sembrarSkills(d, DEFAULTS), []);
  assert.equal(fs.readFileSync(f, 'utf8'), 'mi version');
  assert.deepEqual(habitos.sembrarSkills(tmp(t), { skillsBase: [] }), []);
  assert.deepEqual(habitos.sembrarSkills(null, DEFAULTS), []);
});

test('PATH: rtk delante con el separador de la plataforma, sin duplicar', () => {
  const s = path.delimiter;
  const rtk = path.join(path.sep === '\\' ? 'C:\\herr' : '/opt/herr', 'rtk');
  const dir = path.dirname(rtk);
  const base = ['a', 'b'].join(s);
  assert.equal(habitos.pathConRtk({ rtkBin: rtk }, base), [dir, 'a', 'b'].join(s));
  assert.equal(habitos.pathConRtk({ rtkBin: rtk }, [dir, 'a'].join(s)), [dir, 'a'].join(s));
  assert.equal(habitos.pathConRtk({ rtkBin: null }, base), base);
  assert.equal(habitos.pathConRtk({ rtkBin: rtk }, ''), dir);
});

test('detectRtk en Windows: la carpeta de winget o el PATH', (t) => {
  const d = tmp(t);
  const pkg = path.join(d, 'Microsoft', 'WinGet', 'Packages', 'rtk-ai.rtk_Microsoft.Winget.Source_x');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'rtk.exe'), '');
  assert.equal(detectRtk('win32', { LOCALAPPDATA: d, PATH: '' }), path.join(pkg, 'rtk.exe'));
  const otra = path.join(d, 'bin');
  fs.mkdirSync(otra);
  fs.writeFileSync(path.join(otra, 'rtk.exe'), '');
  assert.equal(detectRtk('win32', { PATH: otra }), path.join(otra, 'rtk.exe'));
  assert.equal(detectRtk('win32', { PATH: '' }), null);
});

test('prompt del especialista: busqueda segun su motor y estilo cavernicola', () => {
  const base = { name: 'Ana', area: 'web', instructions: 'Haz web.', workspace: '/w/ana' };
  const cx = buildSystemPrompt({ ...base, proveedor: 'codex' }, { ...DEFAULTS, rtkBin: null });
  const cl = buildSystemPrompt({ ...base, proveedor: 'claude' }, { ...DEFAULTS, rtkBin: '/usr/local/bin/rtk' });
  assert.match(cl, /D\. BUSCA CON TUS HERRAMIENTAS/);
  assert.match(cl, /rtk read -m 80/);
  assert.match(cl, /cavernicola ultra/);
  assert.doesNotMatch(cl, /%BUSQUEDA%|%RECONOCIMIENTO%/);
  const sinEstilo = buildSystemPrompt({ ...base }, { ...DEFAULTS, cavernicola: false, ahorroContexto: false });
  assert.doesNotMatch(sinEstilo, /cavernicola|BUSCA CON/);
  assert.match(cx, /D\. BUSCA CON rg\./);
  assert.match(cx, /RECONOCE ANTES DE LEER ENTERO/, 'sin rtk, la variante sin rtk');
  assert.match(cx, /cavernicola ultra/);
});

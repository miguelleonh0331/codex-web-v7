'use strict';
/**
 * Panel del proyecto: los indicadores que se ven sobre el chat de Jefe
 * Maestro (en lugar del mapa de tareas) y lo que alimenta sus botones.
 *
 * Todo sale de lo que ya guarda la base; no se ejecuta nada. Las skills se
 * leen de disco (solo nombre y descripcion de cada SKILL.md) y las
 * operaciones del proyecto del archivo de concesiones del administrador.
 */
const fs = require('node:fs');
const path = require('node:path');

const ABIERTAS = ['pending', 'queued', 'blocked', 'running', 'validating', 'review', 'interrupted', 'attention'];
const DIA_MS = 86400000;
const SKILLS_MAX = 40;

function sql(db, q, ...p) { try { return db.prepare(q).all(...p); } catch { return []; } }

/** Etiqueta AAAA-MM-DD de n dias antes de otra. */
function diaAntes(etiqueta, n) {
  return new Date(Date.parse(`${etiqueta}T12:00:00Z`) - n * DIA_MS).toISOString().slice(0, 10);
}

/** Nombre y descripcion del frontmatter de un SKILL.md. */
function leerSkill(archivo) {
  let txt;
  try { txt = fs.readFileSync(archivo, 'utf8').slice(0, 4000); } catch { return null; }
  const m = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const campo = (k) => {
    if (!m) return '';
    const r = m[1].match(new RegExp(`^${k}:\\s*(.*)$`, 'm'));
    if (!r) return '';
    const v = r[1].trim();
    // YAML: entre comillas simples, '' es una comilla.
    if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
    return v.replace(/^"|"$/g, '');
  };
  const nombre = campo('name') || path.basename(path.dirname(archivo));
  return { nombre, descripcion: campo('description').slice(0, 300) };
}

/**
 * Skills al alcance de los agentes del proyecto: las de su configuracion
 * de proveedor (CLAUDE_CONFIG_DIR / CODEX_HOME = session_dir) y las de la
 * carpeta del proyecto y del espacio de Jefe Maestro.
 */
function skillsDe(proyecto, jefe) {
  const carpetas = [
    proyecto.session_dir && path.join(proyecto.session_dir, 'skills'),
    proyecto.ruta_principal && path.join(proyecto.ruta_principal, '.claude', 'skills'),
    proyecto.ruta_principal && path.join(proyecto.ruta_principal, '.codex', 'skills'),
    jefe && jefe.workspace && path.join(jefe.workspace, '.claude', 'skills')
  ].filter(Boolean);
  const vistas = new Map();
  // Las sincronizadas desde la cuenta de Claude van mas hondas
  // (skills/synced/<id>/<skill>/SKILL.md): se baja hasta 3 niveles. Las
  // carpetas ocultas (.system, .bucket-*) son del propio CLI y no se muestran.
  const recorrer = (dir, nivel) => {
    let entradas = [];
    try { entradas = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entradas) {
      if (vistas.size >= SKILLS_MAX) return;
      if (e.name.startsWith('.') || (!e.isDirectory() && !e.isSymbolicLink())) continue;
      const sub = path.join(dir, e.name);
      const s = leerSkill(path.join(sub, 'SKILL.md'));
      if (s) { if (!vistas.has(s.nombre)) vistas.set(s.nombre, { ...s, origen: dir }); }
      else if (nivel < 3) recorrer(sub, nivel + 1);
    }
  };
  for (const dir of carpetas) recorrer(dir, 1);
  return [...vistas.values()].sort((a, b) => a.nombre.localeCompare(b.nombre));
}

/** Operaciones concedidas en el proyecto (preflight, status, publish...). */
function operacionesDe(projectId, archivo) {
  let grants = [];
  try { grants = JSON.parse(fs.readFileSync(archivo, 'utf8')); } catch { return []; }
  if (!Array.isArray(grants)) return [];
  const ops = new Set();
  for (const g of grants) {
    if (g && g.projectId === projectId && Array.isArray(g.operations)) g.operations.forEach((o) => ops.add(String(o)));
  }
  return [...ops];
}

function panel(store, cfg, projectId, { teEspera = () => false, grantsFile } = {}) {
  const db = store.db;
  const proyecto = sql(db, 'SELECT * FROM projects WHERE id = ?', projectId)[0];
  if (!proyecto) return null;
  const zona = cfg.zonaHoraria || 'UTC';
  const hoyG = store.gastoDelDia(zona, undefined, projectId);
  const desdeHoy = hoyG.desde;
  const hace7 = new Date(Date.now() - 7 * DIA_MS).toISOString();

  const tareas = sql(db, 'SELECT id, parent_id, status, created_at, updated_at FROM work_tasks WHERE project_id = ?', projectId);
  const agentes = sql(db, 'SELECT * FROM agents WHERE project_id = ?', projectId);
  const jefe = agentes.find((a) => a.es_arquitecto);

  // Lo que te espera: pruebas de Jefe Maestro y especialistas que preguntan.
  const pruebas = tareas.filter((t) => t.status === 'attention').length;
  const preguntas = agentes.filter((a) => teEspera(a)).length;

  // Gasto de los ultimos 7 dias, dia a dia (el ultimo es hoy).
  const dias = [];
  for (let k = 6; k >= 0; k--) {
    const etiqueta = k === 0 ? hoyG.dia : diaAntes(hoyG.dia, k);
    const g = k === 0 ? hoyG : store.gastoDelDia(zona, etiqueta, projectId);
    dias.push({ dia: etiqueta, usd: Math.round((g.total || 0) * 100) / 100 });
  }

  // Exito y tiempo medio: tareas principales cerradas en 7 dias.
  const cerradas = tareas.filter((t) => !t.parent_id && t.updated_at >= hace7 && (t.status === 'done' || t.status === 'error'));
  const hechas = cerradas.filter((t) => t.status === 'done');
  const mediaMin = hechas.length
    ? Math.round(hechas.reduce((s, t) => s + Math.max(0, Date.parse(t.updated_at) - Date.parse(t.created_at)), 0) / hechas.length / 60000)
    : null;

  // Cuota de la cuenta del proyecto: la ventana mas gastada y cuando vuelve.
  let cuota = null;
  try {
    const lims = store.listarLimites(projectId, proyecto.proveedor || 'claude');
    const ahora = Math.floor(Date.now() / 1000);
    const conDato = lims.filter((l) => l.utilizacion !== null && l.utilizacion !== undefined);
    if (conDato.length) {
      const peor = conDato.sort((a, b) => b.utilizacion - a.utilizacion)[0];
      cuota = {
        usadoPct: Math.round(peor.utilizacion * 100),
        ventana: peor.tipo === 'five_hour' ? '5 h' : String(peor.tipo).startsWith('seven_day') ? '7 días' : peor.tipo,
        faltanSeg: peor.reinicia_en ? Math.max(0, peor.reinicia_en - ahora) : null
      };
    } else if (lims.length) {
      cuota = { usadoPct: null, ventana: null, faltanSeg: null, estado: lims[0].estado || null };
    }
  } catch { cuota = null; }

  return {
    projectId,
    proyecto: proyecto.name,
    proveedor: proyecto.proveedor || 'claude',
    jefe: jefe ? { id: jefe.id, nombre: jefe.name } : null,
    teEsperan: { total: pruebas + preguntas, pruebas, preguntas },
    tareas: {
      abiertas: tareas.filter((t) => ABIERTAS.includes(t.status)).length,
      enMarcha: tareas.filter((t) => t.status === 'running' || t.status === 'validating').length,
      hechasHoy: tareas.filter((t) => t.status === 'done' && t.updated_at >= desdeHoy).length,
      falladasHoy: tareas.filter((t) => t.status === 'error' && t.updated_at >= desdeHoy).length
    },
    gasto: {
      hoy: dias[6].usd,
      semana: Math.round(dias.reduce((s, d) => s + d.usd, 0) * 100) / 100,
      tope: proyecto.tope_gasto || null,
      dias
    },
    exito: {
      pct: cerradas.length ? Math.round((hechas.length / cerradas.length) * 100) : null,
      cerradas: cerradas.length,
      mediaMin
    },
    cuota,
    operaciones: operacionesDe(projectId, grantsFile || process.env.V4_PROJECT_EXECUTORS || '/etc/codex-web-v7-project-executors.json'),
    skills: skillsDe(proyecto, jefe)
  };
}

module.exports = { panel, skillsDe, leerSkill, operacionesDe };

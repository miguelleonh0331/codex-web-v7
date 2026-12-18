'use strict';
/**
 * Pestaña «Programadas» (fase 5 de docs/PLAN_PRODUCTIVIDAD.md): encargos
 * fijos para un especialista (cada día a las HH:MM, cada N horas, ciertos
 * días de la semana) y disparadores por evento. Usa api, pisoActual,
 * escapeHtml y fechaCorta de app.js.
 */
(function () {
  const DIAS = [['1', 'L'], ['2', 'M'], ['3', 'X'], ['4', 'J'], ['5', 'V'], ['6', 'S'], ['7', 'D']];
  const ESTADO = {
    en_cola: ['⏳', 'en marcha'], hecha: ['✓', 'bien'], error: ['✗', 'falló'],
    saltada: ['⤼', 'saltada'], tope: ['⤼', 'tope alcanzado']
  };
  let ultimo = { proyecto: null, t: 0 };
  let borrador = null;     // lo que estabas escribiendo, para que el refresco no lo borre

  const h = (s) => escapeHtml(String(s == null ? '' : s));
  let zona = 'America/Lima';
  // Todas las horas de esta pestaña en la del servidor (Lima): la de la tarea y la de su próxima ejecución deben coincidir.
  const cuando = (iso) => {
    const f = (d, o) => new Intl.DateTimeFormat('es', { timeZone: zona, ...o }).format(d);
    const d = new Date(iso);
    const dia = (x) => f(x, { year: 'numeric', month: '2-digit', day: '2-digit' });
    const hora = f(d, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (dia(d) === dia(new Date())) return `hoy ${hora}`;
    if (dia(d) === dia(new Date(Date.now() + 86400000))) return `mañana ${hora}`;
    return `${f(d, { weekday: 'short', day: 'numeric', month: 'short' })} ${hora}`;
  };

  function formulario(d) {
    const b = borrador || {};
    const ops = d.especialistas.map((a) => `<option value="${h(a.id)}"${b.agentId === a.id ? ' selected' : ''}>${h(a.name)}</option>`).join('');
    const evs = Object.entries(d.eventos).map(([k, v]) => `<option value="${h(k)}"${b.evento === k ? ' selected' : ''}>${h(v)}</option>`).join('');
    const cuando = b.cuando || 'diaria';
    const sel = (v) => (cuando === v ? ' selected' : '');
    const dias = (b.dias || []).map(String);
    return `<details class="pg-nueva"${borrador ? ' open' : ''}><summary>+ Nueva tarea programada</summary>
      <div class="pg-form">
        <textarea data-pg="prompt" rows="3" placeholder="Qué tiene que hacer. Ej.: corre las pruebas y avísame si algo falla">${h(b.prompt || '')}</textarea>
        <div class="pg-fila">
          <label>Especialista <select data-pg="agentId">${ops}</select></label>
          <label>Cuándo <select data-pg="cuando">
            <option value="diaria"${sel('diaria')}>cada día a las…</option>
            <option value="cada"${sel('cada')}>cada N horas</option>
            <option value="semanal"${sel('semanal')}>ciertos días de la semana</option>
            <option value="evento"${sel('evento')}>cuando pase algo</option>
            <option value="una_vez"${sel('una_vez')}>una sola vez, dentro de…</option></select></label>
        </div>
        <div class="pg-fila" data-pg-para="diaria semanal"><label>Hora <input data-pg="hora" type="time" value="${h(b.hora || '03:00')}"></label>
          <span class="muted">hora de Lima</span></div>
        <div class="pg-fila pg-dias" data-pg-para="semanal">${DIAS.map(([v, t]) => `<label><input type="checkbox" data-pg-dia value="${v}"${dias.includes(v) ? ' checked' : ''}>${t}</label>`).join('')}</div>
        <div class="pg-fila" data-pg-para="cada"><label>Cada <input data-pg="cadaHoras" type="number" min="1" max="168" value="${h(b.cadaHoras || 6)}"> horas</label></div>
        <div class="pg-fila" data-pg-para="una_vez"><label>Dentro de <input data-pg="enMinutos" type="number" min="1" max="10080" value="${h(b.enMinutos || 10)}"> minutos</label>
          <span class="muted">se ejecuta una vez y queda en la lista</span></div>
        <div class="pg-fila" data-pg-para="evento"><label>Evento <select data-pg="evento">${evs}</select></label>
          <label>Máx. por hora <input data-pg="topeHora" type="number" min="1" max="20" value="${h(b.topeHora || 3)}"></label></div>
        <div class="pg-fila"><button class="pg-crear">Crear</button><span class="muted">Si no hay cupo cuando toca, se salta y queda anotado por qué.</span></div>
      </div></details>`;
  }

  function fila(p) {
    const [ico, txt] = ESTADO[p.ultimo_estado] || ['·', 'aún no se ha ejecutado'];
    const ult = p.ultima_at ? `${ico} ${txt} · ${cuando(p.ultima_at)}` : 'aún no se ha ejecutado';
    const detalle = p.ultimo_motivo || p.ultimo_resultado || '';
    const historial = (p.ejecuciones || []).map((e) => {
      const [i, t] = ESTADO[e.estado] || ['·', e.estado];
      return `<li><span class="pg-e pg-e-${h(e.estado)}">${i} ${h(t)}</span> ${h(cuando(e.created_at))}${e.turn_id ? ` · turno #${e.turn_id}` : ''}
        ${e.motivo || e.resultado ? `<div class="pg-e-texto">${h(e.motivo || e.resultado)}</div>` : ''}</li>`;
    }).join('');
    return `<div class="pg-item${p.activa ? '' : ' pg-pausada'}" data-pg-id="${p.id}">
      <div class="pg-cab"><b>${h(p.agent_name || '¿?')}</b> · <span class="pg-cuando">${h(p.descripcion)}</span>${p.activa ? '' : ` <span class="pg-etq">${p.cuando === 'una_vez' && p.ultima_at ? 'ya se ejecutó' : 'en pausa'}</span>`}${p.cuando === 'una_vez' && p.creada_por && p.creada_por !== 'usuario' ? ' <span class="pg-etq">la pidió Jefe Maestro</span>' : ''}</div>
      <div class="pg-prompt">${h(p.prompt)}</div>
      <div class="pg-ult pg-ult-${h(p.ultimo_estado || 'nada')}">${h(ult)}${p.proxima ? ` <span class="muted">· próxima ${h(cuando(p.proxima))}</span>` : ''}</div>
      ${detalle ? `<div class="pg-detalle">${h(detalle.length > 400 ? `${detalle.slice(0, 400)}…` : detalle)}</div>` : ''}
      <div class="pg-botones">
        <button data-pg-accion="ejecutar">▶ Ejecutar ahora</button>
        ${p.cuando === 'una_vez' && !p.activa && p.ultima_at ? '' : `<button data-pg-accion="${p.activa ? 'pausar' : 'reanudar'}">${p.activa ? '⏸ Pausar' : '▶ Reanudar'}</button>`}
        <button data-pg-accion="borrar" class="pg-borrar">Borrar</button>
      </div>
      ${historial ? `<details class="pg-hist"><summary>Últimas ejecuciones</summary><ul>${historial}</ul></details>` : ''}
    </div>`;
  }

  function leerFormulario(box) {
    const v = (k) => { const el = box.querySelector(`[data-pg="${k}"]`); return el ? el.value : ''; };
    return {
      prompt: v('prompt'), agentId: v('agentId'), cuando: v('cuando'), hora: v('hora'),
      cadaHoras: Number(v('cadaHoras')), evento: v('evento'), topeHora: Number(v('topeHora')), enMinutos: Number(v('enMinutos')),
      dias: [...box.querySelectorAll('[data-pg-dia]:checked')].map((x) => Number(x.value))
    };
  }

  function mostrarCampos(box) {
    const cuando = (box.querySelector('[data-pg="cuando"]') || {}).value;
    box.querySelectorAll('[data-pg-para]').forEach((x) => { x.hidden = !x.dataset.pgPara.split(' ').includes(cuando); });
  }

  async function pintar(forzar = false) {
    const box = document.getElementById('tab-programadas');
    if (!box) return;
    if (!pisoActual) { box.innerHTML = '<p class="muted">Elige un proyecto.</p>'; return; }
    // Mientras escribes en el formulario, el refresco periódico no lo toca.
    if (!forzar && box.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')) return;
    if (!forzar && ultimo.proyecto === pisoActual && Date.now() - ultimo.t < 8000) return;
    if (ultimo.proyecto !== pisoActual) borrador = null;
    ultimo = { proyecto: pisoActual, t: Date.now() };
    let d;
    try { d = await api(`/api/programadas?projectId=${encodeURIComponent(pisoActual)}`); } catch (e) { box.innerHTML = `<p class="muted">No se pudo leer: ${h(e.message)}</p>`; return; }
    if (d.zona) zona = d.zona;
    const abierta = box.querySelector('.pg-nueva') && box.querySelector('.pg-nueva').open;
    if (abierta) borrador = leerFormulario(box);
    const abiertas = new Set([...box.querySelectorAll('.pg-item')].filter((x) => x.querySelector('.pg-hist[open]')).map((x) => x.dataset.pgId));
    box.innerHTML = formulario(d) + (d.programadas.length
      ? d.programadas.map(fila).join('')
      : '<p class="muted">Ninguna todavía. Ejemplo: «cada día a las 03:00, corre las pruebas y avísame si algo falla».</p>')
      + '<p class="muted pg-pie">El resultado te llega como aviso y queda en el chat del especialista. Si está ocupado, espera su turno. Los disparadores tienen un tope por hora y los turnos de una programada no disparan otros.</p>';
    abiertas.forEach((id) => { const x = box.querySelector(`.pg-item[data-pg-id="${id}"] .pg-hist`); if (x) x.open = true; });
    if (abierta) box.querySelector('.pg-nueva').open = true;
    mostrarCampos(box);
    box.querySelector('[data-pg="cuando"]').onchange = () => mostrarCampos(box);
    box.querySelector('.pg-nueva').ontoggle = (e) => { if (!e.target.open) borrador = null; };
    box.querySelector('.pg-crear').onclick = async (ev) => {
      const datos = leerFormulario(box);
      borrador = datos;
      ev.target.disabled = true;
      try {
        await api('/api/programadas', { method: 'POST', body: JSON.stringify({ projectId: pisoActual, ...datos }) });
        box.querySelector('.pg-nueva').open = false;
        borrador = null;
        await pintar(true);
      } catch (e) { alert(`No se pudo crear: ${e.message}`); ev.target.disabled = false; }
    };
    box.querySelectorAll('[data-pg-accion]').forEach((b) => {
      b.onclick = async () => {
        const id = Number(b.closest('.pg-item').dataset.pgId);
        const accion = b.dataset.pgAccion;
        if (accion === 'borrar' && !confirm('¿Borrar esta tarea programada y su historial?')) return;
        b.disabled = true;
        try {
          const r = await api('/api/programadas', { method: 'POST', body: JSON.stringify({ projectId: pisoActual, id, accion }) });
          if (accion === 'ejecutar' && r.ejecucion && r.ejecucion.estado === 'saltada') alert(`No se lanzó: ${r.ejecucion.motivo}`);
        } catch (e) { alert(`No se pudo: ${e.message}`); }
        await pintar(true);
      };
    });
  }

  window.pintarProgramadas = pintar;
})();

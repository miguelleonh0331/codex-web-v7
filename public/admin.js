'use strict';
/* Clave de administrador en el navegador (el servidor la comprueba: src/admin.js).
 *
 * Dos alcances, cada uno con su sesion: 'cuentas' (por defecto) y 'sistema'.
 *
 * ADMIN.asegurar(motivo, alcance)  -> true si no hay clave puesta o ya estas dentro; si
 *                            no, abre el cuadro de la clave y responde segun
 *                            la haya acertado o cancelado.
 * ADMIN.pedir(motivo, alcance)     -> abre siempre el cuadro (para cuando el servidor
 *                            devuelve 403 {codigo:'admin'}: la sesion caduco).
 * ADMIN.salir(alcance)           -> cierra la sesion de administrador de ese alcance.
 *
 * La clave solo viaja en el cuerpo de un POST y no se guarda en el navegador. */
(function () {
  const TOKEN = localStorage.getItem('v4token') || new URL(location.href).searchParams.get('token') || '';
  const cab = { 'content-type': 'application/json', 'x-v4-token': TOKEN };

  async function estado(alcance = 'cuentas') {
    try { return await (await fetch('/api/admin?alcance=' + alcance, { headers: cab })).json(); } catch { return { configurada: false, desbloqueado: true }; }
  }

  function el(tag, estilo, texto) {
    const e = document.createElement(tag);
    if (estilo) e.style.cssText = estilo;
    if (texto) e.textContent = texto;
    return e;
  }

  const abiertos = {};

  function pedir(motivo, alcance = 'cuentas') {
    if (abiertos[alcance]) return abiertos[alcance];
    abiertos[alcance] = new Promise((resolver) => {
      const dlg = el('dialog', 'max-width:min(380px,92vw);width:100%;padding:0;border:1px solid var(--line2,var(--line,#2e3442));border-radius:12px;background:var(--bg2,#151821);color:var(--fg,#e6e9ef);font:14px system-ui,sans-serif');
      const cuerpo = el('form', 'display:flex;flex-direction:column;gap:10px;padding:18px');
      cuerpo.append(el('div', 'font-size:16px;font-weight:600', '🔒 Clave de administrador'));
      cuerpo.append(el('div', 'color:var(--muted,#8b93a7);font-size:13px;line-height:1.4', (motivo || 'Esta acción es solo del administrador') + '.'));
      const campo = el('input', 'width:100%;padding:9px 11px;border-radius:8px;border:1px solid var(--line2,var(--line,#2e3442));background:var(--bg,#0f1115);color:inherit;font:inherit');
      campo.type = 'password'; campo.autocomplete = 'current-password'; campo.placeholder = 'Clave'; campo.setAttribute('aria-label', 'Clave de administrador');
      const fallo = el('div', 'color:var(--err,#ff6b6b);font-size:13px;min-height:1.2em');
      fallo.setAttribute('role', 'alert');
      const fila = el('div', 'display:flex;gap:8px;justify-content:flex-end');
      const cancelar = el('button', 'padding:8px 14px', 'Cancelar'); cancelar.type = 'button';
      const entrar = el('button', 'padding:8px 14px;background:var(--accent,#5b9dff);border-color:var(--accent,#5b9dff);color:var(--sobre-acento,#06101f);font-weight:600', 'Entrar'); entrar.type = 'submit';
      fila.append(cancelar, entrar);
      cuerpo.append(campo, fallo, fila);
      dlg.append(cuerpo);
      document.body.append(dlg);

      let hecho = false;
      const cerrar = (ok) => { if (hecho) return; hecho = true; dlg.close(); dlg.remove(); abiertos[alcance] = null; resolver(ok); };
      cancelar.onclick = () => cerrar(false);
      dlg.addEventListener('cancel', (e) => { e.preventDefault(); cerrar(false); });
      cuerpo.onsubmit = async (e) => {
        e.preventDefault();
        if (!campo.value) { fallo.textContent = 'Escribe la clave.'; campo.focus(); return; }
        entrar.disabled = true; fallo.textContent = '';
        try {
          const r = await fetch('/api/admin/entrar', { method: 'POST', headers: cab, body: JSON.stringify({ clave: campo.value, alcance }) });
          const d = await r.json().catch(() => ({}));
          if (r.ok) return cerrar(true);
          fallo.textContent = d.error || `Error ${r.status}`;
        } catch (err) { fallo.textContent = 'No se pudo conectar: ' + err.message; }
        campo.value = ''; entrar.disabled = false; campo.focus();
      };
      dlg.showModal();
      campo.focus();
    });
    return abiertos[alcance];
  }

  async function asegurar(motivo, alcance = 'cuentas') {
    const e = await estado(alcance);
    if (!e.configurada || e.desbloqueado) return true;
    return pedir(motivo, alcance);
  }

  async function salir(alcance = 'cuentas') {
    try { await fetch('/api/admin/salir?alcance=' + alcance, { method: 'POST', headers: cab, body: '{}' }); } catch { /* da igual */ }
  }

  window.ADMIN = { estado, asegurar, pedir, salir };
})();

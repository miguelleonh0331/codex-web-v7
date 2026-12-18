'use strict';
/* Animaciones de fondo de los temas, dibujadas en el lienzo que hay detras de
 * la conversacion. Suaves a proposito: si pelean con el texto dejan de ser
 * ambiente y pasan a estorbar (la opacidad la fija cada tema con
 * --fondo-opacidad).
 *
 * Cada efecto es { intervalo, iniciar(w, h), pintar(ctx, w, h, c) } con los
 * colores del tema en c = { a, b, c, estela, normal, brillo }. Se detienen
 * cuando la pestana no se ve y no arrancan si el sistema pide menos movimiento,
 * porque una animacion continua gasta bateria sin que nadie la mire. */
(function (raiz, fabrica) {
  if (typeof module === 'object' && module.exports) module.exports = fabrica();
  else raiz.FONDOS = fabrica();
})(typeof self !== 'undefined' ? self : this, function () {
  const rnd = (a, b) => a + Math.random() * (b - a);
  const TAU = Math.PI * 2;
  const cuantos = (w, h, por, min) => Math.max(min, Math.round((w * h) / por));

  const EFECTOS = {
    // La de siempre: letras que caen con estela (Oscuro, Claro, Matrix).
    lluvia() {
      const letras = 'アイウエオカキクケコサシスセソタチツテトナニヌネノ01'.split('');
      let cols = [];
      return {
        intervalo: 110,
        persistente: true,   // dibuja con velo: el lienzo no se borra entre cuadros
        iniciar(w, h) { cols = new Array(Math.ceil(w / 16)).fill(0).map(() => Math.random() * -h); },
        pintar(ctx, w, h, c) {
          ctx.fillStyle = c.estela || 'rgba(8,10,13,0.08)';
          ctx.fillRect(0, 0, w, h);
          ctx.font = '13px ui-monospace, monospace';
          for (let i = 0; i < cols.length; i++) {
            const y = cols[i];
            ctx.fillStyle = Math.random() < 0.015 ? (c.brillo || '#9ff5cf') : (c.normal || '#2bd4a0');
            ctx.fillText(letras[Math.floor(Math.random() * letras.length)], i * 16, y);
            cols[i] = y > h + Math.random() * 400 ? 0 : y + 16;
          }
        }
      };
    },

    // Chispas que suben y se apagan.
    brasas() {
      let ps = [];
      const nueva = (w, h, inicio) => ({
        x: rnd(0, w), y: inicio ? rnd(0, h) : h + rnd(0, 20), vy: rnd(0.5, 1.5), r: rnd(1.5, 3.5),
        fase: rnd(0, TAU), amp: rnd(0.2, 0.8), col: Math.floor(rnd(0, 3)), v: rnd(0.4, 1)
      });
      return {
        intervalo: 33,
        iniciar(w, h) { ps = Array.from({ length: cuantos(w, h, 14000, 18) }, () => nueva(w, h, true)); },
        pintar(ctx, w, h, c) {
          ctx.clearRect(0, 0, w, h);
          const cols = [c.a, c.b, c.c];
          for (const p of ps) {
            p.y -= p.vy; p.fase += 0.04; p.x += Math.sin(p.fase) * p.amp;
            if (p.y < -10) Object.assign(p, nueva(w, h, false));
            ctx.globalAlpha = Math.max(0, Math.min(1, (p.y / h) * 1.4)) * p.v;
            ctx.fillStyle = cols[p.col];
            ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, TAU); ctx.fill();
          }
          ctx.globalAlpha = 1;
        }
      };
    },

    // Petalos que caen balanceandose.
    petalos() {
      let ps = [];
      const nuevo = (w, h, inicio) => ({
        x: rnd(0, w), y: inicio ? rnd(0, h) : rnd(-30, -5), vy: rnd(0.5, 1.2), vx: rnd(-0.2, 0.4),
        rot: rnd(0, TAU), vr: rnd(-0.03, 0.03), s: rnd(4, 8), fase: rnd(0, TAU), col: Math.floor(rnd(0, 3))
      });
      return {
        intervalo: 33,
        iniciar(w, h) { ps = Array.from({ length: cuantos(w, h, 20000, 12) }, () => nuevo(w, h, true)); },
        pintar(ctx, w, h, c) {
          ctx.clearRect(0, 0, w, h);
          const cols = [c.a, c.b, c.c];
          for (const p of ps) {
            p.fase += 0.03; p.x += p.vx + Math.sin(p.fase) * 0.6; p.y += p.vy; p.rot += p.vr;
            if (p.y > h + 10) Object.assign(p, nuevo(w, h, false));
            ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
            ctx.fillStyle = cols[p.col];
            ctx.beginPath(); ctx.ellipse(0, 0, p.s, p.s * 0.55, 0, 0, TAU); ctx.fill();
            ctx.restore();
          }
        }
      };
    },

    // Cortinas de luz que ondulan lentamente arriba.
    aurora() {
      let t = 0;
      const bandas = [
        { y: 0.16, amp: 0.07, k: 0.0045, vel: 0.012, alto: 0.34, col: 'a' },
        { y: 0.27, amp: 0.09, k: 0.0032, vel: -0.009, alto: 0.30, col: 'b' },
        { y: 0.21, amp: 0.06, k: 0.0060, vel: 0.007, alto: 0.28, col: 'c' }
      ];
      return {
        intervalo: 40,
        iniciar() { t = 0; },
        pintar(ctx, w, h, c) {
          t += 1;
          ctx.clearRect(0, 0, w, h);
          for (const b of bandas) {
            ctx.fillStyle = c[b.col];
            const y = (x) => h * (b.y + b.amp * Math.sin(x * b.k + t * b.vel) + 0.03 * Math.sin(x * b.k * 2.3 - t * b.vel * 1.4));
            // varias capas de menos a mas alto: simula el degradado sin interpolar a transparente
            for (let capa = 0; capa < 5; capa++) {
              ctx.globalAlpha = 0.1;
              ctx.beginPath();
              ctx.moveTo(0, y(0));
              for (let x = 0; x <= w; x += 12) ctx.lineTo(x, y(x));
              for (let x = w; x >= 0; x -= 12) ctx.lineTo(x, y(x) + h * b.alto * (1 - capa * 0.18));
              ctx.closePath(); ctx.fill();
            }
          }
          ctx.globalAlpha = 1;
        }
      };
    },

    // Estrellas que titilan y, de vez en cuando, una fugaz.
    estrellas() {
      let ps = [], fuga = null;
      return {
        intervalo: 40,
        iniciar(w, h) {
          fuga = null;
          ps = Array.from({ length: cuantos(w, h, 6000, 30) }, () => ({
            x: rnd(0, w), y: rnd(0, h), r: rnd(0.5, 1.6), fase: rnd(0, TAU), vel: rnd(0.02, 0.07), col: Math.floor(rnd(0, 3))
          }));
        },
        pintar(ctx, w, h, c) {
          ctx.clearRect(0, 0, w, h);
          const cols = [c.a, c.b, c.c];
          for (const p of ps) {
            p.fase += p.vel;
            ctx.globalAlpha = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(p.fase));
            ctx.fillStyle = cols[p.col];
            ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, TAU); ctx.fill();
          }
          if (!fuga && Math.random() < 0.004) fuga = { x: rnd(0, w * 0.7), y: rnd(0, h * 0.4), vida: 0 };
          if (fuga) {
            fuga.x += 7; fuga.y += 3.5; fuga.vida += 1;
            ctx.globalAlpha = Math.max(0, 1 - fuga.vida / 40);
            ctx.strokeStyle = c.b; ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.moveTo(fuga.x, fuga.y); ctx.lineTo(fuga.x - 42, fuga.y - 21); ctx.stroke();
            if (fuga.vida > 40) fuga = null;
          }
          ctx.globalAlpha = 1;
        }
      };
    },

    // Horizonte con sol y una cuadricula que avanza hacia ti.
    synthwave() {
      let off = 0;
      return {
        intervalo: 33,
        iniciar() { off = 0; },
        pintar(ctx, w, h, c) {
          ctx.clearRect(0, 0, w, h);
          const hor = h * 0.52;
          ctx.globalAlpha = 0.4; ctx.fillStyle = c.a;
          ctx.beginPath(); ctx.arc(w / 2, hor, Math.min(w, h) * 0.17, Math.PI, 0); ctx.fill();
          ctx.globalAlpha = 0.8; ctx.strokeStyle = c.a; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(0, hor); ctx.lineTo(w, hor); ctx.stroke();
          ctx.strokeStyle = c.b; ctx.lineWidth = 1;
          off = (off + 0.025) % 1;
          for (let i = 0; i < 10; i++) {
            const f = (i + off) / 10;
            ctx.globalAlpha = 0.12 + 0.6 * f;
            const y = hor + (h - hor) * f * f;
            ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
          }
          ctx.globalAlpha = 0.35;
          for (let i = -14; i <= 14; i++) {
            ctx.beginPath(); ctx.moveTo(w / 2 + i * w * 0.012, hor); ctx.lineTo(w / 2 + i * w * 0.14, h); ctx.stroke();
          }
          ctx.globalAlpha = 1;
        }
      };
    },

    // Burbujas que suben con un leve balanceo.
    burbujas() {
      let ps = [];
      const nueva = (w, h, inicio) => ({
        x: rnd(0, w), y: inicio ? rnd(0, h) : h + rnd(5, 40), r: rnd(2, 9), vy: rnd(0.4, 1.2),
        fase: rnd(0, TAU), amp: rnd(0.2, 0.7), col: Math.floor(rnd(0, 3))
      });
      return {
        intervalo: 33,
        iniciar(w, h) { ps = Array.from({ length: cuantos(w, h, 16000, 14) }, () => nueva(w, h, true)); },
        pintar(ctx, w, h, c) {
          ctx.clearRect(0, 0, w, h);
          const cols = [c.a, c.b, c.c];
          ctx.lineWidth = 1.5;
          for (const p of ps) {
            p.y -= p.vy; p.fase += 0.03; p.x += Math.sin(p.fase) * p.amp;
            if (p.y < -20) Object.assign(p, nueva(w, h, false));
            ctx.globalAlpha = 0.75; ctx.strokeStyle = cols[p.col];
            ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, TAU); ctx.stroke();
          }
          ctx.globalAlpha = 1;
        }
      };
    }
  };

  const crear = (nombre) => (EFECTOS[nombre] ? EFECTOS[nombre]() : null);

  /* Controlador del lienzo: elige el efecto segun el tema (CODEX_TEMAS),
   * lo cambia si el tema cambia, y respeta el interruptor del usuario. */
  function montar({ lienzo, casilla, clave = 'v4-matrix', sinLluvia = false }) {
    if (!lienzo || !lienzo.getContext) return null;
    const ctx = lienzo.getContext('2d');
    const reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
    let efecto = null, nombre, timer = null, w = 0, h = 0, colores = {};
    let encendido = true;
    try { encendido = localStorage.getItem(clave) !== '0'; } catch (e) { /* sin almacenamiento */ }

    const leerColores = () => {
      const css = getComputedStyle(document.documentElement);
      const g = (n) => css.getPropertyValue(n).trim();
      colores = {
        a: g('--fondo-a') || g('--accent'), b: g('--fondo-b') || g('--accent2'), c: g('--fondo-c') || g('--fg'),
        estela: g('--matrix-estela'), normal: g('--matrix'), brillo: g('--matrix-brillo')
      };
    };
    const medir = () => {
      const r = lienzo.getBoundingClientRect();
      w = lienzo.width = Math.max(1, Math.floor(r.width));
      h = lienzo.height = Math.max(1, Math.floor(r.height));
      if (efecto) efecto.iniciar(w, h);
    };
    const parar = () => { clearInterval(timer); timer = null; };
    const arrancar = () => {
      if (timer || !encendido || !efecto || document.hidden || reduce.matches) return;
      timer = setInterval(() => efecto.pintar(ctx, w, h, colores), efecto.intervalo);
    };
    const elegir = () => {
      const def = window.CODEX_TEMAS ? window.CODEX_TEMAS.porId(document.documentElement.dataset.tema || 'oscuro') : null;
      let quiero = def ? def.fondo : 'lluvia';
      if (sinLluvia && quiero === 'lluvia') quiero = null;   // Sistema nunca tuvo lluvia: solo animaciones propias del tema
      leerColores();
      if (quiero === nombre) return;
      nombre = quiero; parar();
      ctx.clearRect(0, 0, lienzo.width, lienzo.height);
      efecto = quiero ? crear(quiero) : null;
      lienzo.style.display = encendido && efecto ? '' : 'none';
      if (efecto) { medir(); arrancar(); }
    };

    window.addEventListener('resize', medir);
    document.addEventListener('visibilitychange', () => (document.hidden ? parar() : arrancar()));
    new MutationObserver(elegir).observe(document.documentElement, { attributes: true, attributeFilter: ['data-tema'] });
    if (casilla) {
      casilla.checked = encendido;
      casilla.addEventListener('change', (e) => {
        encendido = e.target.checked;
        try { localStorage.setItem(clave, encendido ? '1' : '0'); } catch (err) { /* sin almacenamiento */ }
        lienzo.style.display = encendido && efecto ? '' : 'none';
        if (encendido) { medir(); arrancar(); } else parar();
      });
    }
    elegir();
    return { remedir: medir };
  }

  return { EFECTOS, crear, montar, nombres: Object.keys(EFECTOS) };
});

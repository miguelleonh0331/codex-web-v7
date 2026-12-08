'use strict';
/**
 * Nodos de red 3D para el panel de orquestacion. Cada especialista es una
 * mini red neuronal: un puñado de neuronas en posiciones ALEATORIAS (no una
 * orbita uniforme) dentro de una forma irregular tipo cerebro, conectadas
 * por sinapsis que titilan cada una a su propio ritmo. Cada instancia genera
 * su propia red al crearse, asi ningun agente se ve identico a otro.
 *
 * Cuando dos o mas especialistas trabajan juntos, orquestador.js dibuja
 * ademas una linea con una particula viajando entre ellos (eso es SVG 2D,
 * ver pintarEnlaces en orquestador.js; este archivo solo dibuja la red
 * interna de cada nodo en 3D).
 *
 * Script clasico (no module) que carga Three.js con import() dinamico, para
 * compartir scope global con los demas scripts del panel.
 *
 * API:
 *   Node3D.crear(contenedorEl, { tam })               -> instancia (handle)
 *   Node3D.actualizar(instancia, { estado, color, esOro })
 *
 * Vocabulario de estado (igual que antes): normal | escucha | piensa |
 * responde | feliz | curioso | alerta | error
 */

const Node3D = (() => {
  let THREE = null;
  let geoNeurona = null, geoNucleo = null;
  const pendientes = [];
  const instancias = new Set();
  let rafId = null;
  let reducido = false;

  const listoPromesa = import('/vendor/three.module.js').then((mod) => {
    THREE = mod;
    geoNeurona = new THREE.SphereGeometry(0.065, 8, 8);
    geoNucleo = new THREE.SphereGeometry(0.22, 16, 12);
    for (const h of pendientes) construirInstancia(h);
    pendientes.length = 0;
  }).catch((e) => {
    console.error('Node3D: no se pudo cargar three.module.js', e);
  });

  function colorEfectivo(colorHex, esOro) { return esOro ? '#e8c468' : (colorHex || '#7fd4ff'); }

  // Cascaron tipo "cerebro de vidrio": un icosaedro deformado con ruido (para
  // que no sea una esfera perfecta) y una hendidura central que separa dos
  // lobulos, mas sus aristas como "venas" que brillan por encima. Solo se usa
  // cuando se pide opts.cerebro=true (hoy: unicamente Jefe Maestro).
  function construirFormaCerebro(THREE) {
    const geo = new THREE.IcosahedronGeometry(1, 1);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const ruido = Math.sin(x * 4.3 + y * 2.1) * 0.5 + Math.sin(y * 5.1 + z * 3.2) * 0.5 + Math.sin(z * 4.7 + x * 2.6) * 0.5;
      let factor = 1 + 0.12 * ruido;
      factor *= 1 - 0.24 * Math.exp(-(x * x) / 0.04);
      pos.setXYZ(i, x * factor * 0.95, y * factor * 1.03, z * factor * 0.8);
    }
    geo.computeVertexNormals();
    return geo;
  }

  // Red generada al azar: entre 9 y 13 neuronas en una forma abultada e
  // irregular (radio variable, no una esfera perfecta), cada una conectada
  // a sus 2-3 vecinas mas cercanas. Nada de esto se recalcula despues: se
  // fija una vez por instancia, asi cada agente conserva SU forma propia.
  function generarRed() {
    const N = 9 + Math.floor(Math.random() * 5);
    const neuronas = [];
    for (let i = 0; i < N; i++) {
      const v = new THREE.Vector3(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
      if (v.lengthSq() < 0.0001) v.set(1, 0, 0);
      v.normalize().multiplyScalar(0.4 + Math.random() * 0.55);
      neuronas.push({ base: v, fase: Math.random() * Math.PI * 2, freq: 0.5 + Math.random() * 1.1, amp: 0.05 + Math.random() * 0.08 });
    }
    const sinapsis = [];
    const yaUnidos = new Set();
    for (let i = 0; i < N; i++) {
      const vecinos = neuronas
        .map((n, j) => (j === i ? null : [neuronas[i].base.distanceTo(n.base), j]))
        .filter(Boolean)
        .sort((a, b) => a[0] - b[0]);
      const k = 2 + (Math.random() < 0.35 ? 1 : 0);
      for (let m = 0; m < k && m < vecinos.length; m++) {
        const j = vecinos[m][1];
        const clave = i < j ? i + '_' + j : j + '_' + i;
        if (yaUnidos.has(clave)) continue;
        yaUnidos.add(clave);
        sinapsis.push({ i, j, fase: Math.random() * Math.PI * 2, freq: 0.6 + Math.random() * 2 });
      }
    }
    return { neuronas, sinapsis };
  }

  function construirInstancia(h) {
    if (h.destruido) return;
    try { construirWebGL(h); }
    catch (e) { h.canvas.hidden = true; h.canvas.parentNode?.append(document.createTextNode('●')); console.warn('Node3D: vista sin WebGL', e); }
  }
  function construirWebGL(h) {
    h.scene = new THREE.Scene();
    h.camera = new THREE.PerspectiveCamera(32, 1, 0.1, 10);
    h.camera.position.set(0.5, 0.7, 2.9);
    h.camera.lookAt(0, 0, 0);

    const col = new THREE.Color(colorEfectivo(h.colorBase, h.esOro));
    h.grupo = new THREE.Group();
    h.scene.add(h.grupo);
    // Inclinacion propia de esta instancia (no todas giran sobre el mismo eje).
    h.grupo.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, Math.random() * Math.PI * 0.3);
    h.ejeX = 0.6 + Math.random() * 0.8; h.ejeY = 0.6 + Math.random() * 0.8;

    const red = generarRed();
    h.red = red;

    h.matNucleo = new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.95 });
    h.nucleo = new THREE.Mesh(geoNucleo, h.matNucleo);
    h.grupo.add(h.nucleo);

    h.neuronas = red.neuronas.map((n) => {
      const mat = new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.9 });
      const mesh = new THREE.Mesh(geoNeurona, mat);
      mesh.position.copy(n.base);
      h.grupo.add(mesh);
      return { ...n, mesh, mat };
    });

    h.sinapsis = red.sinapsis.map((s) => {
      const geo = new THREE.BufferGeometry().setFromPoints([red.neuronas[s.i].base, red.neuronas[s.j].base]);
      const mat = new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.3 });
      const linea = new THREE.Line(geo, mat);
      h.grupo.add(linea);
      return { ...s, linea, mat, geo };
    });

    if (h.cerebro) {
      const cascaronGeo = construirFormaCerebro(THREE);
      h.matCascaron = new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false });
      h.cascaron = new THREE.Mesh(cascaronGeo, h.matCascaron);
      h.cascaron.scale.setScalar(1.08);
      h.grupo.add(h.cascaron);

      h.matVenas = new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.5 });
      h.venas = new THREE.LineSegments(new THREE.EdgesGeometry(cascaronGeo), h.matVenas);
      h.venas.scale.setScalar(1.08);
      h.grupo.add(h.venas);
      h.faseVenas = Math.random() * Math.PI * 2;
    }

    h.renderer = new THREE.WebGLRenderer({ canvas: h.canvas, antialias: true, alpha: true });
    h.renderer.outputColorSpace = THREE.SRGBColorSpace;
    h.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    h.renderer.setSize(h.tam, h.tam);
    h.listo = true;
    asegurarBucle();
  }

  function aplicarEstado(h) {
    if (!h.listo) return;
    const col = new THREE.Color(colorEfectivo(h.colorBase, h.esOro));
    h.matNucleo.color.copy(col);
    for (const n of h.neuronas) n.mat.color.copy(col);
    for (const s of h.sinapsis) s.mat.color.copy(col);
    if (h.matCascaron) h.matCascaron.color.copy(col);
    if (h.matVenas) h.matVenas.color.copy(col);
  }

  function renderInstancia(h, t, dt) {
    if (!h.listo) return;
    let giro = 0.09, vibra = 1, chispa = 1, pulso = 0.1;
    switch (h.estado) {
      case 'piensa': case 'escucha': case 'responde': giro = 0.5; vibra = 2.6; chispa = 2.4; pulso = 0.35; break;
      case 'curioso': giro = 0.22; vibra = 1.5; chispa = 1.4; pulso = 0.2; break;
      case 'feliz': giro = 0.3; vibra = 1.8; chispa = 1.8; pulso = 0.28; break;
      case 'alerta': case 'error': giro = 0.09; vibra = 1; chispa = 1; pulso = 0; break;
    }
    if (!reducido) {
      h.grupo.rotation.x += giro * h.ejeX * dt;
      h.grupo.rotation.y += giro * h.ejeY * dt;
    }

    if (h.estado === 'alerta') h.matNucleo.opacity = 0.5 + 0.45 * (Math.sin(t / 150) > 0 ? 1 : 0);
    else if (h.estado === 'error') h.matNucleo.opacity = 0.4 + 0.5 * (Math.sin(t / 90) > 0 ? 1 : 0);
    else h.matNucleo.opacity = 0.75 + pulso * Math.sin(t / 240);
    h.nucleo.scale.setScalar(1 + (h.estado === 'error' ? 0.06 * Math.sin(t / 60) : 0.05 * Math.sin(t / 480)));

    // Cada neurona "respira" (se acerca/aleja del centro) a su propio ritmo:
    // nada sincronizado, por eso se ve organico y no como una orbita fija.
    for (const n of h.neuronas) {
      const latido = 1 + n.amp * vibra * Math.sin(t / 1000 * n.freq * vibra + n.fase);
      n.mesh.position.copy(n.base).multiplyScalar(latido);
      n.mat.opacity = 0.65 + 0.3 * Math.sin(t / 1000 * n.freq * 1.3 + n.fase);
    }
    // Cada sinapsis titila en su propio instante, como una red disparando
    // impulsos al azar, no todas a la vez.
    for (const s of h.sinapsis) {
      const pos = s.geo.attributes.position.array;
      pos[0] = h.neuronas[s.i].mesh.position.x; pos[1] = h.neuronas[s.i].mesh.position.y; pos[2] = h.neuronas[s.i].mesh.position.z;
      pos[3] = h.neuronas[s.j].mesh.position.x; pos[4] = h.neuronas[s.j].mesh.position.y; pos[5] = h.neuronas[s.j].mesh.position.z;
      s.geo.attributes.position.needsUpdate = true;
      const destello = Math.max(0, Math.sin(t / 1000 * s.freq * chispa + s.fase)) ** 3;
      s.mat.opacity = 0.12 + 0.55 * destello;
    }

    if (h.cerebro) {
      // Las "venas" (aristas del cascaron) titilan como descargas electricas
      // recorriendo la superficie, con destellos mas intensos de vez en cuando.
      const descarga = Math.max(0, Math.sin(t / 1000 * 1.3 * chispa + h.faseVenas)) ** 2;
      h.matVenas.opacity = 0.3 + 0.55 * descarga;
      h.matCascaron.opacity = 0.1 + 0.1 * Math.sin(t / 900 + h.faseVenas);
    }

    h.renderer.render(h.scene, h.camera);
  }

  let ultimoT = 0;
  function tick(t) {
    const dt = ultimoT ? Math.min((t - ultimoT) / 1000, 0.05) : 0;
    ultimoT = t;
    for (const h of instancias) renderInstancia(h, t, dt);
    rafId = requestAnimationFrame(tick);
  }
  function asegurarBucle() {
    if (rafId == null && !document.hidden) rafId = requestAnimationFrame(tick);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (rafId != null) cancelAnimationFrame(rafId); rafId = null; ultimoT = 0; }
    else asegurarBucle();
  });

  function crear(contenedorEl, opts = {}) {
    const tam = opts.tam || 40;
    const canvas = document.createElement('canvas');
    canvas.style.width = tam + 'px'; canvas.style.height = tam + 'px'; canvas.style.display = 'block'; canvas.style.margin = '0 auto';
    contenedorEl.replaceChildren(canvas);
    const h = { canvas, tam, listo: false, estado: 'normal', colorBase: opts.color || '#7fd4ff', esOro: !!opts.esOro, cerebro: !!opts.cerebro };
    instancias.add(h);
    if (THREE) construirInstancia(h); else pendientes.push(h);
    return h;
  }

  function actualizar(h, { estado, color, esOro } = {}) {
    if (!h) return;
    if (estado !== undefined) h.estado = estado;
    if (color !== undefined) h.colorBase = color;
    if (esOro !== undefined) h.esOro = !!esOro;
    aplicarEstado(h);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const chk = document.querySelector('#reducir-movimiento');
    if (chk) { reducido = chk.checked; chk.addEventListener('change', () => { reducido = chk.checked; }); }
  });

  function destruir(h) {
    if (!h || h.destruido) return;
    h.destruido = true; instancias.delete(h);
    const i = pendientes.indexOf(h); if (i !== -1) pendientes.splice(i, 1);
    h.scene?.traverse(o => {
      if (o.geometry && o.geometry !== geoNeurona && o.geometry !== geoNucleo) o.geometry.dispose();
      if (o.material) o.material.dispose();
    });
    h.renderer?.dispose(); h.renderer?.forceContextLoss();
  }
  return { crear, actualizar, destruir, listo: listoPromesa };
})();

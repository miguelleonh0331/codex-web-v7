'use strict';
/**
 * Modo demostracion. [SIMULACIÓN] — no controla agentes, no ejecuta nada.
 *
 * No duplica la logica del tablero: cada paso es una FOTO con la misma
 * forma exacta que entrega la API real (agents/tasks/notices/mailbox/
 * esperando), y pasa por BoardDatos.construirTablero(), la MISMA funcion
 * que usa el modo real. Lo unico que esta "simulado" aqui son los VALORES
 * de ejemplo, nunca el motor que decide sala y estado.
 *
 * Nota honesta: el backend real exige responsable al crear una tarea
 * (task_create pide "owner"); no existe "tarea creada sin asignar" en el
 * sistema de verdad. Por eso aqui el paso de "crear tareas" y el de
 * "convocar" al responsable ocurren juntos, igual que ocurririan en
 * produccion, en vez de separarlos como dos fotos distintas.
 */
(function () {
  const AG = {
    master: { id: 'master', name: 'Orquestador', es_arquitecto: 1, area: 'Coordinación', proveedor: 'claude', model: 'opus', effort: 'high', avatar_seed: 'master', avatar_color: '#82edbf' },
    architect: { id: 'architect', name: 'Arquitecto', area: 'Diseño del sistema', proveedor: 'claude', model: 'opus', effort: 'high', avatar_seed: 'architect', avatar_color: '#b8a2f5' },
    backend: { id: 'backend', name: 'Backend', area: 'Servicios y datos', proveedor: 'claude', model: 'sonnet', effort: 'medium', avatar_seed: 'backend', avatar_color: '#82c4ff' },
    frontend: { id: 'frontend', name: 'Frontend', area: 'Interfaz visual', proveedor: 'claude', model: 'sonnet', effort: 'medium', avatar_seed: 'frontend', avatar_color: '#f3c585' },
    qa: { id: 'qa', name: 'QA', area: 'Pruebas e integración', proveedor: 'claude', model: 'haiku', effort: 'low', avatar_seed: 'qa', avatar_color: '#ed9dc6' }
  };
  const roster = Object.values(AG);

  // Cada paso declara solo lo que CAMBIA respecto al anterior; se parte
  // siempre de "sin tareas, sin avisos, sin correo, sin espera" y se aplica
  // la lista de cambios acumulados hasta ese paso.
  const pasos = [
    { titulo: 'Objetivo recibido', texto: 'Jefe Maestro analiza el encargo: una app de reservas. Todavía no existen tareas.', cambios: {} },
    { titulo: 'Tareas creadas y responsables convocados', texto: 'El backend no permite una tarea sin responsable: crear y convocar ocurren en el mismo paso, como en producción.',
      cambios: { tasks: [
        { id: 'T01', owner_id: 'architect', parent_id: 'T00', title: 'Definir estructura y contrato de datos', status: 'running', dependencies: [] },
        { id: 'T00', owner_id: 'master', parent_id: null, title: 'App de reservas', status: 'running', dependencies: [] }
      ] } },
    { titulo: 'Jefe Maestro piensa el siguiente paso', texto: 'Antes de coordinar, Jefe Maestro analiza por su cuenta (estado "piensa"): aquí es donde se ve su animación propia.',
      cambios: {} },
    { titulo: 'Reunión: Arquitecto y Backend acuerdan el contrato', texto: 'Un mensaje sin recoger en el buzón es, literalmente, una conversación en curso.',
      cambios: { tasks: [
        { id: 'T00', owner_id: 'master', parent_id: null, title: 'App de reservas', status: 'review', dependencies: [] },
        { id: 'T02', owner_id: 'backend', parent_id: 'T00', title: 'Construir servicios de reservas', status: 'pending', dependencies: [] }
      ], mailbox: [{ id: 1, from_agent: 'architect', to_agent: 'backend', from_name: 'Arquitecto', to_name: 'Backend', body: 'Contrato v1: reserva{fecha, mesa, cliente}', status: 'queued' }] } },
    { titulo: 'Backend y Frontend construyen; QA espera', texto: 'QA ya fue convocado (tiene tarea), pero no puede empezar: depende de dos entregas.',
      cambios: { tasks: [
        { id: 'T01', owner_id: 'architect', parent_id: 'T00', title: 'Definir estructura y contrato de datos', status: 'done', dependencies: [] },
        { id: 'T02', owner_id: 'backend', parent_id: 'T00', title: 'Construir servicios de reservas', status: 'running', dependencies: [] },
        { id: 'T03', owner_id: 'frontend', parent_id: 'T00', title: 'Construir interfaz de reservas', status: 'running', dependencies: [] },
        { id: 'T04', owner_id: 'qa', parent_id: 'T00', title: 'Verificar flujo completo', status: 'blocked', dependencies: ['T02', 'T03'] }
      ], mailbox: [] } },
    { titulo: 'Backend necesita tu respuesta', texto: 'Pregunta cerrada: el usuario responde con un clic, no escribiendo.',
      cambios: { tasks: [{ id: 'T02', owner_id: 'backend', parent_id: 'T00', title: 'Construir servicios de reservas', status: 'attention', dependencies: [] }],
        notices: [{ id: 'n1', task_id: 'T02', kind: 'attention', title: 'Necesita tu prueba', body: '¿Acceso por correo y contraseña, o por enlace mágico?', opciones: ['Correo y contraseña', 'Enlace mágico'] }] } },
    { titulo: 'Respuesta recibida, Backend continúa', texto: 'El aviso se resuelve y el especialista retoma el trabajo.',
      cambios: { tasks: [{ id: 'T02', owner_id: 'backend', parent_id: 'T00', title: 'Construir servicios de reservas', status: 'running', dependencies: [] }], notices: [] } },
    { titulo: 'Error en Backend', texto: 'Falta un campo en el contrato. El bloqueo se puede consultar: dice exactamente qué falló.',
      cambios: { tasks: [{ id: 'T02', owner_id: 'backend', parent_id: 'T00', title: 'Construir servicios de reservas', status: 'error', dependencies: [] }],
        notices: [{ id: 'n2', task_id: 'T02', kind: 'error', title: 'Intento fallido', body: 'SCHEMA_MISSING_FIELD: el contrato no incluye "fecha".', opciones: [] }] } },
    { titulo: 'Reintento tras corregir el contrato', texto: 'Backend aplica la corrección y reintenta.',
      cambios: { tasks: [{ id: 'T02', owner_id: 'backend', parent_id: 'T00', title: 'Construir servicios de reservas', status: 'running', dependencies: [] }], notices: [] } },
    { titulo: 'Frontend se queda sin cuota', texto: 'Dato real del sistema: turnosEnEspera(), con el próximo intento y cuántos van.',
      cambios: { esperando: [{ agente: 'frontend', proximo: 'dentro de 2 h (simulado)', reintentos: 1 }] } },
    { titulo: 'Cuota recuperada, Frontend continúa', texto: 'La espera se levanta y el especialista retoma.', cambios: { esperando: [] } },
    { titulo: 'Entregas listas; QA revisa', texto: 'Backend y Frontend entregan. QA valida las dos entregas.',
      cambios: { tasks: [
        { id: 'T02', owner_id: 'backend', parent_id: 'T00', title: 'Construir servicios de reservas', status: 'done', dependencies: [] },
        { id: 'T03', owner_id: 'frontend', parent_id: 'T00', title: 'Construir interfaz de reservas', status: 'done', dependencies: [] },
        { id: 'T04', owner_id: 'qa', parent_id: 'T00', title: 'Verificar flujo completo', status: 'review', dependencies: ['T02', 'T03'] }
      ] } },
    { titulo: 'Todo en base: encargo cerrado', texto: 'Tarea raíz validada, sin avisos pendientes, todos de vuelta en base.',
      cambios: { tasks: [
        { id: 'T04', owner_id: 'qa', parent_id: 'T00', title: 'Verificar flujo completo', status: 'done', dependencies: ['T02', 'T03'] },
        { id: 'T00', owner_id: 'master', parent_id: null, title: 'App de reservas', status: 'done', dependencies: [] }
      ] } }
  ];

  // Cada paso hereda el snapshot del anterior y aplica solo lo declarado:
  // asi una tarea que no se menciona mas sigue existiendo con su ultimo
  // estado, que es como se comporta el sistema real (todo vive en la base,
  // nada desaparece solo porque el siguiente evento no lo repita).
  const fotos = [];
  let tasksPorId = new Map(), notices = [], mailbox = [], esperando = [];
  for (const paso of pasos) {
    if (paso.cambios.tasks) for (const t of paso.cambios.tasks) tasksPorId.set(t.id, t);
    if (paso.cambios.notices !== undefined) notices = paso.cambios.notices;
    if (paso.cambios.mailbox !== undefined) mailbox = paso.cambios.mailbox;
    if (paso.cambios.esperando !== undefined) esperando = paso.cambios.esperando;
    fotos.push({
      titulo: paso.titulo, texto: paso.texto,
      datos: { agents: roster, tasks: [...tasksPorId.values()], notices: [...notices], mailbox: [...mailbox], claims: [], esperando: [...esperando], umbralCompactar: 85 }
    });
  }

  window.OrquestadorDemo = { fotos, roster };
})();

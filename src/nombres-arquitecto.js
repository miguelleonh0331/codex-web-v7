'use strict';
// Nombre del arquitecto de cada piso: "Arqui <nombre> de <Proyecto>".
//
// Nombres propios latinoamericanos, para que el arquitecto se distinga a
// simple vista del resto del equipo (que lleva nombres comunes de area:
// "Backend", "Telefonia"...). Es el jefe del piso y es inamovible: conviene
// que se note quien es con solo mirar la lista.

const NOMBRES = [
  'Juan', 'Mateo', 'Santiago', 'Valentina', 'Camila', 'Sofia', 'Lucia',
  'Mariana', 'Andres', 'Rodrigo', 'Esteban', 'Fernanda', 'Gabriela',
  'Ignacio', 'Joaquin', 'Martina', 'Renata', 'Tomas', 'Ximena', 'Alejandro',
  'Carolina', 'Diego', 'Emiliano', 'Florencia', 'Gonzalo', 'Isabela',
  'Leonardo', 'Natalia', 'Octavio', 'Paula', 'Ricardo', 'Salvador',
  'Teresa', 'Vicente', 'Daniela', 'Francisca', 'Hernan', 'Ines',
  'Lorenzo', 'Milagros'
];

/**
 * Nombre determinista a partir de un id: el mismo proyecto siempre genera
 * el mismo arquitecto si se vuelve a calcular, y dos proyectos creados a
 * la vez no chocan por usar Math.random (ademas prohibido en este runtime).
 */
function nombreDeterminista(semilla) {
  let h = 0;
  for (const c of String(semilla)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return NOMBRES[h % NOMBRES.length];
}

function nombreArquitecto(nombreProyecto, semilla) {
  const n = nombreDeterminista(semilla || nombreProyecto || 'arquitecto');
  return `Arqui ${n} de ${nombreProyecto}`;
}

module.exports = { nombreArquitecto, NOMBRES };

const TURNOS = ["14x14", "14x14 A", "14x14 B", "5x2", "7x7", "Mensual"];

export function opcionesTurnoPersonal(turnoActual) {
  return turnoActual && !TURNOS.includes(turnoActual) ? [...TURNOS, turnoActual] : TURNOS;
}

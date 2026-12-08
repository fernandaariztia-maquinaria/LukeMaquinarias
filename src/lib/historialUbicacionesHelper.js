export function calcularDias(fInicio, fFin) {
  if (!fInicio) return 0;
  const d1 = new Date(`${fInicio}T00:00:00`);
  const d2 = fFin ? new Date(`${fFin}T00:00:00`) : new Date();
  if (isNaN(d1.getTime()) || isNaN(d2.getTime())) return 0;
  const diff = Math.round((d2 - d1) / (1000 * 60 * 60 * 24));
  return Math.max(0, diff);
}

export async function registrarCambioUbicacion(supabase, {
  equipo_id, proyecto_id, fecha_inicio, fecha_fin_estimada, fecha_salida_anterior, motivo_traslado, registrado_por,
}) {
  const { error } = await supabase.rpc("registrar_traslado_equipo", {
    p_equipo: equipo_id,
    p_obra: proyecto_id || null,
    p_inicio: fecha_inicio || null,
    p_fin_estimado: fecha_fin_estimada || null,
    p_salida_anterior: fecha_salida_anterior || null,
    p_motivo: motivo_traslado || null,
    p_registrado_por: registrado_por || null,
  });
  if (error) throw new Error(error.message);
}

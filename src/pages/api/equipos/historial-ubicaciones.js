import { createAdminClient } from "../../../lib/supabase-server";
import { projectAccess, limitProjects } from "../../../lib/web-access-server";
import {
  calcularDias,
  registrarCambioUbicacion,
} from "../../../lib/historialUbicacionesHelper";

export default async function handler(req, res) {
  const supabase = createAdminClient();
  const access = await projectAccess(req, res, supabase, {globalOnly: req.method !== "GET"});
  if (!access) return;

  // ── GET: Obtener historial por equipo o completo ────────────────────────────
  if (req.method === "GET") {
    const { equipo_id } = req.query;
    try {
      let query = supabase.from("historial_ubicaciones_equipos").select("*").order("fecha_inicio", { ascending: false });
      if (equipo_id) query = query.eq("equipo_id", equipo_id);
      const { data, error } = await limitProjects(query, "proyecto_id", access.projectIds);
      if (error) throw error;
      const enriched = (data || []).map(r => ({ ...r, dias_reales: calcularDias(r.fecha_inicio, r.fecha_fin_real) }));

      return res.status(200).json({
        success: true,
        data: enriched,
      });
    } catch (err) {
      console.error("[API historial-ubicaciones GET] Error:", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  // ── POST: Registrar nueva asignación o cambio de obra ───────────────────────
  if (req.method === "POST") {
    const {
      equipo_id,
      proyecto_id,
      fecha_inicio,
      fecha_fin_estimada,
      fecha_salida_anterior,
      motivo_traslado,
      registrado_por,
    } = req.body;

    if (!equipo_id) {
      return res.status(400).json({ success: false, error: "Falta el id del equipo (equipo_id)" });
    }

    try {
      await registrarCambioUbicacion(supabase, {
        equipo_id,
        proyecto_id,
        fecha_inicio,
        fecha_fin_estimada,
        fecha_salida_anterior,
        motivo_traslado,
        registrado_por,
      });

      return res.status(200).json({
        success: true,
        message: proyecto_id
          ? "Asignación registrada exitosamente en el historial"
          : "Equipo desasignado exitosamente, fecha de salida registrada",
      });
    } catch (err) {
      console.error("[API historial-ubicaciones POST] Error:", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  // ── PUT: Modificar un registro puntual del historial ────────────────────────
  if (req.method === "PUT") {
    const { id, fecha_inicio, fecha_fin_estimada, fecha_fin_real, motivo_traslado, estado } = req.body;
    if (!id) return res.status(400).json({ success: false, error: "Falta id del registro" });

    try {
      const updates = { updated_at: new Date().toISOString() };
      if (fecha_inicio !== undefined) updates.fecha_inicio = fecha_inicio;
      if (fecha_fin_estimada !== undefined) updates.fecha_fin_estimada = fecha_fin_estimada;
      if (fecha_fin_real !== undefined) updates.fecha_fin_real = fecha_fin_real;
      if (motivo_traslado !== undefined) updates.motivo_traslado = motivo_traslado;
      if (estado !== undefined) updates.estado = estado;
      const { error } = await supabase.from("historial_ubicaciones_equipos").update(updates).eq("id", id);
      if (error) throw error;
      return res.status(200).json({ success: true, message: "Registro actualizado exitosamente" });
    } catch (err) {
      console.error("[API historial-ubicaciones PUT] Error:", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  // ── DELETE: Eliminar un registro puntual del historial ─────────────────────
  if (req.method === "DELETE") {
    const { id } = req.body || req.query;
    if (!id) return res.status(400).json({ success: false, error: "Falta id" });

    try {
      const { error } = await supabase.from("historial_ubicaciones_equipos").delete().eq("id", id);
      if (error) throw error;

      return res.status(200).json({ success: true, message: "Registro eliminado exitosamente" });
    } catch (err) {
      console.error("[API historial-ubicaciones DELETE] Error:", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  return res.status(405).json({ error: "Método no permitido" });
}

import { createAdminClient } from "../../lib/supabase-server";
import { availabilityAccess, projectAccess, limitProjects, projectWithin, requireProjectRecord } from "../../lib/web-access-server";
import { registrarCambioUbicacion } from "../../lib/historialUbicacionesHelper";

export default async function handler(req, res) {
  const supabase = createAdminClient();
  const publicAvailability = req.method === "GET" && req.query.vista === "disponibilidad";
  if (publicAvailability) {
    const access = await availabilityAccess(req, res, supabase);
    if (!access) return;
    const query = supabase.from("equipos")
      .select("id, codigo_interno, descripcion_equipo, patente, estado_actual, proyecto_actual_id")
      .order("codigo_interno").limit(500);
    const { data, error } = await limitProjects(query, "proyecto_actual_id", access.projectIds);
    if (error) return res.status(500).json({ success: false, error: "No se pudo cargar la disponibilidad" });
    return res.status(200).json({ success: true, data });
  }
  const access = await projectAccess(req, res, supabase, { requested: req.method === "GET" ? req.query.proyecto_id : undefined });
  if (!access) return;

  if (req.method === "GET") {
    const { search, page, limit } = req.query;

    let query = supabase
      .from("equipos")
      .select("*, proyectos(nombre_proyecto, codigo_cc), proyecto_ultima_ubicacion", { count: "exact" });

    query = limitProjects(query, "proyecto_actual_id", access.projectIds);

    // Filtrar por búsqueda si se provee
    if (search && search.trim() !== "") {
      const searchTerms = `%${search.trim()}%`;
      query = query.or(`codigo_interno.ilike.${searchTerms},descripcion_equipo.ilike.${searchTerms},marca.ilike.${searchTerms},modelo.ilike.${searchTerms},patente.ilike.${searchTerms},categoria.ilike.${searchTerms},tipo.ilike.${searchTerms}`);
    }

    // Obtener reportes activos de hoy para asociar el operador en la respuesta
    const hoy = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Santiago" }); // YYYY-MM-DD
    const ahoraStr = new Date().toLocaleTimeString("sv-SE", { timeZone: "America/Santiago" }); // HH:MM:SS

    const [{ data: reportesHoy }, { data: bloquesHoy }] = await Promise.all([
      limitProjects(supabase
        .from("reportes_diarios")
        .select(`
          *,
          operador:personal!reportes_diarios_operador_id_fkey(id, nombre_completo, foto_url, whatsapp),
          supervisor:personal!reportes_diarios_supervisor_id_fkey(id, nombre_completo, foto_url, whatsapp),
          rigger:personal!reportes_diarios_rigger_id_fkey(id, nombre_completo, foto_url, whatsapp)
        `)
        .eq("fecha", hoy), "proyecto_registro", access.projectIds),
      supabase
        .from("planificacion_bloques_pod")
        .select(`
          id, equipo_id, fecha, hora_inicio, hora_fin, actividad_especifica,
          especialidades ( id, nombre_oficial ),
          supervisor:personal!planificacion_bloques_pod_supervisor_id_fkey ( id, nombre_completo, foto_url, whatsapp ),
          operador_confirmador:personal!planificacion_bloques_pod_operador_confirmador_id_fkey ( id, nombre_completo, foto_url, whatsapp )
        `)
        .eq("fecha", hoy)
        .order("hora_inicio")
    ]);

    const reportesMap = new Map();
    if (reportesHoy && reportesHoy.length > 0) {
      for (const r of reportesHoy) {
        if (r.horometro_final === null && r.km_final === null) {
          reportesMap.set(r.equipo_id, r);
        }
      }
    }

    const podPorEquipo = new Map();
    if (bloquesHoy && bloquesHoy.length > 0) {
      for (const bloque of bloquesHoy) {
        if (!podPorEquipo.has(bloque.equipo_id)) {
          podPorEquipo.set(bloque.equipo_id, []);
        }
        podPorEquipo.get(bloque.equipo_id).push(bloque);
      }
    }

    const cmpHora = (t) => (t && t.length === 5 ? `${t}:00` : (t || "00:00:00"));

    const resolverPodActual = (bloques) => {
      if (!bloques || bloques.length === 0) return null;
      
      // 1. En curso ahora
      const enCurso = bloques.find(b => {
        const hIni = cmpHora(b.hora_inicio);
        const hFin = cmpHora(b.hora_fin);
        return ahoraStr >= hIni && ahoraStr <= hFin;
      });
      if (enCurso) {
        return { ...enCurso, estado_bloque: "EN_CURSO" };
      }

      // 2. Próximo en el día
      const proximo = bloques.find(b => cmpHora(b.hora_inicio) > ahoraStr);
      if (proximo) {
        return { ...proximo, estado_bloque: "PROXIMO" };
      }

      // 3. Finalizado (último del día)
      const ultimo = bloques[bloques.length - 1];
      return { ...ultimo, estado_bloque: "FINALIZADO" };
    };

    const mergeEquiposExtra = (list) => {
      if (!list) return [];
      return list.map(({ proyecto_ultima_ubicacion, ...eq }) => {
        const bloques = podPorEquipo.get(eq.id) || [];
        const ubicacionVisible = projectWithin(access.projectIds, proyecto_ultima_ubicacion);
        return {
          ...eq,
          ...(!ubicacionVisible && { latitud_actual: null, longitud_actual: null, ultima_ubicacion_fecha: null }),
          reporte_hoy: reportesMap.get(eq.id) || null,
          pod_actual: resolverPodActual(bloques),
          pod_bloques: bloques,
        };
      });
    };

    if (page || limit) {
      const pageNum = parseInt(page) || 1;
      const limitNum = parseInt(limit) || 15;
      const from = (pageNum - 1) * limitNum;
      const to = pageNum * limitNum - 1;

      const { data, error, count } = await query
        .order("codigo_interno")
        .range(from, to);

      if (error) return res.status(500).json({ success: false, error: error.message });
      const dataEnriquecida = mergeEquiposExtra(data);
      return res.status(200).json({ success: true, data: dataEnriquecida, count, page: pageNum, limit: limitNum });
    } else {
      // Retornar lista completa (compatibilidad)
      const { data, error, count } = await query
        .order("codigo_interno");

      if (error) return res.status(500).json({ success: false, error: error.message });
      const dataEnriquecida = mergeEquiposExtra(data);
      return res.status(200).json({ success: true, data: dataEnriquecida, count });
    }
  }

  if (req.method === "POST") {
    // Crear nuevo equipo
    const { 
      codigo_interno, 
      descripcion_equipo, 
      proveedor, 
      proyecto_actual_id, 
      pauta_preventiva_activa, 
      seguimiento_completo,
      clasificacion_comercial,
      arriendo_cliente,
      arriendo_fecha_inicio,
      arriendo_fecha_fin,
      capacidad_estanque_litros
    } = req.body;

    if (!codigo_interno || !descripcion_equipo) {
      return res.status(400).json({ success: false, message: "Faltan campos requeridos" });
    }

    const cleanProyectoId = proyecto_actual_id || null;
    if (!projectWithin(access.projectIds, cleanProyectoId)) return res.status(403).json({ success: false, error: "Obra no autorizada" });

    const { data, error } = await supabase
      .from("equipos")
      .insert({
        codigo_interno,
        descripcion_equipo,
        proveedor: proveedor || "EIMISA",
        proyecto_actual_id: cleanProyectoId,
        pauta_preventiva_activa,
        seguimiento_completo: seguimiento_completo !== undefined ? seguimiento_completo : true,
        clasificacion_comercial: clasificacion_comercial || "OPERATIVO - EN USO",
        arriendo_cliente: arriendo_cliente || null,
        arriendo_fecha_inicio: arriendo_fecha_inicio || null,
        arriendo_fecha_fin: arriendo_fecha_fin || null,
        capacidad_estanque_litros: capacidad_estanque_litros ? parseInt(capacidad_estanque_litros) : null
      })
      .select()
      .single();

    if (error) return res.status(500).json({ success: false, error: error.message });

    if (data && cleanProyectoId) {
      try {
        await registrarCambioUbicacion(supabase, {
          equipo_id: data.id,
          proyecto_id: cleanProyectoId,
          fecha_inicio: req.body.fecha_inicio_asignacion,
          fecha_fin_estimada: req.body.fecha_fin_estimada,
          motivo_traslado: "Asignación inicial al registrar equipo",
        });
      } catch (error) {
        return res.status(500).json({ success: false, error: "Equipo creado. Falta registrar su asignación inicial.", equipo_id: data.id });
      }
    }

    return res.status(201).json({ success: true, data });
  }

  if (req.method === "PATCH") {
    // Actualizar equipo (pauta, estado, proyecto, capacidad estanque)
    const { id, historial_traslado, proyecto_actual_id, ...updates } = req.body;
    if (!id) return res.status(400).json({ success: false, message: "Falta id" });

    const destino = historial_traslado ? (historial_traslado.proyecto_id || null) : (proyecto_actual_id || null);
    if ((historial_traslado || proyecto_actual_id !== undefined) && !projectWithin(access.projectIds, destino)) {
      return res.status(403).json({ success: false, error: "Obra no autorizada" });
    }
    if (!(await requireProjectRecord(supabase, res, { table: "equipos", id, projectIds: access.projectIds }))) return;
    const { data: actual, error: readError } = await supabase.from("equipos").select("*").eq("id", id).single();
    if (readError || !actual) return res.status(404).json({ success: false, error: "Equipo no encontrado" });

    if (updates.hasOwnProperty("capacidad_estanque_litros")) {
      updates.capacidad_estanque_litros = updates.capacidad_estanque_litros ? parseInt(updates.capacidad_estanque_litros) : null;
    }

    let data = actual;
    if (Object.keys(updates).length) {
      const query = supabase.from("equipos").update(updates).eq("id", id);
      const { data: updated, error } = await limitProjects(query, "proyecto_actual_id", access.projectIds).select().single();
      if (error) return res.status(500).json({ success: false, error: error.message });
      data = updated;
    }

    if (historial_traslado || (proyecto_actual_id !== undefined && destino !== actual.proyecto_actual_id)) {
      try {
        await registrarCambioUbicacion(supabase, { ...historial_traslado, equipo_id: id, proyecto_id: destino });
        data = { ...data, proyecto_actual_id: destino };
      } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
    }

    return res.status(200).json({ success: true, data });
  }

  if (req.method === "DELETE") {
    const { id } = req.query;
    if (!id) return res.status(400).json({ success: false, message: "Falta id del equipo" });
    if (!(await requireProjectRecord(supabase, res, { table: "equipos", id, projectIds: access.projectIds }))) return;

    const { error } = await supabase
      .from("equipos")
      .delete()
      .eq("id", id);

    if (error) return res.status(500).json({ success: false, error: error.message });
    return res.status(200).json({ success: true, message: "Equipo eliminado exitosamente" });
  }

  res.setHeader("Allow", ["GET", "POST", "PATCH", "DELETE"]);
  return res.status(405).json({ success: false, message: "Método no permitido" });
}

import { createAdminClient } from "../../../../lib/supabase-server";
import { projectAccess, limitProjects, limitHistoricalEquipment, projectWithin } from "../../../../lib/web-access-server";
import { formatearPatente, clasificarTipoEquipo } from "../../../../lib/telemetriaUtils";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Método no permitido" });
  }

  const supabase = createAdminClient();
  const access = await projectAccess(req, res, supabase, { requested: req.query.proyecto_id });
  if (!access) return;
  const { patente, fecha, desde, hasta, action } = req.query;

  // Si se solicita la lista de equipos disponibles para el selector
  if (action === "lista_equipos") {
    try {
      const [{ data: eqList, error: errList }, { data: proyList }] = await Promise.all([
        limitHistoricalEquipment(supabase
          .from("equipos")
          .select("id, patente, codigo_interno, descripcion_equipo, tipo, categoria, marca, modelo, proyecto_actual_id, proyectos_historial, proyectos(id, nombre_proyecto, codigo_cc)")
          .not("patente", "is", null)
          .order("codigo_interno", { ascending: true }), access.projectIds),
        limitProjects(supabase
          .schema("maquinaria")
          .from("proyectos")
          .select("id, nombre_proyecto, codigo_cc, activa")
          .order("nombre_proyecto", { ascending: true }), "id", access.projectIds),
      ]);

      if (errList) throw errList;

      const proyectosPorId = new Map((proyList || []).map(p => [p.id, p]));
      return res.status(200).json({
        success: true,
        equipos: (eqList || []).map(({proyectos: _current, proyectos_historial, ...e}) => {
          const periodos = (proyectos_historial || []).filter(id => projectWithin(access.projectIds, id));
          const projectId = periodos.includes(e.proyecto_actual_id) ? e.proyecto_actual_id : (periodos[0] || null);
          const proyecto = proyectosPorId.get(projectId);
          return {
          ...e,
          proyecto_actual_id: projectId,
          proyectos_historial: periodos,
          patente_raw: e.patente,
          patente: formatearPatente(e.patente),
          tipo_clasificado: clasificarTipoEquipo(e),
          proyecto_id: projectId,
          proyecto_nombre: proyecto?.nombre_proyecto || "Sin Asignar",
          proyecto_cc: proyecto?.codigo_cc || "",
          };
        }),
        proyectos: proyList || [],
      });
    } catch (err) {
      console.error("[API telemetria/recorrido lista_equipos] Error:", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  if (!patente) {
    return res.status(400).json({ error: "Parámetro 'patente' es requerido" });
  }

  const patNorm = String(patente).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  const fDesde = desde || fecha || new Date().toISOString().slice(0, 10);
  const fHasta = hasta || fecha || fDesde;

  try {
    // 1. Obtener datos del equipo
    const catalog = supabase
      .schema("maquinaria")
      .from("equipos")
      .select("*, proyectos(nombre_proyecto, codigo_cc)")
      .or(`patente.ilike.${patNorm},patente.ilike.${formatearPatente(patNorm)},codigo_interno.ilike.%${patNorm}%,skynav_identificador.ilike.${patNorm}`)
      .limit(25);
    const { data: equipoRows } = await limitHistoricalEquipment(catalog, access.projectIds);
    const exactMatch = equipoRows?.find(row => [row.patente, row.codigo_interno, row.skynav_identificador].some(
      value => value && String(value).replace(/[^a-zA-Z0-9]/g, "").toUpperCase() === patNorm
    ));
    if (access.projectIds && !exactMatch) {
      return res.status(404).json({ success: false, error: "Equipo no encontrado" });
    }
    const equipo = exactMatch || equipoRows?.[0] || null;

    // Los puntos usan el día local de Chile, incluso durante el horario de invierno.
    const forVehicle = query => access.projectIds
      ? limitProjects(query.eq("equipo_id", exactMatch.id), "proyecto_registro", access.projectIds)
      : query.eq("patente", patNorm);
    const csvPositions = () => forVehicle(supabase.from("telemetria_posiciones")
      .select("fecha_hora, fecha_local_chile, latitud, longitud, velocidad, rumbo, estado, ignicion, odometro, lugar, proyecto_registro"));
    const trips = forVehicle(supabase.from("telemetria_viajes").select("*, proyecto_registro"))
      .gte("fecha", fDesde).lte("fecha", fHasta).order("fecha").order("hora_inicio");
    const [positions, journeys, firstCsv, lastCsv] = await Promise.all([
      csvPositions().gte("fecha_local_chile", fDesde).lte("fecha_local_chile", fHasta).order("fecha_hora").limit(8000),
      trips,
      csvPositions().order("fecha_hora").limit(1),
      csvPositions().order("fecha_hora", { ascending: false }).limit(1),
    ]);
    for (const result of [positions, journeys, firstCsv, lastCsv]) if (result.error) throw result.error;
    const puntosRaw = positions.data || [];
    const viajesRaw = journeys.data || [];
    const tieneGpsCsv = Boolean(firstCsv.data?.length);
    const fechaMinCsv = firstCsv.data?.[0]?.fecha_local_chile || null;
    const fechaMaxCsv = lastCsv.data?.[0]?.fecha_local_chile || null;
    const proyectosRecorrido = [...new Set([...puntosRaw, ...viajesRaw].map(row => row.proyecto_registro).filter(Boolean))];
    let nombreObra = null;
    if (proyectosRecorrido.length === 1) {
      const { data: obra } = await supabase.from("proyectos").select("nombre_proyecto").eq("id", proyectosRecorrido[0]).maybeSingle();
      nombreObra = obra?.nombre_proyecto || null;
    }

    let puntos = [];
    let fuentePuntos = "CSV_POSICIONES";

    if (puntosRaw && puntosRaw.length > 0) {
      puntos = puntosRaw.map((p) => ({
        lat: Number(p.latitud),
        lng: Number(p.longitud),
        hora: p.fecha_hora,
        velocidad: Number(p.velocidad) || 0,
        rumbo: Number(p.rumbo) || 0,
        estado: p.estado || "Viaje",
        odometro: Number(p.odometro) || null,
        lugar: p.lugar || "",
      }));
    } else {
      fuentePuntos = "RESUMEN_VIAJES";
      // Si no hay CSV de alta resolución para esta fecha, generar puntos inicial y final
      (viajesRaw || []).forEach((v) => {
        if (v.latitud_inicio && v.longitud_inicio) {
          puntos.push({
            lat: Number(v.latitud_inicio),
            lng: Number(v.longitud_inicio),
            hora: `${v.fecha}T${v.hora_inicio || "00:00:00"}-03:00`,
            velocidad: 0,
            estado: "Inicio Viaje",
            lugar: v.lugar_inicio || "Origen",
            viaje_id: v.id,
          });
        }
        if (v.latitud_fin && v.longitud_fin) {
          puntos.push({
            lat: Number(v.latitud_fin),
            lng: Number(v.longitud_fin),
            hora: `${v.fecha}T${v.hora_fin || "23:59:59"}-03:00`,
            velocidad: 0,
            estado: "Fin Viaje",
            lugar: v.lugar_fin || "Destino",
            viaje_id: v.id,
          });
        }
      });
    }

    // 3.2 Vincular y relacionar cada viaje con sus posiciones GPS exactas
    const viajesConPuntos = (viajesRaw || []).map((v) => {
      const hIniStr = v.hora_inicio || "00:00:00";
      const hFinStr = v.hora_fin || "23:59:59";
      const tIni = new Date(`${v.fecha}T${hIniStr}-03:00`).getTime();
      const tFin = new Date(`${v.fecha}T${hFinStr}-03:00`).getTime();

      let ptsViaje = [];

      if (puntosRaw && puntosRaw.length > 0) {
        ptsViaje = puntosRaw
          .filter((p) => {
            const pt = new Date(p.fecha_hora).getTime();
            return pt >= tIni && pt <= tFin;
          })
          .map((p) => ({
            lat: Number(p.latitud),
            lng: Number(p.longitud),
            hora: p.fecha_hora,
            velocidad: Number(p.velocidad) || 0,
            rumbo: Number(p.rumbo) || 0,
            estado: p.estado || "Viaje",
            odometro: Number(p.odometro) || null,
            lugar: p.lugar || "",
            viaje_id: v.id,
          }));
      }

      // Si no hubo puntos del CSV en este rango horario, trazar al menos inicio y fin
      const tieneCsvDetallado = ptsViaje.length > 2;
      if (ptsViaje.length === 0) {
        if (v.latitud_inicio && v.longitud_inicio) {
          ptsViaje.push({
            lat: Number(v.latitud_inicio),
            lng: Number(v.longitud_inicio),
            hora: `${v.fecha}T${hIniStr}-03:00`,
            velocidad: 0,
            estado: "Inicio Viaje",
            lugar: v.lugar_inicio || "Origen",
            viaje_id: v.id,
          });
        }
        if (v.latitud_fin && v.longitud_fin) {
          ptsViaje.push({
            lat: Number(v.latitud_fin),
            lng: Number(v.longitud_fin),
            hora: `${v.fecha}T${hFinStr}-03:00`,
            velocidad: 0,
            estado: "Fin Viaje",
            lugar: v.lugar_fin || "Destino",
            viaje_id: v.id,
          });
        }
      }

      const velMax = ptsViaje.reduce((m, p) => Math.max(m, p.velocidad), 0);
      const velProm = ptsViaje.length > 0
        ? Math.round(ptsViaje.reduce((s, p) => s + p.velocidad, 0) / ptsViaje.length)
        : 0;

      return {
        ...v,
        puntos_gps: ptsViaje,
        total_puntos_gps: ptsViaje.length,
        tiene_gps_detallado: tieneCsvDetallado,
        velocidad_maxima_gps: velMax,
        velocidad_promedio_gps: velProm,
      };
    });

    // 4. Construir bloques para la Línea de Tiempo Superior (24 Horas)
    // Clasificados en: En Viaje, En Ralentí, Encendido/Trabajando, Estacionado
    const timelineBloques = [];

    if (puntosRaw && puntosRaw.length > 0) {
      // Agrupar puntos consecutivos de alta resolución en tramos por estado
      let tramoActual = null;

      puntosRaw.forEach((p) => {
        const d = new Date(p.fecha_hora);
        const mins = d.getHours() * 60 + d.getMinutes();
        const vel = Number(p.velocidad) || 0;
        const est = String(p.estado || "").toLowerCase();

        let tipo = "viaje";
        let color = "#16a34a"; // verde
        let labelTipo = "En Viaje";

        if (est.includes("ralent") || (vel <= 3 && (p.ignicion || est.includes("encendido")))) {
          tipo = "ralenti";
          color = "#f59e0b"; // ámbar
          labelTipo = "En Ralentí";
        } else if (vel <= 3 && !p.ignicion && (est.includes("apagado") || est.includes("detenido") || est.includes("estacionado"))) {
          tipo = "estacionado";
          color = "#cbd5e1"; // gris
          labelTipo = "Estacionado / Apagado";
        } else if (est.includes("trabaj") || est.includes("faena") || est.includes("encendido")) {
          tipo = "encendido";
          color = "#0284c7"; // azul
          labelTipo = "Encendido / Faena";
        }

        if (!tramoActual) {
          tramoActual = {
            tipo,
            color,
            label: labelTipo,
            inicio_min: mins,
            fin_min: mins + 1,
            hora_inicio: p.fecha_hora.slice(11, 16),
            hora_fin: p.fecha_hora.slice(11, 16),
            lugar_inicio: p.lugar || "",
            lugar_fin: p.lugar || "",
          };
        } else if (tramoActual.tipo === tipo && (mins - tramoActual.fin_min) <= 5) {
          // Continuación del tramo
          tramoActual.fin_min = Math.max(tramoActual.fin_min, mins + 1);
          tramoActual.hora_fin = p.fecha_hora.slice(11, 16);
          if (p.lugar) tramoActual.lugar_fin = p.lugar;
        } else {
          // Finalizar tramo anterior y comenzar nuevo
          tramoActual.duracion_min = Math.max(1, tramoActual.fin_min - tramoActual.inicio_min);
          timelineBloques.push(tramoActual);

          tramoActual = {
            tipo,
            color,
            label: labelTipo,
            inicio_min: mins,
            fin_min: mins + 1,
            hora_inicio: p.fecha_hora.slice(11, 16),
            hora_fin: p.fecha_hora.slice(11, 16),
            lugar_inicio: p.lugar || "",
            lugar_fin: p.lugar || "",
          };
        }
      });

      if (tramoActual) {
        tramoActual.duracion_min = Math.max(1, tramoActual.fin_min - tramoActual.inicio_min);
        timelineBloques.push(tramoActual);
      }
    } else if (viajesRaw && viajesRaw.length > 0) {
      viajesRaw.forEach((v) => {
        const hIni = v.hora_inicio ? v.hora_inicio.slice(0, 5) : "08:00";
        const hFin = v.hora_fin ? v.hora_fin.slice(0, 5) : "09:00";
        const [h1, m1] = hIni.split(":").map(Number);
        const [h2, m2] = hFin.split(":").map(Number);
        const inicioMin = h1 * 60 + (m1 || 0);
        let finMin = h2 * 60 + (m2 || 0);
        if (finMin < inicioMin) finMin = inicioMin + Math.round(Number(v.tiempo_min) || 60);

        const ev = String(v.evento || "").toLowerCase();
        let tipo = "viaje";
        let color = "#16a34a"; // verde
        let labelTipo = "En Viaje";

        if (ev.includes("ralent")) {
          tipo = "ralenti";
          color = "#f59e0b"; // ámbar
          labelTipo = "En Ralentí";
        } else if (ev.includes("trabaj") || ev.includes("encendido") || Number(v.km_recorridos || 0) === 0) {
          tipo = "encendido";
          color = "#0284c7"; // azul
          labelTipo = "Encendido";
        }

        timelineBloques.push({
          tipo,
          color,
          label: `${labelTipo}: ${v.km_recorridos || 0} km`,
          hora_inicio: hIni,
          hora_fin: hFin,
          inicio_min: inicioMin,
          fin_min: finMin,
          duracion_min: Math.round(Number(v.tiempo_min) || (finMin - inicioMin)),
          conductor: v.nombre_conductor || null,
          distancia_km: v.km_recorridos || 0,
          lugar_inicio: v.lugar_inicio || null,
          lugar_fin: v.lugar_fin || null,
        });
      });
    }

    // 5. Métricas acumuladas del equipo en ese período
    let totalKm = 0;
    let totalHoras = 0;
    let totalCombustible = 0;

    (viajesRaw || []).forEach((v) => {
      totalKm += Number(v.km_recorridos) || 0;
      totalHoras += (Number(v.tiempo_min) || 0) / 60;
      totalCombustible += Number(v.litros_combustible) || 0;
    });

    return res.status(200).json({
      success: true,
      patente: patNorm,
      rango: { desde: fDesde, hasta: fHasta },
      fuente: fuentePuntos,
      equipo: equipo
        ? {
            id: equipo.id,
            codigo_interno: equipo.codigo_interno,
            patente: equipo.patente,
            descripcion: equipo.descripcion_equipo,
            marca: equipo.marca,
            modelo: equipo.modelo,
            tipo: equipo.tipo,
            categoria: equipo.categoria,
            proveedor: equipo.proveedor,
            proyecto: nombreObra || (proyectosRecorrido.length > 1 ? "Varias obras" : null),
            ultimo_odometro: projectWithin(access.projectIds, equipo.proyecto_actual_id) ? equipo.ultimo_odometro : null,
            ultimo_horometro: projectWithin(access.projectIds, equipo.proyecto_actual_id) ? equipo.ultimo_horometro : null,
            imagen_url: equipo.imagen_url,
          }
        : null,
      resumen: {
        total_viajes: (viajesRaw || []).length,
        total_puntos_gps: puntos.length,
        total_km: Math.round(totalKm * 10) / 10,
        total_horas: Math.round(totalHoras * 10) / 10,
        total_combustible: Math.round(totalCombustible * 10) / 10,
      },
      timeline_bloques: timelineBloques,
      viajes: viajesConPuntos,
      puntos: puntos,
      cobertura_csv: {
        tiene_datos: tieneGpsCsv,
        fecha_min: fechaMinCsv,
        fecha_max: fechaMaxCsv,
      },
    });
  } catch (err) {
    console.error("[API telemetria/recorrido Error]:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

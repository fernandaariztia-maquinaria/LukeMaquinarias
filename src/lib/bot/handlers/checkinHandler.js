import { enviarMensajeWhatsApp, guardarMensajeChat, cargarHistorialGemini } from "../services/messageService";
import { procesarAudioOperador, procesarAudioVehiculo, procesarTextoVehiculo, procesarMensajeConContexto, transcribirAudioSupervisor } from "../../gemini";
import { leerMedidor, lecturaValida } from "../services/lecturasJornada";

export async function handleCheckinFlow(ctx, res) {
  const { supabase, personal, phoneClean, jid, message, audio, geminiKey } = ctx;
  const sesion = ctx.sesion;

  // Obtener tipo_seguimiento del equipo desde el reporte activo
  const { data: reporteCheckin, error: errorReporte } = await supabase
    .from("reportes_diarios")
    .select("*, equipos(*)")
    .eq("id", sesion.reporte_activo_id)
    .maybeSingle();
  if (errorReporte) throw errorReporte;
  if (!reporteCheckin?.equipos || reporteCheckin.operador_id !== personal.id ||
    !personal.proyecto_actual_id || reporteCheckin.equipos.proyecto_actual_id !== personal.proyecto_actual_id ||
    reporteCheckin.equipos.seguimiento_completo === false) {
    await enviarMensajeWhatsApp(jid, phoneClean, "Para iniciar, el equipo y tu ficha de Operador deben estar vigentes en la misma obra. Contacta al administrador.", false, geminiKey);
    return res.status(200).json({ success: true, action: "CHECKIN_OBRA_NO_AUTORIZADA" });
  }

  const tipoSeguimiento = reporteCheckin?.equipos?.tipo_seguimiento || 'estandar';
  const seguimientoCompleto = reporteCheckin?.equipos?.seguimiento_completo !== false;
  const nombreEquipo = reporteCheckin?.equipos?.descripcion_equipo || "el equipo";
  const codigoEquipo = reporteCheckin?.equipos?.codigo_interno || "";

  // Aceptar audio O texto — si no viene ninguno, recordar
  const tieneEntrada = !!audio || !!message?.trim();
  if (!tieneEntrada || /^REPORTE:/i.test(message?.trim() || "")) {
    const ejemploTexto = tipoSeguimiento === 'vehiculo'
      ? `_"Odómetro 84.320, voy al sector norte"_`
      : `_"Horómetro 2300, equipo operativo"_`;
    await enviarMensajeWhatsApp(jid, phoneClean,
      `⏳ *${personal.nombre_completo}*, tu check-in para *${nombreEquipo}* (${codigoEquipo}) está pendiente.\n\n💬 Envía un *audio* o *texto* para registrarlo.\nEjemplo: ${ejemploTexto}`,
      !!audio,
      geminiKey
    );
    return res.status(200).json({ success: true, action: "ESPERANDO_ENTRADA" });
  }

  const pedirLectura = async (esVehiculo) => {
    const nombre = esVehiculo ? "odómetro" : "horómetro";
    await enviarMensajeWhatsApp(jid, phoneClean,
      `Para iniciar en *${nombreEquipo}*, indica el *${nombre} inicial* por audio o texto. Ejemplo: “${nombre} ${esVehiculo ? "84.320" : "2.300"}”.`, false, geminiKey);
    return res.status(200).json({ success: true, action: "LECTURA_INICIAL_REQUERIDA" });
  };

  const obtenerLectura = async (esVehiculo, interpretacion, guardada) => {
    const lectura = leerMedidor(audio ? interpretacion?.detalles_texto : message, esVehiculo, "inicial|inicio|actual");
    if (lectura !== null || guardada !== null || !audio) return lectura ?? guardada;
    const transcripcion = await transcribirAudioSupervisor(audio.data, audio.mimeType).catch(() => "");
    return leerMedidor(transcripcion, esVehiculo, "inicial|inicio|actual");
  };

  let resultado;

  // ── FLUJO VEHÍCULO (camioneta, furgón, minibús) ──────────────────
  if (tipoSeguimiento === 'vehiculo') {
    console.log("[checkinHandler] 🚗 Procesando check-in VEHÍCULO");

    if (audio) {
      resultado = await procesarAudioVehiculo(
        audio.data, audio.mimeType,
        {
          estado_sesion: "CHECKIN",
          km_inicio: null,
          pauta_del_dia: reporteCheckin?.equipos?.pauta_preventiva_activa,
          codigo_equipo: reporteCheckin?.equipos?.codigo_interno,
          descripcion_equipo: reporteCheckin?.equipos?.descripcion_equipo
        }
      );
    } else {
      resultado = await procesarTextoVehiculo(
        message.trim(),
        {
          estado_sesion: "CHECKIN",
          km_inicio: null,
          pauta_del_dia: reporteCheckin?.equipos?.pauta_preventiva_activa,
          codigo_equipo: reporteCheckin?.equipos?.codigo_interno,
          descripcion_equipo: reporteCheckin?.equipos?.descripcion_equipo
        }
      );
    }

    console.log("[checkinHandler] Gemini vehiculo checkin:", JSON.stringify(resultado));

    const kmInicial = await obtenerLectura(true, resultado, lecturaValida(reporteCheckin.km_inicial));
    if (kmInicial === null) return pedirLectura(true);
    resultado ||= {};
    const destinoRuta = resultado.destino_ruta || reporteCheckin?.destino_ruta || null;
    const confirmacionBot = `✅ *Vehículo registrado.*\n🔢 Odómetro inicial: *${kmInicial.toLocaleString("es-CL")} km*${destinoRuta ? `\n📍 Destino: *${destinoRuta}*` : ""}\n\nEnvía un audio o texto al finalizar para registrar el odómetro final.`;

    const tipoEntrada = audio ? "audio" : "texto";
    const userMsgContenido = audio ? "Audio check-in vehículo." : message.trim();
    const msgUsuario = await guardarMensajeChat(supabase, phoneClean, "user", userMsgContenido, tipoEntrada, sesion.reporte_activo_id);

    if (audio && resultado.detalles_texto && msgUsuario?.id) {
      await supabase
        .from("mensajes_chat")
        .update({ contenido: resultado.detalles_texto })
        .eq("id", msgUsuario.id);
    }

    // Guardar valores acumulados en la base de datos
    const updateCheckinVeh = { km_inicial: kmInicial, destino_ruta: destinoRuta };
    if (resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined) {
      updateCheckinVeh.combustible_inicio_porcentaje = resultado.combustible_nivel_porcentaje;
      updateCheckinVeh.combustible_nivel_porcentaje = resultado.combustible_nivel_porcentaje;
    }
    const { error: errorLectura } = await supabase.from("reportes_diarios")
      .update(updateCheckinVeh)
      .eq("id", sesion.reporte_activo_id);
    if (errorLectura) throw errorLectura;

    const eqUpdateVeh = { ultimo_odometro: kmInicial };
    if (resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined) {
      eqUpdateVeh.combustible_nivel_porcentaje = resultado.combustible_nivel_porcentaje;
    }
    if (reporteCheckin.equipos.pauta_preventiva_activa && resultado.pauta_confirmada === true) {
      eqUpdateVeh.pauta_preventiva_activa = null;
    }
    if (reporteCheckin?.equipos?.capacidad_estanque_litros === null && resultado.capacidad_estanque_litros) {
      eqUpdateVeh.capacidad_estanque_litros = resultado.capacidad_estanque_litros;
    }
    if (Object.keys(eqUpdateVeh).length > 0) {
      await supabase.from("equipos")
        .update(eqUpdateVeh)
        .eq("id", reporteCheckin.equipo_id);
    }

    // Validar pauta de seguridad si existe
    if (reporteCheckin.equipos.pauta_preventiva_activa && resultado.pauta_confirmada !== true) {
      const confirmacionPauta = `⚠️ *Atención*: Para registrar el inicio de su turno, confirme si realizó la pauta de seguridad de hoy:\n\n_"${reporteCheckin.equipos.pauta_preventiva_activa}"_\n\nResponda por texto o audio.`;

      await guardarMensajeChat(supabase, phoneClean, "model", confirmacionPauta, "texto", sesion.reporte_activo_id);
      await enviarMensajeWhatsApp(jid, phoneClean, confirmacionPauta, !!audio, geminiKey);
      return res.status(200).json({ success: true, action: "ESPERANDO_CONFIRMACION_PAUTA" });
    }

    const { error: errorEvento } = await supabase.from("eventos_jornada").insert({
      reporte_id: sesion.reporte_activo_id,
      estado_hito: "Disponible",
      hora_evento: new Date().toISOString(),
      nota_transcripcion: `CHECK-IN VEHÍCULO [${tipoEntrada}]: ${resultado.detalles_texto || "Inicio de uso"} | Odómetro: ${kmInicial} | Destino: ${destinoRuta}`,
    });
    if (errorEvento) throw errorEvento;

    const { error: errorSesion } = await supabase.from("sesiones_whatsapp")
      .update({ estado_espera: "SESION_ABIERTA_INTERMEDIA", updated_at: new Date().toISOString() })
      .eq("id", sesion.id);
    if (errorSesion) throw errorSesion;

    let msgFinalVeh = confirmacionBot;

    await enviarMensajeWhatsApp(jid, phoneClean, msgFinalVeh, !!audio, geminiKey);
    return res.status(200).json({ success: true, action: "CHECKIN_VEHICULO_REGISTRADO" });
  }

  // ── FLUJO ESTÁNDAR y CAMIÓN (horómetro, acepta audio O texto) ───
  const { data: especialidades } = await supabase.from("especialidades").select("*");
  const tipoEntradaLog = audio ? "audio" : "texto";
  const transcripcionEntrada = audio
    ? (tipoSeguimiento === 'camion' ? `Audio check-in: horómetro inicial del camión.` : `Audio check-in: horómetro inicial del operador.`)
    : message.trim();

  const msgUsuario = await guardarMensajeChat(supabase, phoneClean, "user", transcripcionEntrada, tipoEntradaLog, sesion.reporte_activo_id);
  const historial = await cargarHistorialGemini(supabase, phoneClean, 10, sesion.reporte_activo_id);

  const contextoCheckin = {
    estado_sesion: "CHECKIN",
    seguimiento_completo: seguimientoCompleto,
    tipo_seguimiento: tipoSeguimiento,
    pauta_del_dia: reporteCheckin?.equipos?.pauta_preventiva_activa,
    codigo_equipo: reporteCheckin?.equipos?.codigo_interno,
    descripcion_equipo: reporteCheckin?.equipos?.descripcion_equipo
  };

  if (audio) {
    if (historial.length > 0) {
      const historialConAudio = [
        ...historial.slice(0, -1),
        {
          role: "user",
          parts: [
            { text: transcripcionEntrada },
            { inlineData: { mimeType: audio.mimeType || "audio/ogg", data: audio.data } }
          ]
        }
      ];
      resultado = await procesarMensajeConContexto(historialConAudio, especialidades || [], contextoCheckin);
    } else {
      resultado = await procesarAudioOperador(audio.data, audio.mimeType, especialidades || [], contextoCheckin);
    }
  } else {
    const historialConTexto = [
      ...historial.slice(0, -1),
      { role: "user", parts: [{ text: transcripcionEntrada }] }
    ];
    resultado = await procesarMensajeConContexto(
      historialConTexto.length > 0 ? historialConTexto : [{ role: "user", parts: [{ text: transcripcionEntrada }] }],
      especialidades || [],
      contextoCheckin
    );
  }

  console.log(`[checkinHandler] Gemini checkin [${tipoEntradaLog}]:`, JSON.stringify(resultado));
  const horometroGuardado = lecturaValida(reporteCheckin.horometro_inicio);
  const horometroInicio = await obtenerLectura(false, resultado, horometroGuardado > 0 ? horometroGuardado : null);
  if (horometroInicio === null) return pedirLectura(false);
  resultado ||= {};

  // Guardrail por software para especialidad Mecánicos (evitar confusión con falla o mantención)
  if (resultado && seguimientoCompleto) {
    const textoRawMecan = (transcripcionEntrada || resultado.detalles_texto || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const mencionaMecanicaEsp =
      /\b(trabajando|apoyando|operando|con\s+los?|en\s+frente|en\s+area|pasamos\s+a|retomando|continuando|turno)\b.*\bmecanic[oa]s?\b/.test(textoRawMecan) ||
      /^\s*(con\s+)?(la\s+|los\s+)?mecanic[oa]s?\s*$/.test(textoRawMecan);
    const mencionaFallaOMantencionReal =
      /\b(falla|pana|panne|averia|averiado|roto|fuga|desperfecto|pinchado|da[nñ]o|en\s+taller|en\s+mantencion|en\s+mantenimiento|pauta\s+de\s+mantencion|detenido)\b/.test(textoRawMecan);

    if (mencionaMecanicaEsp && !mencionaFallaOMantencionReal) {
      const espMecanicos = (especialidades || []).find((e) =>
        String(e.nombre_oficial || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").startsWith("mecan")
      );
      if (espMecanicos) {
        resultado.especialidad_id = espMecanicos.id;
        resultado.especialidad_detectada = espMecanicos.nombre_oficial;
      }
      resultado.es_falla_critica = false;
      if (["Detenido por Falla", "Equipo Fuera de Servicio (Panne)", "Equipo en Mantención Programada"].includes(resultado.tipo_evento)) {
        resultado.tipo_evento = "Trabajando";
      }
      if (resultado.mensaje_conversacional_bot && /\b(falla|panne|pana|mantenci[oó]n|mantenimiento|taller|detenido)\b/i.test(resultado.mensaje_conversacional_bot)) {
        resultado.mensaje_conversacional_bot = null;
      }
    }
  }

  // Actualizar chat log con la transcripción real si es audio
  if (audio && resultado.detalles_texto && msgUsuario?.id) {
    await supabase
      .from("mensajes_chat")
      .update({ contenido: resultado.detalles_texto })
      .eq("id", msgUsuario.id);
  }

  // Guardar el horómetro inicial acumulado
  const updateCheckinStandard = { horometro_inicio: horometroInicio };
  if (resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined) {
    updateCheckinStandard.combustible_inicio_porcentaje = resultado.combustible_nivel_porcentaje;
    updateCheckinStandard.combustible_nivel_porcentaje = resultado.combustible_nivel_porcentaje;
  }
  const { error: errorLectura } = await supabase.from("reportes_diarios")
    .update(updateCheckinStandard)
    .eq("id", sesion.reporte_activo_id);
  if (errorLectura) throw errorLectura;

  const eqUpdateStandard = { ultimo_horometro: horometroInicio };
  if (resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined) {
    eqUpdateStandard.combustible_nivel_porcentaje = resultado.combustible_nivel_porcentaje;
  }
  if (reporteCheckin.equipos.pauta_preventiva_activa && resultado.pauta_confirmada === true) {
    eqUpdateStandard.pauta_preventiva_activa = null;
  }
  if (reporteCheckin?.equipos?.capacidad_estanque_litros === null && resultado.capacidad_estanque_litros) {
    eqUpdateStandard.capacidad_estanque_litros = resultado.capacidad_estanque_litros;
  }
  if (Object.keys(eqUpdateStandard).length > 0) {
    await supabase.from("equipos")
      .update(eqUpdateStandard)
      .eq("id", reporteCheckin.equipo_id);
  }

  // Validar pauta de seguridad si existe
  if (reporteCheckin.equipos.pauta_preventiva_activa && resultado.pauta_confirmada !== true) {
    const confirmacionBotEst = `⚠️ *Atención*: Para iniciar su turno, confirme si cumplió con la pauta de seguridad de hoy:\n\n_"${reporteCheckin.equipos.pauta_preventiva_activa}"_\n\nResponda por texto o audio.` +
      (horometroInicio === 0 ? " Incluya «horómetro 0» al confirmar." : "");

    await guardarMensajeChat(supabase, phoneClean, "model", confirmacionBotEst, "texto", sesion.reporte_activo_id);
    await enviarMensajeWhatsApp(jid, phoneClean, confirmacionBotEst, !!audio, geminiKey);
    return res.status(200).json({ success: true, action: "ESPERANDO_CONFIRMACION_PAUTA" });
  }

  const msgFinalEst = `✅ *Check-in registrado.*\n⏱ Horómetro inicial: *${horometroInicio.toLocaleString("es-CL")} hrs*\n\n📌 *Recuerda informar cada cambio de estado durante tu jornada:*\n• 🟢 *Trabajando con [Especialidad]* _(ej: "Trabajando con Piping")_\n• 🟡 *En colación*\n• 🔵 *Ralentí / Disponible*\n• 🔴 *Panne / Detenido por falla*\n• 🏁 *Término de jornada* _(se te pedirá horómetro final, carga de combustible y observaciones)_`;

  await guardarMensajeChat(supabase, phoneClean, "model", msgFinalEst, "texto", sesion.reporte_activo_id);

  const mapEstadoHitoCheckin = (est) => {
    if (est === "En Colacion") return "En Colacion";
    if (["Detenido por Falla", "Equipo Fuera de Servicio (Panne)", "Equipo en Mantención Programada"].includes(est)) return "Detenido por Falla";
    if (["Trabajando", "Equipo Operativo"].includes(est)) return "Trabajando";
    return "Disponible";
  };
  const estadoInicialDinamico = (resultado.tipo_evento && resultado.tipo_evento !== "CHECKIN")
    ? mapEstadoHitoCheckin(resultado.tipo_evento) : "Disponible";

  const { error: errorEvento } = await supabase.from("eventos_jornada").insert({
    reporte_id: sesion.reporte_activo_id,
    estado_hito: estadoInicialDinamico,
    especialidad_id: resultado.especialidad_id || null,
    hora_evento: new Date().toISOString(),
    nota_transcripcion: `CHECK-IN [${tipoEntradaLog}]: ${resultado.detalles_texto || transcripcionEntrada}`,
  });
  if (errorEvento) throw errorEvento;

  const { error: errorSesion } = await supabase.from("sesiones_whatsapp")
    .update({ estado_espera: "SESION_ABIERTA_INTERMEDIA", updated_at: new Date().toISOString() })
    .eq("id", sesion.id);
  if (errorSesion) throw errorSesion;

  await enviarMensajeWhatsApp(jid, phoneClean, msgFinalEst, !!audio, geminiKey);
  return res.status(200).json({ success: true, action: "CHECKIN_REGISTRADO" });
}

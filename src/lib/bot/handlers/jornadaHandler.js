import { enviarMensajeWhatsApp, guardarMensajeChat, cargarHistorialGemini, notificarSupervisor } from "../services/messageService";
import { uploadImagenStorage } from "../services/storageService";
import { signedResourcePath } from "../../report-access-link";
import { handleCierreFlow } from "./cierreHandler";
import { 
  analizarIntencionHistorica, 
  analizarImagenEvidencia, 
  procesarAudioOperador, 
  procesarAudioVehiculo, 
  procesarTextoVehiculo, 
  procesarMensajeConContexto
} from "../../gemini";
import { formatEquipoLabel } from "../../equipoLabel";
import { formatFechaHoraChile } from "../../timeUtils";
import { crearConsultaPendiente, parseMetricasFallback } from "../services/podConsultaService";
import { leerCambioEquipo } from "../services/lecturasJornada";
import { transcribirAudioSupervisor } from "../../gemini";

export async function buscarEquipoPorTexto(supabase, codigoRaw) {
  const codigoLimpio = (codigoRaw || "").trim();
  if (!codigoLimpio) return { equipo: null, equiposAmbiguos: null };

  const subpartes = codigoLimpio.split(/\s*[-–—]\s{1,}|\s{1,}[-–—]\s*|\s*[/|]\s*|\s*\(/).map(p => p.replace(/[()]/g, "").trim()).filter(Boolean);
  const partes = subpartes.length > 1 ? subpartes : [codigoLimpio];
  const coincidencias = new Map();
  for (const p of partes) {
    if (!/^[\p{L}\p{N} -]{2,}$/u.test(p)) continue;
    const { data, error } = await supabase.from("equipos")
      .select("*, proyectos(*)")
      .or(`codigo_interno.ilike.${p},patente.ilike.${p}`);
    if (error) throw error;
    for (const equipo of data || []) coincidencias.set(equipo.id, equipo);
  }
  if (coincidencias.size === 1) return { equipo: [...coincidencias.values()][0], equiposAmbiguos: null };
  if (coincidencias.size > 1) return { equipo: null, equiposAmbiguos: [...coincidencias.values()] };

  for (const p of partes) {
    if (!/^[\p{L}\p{N} -]{2,}$/u.test(p)) continue;
    const { data, error } = await supabase.from("equipos")
      .select("*, proyectos(*)")
      .or(`codigo_interno.ilike.%${p}%,patente.ilike.%${p}%`);
    if (error) throw error;
    for (const equipo of data || []) coincidencias.set(equipo.id, equipo);
  }
  if (coincidencias.size === 1) return { equipo: [...coincidencias.values()][0], equiposAmbiguos: null };
  if (coincidencias.size > 1) return { equipo: null, equiposAmbiguos: [...coincidencias.values()] };

  return { equipo: null, equiposAmbiguos: null };
}

export async function handleRiggerFlow(ctx, res) {
  const { supabase, personal, jid, phoneClean, message } = ctx;
  if (jid.endsWith("@g.us")) return res.status(200).json({ success: true, action: "RIGGER_REQUIERE_CHAT_PRIVADO" });
  const reply = async (texto, action) => {
    await enviarMensajeWhatsApp(jid, phoneClean, texto);
    return res.status(200).json({ success: true, action });
  };
  const comando = (message || "").trim().match(/^REPORTE:\s*(.*)$/i);
  if (!comando) {
    return reply("Para vincularte como Rigger, escanea el QR del equipo o escribe *REPORTE:CÓDIGO* cuando el Operador haya iniciado su jornada.", "RIGGER_INSTRUCCIONES");
  }
  const { equipo, equiposAmbiguos } = await buscarEquipoPorTexto(supabase, comando[1]);
  if (equiposAmbiguos) return reply("Encontré varios equipos. Envía el código interno completo.", "RIGGER_EQUIPO_AMBIGUO");
  if (!equipo || !personal.proyecto_actual_id || equipo.proyecto_actual_id !== personal.proyecto_actual_id) {
    return reply("El equipo debe estar asignado a tu obra. Revisa el código con tu administrador.", "RIGGER_OBRA_INVALIDA");
  }

  const { data, error } = await supabase.rpc("vincular_rigger_whatsapp", { p_rigger: personal.id, p_equipo: equipo.id });
  if (error) throw error;
  const texto = {
    vinculado: `Quedaste vinculado como Rigger a la jornada activa de *${formatEquipoLabel(equipo)}*.`,
    ya_vinculado: `Ya estás vinculado como Rigger a la jornada activa de *${formatEquipoLabel(equipo)}*.`,
    sin_operador: "Pídele al Operador que complete el inicio de jornada con su lectura inicial. Luego escanea el QR nuevamente.",
    varios_operadores: "Hay más de una jornada activa para ese equipo. Pídele al administrador que verifique quién está operando antes de vincularte.",
    ocupado: "Esta jornada ya tiene un Rigger vinculado. Si corresponde cambiarlo, contacta al administrador.",
    obra_invalida: "La vinculación requiere un equipo con seguimiento de jornada en tu obra.",
  }[data];
  return reply(texto || "No pude vincularte. Escanea el código nuevamente.", texto ? `RIGGER_${data.toUpperCase()}` : "RIGGER_ERROR");
}

const RECORDATORIO_ESTADOS_OPERADOR =
  `\n\n📌 *Recuerda informar cada cambio de estado durante tu jornada:*\n` +
  `• 🟢 *Trabajando con [Especialidad]* _(ej: "Trabajando con Piping", "Trabajando con Estructuras")_\n` +
  `• 🟡 *En colación* _(ej: "En colación")_\n` +
  `• 🔵 *Ralentí / Disponible* _(ej: "En ralentí", "Disponible esperando frente")_\n` +
  `• 🔴 *Panne / Detenido por falla* _(ej: "En panne", "Detenido por falla")_\n` +
  `• 🏁 *Término de jornada* _(envía "Término de jornada" al finalizar para registrar horómetro final, carga de combustible y observaciones)_`;

export async function handleJornadaFlow(ctx, res) {
  const { supabase, personal, phoneClean, jid, message, audio, image, location, geminiKey } = ctx;
  const sesion = ctx.sesion;

  if (personal.rol !== "Operador") {
    await enviarMensajeWhatsApp(jid, phoneClean, "Solo el personal con rol *Operador* puede iniciar y registrar una jornada.", !!audio, geminiKey);
    return res.status(200).json({ success: true, action: "JORNADA_ROL_NO_AUTORIZADO" });
  }

  // ================================================================
  // 1. PROCESAR GEOLOCALIZACIÓN (GPS) SI VIENE EN EL BODY
  // ================================================================
  if (location && sesion && sesion.reporte_activo_id) {
    const { latitude, longitude } = location;

    const { data: reporte } = await supabase
      .from("reportes_diarios")
      .select("equipo_id, equipos(codigo_interno, descripcion_equipo, patente)")
      .eq("id", sesion.reporte_activo_id)
      .maybeSingle();

    if (reporte?.equipo_id) {
      const { error: errEq } = await supabase
        .from("equipos")
        .update({
          latitud_actual: latitude,
          longitud_actual: longitude,
          ultima_ubicacion_fecha: new Date().toISOString()
        })
        .eq("id", reporte.equipo_id);

      if (errEq) {
        console.error("[jornadaHandler] Error actualizando coordenadas del equipo:", errEq.message);
      } else {
        console.log(`[jornadaHandler] Coordenadas del equipo ${reporte.equipos?.codigo_interno} actualizadas: ${latitude}, ${longitude}`);
      }

      await supabase
        .from("eventos_jornada")
        .insert({
          reporte_id: sesion.reporte_activo_id,
          estado_hito: "Disponible",
          hora_evento: new Date().toISOString(),
          nota_transcripcion: `📍 Actualización de ubicación GPS: Lat ${latitude.toFixed(5)}, Lng ${longitude.toFixed(5)}`
        });

      await enviarMensajeWhatsApp(jid, phoneClean,
        `📍 *Ubicación Registrada*\n\nCoordenadas de *${reporte.equipos?.descripcion_equipo || "Equipo"}* (${formatEquipoLabel(reporte.equipos)}) actualizadas con éxito.\n(Lat: ${latitude.toFixed(5)}, Lng: ${longitude.toFixed(5)})`,
        !!audio,
        geminiKey
      );
    }

    return res.status(200).json({ success: true, action: "UBICACION_REGISTRADA" });
  }

  // ================================================================
  // 2. CASO SIN SESIÓN → INICIAR CHECK-IN O CONSULTA HISTÓRICA
  // ================================================================
  if (!sesion) {
    const msgUpper = (message || "").trim().toUpperCase();

    // Si NO es un comando de inicio (REPORTE:), evaluar intenciones históricas
    if (!msgUpper.startsWith("REPORTE:")) {
      const entradaParaAnalizar = audio || (message || "Audio entrante");
      const intencion = await analizarIntencionHistorica(entradaParaAnalizar);

      if (intencion.es_consulta_pdf && intencion.fecha_solicitada) {
        const { data: reporteHisto } = await supabase
          .from("reportes_diarios")
          .select("pdf_url, fecha")
          .eq("operador_id", personal.id)
          .eq("fecha", intencion.fecha_solicitada)
          .maybeSingle();

        if (reporteHisto?.pdf_url) {
          const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "https://equipos.lukeapp.cl";
          await enviarMensajeWhatsApp(jid, phoneClean, 
            `📄 *Reporte Histórico Encontrado*\n\nHola ${personal.nombre_completo}, aquí tienes el PDF de tu jornada del día *${intencion.fecha_solicitada}*:\n👉 ${baseUrl}${signedResourcePath(reporteHisto.pdf_url)}`,
            !!audio,
            geminiKey
          );
        } else {
          await enviarMensajeWhatsApp(jid, phoneClean, 
            `🤷‍♂️ No encontré ningún reporte registrado para ti en la fecha *${intencion.fecha_solicitada}*. Verifica el día e intenta nuevamente.`,
            !!audio,
            geminiKey
          );
        }
        return res.status(200).json({ success: true, action: "CONSULTA_HISTORICA_PROCESADA" });
      }

      await enviarMensajeWhatsApp(jid, phoneClean,
        `👋 Hola *${personal.nombre_completo}*.\n\nPara iniciar tu jornada, escanea el código QR del equipo o escribe:\n\n*REPORTE:CODIGO_EQUIPO*\n\nEjemplo: REPORTE:EIMI00387`,
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true });
    }

    const codigoEquipo = msgUpper.replace("REPORTE:", "").trim();
    const { equipo, equiposAmbiguos } = await buscarEquipoPorTexto(supabase, codigoEquipo);

    if (equiposAmbiguos) {
      await enviarMensajeWhatsApp(jid, phoneClean,
        "Encontré más de un equipo con ese código o patente. Responde con el *código interno* completo.",
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true, action: "PATENTE_AMBIGUA" });
    }

    if (!equipo) {
      await enviarMensajeWhatsApp(jid, phoneClean,
        `❌ No encontré el equipo *${codigoEquipo}*.\nVerifica el código o la patente e intenta nuevamente.`,
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true });
    }

    if (equipo.seguimiento_completo === false) {
      await enviarMensajeWhatsApp(jid, phoneClean,
        `ℹ️ Estimado(a) *${personal.nombre_completo}*.\n\nEl equipo *${equipo.descripcion_equipo}* (${formatEquipoLabel(equipo)}) no requiere asignación de operador ni seguimiento de jornada.`,
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true, message: "Equipo sin seguimiento completo" });
    }

    if (!personal.proyecto_actual_id || personal.proyecto_actual_id !== equipo.proyecto_actual_id) {
      let obraPersonalNombre = "Sin asignar";
      if (personal.proyecto_actual_id) {
        const { data: opObra } = await supabase
          .from("proyectos")
          .select("nombre_proyecto")
          .eq("id", personal.proyecto_actual_id)
          .maybeSingle();
        if (opObra) obraPersonalNombre = opObra.nombre_proyecto;
      }
      const obraEquipoNombre = equipo.proyectos ? equipo.proyectos.nombre_proyecto : "Sin asignar";

      await enviarMensajeWhatsApp(jid, phoneClean,
        `❌ *Proyecto No Coincide*\n\nHola *${personal.nombre_completo}*, no puedes registrar tu jornada en el equipo *${equipo.descripcion_equipo}* (${formatEquipoLabel(equipo)}) porque pertenece al proyecto *"${obraEquipoNombre}"*, y tú estás asignado al proyecto *"${obraPersonalNombre}"*.\n\nPor favor, contacta a tu supervisor para regularizar tu asignación.`,
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true, message: "Proyecto no coincide" });
    }

    // Verificar si ya hay reporte hoy
    const hoy = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Santiago" });
    const { data: reporteExistente, error: errorConsulta } = await supabase
      .from("reportes_diarios")
      .select("id, horometro_inicio, km_inicial, horometro_final, km_final, estado_final, pdf_url")
      .eq("equipo_id", equipo.id)
      .eq("operador_id", personal.id)
      .eq("fecha", hoy)
      .maybeSingle();

    if (errorConsulta) throw errorConsulta;
    if (reporteExistente) {
      const { data: sesionExistente } = await supabase
        .from("sesiones_whatsapp")
        .select("id, estado_espera")
        .eq("whatsapp_remitente", phoneClean)
        .maybeSingle();

      if (sesionExistente?.estado_espera === "ESPERANDO_CHECKIN_AUDIO") {
        const { data: eqData } = await supabase
          .from("equipos")
          .select("descripcion_equipo, codigo_interno, tipo_seguimiento")
          .eq("id", equipo.id)
          .maybeSingle();
        const esVehiculo = eqData?.tipo_seguimiento === 'vehiculo';
        const ejemploAudio = esVehiculo
          ? `_"Odómetro 84.320, voy al sector norte"_`
          : `_"Horómetro inicial dos mil trescientos, equipo operativo"_`;
        await enviarMensajeWhatsApp(jid, phoneClean,
          `⏳ *${personal.nombre_completo}*, tienes un check-in pendiente para *${eqData?.descripcion_equipo || equipo.descripcion_equipo}* (${formatEquipoLabel(equipo)}).\n\n🎤 Aún no he recibido tu audio de inicio. Por favor envíalo ahora.\nEjemplo: ${ejemploAudio}`,
          !!audio,
          geminiKey
        );
        return res.status(200).json({ success: true, action: "RECORDATORIO_AUDIO_CHECKIN" });
      }

      if (reporteExistente.estado_final === "Cerrado" || reporteExistente.pdf_url ||
        reporteExistente.horometro_final != null || reporteExistente.km_final != null) {
        await enviarMensajeWhatsApp(jid, phoneClean, "El reporte de este equipo para hoy ya está cerrado. Si necesitas abrir otro, contacta al administrador de obra.", !!audio, geminiKey);
        return res.status(200).json({ success: true, action: "REPORTE_YA_CERRADO" });
      }
      const vehiculo = equipo.tipo_seguimiento === "vehiculo";
      const lecturaReg = vehiculo ? reporteExistente.km_inicial : reporteExistente.horometro_inicio;
      const tieneLectura = vehiculo ? lecturaReg != null : Number(lecturaReg) > 0;
      const { error: errorSesion } = await supabase.from("sesiones_whatsapp").insert({
        whatsapp_remitente: phoneClean,
        reporte_activo_id: reporteExistente.id,
        estado_espera: tieneLectura ? "SESION_ABIERTA_INTERMEDIA" : "ESPERANDO_CHECKIN_AUDIO",
        updated_at: new Date().toISOString(),
      });

      if (errorSesion) throw errorSesion;
      if (tieneLectura) {
        const sufijoMedida = equipo.tipo_seguimiento === 'vehiculo' ? 'km' : 'hrs';
        await enviarMensajeWhatsApp(jid, phoneClean,
          `👷‍♂️ *¡Jornada Activa!* 🚜\n\nHola *${personal.nombre_completo}*, confirmamos el inicio de tu jornada en *${equipo.descripcion_equipo}* (${formatEquipoLabel(equipo)}) con un valor inicial de *${lecturaReg.toLocaleString("es-CL")} ${sufijoMedida}*.${RECORDATORIO_ESTADOS_OPERADOR}`,
          !!audio,
          geminiKey
        );
        return res.status(200).json({ success: true, action: "SESION_INICIADA_WEB" });
      }

      await enviarMensajeWhatsApp(jid, phoneClean,
        `Para completar el inicio en *${equipo.descripcion_equipo}*, envía el ${vehiculo ? "odómetro" : "horómetro"} inicial por texto o audio.`,
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true, action: "LECTURA_INICIAL_REQUERIDA" });
    }

    const { data: nuevoReporte, error: errReporte } = await supabase
      .from("reportes_diarios")
      .insert({
        equipo_id: equipo.id,
        operador_id: personal.id,
        fecha: hoy,
        horometro_inicio: 0,
      })
      .select()
      .single();

    if (errReporte) {
      console.error("[jornadaHandler] Error creando reporte:", errReporte.message);
      await enviarMensajeWhatsApp(jid, phoneClean, `❌ Error creando el reporte. Intenta nuevamente.`, !!audio, geminiKey);
      return res.status(500).json({ success: false });
    }

    const { error: errorSesion } = await supabase.from("sesiones_whatsapp").insert({
      whatsapp_remitente: phoneClean,
      reporte_activo_id: nuevoReporte.id,
      estado_espera: "ESPERANDO_CHECKIN_AUDIO",
      updated_at: new Date().toISOString(),
    });
    if (errorSesion) throw errorSesion;

    let mensajePauta = "";
    if (equipo.pauta_preventiva_activa) {
      mensajePauta = `\n\n📋 *Instrucción del Jefe de Área para hoy:*\n_${equipo.pauta_preventiva_activa}_`;
    }

    const tipoSeguimientoEquipo = equipo.tipo_seguimiento || 'estandar';
    let mensajeInstruccion;
    if (tipoSeguimientoEquipo === 'vehiculo') {
      mensajeInstruccion = `🚗 *${personal.nombre_completo}*, vehículo registrado:\n*${equipo.descripcion_equipo}* (${formatEquipoLabel(equipo)})${equipo.proyectos ? `\n📍 Proyecto: ${equipo.proyectos.nombre_proyecto}` : ""}${mensajePauta}\n\n💬 Indica el *kilometraje (odómetro)* y tu destino por *audio o texto*.\n_Ejemplo: "Odómetro 84.320, voy al sector norte"_`;
    } else if (tipoSeguimientoEquipo === 'camion') {
      mensajeInstruccion = `🚛 *${personal.nombre_completo}*, inicio de turno para:\n*${equipo.descripcion_equipo}* (${formatEquipoLabel(equipo)})${equipo.proyectos ? `\n📍 Proyecto: ${equipo.proyectos.nombre_proyecto}` : ""}${mensajePauta}\n\n💬 Indica tu *horómetro inicial* y el estado del camión por *audio o texto*.\n_Ejemplo: "Horómetro 15.200, camión operativo"_`;
    } else {
      mensajeInstruccion = `🚜 *${personal.nombre_completo}*, tu inicio de turno para:\n*${equipo.descripcion_equipo}* (${formatEquipoLabel(equipo)})${equipo.proyectos ? `\n📍 Proyecto: ${equipo.proyectos.nombre_proyecto}` : ""}${mensajePauta}\n\n💬 Indica tu *horómetro inicial* y el estado del equipo por *audio o texto*.\n_Ejemplo: "Horómetro 2.300, equipo operativo, trabajando con Piping"_`;
    }

    await enviarMensajeWhatsApp(jid, phoneClean, mensajeInstruccion, !!audio, geminiKey);
    return res.status(200).json({ success: true, action: "SESION_CREADA" });
  }

  // ================================================================
  // 3. CASO CON SESIÓN INTERMEDIA (Hitos ordinarios y solicitudes de Cierre)
  // ================================================================
  const msgUpperC = (message || "").trim().toUpperCase();

  // Cancelar estados de espera interactivos de checkout o cambio de equipo
  if (msgUpperC === "CANCELAR" && (sesion.estado_espera?.startsWith("ESPERANDO_CHECKOUT") || sesion.estado_espera?.startsWith("ESPERANDO_CAMBIO_EQUIPO"))) {
    await supabase.schema("maquinaria").from("sesiones_whatsapp").update({
      estado_espera: "SESION_ABIERTA_INTERMEDIA",
      updated_at: new Date().toISOString()
    }).eq("id", sesion.id);

    await enviarMensajeWhatsApp(jid, phoneClean,
      `✅ Acción cancelada. Tu jornada sigue abierta y activa en tu equipo actual.${RECORDATORIO_ESTADOS_OPERADOR}`,
      !!audio,
      geminiKey
    );
    return res.status(200).json({ success: true, action: "ACCION_CANCELADA" });
  }

  // Guard: Evitar pisar la sesión con un código escaneado diferente
  if (msgUpperC.startsWith("REPORTE:")) {
    const codigoScan = msgUpperC.replace("REPORTE:", "").trim();
    const { data: reporteActivo } = await supabase
      .from("reportes_diarios")
      .select("*, equipos(id, descripcion_equipo, codigo_interno, patente, tipo_seguimiento, proyecto_actual_id)")
      .eq("id", sesion.reporte_activo_id)
      .maybeSingle();
    const equipoActivo = reporteActivo?.equipos;

    // Si la sesión está pendiente de cierre
    if (sesion.estado_espera === "ESPERANDO_CHECKOUT_AUDIO" || sesion.estado_espera === "ESPERANDO_CHECKOUT_PLATAFORMA") {
      await enviarMensajeWhatsApp(jid, phoneClean,
        `⚠️ *Jornada pendiente de cierre*\n\nHola *${personal.nombre_completo}*, tu jornada para *${equipoActivo?.descripcion_equipo || "Equipo"}* (${equipoActivo ? formatEquipoLabel(equipoActivo) : ""}) está pendiente de término de jornada (Check-out).\n\nPara completarla, por favor indícanos por audio o texto:\n1️⃣ *Horómetro final*\n2️⃣ *Carga de combustible*\n3️⃣ *Observaciones*\n\n_(O escribe *CANCELAR* si deseas continuar operando este equipo)_`,
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true, action: "SESION_PENDIENTE_CHECKOUT" });
    }

    const { equipo: nuevoEquipo, equiposAmbiguos: ambiguosScan } = await buscarEquipoPorTexto(supabase, codigoScan);
    if (nuevoEquipo && (!personal.proyecto_actual_id || !equipoActivo ||
      equipoActivo.proyecto_actual_id !== personal.proyecto_actual_id ||
      nuevoEquipo.proyecto_actual_id !== personal.proyecto_actual_id)) {
      await enviarMensajeWhatsApp(jid, phoneClean, "Ambos equipos deben pertenecer a tu obra asignada. Contacta al administrador si hubo un traslado.", !!audio, geminiKey);
      return res.status(200).json({ success: true, action: "CAMBIO_EQUIPO_OTRA_OBRA" });
    }

    if (nuevoEquipo && nuevoEquipo.id === equipoActivo?.id) {
      await enviarMensajeWhatsApp(jid, phoneClean,
        `👷‍♂️ *¡Jornada Activa!* 🚜\n\nHola *${personal.nombre_completo}*, confirmamos que tu jornada para *${equipoActivo.descripcion_equipo}* (${formatEquipoLabel(equipoActivo)}) se encuentra activa y registrada con éxito.${RECORDATORIO_ESTADOS_OPERADOR}`,
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true, action: "SESION_YA_ACTIVA_MISMO_EQUIPO" });
    } else {
      // Flujo de RELEVO / CAMBIO DE EQUIPO (sin cerrar la jornada de la persona)
      if (nuevoEquipo && nuevoEquipo.id !== equipoActivo?.id) {
        if (nuevoEquipo.seguimiento_completo === false) {
          await enviarMensajeWhatsApp(jid, phoneClean, "Este equipo no requiere una jornada por WhatsApp.", !!audio, geminiKey);
          return res.status(200).json({ success: true, action: "CAMBIO_EQUIPO_SIN_SEGUIMIENTO" });
        }
        const esVehiculoActivo = equipoActivo?.tipo_seguimiento === 'vehiculo';
        const esVehiculoNuevo = nuevoEquipo?.tipo_seguimiento === 'vehiculo';
        const labelLecturaActivo = esVehiculoActivo ? "Odómetro (km)" : "Horómetro";
        const labelLecturaNuevo = esVehiculoNuevo ? "Odómetro (km)" : "Horómetro";

        const { error: errorCambio } = await supabase.from("sesiones_whatsapp").update({
          estado_espera: `ESPERANDO_CAMBIO_EQUIPO:${nuevoEquipo.id}`,
          updated_at: new Date().toISOString()
        }).eq("id", sesion.id).eq("reporte_activo_id", reporteActivo.id).eq("estado_espera", sesion.estado_espera);
        if (errorCambio) throw errorCambio;

        const msgCambio =
          `🔄 *Cambio de Equipo / Relevo Detectado* 🚜💨\n\n` +
          `Hola *${personal.nombre_completo}*, actualmente estás operando *${equipoActivo?.descripcion_equipo || "Equipo"}* (${equipoActivo ? formatEquipoLabel(equipoActivo) : ""}).\n\n` +
          `Para registrar el traspaso y pasar a *${nuevoEquipo.descripcion_equipo}* (${formatEquipoLabel(nuevoEquipo)}), por favor indícanos por *audio o texto*:\n` +
          `1️⃣ *${labelLecturaActivo} de entrega* de ${equipoActivo?.descripcion_equipo || "equipo actual"}\n` +
          `2️⃣ *${labelLecturaNuevo} inicial* de ${nuevoEquipo.descripcion_equipo}\n\n` +
          `💡 _Ejemplo: "Entrego con ${esVehiculoActivo ? "odómetro 84500" : "horómetro 2310"} y recibo con ${esVehiculoNuevo ? "odómetro 11700" : "horómetro 590"}"_\n\n` +
          `_(O escribe *CANCELAR* si deseas continuar en tu equipo actual)_`;

        await guardarMensajeChat(supabase, phoneClean, "model", msgCambio, "texto", sesion.reporte_activo_id);
        await enviarMensajeWhatsApp(jid, phoneClean, msgCambio, !!audio, geminiKey);
        return res.status(200).json({ success: true, action: "SOLICITAR_LECTURAS_CAMBIO_EQUIPO" });
      } else if (ambiguosScan) {
        await enviarMensajeWhatsApp(jid, phoneClean,
          "Encontré más de un equipo con ese código o patente. Responde con el *código interno* completo.",
          !!audio,
          geminiKey
        );
        return res.status(200).json({ success: true, action: "EQUIPOS_AMBIGUOS_CAMBIO" });
      } else {
        await enviarMensajeWhatsApp(jid, phoneClean,
          `❓ No pude encontrar el equipo *${codigoScan}* para realizar el cambio. Por favor verifica el código o patente e intenta nuevamente.`,
          !!audio,
          geminiKey
        );
        return res.status(200).json({ success: true, action: "EQUIPO_NO_ENCONTRADO_CAMBIO" });
      }
    }
  }

  if (sesion.estado_espera?.startsWith("ESPERANDO_CAMBIO_EQUIPO:") && (message || audio)) {
    const nuevoEquipoId = sesion.estado_espera.split(":")[1];
    const [nuevo, reporte] = await Promise.all([
      supabase.from("equipos").select("*").eq("id", nuevoEquipoId).maybeSingle(),
      supabase.from("reportes_diarios").select("*, equipos(*)").eq("id", sesion.reporte_activo_id).maybeSingle(),
    ]);
    if (nuevo.error || reporte.error) throw nuevo.error || reporte.error;
    const equipoActivo = reporte.data?.equipos;
    const nuevoEquipo = nuevo.data;
    if (!personal.proyecto_actual_id || !equipoActivo || !nuevoEquipo ||
      equipoActivo.proyecto_actual_id !== personal.proyecto_actual_id ||
      nuevoEquipo.proyecto_actual_id !== personal.proyecto_actual_id) {
      const { error } = await supabase.from("sesiones_whatsapp")
        .update({ estado_espera: "SESION_ABIERTA_INTERMEDIA", updated_at: new Date().toISOString() })
        .eq("id", sesion.id).eq("estado_espera", sesion.estado_espera).eq("reporte_activo_id", sesion.reporte_activo_id);
      if (error) throw error;
      await enviarMensajeWhatsApp(jid, phoneClean, "Cambio cancelado. Ambos equipos deben pertenecer a tu obra asignada.", false, geminiKey);
      return res.status(200).json({ success: true, action: "CAMBIO_EQUIPO_OTRA_OBRA" });
    }

    const entregaVehiculo = equipoActivo.tipo_seguimiento === "vehiculo";
    const recepcionVehiculo = nuevoEquipo.tipo_seguimiento === "vehiculo";
    const texto = audio ? await transcribirAudioSupervisor(audio.data, audio.mimeType).catch(() => "") : message;
    const [entrega, recepcion] = leerCambioEquipo(texto, entregaVehiculo, recepcionVehiculo);
    const pedirLecturas = `Indica ambas lecturas en el mismo mensaje. Ejemplo: “Entrego con ${entregaVehiculo ? "odómetro 84500" : "horómetro 2310"} y recibo con ${recepcionVehiculo ? "odómetro 11700" : "horómetro 590"}”.`;
    if (entrega === null || recepcion === null) {
      await enviarMensajeWhatsApp(jid, phoneClean, pedirLecturas, !!audio, geminiKey);
      return res.status(200).json({ success: true, action: "REINTENTO_CAMBIO_EQUIPO" });
    }

    const { data, error } = await supabase.rpc("cambiar_equipo_whatsapp", {
      p_operador: personal.id, p_sesion: sesion.id, p_reporte: sesion.reporte_activo_id,
      p_equipo: nuevoEquipoId, p_entrega: entrega, p_recepcion: recepcion,
    });
    if (error) throw error;
    if (data?.estado !== "completado") {
      const mensaje = {
        obra_cambiada: "Cambio cancelado porque cambió la obra asignada.",
        sin_seguimiento: "El equipo de destino ya no requiere una jornada por WhatsApp. Escribe CANCELAR para continuar.",
        lecturas_invalidas: "La lectura de entrega debe ser igual o mayor a la de inicio del equipo actual. " + pedirLecturas,
        reporte_existente: "Ya tienes un reporte de hoy para ese equipo. Escribe CANCELAR y contacta al administrador si necesitas volver a usarlo.",
        sesion_cambiada: "La jornada cambió mientras se procesaba la solicitud. Revisa el equipo activo antes de intentar nuevamente.",
      }[data?.estado] || "No se pudo guardar el cambio. Intenta nuevamente.";
      await enviarMensajeWhatsApp(jid, phoneClean, mensaje, !!audio, geminiKey);
      return res.status(200).json({ success: true, action: "CAMBIO_EQUIPO_NO_REGISTRADO" });
    }

    const confirmacion = `✅ *Cambio de equipo registrado.*\n` +
      `Entrega de *${formatEquipoLabel(equipoActivo)}* con ${entrega.toLocaleString("es-CL")} ${entregaVehiculo ? "km" : "h"}.\n` +
      `Inicio en *${formatEquipoLabel(nuevoEquipo)}* con ${recepcion.toLocaleString("es-CL")} ${recepcionVehiculo ? "km" : "h"}.\n\n` +
      "Tu jornada continúa en el equipo recibido. ¿Con qué especialidad o actividad vas a iniciar?";
    await guardarMensajeChat(supabase, phoneClean, "model", confirmacion, "texto", data.reporte_id);
    await enviarMensajeWhatsApp(jid, phoneClean, confirmacion, !!audio, geminiKey);
    return res.status(200).json({ success: true, action: "CAMBIO_EQUIPO_COMPLETADO" });
  }

  if (/\bentrego\b.*\b(?:recibo|tomo)\b/i.test(message || "")) {
    await enviarMensajeWhatsApp(jid, phoneClean, "Escanea el QR del equipo que vas a recibir antes de enviar las lecturas del cambio.", false, geminiKey);
    return res.status(200).json({ success: true, action: "CAMBIO_EQUIPO_REQUIERE_QR" });
  }

  // --- Manejo de IMAGEN (Evidencia) ---
  if (image && !audio) {
    const { data: equipoData } = await supabase
      .from("equipos")
      .select("descripcion_equipo, codigo_interno")
      .eq("id", sesion.reportes_diarios?.equipo_id)
      .maybeSingle();

    const storagePath = await uploadImagenStorage(supabase, image.data, image.mimeType);

    let analisis = "Imagen registrada como evidencia del operador. No se pudo generar el análisis automático en este momento.";
    let esCritico = false;

    try {
      const resIA = await analizarImagenEvidencia(
        image.data,
        image.mimeType,
        equipoData?.descripcion_equipo,
        message
      );
      if (resIA) {
        analisis = resIA.analisis || analisis;
        esCritico = !!resIA.esCritico;
      }
    } catch (errIA) {
      console.error("[jornadaHandler] Error al analizar imagen con Gemini Vision:", errIA.message, errIA.stack);
    }

    await supabase.from("evidencias").insert({
      reporte_id: sesion.reporte_activo_id,
      local_storage_path: storagePath || "upload-error",
      descripcion_analisis_ia: analisis,
    });

    if (esCritico) {
      await supabase.from("eventos_jornada").insert({
        reporte_id: sesion.reporte_activo_id,
        estado_hito: "Detenido por Falla",
        hora_evento: new Date().toISOString(),
        nota_transcripcion: `FALLA DETECTADA POR IA: ${analisis.slice(0, 200)}`,
      });

      const { data: reporte } = await supabase
        .from("reportes_diarios")
        .select("supervisor_id, equipos(codigo_interno, descripcion_equipo, patente)")
        .eq("id", sesion.reporte_activo_id)
        .maybeSingle();

      if (reporte?.supervisor_id) {
        await notificarSupervisor(
          supabase,
          reporte.supervisor_id,
          `🔴 Equipo ${formatEquipoLabel(reporte.equipos)} - ${reporte.equipos?.descripcion_equipo}\nOperador: ${personal.nombre_completo}\n\nAnálisis IA: ${analisis}`
        );
      }

      await enviarMensajeWhatsApp(jid, phoneClean,
        `🚨 *ALERTA CRÍTICA DETECTADA*\n\nAnálisis IA:\n_${analisis}_\n\nSe ha notificado automáticamente a tu supervisor. Equipo marcado como *Detenido por Falla*.`,
        false,
        geminiKey
      );
    } else {
      await enviarMensajeWhatsApp(jid, phoneClean,
        `📷 Evidencia registrada.\n\n🔍 *Análisis IA:*\n_${analisis}_`,
        false,
        geminiKey
      );
    }

    return res.status(200).json({ success: true, action: "EVIDENCIA_REGISTRADA" });
  }

  // --- Manejo de AUDIO y TEXTO ---
  if (!audio && !message) {
    return res.status(200).json({ success: true });
  }

  const { data: especialidades } = await supabase.schema("maquinaria").from("especialidades").select("*");
  const { data: reporteActual } = await supabase
    .schema("maquinaria")
    .from("reportes_diarios")
    .select("id, equipo_id, horometro_inicio, km_inicial, horometro_final, km_final, petroleo_litros, horometro_carga_combustible, combustible_final_porcentaje, supervisor_id, created_at, equipos(id, codigo_interno, descripcion_equipo, pauta_preventiva_activa, seguimiento_completo, tipo_seguimiento, usa_plataforma, patente, estado_actual)")
    .eq("id", sesion.reporte_activo_id)
    .maybeSingle();

  // Consultar si hay una falla abierta pendiente de detalle para este reporte/equipo
  let fallaPendienteDetalle = null;
  if (reporteActual?.equipo_id) {
    try {
      const { data: fp } = await supabase
        .schema("maquinaria")
        .from("historial_fallas_equipos")
        .select("id, motivo_falla")
        .eq("equipo_id", reporteActual.equipo_id)
        .eq("reporte_id", sesion.reporte_activo_id)
        .eq("estado", "abierta")
        .eq("motivo_falla", "Pendiente de detalle del operador")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      fallaPendienteDetalle = fp;
    } catch (eFp) {}
  }

  const seguimientoCompleto = reporteActual?.equipos?.seguimiento_completo !== false;
  const tipoSeguimiento = reporteActual?.equipos?.tipo_seguimiento || 'estandar';

  const contenidoUsuario = audio ? "Audio de terreno del operador" : (message || "");
  const tipoMsgC = audio ? "audio" : "texto";

  const msgUsuarioC = await guardarMensajeChat(supabase, phoneClean, "user", contenidoUsuario, tipoMsgC, sesion.reporte_activo_id);
  const historialC = await cargarHistorialGemini(supabase, phoneClean, 10, sesion.reporte_activo_id);

  let resultado;
  const estadoSesionEnv = sesion.estado_espera === "ESPERANDO_CHECKOUT_AUDIO" ? "CIERRE" : "INTERMEDIO";

  try {
    if (tipoSeguimiento === 'vehiculo') {
      if (audio) {
        resultado = await procesarAudioVehiculo(
          audio.data, audio.mimeType,
          {
            estado_sesion: estadoSesionEnv,
            km_inicio: reporteActual?.km_inicial,
            codigo_equipo: reporteActual?.equipos?.codigo_interno,
            descripcion_equipo: reporteActual?.equipos?.descripcion_equipo
          }
        );
      } else {
        resultado = await procesarTextoVehiculo(
          message.trim(),
          {
            estado_sesion: estadoSesionEnv,
            km_inicio: reporteActual?.km_inicial,
            codigo_equipo: reporteActual?.equipos?.codigo_interno,
            descripcion_equipo: reporteActual?.equipos?.descripcion_equipo
          }
        );
      }
    } else {
      if (audio) {
        resultado = await procesarAudioOperador(
          audio.data, audio.mimeType, especialidades || [],
          {
            estado_sesion: estadoSesionEnv,
            horometro_inicio: reporteActual?.horometro_inicio,
            seguimiento_completo: seguimientoCompleto,
            codigo_equipo: reporteActual?.equipos?.codigo_interno,
            descripcion_equipo: reporteActual?.equipos?.descripcion_equipo
          }
        );
      } else {
        resultado = await procesarMensajeConContexto(
          historialC.length > 0 ? historialC : [{ role: "user", parts: [{ text: message.trim() }] }],
          especialidades || [],
          {
            estado_sesion: estadoSesionEnv,
            horometro_inicio: reporteActual?.horometro_inicio,
            seguimiento_completo: seguimientoCompleto,
            codigo_equipo: reporteActual?.equipos?.codigo_interno,
            descripcion_equipo: reporteActual?.equipos?.descripcion_equipo
          }
        );
      }
    }
  } catch (errMotor) {
    console.error("[jornadaHandler] Error capturado en motor IA:", errMotor.message);
    resultado = { error: true, audio_ininteligible: !!audio };
  }

  const textoCierre = (message || resultado?.detalles_texto || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const esFlujoCheckout = sesion.estado_espera?.startsWith("ESPERANDO_CHECKOUT_") ||
    /\b(?:cierro|cerrar|cierre|termino|terminar|fin)(?:\s+(?:de|el|la|mi|del|de la))?\s+(?:jornada|turno)\b|\bcheck[ -]?out\b/.test(textoCierre) ||
    /\b(?:horometro|odometro|kilometraje)\s+final\b/.test(textoCierre);

  // El cierre puede validar texto aunque falle la interpretación del mensaje.
  if ((resultado?.audio_ininteligible || resultado?.error) && (!esFlujoCheckout || audio)) {
    if (sesion.estado_espera === "ESPERANDO_CHECKOUT_AUDIO") {
      const msgErrorCheckout =
        `🎧 *No pudimos entender tu audio de cierre*\n\n` +
        `Hola *${personal.nombre_completo}*, por favor ingresa los datos de término de jornada en un **mensaje de texto**:\n` +
        `1️⃣ *Horómetro final* (ej: 12.350)\n` +
        `2️⃣ *Carga de combustible* (ej: 50 litros o "sin carga")\n` +
        `3️⃣ *Observaciones* (novedades o estado del equipo)\n\n` +
        `💡 _Ejemplo: "Horómetro final 12.350, sin carga, equipo operativo sin novedades"_`;
      await guardarMensajeChat(supabase, phoneClean, "model", msgErrorCheckout, "texto", sesion.reporte_activo_id);
      await enviarMensajeWhatsApp(jid, phoneClean, msgErrorCheckout, false, geminiKey);
      return res.status(200).json({ success: true, action: "AUDIO_CHECKOUT_REINTENTO_TEXTO" });
    }

    if (sesion.estado_espera === "ESPERANDO_MOTIVO_FALLA" || Boolean(fallaPendienteDetalle)) {
      const msgErrorFalla =
        `🎧 *No pudimos entender tu nota de voz*\n\n` +
        `Por favor escribe el **motivo o detalle de la falla** en un **mensaje de texto** para registrarlo en el historial del equipo.`;
      await guardarMensajeChat(supabase, phoneClean, "model", msgErrorFalla, "texto", sesion.reporte_activo_id);
      await enviarMensajeWhatsApp(jid, phoneClean, msgErrorFalla, false, geminiKey);
      return res.status(200).json({ success: true, action: "AUDIO_FALLA_REINTENTO_TEXTO" });
    }

    const msgAudioError =
      `🎧 *No logramos entender con claridad tu audio*\n\n` +
      `Por favor indícanos tu estado escribiendo por **texto** o enviando un audio más cercano al micrófono.${RECORDATORIO_ESTADOS_OPERADOR}`;
    await guardarMensajeChat(supabase, phoneClean, "model", msgAudioError, "texto", sesion.reporte_activo_id);
    await enviarMensajeWhatsApp(jid, phoneClean, msgAudioError, false, geminiKey);
    return res.status(200).json({ success: true, action: "AUDIO_ININTELIGIBLE" });
  }

  // --- SUB-FLUJO: CAPTURA DE MOTIVO DE FALLA CUANDO ESTÁ PENDIENTE DE DETALLE ---
  const estaEsperandoFalla = sesion.estado_espera === "ESPERANDO_MOTIVO_FALLA" || Boolean(fallaPendienteDetalle);
  if (estaEsperandoFalla) {
    if (msgUpperC === "CANCELAR") {
      if (fallaPendienteDetalle?.id) {
        try {
          await supabase
            .schema("maquinaria")
            .from("historial_fallas_equipos")
            .delete()
            .eq("id", fallaPendienteDetalle.id);
        } catch (eDel) {}
      }
      if (reporteActual?.equipo_id) {
        await supabase.schema("maquinaria").from("equipos").update({
          estado_actual: "Equipo Operativo"
        }).eq("id", reporteActual.equipo_id);
      }
      try {
        await supabase.schema("maquinaria").from("sesiones_whatsapp").update({
          estado_espera: "SESION_ABIERTA_INTERMEDIA",
          updated_at: new Date().toISOString()
        }).eq("id", sesion.id);
      } catch (eSes) {}

      await enviarMensajeWhatsApp(jid, phoneClean,
        `✅ Reporte de falla cancelado. El equipo vuelve a estar marcado como Operativo.${RECORDATORIO_ESTADOS_OPERADOR}`,
        !!audio,
        geminiKey
      );
      return res.status(200).json({ success: true, action: "FALLA_CANCELADA" });
    }

    const motivoTexto = (resultado?.detalles_texto || message || "").trim();
    const motivoFalla = motivoTexto || "Falla técnica indicada por el operador";

    // 1. Guardar evento en eventos_jornada
    await supabase.schema("maquinaria").from("eventos_jornada").insert({
      reporte_id: sesion.reporte_activo_id,
      estado_hito: "Detenido por Falla",
      hora_evento: new Date().toISOString(),
      nota_transcripcion: `🔴 Motivo de falla: ${motivoFalla}`
    });

    // 2. Guardar o actualizar en historial_fallas_equipos
    try {
      if (fallaPendienteDetalle?.id) {
        await supabase
          .schema("maquinaria")
          .from("historial_fallas_equipos")
          .update({ motivo_falla: motivoFalla })
          .eq("id", fallaPendienteDetalle.id);
      } else if (reporteActual?.equipo_id) {
        const { data: fallaExistente } = await supabase
          .schema("maquinaria")
          .from("historial_fallas_equipos")
          .select("id")
          .eq("equipo_id", reporteActual.equipo_id)
          .eq("reporte_id", sesion.reporte_activo_id)
          .eq("estado", "abierta")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (fallaExistente?.id) {
          await supabase
            .schema("maquinaria")
            .from("historial_fallas_equipos")
            .update({ motivo_falla: motivoFalla })
            .eq("id", fallaExistente.id);
        } else {
          await supabase.schema("maquinaria").from("historial_fallas_equipos").insert({
            equipo_id: reporteActual.equipo_id,
            reporte_id: sesion.reporte_activo_id,
            operador_id: personal.id,
            hora_inicio: new Date().toISOString(),
            motivo_falla: motivoFalla,
            estado: "abierta"
          });
        }
      }
    } catch (eHisto) {
      console.warn("[jornadaHandler] Error guardando historial_fallas_equipos:", eHisto.message);
    }

    // 3. Registrar en reportes_diarios.observaciones
    try {
      const { data: repPrev } = await supabase
        .schema("maquinaria")
        .from("reportes_diarios")
        .select("observaciones")
        .eq("id", sesion.reporte_activo_id)
        .maybeSingle();
      const obsPrev = repPrev?.observaciones ? `${repPrev.observaciones} | ` : "";
      await supabase
        .schema("maquinaria")
        .from("reportes_diarios")
        .update({
          observaciones: `${obsPrev}[Falla ${formatFechaHoraChile()}]: ${motivoFalla}`
        })
        .eq("id", sesion.reporte_activo_id);
    } catch (eObs) {
      console.warn("[jornadaHandler] Error guardando observaciones:", eObs.message);
    }

    // 4. Actualizar estado del equipo
    if (reporteActual?.equipo_id) {
      await supabase.schema("maquinaria").from("equipos").update({
        estado_actual: "Detenido por Falla"
      }).eq("id", reporteActual.equipo_id);
    }

    // 5. Restablecer estado de sesión (SESION_ABIERTA_INTERMEDIA respeta el check constraint)
    try {
      await supabase.schema("maquinaria").from("sesiones_whatsapp").update({
        estado_espera: "SESION_ABIERTA_INTERMEDIA",
        updated_at: new Date().toISOString()
      }).eq("id", sesion.id);
    } catch (eSes) {}

    // 6. Notificar supervisor
    if (reporteActual.supervisor_id) {
      const textoAlerta =
        `🚨 *ALERTA: EQUIPO DETENIDO POR FALLA* 🚨\n\n` +
        `🚜 *Equipo:* ${reporteActual.equipos?.descripcion_equipo || "Equipo"} (${formatEquipoLabel(reporteActual.equipos)})\n` +
        `👷‍♂️ *Operador:* ${personal.nombre_completo}\n` +
        `⚠️ *Motivo:* ${motivoFalla}\n` +
        `⏱️ *Hora:* ${formatFechaHoraChile()}\n\n` +
        `_El equipo ha sido marcado fuera de servicio. Se inició la cuantificación automática de horas de detención._`;
      await notificarSupervisor(supabase, reporteActual.supervisor_id, textoAlerta, geminiKey);
    }

    // 7. Responder al operador
    const msgConfirmacionFalla =
      `🔴 *Falla Registrada en el Historial del Equipo* ⚠️\n\n` +
      `🛠️ *Motivo:* _"${motivoFalla}"_\n\n` +
      `Se ha notificado a tu supervisor y al área de mantención.\n` +
      `Las **horas de detención** se están cuantificando automáticamente a partir de este momento.\n\n` +
      `📌 *Cuando el equipo vuelva a estar operativo, avísanos indicando:*\n` +
      `• 🟢 *"Trabajando con [Especialidad]"*\n` +
      `• 🔵 *"Disponible"*`;

    await guardarMensajeChat(supabase, phoneClean, "model", msgConfirmacionFalla, "texto", sesion.reporte_activo_id);
    await enviarMensajeWhatsApp(jid, phoneClean, msgConfirmacionFalla, false, geminiKey);
    return res.status(200).json({ success: true, action: "MOTIVO_FALLA_REGISTRADO" });
  }

  console.log("[jornadaHandler] Gemini hito:", JSON.stringify(resultado));

  // Guardrail por software para especialidad Mecánicos (evitar confusión con falla mecánica o mantención)
  if (resultado && seguimientoCompleto) {
    const textoRawMecan = (message || resultado.detalles_texto || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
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
      if (["Detenido por Falla", "Equipo Fuera de Servicio (Panne)", "Equipo en Mantención Programada", "Disponible"].includes(resultado.tipo_evento)) {
        console.log(`[jornadaHandler] 🛡️ Guardrail Mecánicos: corrigiendo tipo_evento "${resultado.tipo_evento}" → "Trabajando" (especialidad Mecánicos).`);
        resultado.tipo_evento = "Trabajando";
      }
      if (resultado.mensaje_conversacional_bot && /\b(falla|panne|pana|mantenci[oó]n|mantenimiento|taller|detenido)\b/i.test(resultado.mensaje_conversacional_bot)) {
        resultado.mensaje_conversacional_bot = null;
      }
    }
  }

  // Guardrail por software para combustible
  if (resultado) {
    const textoEntrante = (message || resultado.detalles_texto || "").toLowerCase();
    const tieneCombustible = textoEntrante.includes("combustible") || textoEntrante.includes("petroleo") || textoEntrante.includes("petróleo") || textoEntrante.includes("carga");
    const tieneFallaReal = textoEntrante.includes("pana") || textoEntrante.includes("roto") || textoEntrante.includes("averia") || textoEntrante.includes("falla mecanica") || textoEntrante.includes("falla eléctrica") || textoEntrante.includes("daño") || textoEntrante.includes("fuga") || textoEntrante.includes("malo") || textoEntrante.includes("desperfecto") || textoEntrante.includes("pinchado");
    
    if (tieneCombustible && !tieneFallaReal) {
      if (resultado.es_falla_critica) {
        console.log("[jornadaHandler] 🛡️ Guardrail: Desactivando es_falla_critica de Gemini (combustible).");
        resultado.es_falla_critica = false;
      }
      if (resultado.tipo_evento === "Detenido por Falla") {
        const esCierreJornada = sesion.estado_espera?.startsWith("ESPERANDO_CHECKOUT_");
        console.log(`[jornadaHandler] 🛡️ Guardrail: Cambiando tipo_evento a ${esCierreJornada ? "CIERRE" : "Disponible"}.`);
        resultado.tipo_evento = esCierreJornada ? "CIERRE" : "Disponible";
      }
      if (resultado.petroleo_litros === null || resultado.petroleo_litros === undefined) {
        resultado.petroleo_litros = 0;
      }
      if (resultado.mensaje_conversacional_bot && (resultado.mensaje_conversacional_bot.includes("falla") || resultado.mensaje_conversacional_bot.includes("pana") || resultado.mensaje_conversacional_bot.includes("operativo nuevamente"))) {
        resultado.mensaje_conversacional_bot = null;
      }
      // Corregir lectura asignada por error a final en lugar de combustible
      const esCierreExplicit = sesion.estado_espera?.startsWith("ESPERANDO_CHECKOUT_") || resultado.tipo_evento === "CIERRE";
      if (!esCierreExplicit) {
        if (resultado.horometro_final && !resultado.horometro_carga_combustible) {
          resultado.horometro_carga_combustible = resultado.horometro_final;
        }
        if (resultado.km_final && !resultado.km_carga_combustible) {
          resultado.km_carga_combustible = resultado.km_final;
        }
        resultado.horometro_final = null;
        resultado.km_final = null;
      }
    }
  }

  if (audio && resultado.detalles_texto && msgUsuarioC?.id) {
    await supabase
      .from("mensajes_chat")
      .update({ contenido: resultado.detalles_texto })
      .eq("id", msgUsuarioC.id);
  }

  // ¿Es cierre de jornada o estamos en algún sub-flujo de checkout?
  if (esFlujoCheckout) {
    const contextCierre = {
      ...ctx,
      resultadoIA: resultado,
      tipoSeguimiento,
      reporteActual
    };
    return await handleCierreFlow(contextCierre, res);
  }

  // ── REQUERIMIENTO 2.1: REGISTRO DE CARGA DE COMBUSTIBLE DURANTE LA JORNADA ──
  const { extraerCargaCombustible, registrarCargaCombustible } = await import("../services/combustibleService");
  const cargaInfoIntermedia = extraerCargaCombustible(message || resultado.detalles_texto || "");
  if (cargaInfoIntermedia.tieneCarga) {
    const regCarga = await registrarCargaCombustible(supabase, {
      reporteId: sesion.reporte_activo_id,
      personalId: personal.id,
      litros: cargaInfoIntermedia.litros,
      horaTexto: cargaInfoIntermedia.horaTexto,
      horaIso: cargaInfoIntermedia.horaIso,
      servicentro: "Terreno / Faena"
    });

    const horaDesc = cargaInfoIntermedia.horaTexto ? ` a las ${cargaInfoIntermedia.horaTexto}` : "";
    const msgConfirmacionCarga =
      `⛽ *Carga de Combustible Registrada* 🚜💨\n\n` +
      `• *Litros cargados:* ${cargaInfoIntermedia.litros} L${horaDesc}\n` +
      `• *Total acumulado en el turno:* ${regCarga.totalLitrosAcumulado} L\n\n` +
      `📌 Tu jornada continúa activa en *${reporteActual.equipos?.descripcion_equipo || "tu equipo"}*.`;

    await guardarMensajeChat(supabase, phoneClean, "model", msgConfirmacionCarga, "texto", sesion.reporte_activo_id);
    await enviarMensajeWhatsApp(jid, phoneClean, msgConfirmacionCarga, !!audio, geminiKey);
    return res.status(200).json({ success: true, action: "CARGA_COMBUSTIBLE_REGISTRADA" });
  }

  // === HITO INTERMEDIO ===
  const mapEstadoHitoDB = (est) => {
    if (est === "En Colacion") return "En Colacion";
    if (["Detenido por Falla", "Equipo Fuera de Servicio (Panne)", "Equipo en Mantención Programada"].includes(est)) return "Detenido por Falla";
    if (["Disponible", "CHECKIN", "Ralenti", "Esperando", "Equipo Disponible sin Operador"].includes(est)) return "Disponible";
    return "Trabajando";
  };
  const mapEstadoEquipoDB = (est) => {
    if (est === "En Colacion") return "En Colacion";
    if (["Detenido por Falla", "Equipo Fuera de Servicio (Panne)", "Equipo en Mantención Programada"].includes(est)) return "Detenido por Falla";
    if (["Disponible", "CHECKIN", "Ralenti", "Esperando", "Equipo Disponible sin Operador"].includes(est)) return "Disponible";
    return "Equipo Operativo";
  };

  const estadoHitoRaw = resultado.tipo_evento === "CHECKIN" ? "Disponible" : resultado.tipo_evento || "Trabajando";
  const estadoHito = mapEstadoHitoDB(estadoHitoRaw);

  const indicacionTexto = (resultado.detalles_texto || message || "Hito registrado").trim();
  let hitoInsertado = false;

  // --- FLUJO DEDICADO: DETENIDO POR FALLA ---
  if (estadoHito === "Detenido por Falla") {
    const rawTexto = (resultado.detalles_texto || message || "").trim();
    const sinKeywords = rawTexto
      .replace(/\b(el\s+)?equipo\s+(presenta|tiene|esta|está|con)?\s*(una)?\s*/gi, "")
      .replace(/\b(detenido\s+por\s+falla|detenido\s+por\s+pana|detenido\s+por\s+panne|en\s+panne|en\s+pana|falla\s+mecanica|falla\s+eléctrica|falla\s+electrica|falla|panne|pana|averia|avería|averiado|detenido|con\s+falla)\b/gi, "")
      .replace(/^[,\s.:;-]+|[,\s.:;-]+$/g, "")
      .trim();

    const tieneMotivoExplicito = sinKeywords.length >= 6;

    if (!tieneMotivoExplicito) {
      try {
        await supabase.schema("maquinaria").from("sesiones_whatsapp").update({
          estado_espera: "SESION_ABIERTA_INTERMEDIA",
          updated_at: new Date().toISOString()
        }).eq("id", sesion.id);
      } catch (eSes) {}

      if (reporteActual?.equipo_id) {
        await supabase.schema("maquinaria").from("equipos").update({
          estado_actual: "Detenido por Falla"
        }).eq("id", reporteActual.equipo_id);
      }

      await supabase.schema("maquinaria").from("eventos_jornada").insert({
        reporte_id: sesion.reporte_activo_id,
        estado_hito: "Detenido por Falla",
        hora_evento: new Date().toISOString(),
        nota_transcripcion: "🔴 Equipo marcado como Detenido por Falla (solicitando motivo al operador)"
      });

      try {
        if (reporteActual?.equipo_id) {
          await supabase.schema("maquinaria").from("historial_fallas_equipos").insert({
            equipo_id: reporteActual.equipo_id,
            reporte_id: sesion.reporte_activo_id,
            operador_id: personal.id,
            hora_inicio: new Date().toISOString(),
            motivo_falla: "Pendiente de detalle del operador",
            estado: "abierta"
          });
        }
      } catch (eHisto) {}

      const msgPedirMotivo =
        `🔴 *Equipo marcado como Detenido por Falla* ⚠️\n\n` +
        `Hola *${personal.nombre_completo}*, por favor indícanos por *audio o texto* el **motivo o detalle de la falla** que presenta el equipo (ej: manguera hidráulica cortada, recalentamiento, fuga de aire, alarma en tablero, etc.).\n\n` +
        `Esto quedará registrado en el reporte diario y se alertará de inmediato a tu supervisor y a mantención.`;

      await guardarMensajeChat(supabase, phoneClean, "model", msgPedirMotivo, "texto", sesion.reporte_activo_id);
      await enviarMensajeWhatsApp(jid, phoneClean, msgPedirMotivo, false, geminiKey);
      return res.status(200).json({ success: true, action: "ESPERANDO_MOTIVO_FALLA" });
    } else {
      const motivoFalla = sinKeywords;

      await supabase.schema("maquinaria").from("eventos_jornada").insert({
        reporte_id: sesion.reporte_activo_id,
        estado_hito: "Detenido por Falla",
        hora_evento: new Date().toISOString(),
        nota_transcripcion: `🔴 Falla reportada: ${motivoFalla}`
      });

      try {
        if (reporteActual?.equipo_id) {
          await supabase.schema("maquinaria").from("historial_fallas_equipos").insert({
            equipo_id: reporteActual.equipo_id,
            reporte_id: sesion.reporte_activo_id,
            operador_id: personal.id,
            hora_inicio: new Date().toISOString(),
            motivo_falla: motivoFalla,
            estado: "abierta"
          });
        }
      } catch (eHisto) {}

      try {
        const { data: repPrev } = await supabase
          .schema("maquinaria")
          .from("reportes_diarios")
          .select("observaciones")
          .eq("id", sesion.reporte_activo_id)
          .maybeSingle();
        const obsPrev = repPrev?.observaciones ? `${repPrev.observaciones} | ` : "";
        await supabase
          .schema("maquinaria")
          .from("reportes_diarios")
          .update({
            observaciones: `${obsPrev}[Falla ${formatFechaHoraChile()}]: ${motivoFalla}`
          })
          .eq("id", sesion.reporte_activo_id);
      } catch (eObs) {}

      if (reporteActual?.equipo_id) {
        await supabase.schema("maquinaria").from("equipos").update({
          estado_actual: "Detenido por Falla"
        }).eq("id", reporteActual.equipo_id);
      }

      if (reporteActual.supervisor_id) {
        const textoAlerta =
          `🚨 *ALERTA: EQUIPO DETENIDO POR FALLA* 🚨\n\n` +
          `🚜 *Equipo:* ${reporteActual.equipos?.descripcion_equipo || "Equipo"} (${formatEquipoLabel(reporteActual.equipos)})\n` +
          `👷‍♂️ *Operador:* ${personal.nombre_completo}\n` +
          `⚠️ *Motivo:* ${motivoFalla}\n` +
          `⏱️ *Hora:* ${formatFechaHoraChile()}\n\n` +
          `_El equipo ha sido marcado fuera de servicio. Se inició la cuantificación automática de horas de detención._`;
        await notificarSupervisor(supabase, reporteActual.supervisor_id, textoAlerta, geminiKey);
      }

      const msgConfirmacion =
        `🔴 *Falla Registrada en el Historial del Equipo* ⚠️\n\n` +
        `🛠️ *Motivo:* _"${motivoFalla}"_\n\n` +
        `Se ha alertado a tu supervisor y a mantención. Las horas de detención se están cuantificando automáticamente.\n\n` +
        `📌 *Cuando el equipo esté reparado y operativo nuevamente, avísanos indicando:*\n` +
        `• 🟢 *"Trabajando con [Especialidad]"*\n` +
        `• 🔵 *"Disponible"*`;

      await guardarMensajeChat(supabase, phoneClean, "model", msgConfirmacion, "texto", sesion.reporte_activo_id);
      await enviarMensajeWhatsApp(jid, phoneClean, msgConfirmacion, false, geminiKey);
      return res.status(200).json({ success: true, action: "FALLA_REGISTRADA_CON_MOTIVO" });
    }
  }

  if (estadoHito === "Trabajando" && resultado.especialidad_id) {
    const nowSantiago = new Date().toLocaleTimeString("sv-SE", { timeZone: "America/Santiago" });
    const hoy = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Santiago" });

    // Buscar bloques de planificación para hoy y priorizar el que coincida con la especialidad reportada
    const { data: bloquesHoy } = await supabase
      .from("planificacion_bloques_pod")
      .select("*, supervisor:supervisor_id(id, nombre_completo, whatsapp)")
      .eq("equipo_id", reporteActual.equipo_id)
      .eq("fecha", hoy)
      .order("hora_inicio", { ascending: true });

    const listaBloques = bloquesHoy || [];
    let bloque =
      listaBloques.find(
        (b) =>
          b.especialidad_id === resultado.especialidad_id &&
          b.hora_inicio <= nowSantiago &&
          b.hora_fin >= nowSantiago &&
          !b.actividad_id
      ) ||
      listaBloques.find(
        (b) =>
          b.especialidad_id === resultado.especialidad_id &&
          b.hora_inicio <= nowSantiago &&
          b.hora_fin >= nowSantiago
      ) ||
      listaBloques.find((b) => b.especialidad_id === resultado.especialidad_id && !b.actividad_id) ||
      listaBloques.find((b) => b.especialidad_id === resultado.especialidad_id) ||
      listaBloques.find((b) => b.hora_inicio <= nowSantiago && b.hora_fin >= nowSantiago) ||
      null;

    // Si el operador cambió a una especialidad que no tenía bloque en la grilla hoy, vincular al supervisor activo de esa especialidad en el proyecto
    if (!bloque || (bloque.especialidad_id && bloque.especialidad_id !== resultado.especialidad_id)) {
      const proyId = reporteActual?.equipos?.proyecto_actual_id || personal?.proyecto_actual_id || null;
      let qSup = supabase
        .from("personal")
        .select("id, nombre_completo, whatsapp, proyecto_actual_id")
        .eq("rol", "Supervisor")
        .eq("especialidad_id", resultado.especialidad_id)
        .eq("activo", true);
      if (proyId) qSup = qSup.eq("proyecto_actual_id", proyId);
      const { data: supsEsp } = await qSup.limit(1);
      const supMatch = supsEsp?.[0];

      if (supMatch) {
        const { data: nuevoBloque } = await supabase
          .from("planificacion_bloques_pod")
          .insert({
            fecha: hoy,
            equipo_id: reporteActual.equipo_id,
            especialidad_id: resultado.especialidad_id,
            supervisor_id: supMatch.id,
            hora_inicio: "08:00:00",
            hora_fin: "20:00:00",
          })
          .select("*, supervisor:supervisor_id(id, nombre_completo, whatsapp)")
          .single();
        if (nuevoBloque) bloque = nuevoBloque;
      }
    }

    if (bloque) {
      if (bloque.supervisor_id) {
        await supabase.schema("maquinaria").from("reportes_diarios").update({ supervisor_id: bloque.supervisor_id }).eq("id", sesion.reporte_activo_id);
      }
      if (bloque.actividad_id) {
        // Escenario 1: Actividad ya asignada en planificación (bloque.actividad_id)
        await supabase.schema("maquinaria").from("eventos_jornada").insert({
          reporte_id: sesion.reporte_activo_id,
          estado_hito: estadoHito,
          especialidad_id: resultado.especialidad_id,
          actividad_id: bloque.actividad_id,
          hora_evento: new Date().toISOString(),
          nota_transcripcion: `${indicacionTexto} (Actividad planificada: ${bloque.actividad_especifica})`,
          ...(resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined && {
            combustible_nivel_momento: resultado.combustible_nivel_porcentaje
          })
        });

        resultado.mensaje_conversacional_bot =
          `✅ *Indicación Registrada*\n` +
          `🟢 *Estado:* Trabajando en *${resultado.especialidad_detectada || "montaje"}*\n` +
          `📝 *Registro:* _"${indicacionTexto}"_\n` +
          `📋 *Actividad Planificada:* ${bloque.actividad_especifica}`;
        hitoInsertado = true;
      } else if (bloque.supervisor?.whatsapp) {
        // Escenario 2: Actividad vacía → preguntar al supervisor con lista de tareas programadas
        const { data: nuevoEvento } = await supabase
          .schema("maquinaria")
          .from("eventos_jornada")
          .insert({
            reporte_id: sesion.reporte_activo_id,
            estado_hito: estadoHito,
            especialidad_id: resultado.especialidad_id,
            hora_evento: new Date().toISOString(),
            nota_transcripcion: indicacionTexto,
            ...(resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined && {
              combustible_nivel_momento: resultado.combustible_nivel_porcentaje
            })
          })
          .select()
          .single();

        if (nuevoEvento) {
          const { tareasEnviadas } = await crearConsultaPendiente(supabase, {
            telefonoSupervisor: bloque.supervisor.whatsapp,
            planificacionId: bloque.id,
            especialidadId: bloque.especialidad_id,
            eventoOperadorId: nuevoEvento.id,
            geminiKey,
          });

          resultado.mensaje_conversacional_bot =
            `✅ *Indicación Registrada*\n` +
            `🟢 *Estado:* Trabajando en *${resultado.especialidad_detectada || "montaje"}*\n` +
            `📝 *Registro:* _"${indicacionTexto}"_\n\n` +
            `💬 Solicitando confirmación de actividad a tu supervisor *${bloque.supervisor.nombre_completo}*` +
            (tareasEnviadas.length > 0 ? ` con ${tareasEnviadas.length} opciones de tarea.` : ".");
          hitoInsertado = true;
        }
      }
    }
  }

  if (!hitoInsertado) {
    await supabase.schema("maquinaria").from("eventos_jornada").insert({
      reporte_id: sesion.reporte_activo_id,
      estado_hito: estadoHito,
      especialidad_id: resultado.especialidad_id || null,
      hora_evento: new Date().toISOString(),
      nota_transcripcion: indicacionTexto,
      ...(resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined && {
        combustible_nivel_momento: resultado.combustible_nivel_porcentaje
      })
    });
  }

  // Detección y registro de movimientos, izajes o producción reportados por el operador
  const metricasTexto = parseMetricasFallback(message || resultado.detalles_texto || "", resultado.especialidad_detectada || "");
  const izajesDetectados = resultado.izajes || metricasTexto.izajes_movimientos;
  const cantidadDetectada = resultado.cantidad_produccion || metricasTexto.cantidad_ejecutada;
  const unidadDetectada = resultado.unidad_produccion || metricasTexto.unidad || "un";

  if (izajesDetectados || cantidadDetectada) {
    const textoAvance = `📦 Avance reportado por operador: ${izajesDetectados ? `${izajesDetectados} izajes` : ""}${cantidadDetectada ? ` | ${cantidadDetectada} ${unidadDetectada}` : ""}${resultado.especialidad_detectada ? ` (${resultado.especialidad_detectada})` : ""}`.trim();
    await supabase.schema("maquinaria").from("eventos_jornada").insert({
      reporte_id: sesion.reporte_activo_id,
      estado_hito: "Trabajando",
      especialidad_id: resultado.especialidad_id || null,
      hora_evento: new Date().toISOString(),
      nota_transcripcion: textoAvance
    });
  }

  // Actualizar combustible si se mencionó
  const updatesReporte = {};
  if (resultado.petroleo_litros) updatesReporte.petroleo_litros = resultado.petroleo_litros;
  if (resultado.horometro_carga_combustible) updatesReporte.horometro_carga_combustible = resultado.horometro_carga_combustible;
  if (resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined) {
    updatesReporte.combustible_nivel_porcentaje = resultado.combustible_nivel_porcentaje;
  }

  // Cuantificar horas de detención y resolver fallas cuando el equipo pasa a Disponible / Trabajando
  let textoDetencionCuantificada = "";
  const esEstadoOperativo = estadoHito !== "Detenido por Falla";

  if (esEstadoOperativo && reporteActual?.equipo_id) {
    // Buscar si hay alguna falla abierta registrada para este equipo
    let fallaAbierta = null;
    try {
      const { data: fa } = await supabase
        .schema("maquinaria")
        .from("historial_fallas_equipos")
        .select("id, hora_inicio, motivo_falla, created_at")
        .eq("equipo_id", reporteActual.equipo_id)
        .eq("estado", "abierta")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      fallaAbierta = fa;
    } catch (eFa) {}

    const estabaEnFalla =
      !!fallaAbierta ||
      reporteActual.equipos?.estado_actual === "Detenido por Falla";

    if (estabaEnFalla) {
      // Buscar la hora de inicio de la detención
      let inicioMs = null;
      if (fallaAbierta?.hora_inicio) {
        inicioMs = new Date(fallaAbierta.hora_inicio).getTime();
      } else if (fallaAbierta?.created_at) {
        inicioMs = new Date(fallaAbierta.created_at).getTime();
      } else {
        const { data: ultFallaEv } = await supabase
          .schema("maquinaria")
          .from("eventos_jornada")
          .select("hora_evento")
          .eq("reporte_id", sesion.reporte_activo_id)
          .eq("estado_hito", "Detenido por Falla")
          .order("hora_evento", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (ultFallaEv?.hora_evento) {
          inicioMs = new Date(ultFallaEv.hora_evento).getTime();
        }
      }

      const ahoraMs = Date.now();
      const diffHoras = inicioMs ? Math.max(0, (ahoraMs - inicioMs) / (1000 * 60 * 60)) : 0;
      const horasNum = Number(diffHoras.toFixed(2));
      const tiempoTexto = diffHoras < (1 / 60)
        ? "menos de 1 minuto"
        : diffHoras < 1
        ? `${Math.max(1, Math.round(diffHoras * 60))} minutos`
        : `${diffHoras.toFixed(1)} horas`;

      textoDetencionCuantificada = `\n\n⏱️ *Fin de detención:* El equipo estuvo detenido *${tiempoTexto}* por falla. La falla ha sido resuelta y el equipo vuelve a estar disponible/operativo.`;

      // 1. Marcar fallas abiertas como resueltas en historial_fallas_equipos
      try {
        await supabase
          .schema("maquinaria")
          .from("historial_fallas_equipos")
          .update({
            hora_fin: new Date().toISOString(),
            horas_detencion: horasNum,
            estado: "resuelta"
          })
          .eq("equipo_id", reporteActual.equipo_id)
          .eq("estado", "abierta");
      } catch (eHisto) {
        console.warn("[jornadaHandler] Error cerrando historial_fallas_equipos:", eHisto.message);
      }

      // 2. Acumular horas de detención en el reporte diario
      try {
        const { data: repPrev } = await supabase
          .schema("maquinaria")
          .from("reportes_diarios")
          .select("horas_detencion, observaciones")
          .eq("id", sesion.reporte_activo_id)
          .maybeSingle();

        const horasPrev = Number(repPrev?.horas_detencion || 0);
        const obsPrev = repPrev?.observaciones ? `${repPrev.observaciones} | ` : "";
        const detalleMotivo = fallaAbierta?.motivo_falla && fallaAbierta.motivo_falla !== "Pendiente de detalle del operador"
          ? ` (${fallaAbierta.motivo_falla})`
          : "";

        updatesReporte.horas_detencion = Number((horasPrev + horasNum).toFixed(2));
        updatesReporte.observaciones = `${obsPrev}[Falla solucionada]: ${tiempoTexto} detenido${detalleMotivo}. Equipo operativo.`;
      } catch (eRep) {
        console.warn("[jornadaHandler] Error actualizando horas_detencion en reporte:", eRep.message);
      }

      // 3. Registrar evento de solución de falla
      try {
        await supabase
          .schema("maquinaria")
          .from("eventos_jornada")
          .insert({
            reporte_id: sesion.reporte_activo_id,
            estado_hito: estadoHito,
            hora_evento: new Date().toISOString(),
            nota_transcripcion: `🟢 Falla solucionada tras ${tiempoTexto} (${horasNum} hrs). Equipo operativo / disponible.`
          });
      } catch (eEvt) {}

      // 4. Alertar al supervisor de que el equipo superó la falla
      if (reporteActual?.supervisor_id) {
        try {
          await notificarSupervisor(
            supabase,
            reporteActual.supervisor_id,
            `🟢 *Alerta de Terreno - Falla Solucionada*\nEquipo: ${reporteActual.equipos ? formatEquipoLabel(reporteActual.equipos) : "Equipo"}\nOperador: ${personal.nombre_completo}\n\nEl equipo superó la detención (${tiempoTexto} de detención) y vuelve a estar *${estadoHito}*.`,
            geminiKey
          );
        } catch (eSup) {}
      }
    }
  }

  if (Object.keys(updatesReporte).length > 0) {
    await supabase
      .schema("maquinaria")
      .from("reportes_diarios")
      .update(updatesReporte)
      .eq("id", sesion.reporte_activo_id);
  }

  const eqUpdateHito = {};
  if (resultado.horometro_carga_combustible) {
    eqUpdateHito.ultimo_horometro = resultado.horometro_carga_combustible;
  }
  if (resultado.combustible_nivel_porcentaje !== null && resultado.combustible_nivel_porcentaje !== undefined) {
    eqUpdateHito.combustible_nivel_porcentaje = resultado.combustible_nivel_porcentaje;
  }
  if (estadoHito && estadoHito !== "CIERRE") {
    eqUpdateHito.estado_actual = mapEstadoEquipoDB(estadoHitoRaw);
  }
  if (Object.keys(eqUpdateHito).length > 0 && reporteActual?.equipo_id) {
    await supabase
      .schema("maquinaria")
      .from("equipos")
      .update(eqUpdateHito)
      .eq("id", reporteActual.equipo_id);
  }

  // Lógica de alertas de combustible crítico por autonomía
  const nivelCombustible = resultado.combustible_nivel_porcentaje;
  if (nivelCombustible !== null && nivelCombustible !== undefined) {
    if (tipoSeguimiento !== 'vehiculo' && nivelCombustible <= 25) {
      if (reporteActual?.supervisor_id) {
        await notificarSupervisor(
          supabase,
          reporteActual.supervisor_id,
          `⚠️ *ALERTA DE SUMINISTRO*:\nEl equipo crítico *${reporteActual.equipos ? formatEquipoLabel(reporteActual.equipos) : '—'}* reporta un nivel de combustible del *${nivelCombustible}%*. Requiere reabastecimiento en frente de trabajo. 📍 Coordenadas listas.`
        );
      }
    } else if (tipoSeguimiento === 'vehiculo' && nivelCombustible <= 50) {
      await enviarMensajeWhatsApp(jid, phoneClean,
        `💡 *Recordatorio de Turno*: Detectamos que el estanque de la camioneta va en *${nivelCombustible}%*. Recuerda pasar por el patio de combustibles central o servicentro autorizado antes de entregar el vehículo al relevo. ¡Gracias!`,
        !!audio,
        geminiKey
      );
    }
  }

  const iconosEstado = {
    Trabajando: "🟢",
    Disponible: "🔵",
    "En Colacion": "🟡",
    "Detenido por Falla": "🔴",
  };

  const labelEstadoMostrar =
    estadoHitoRaw === "Ralenti" ? "En Ralentí" :
    estadoHitoRaw === "Equipo Fuera de Servicio (Panne)" ? "En Panne / Detenido por Falla" :
    estadoHito;

  const tagEspecialidad = resultado.especialidad_detectada ? ` — *${resultado.especialidad_detectada}*` : "";

  const baseConfirmacion = (resultado.mensaje_conversacional_bot
    || `✅ *Indicación Registrada*\n${iconosEstado[estadoHito] || "⚪"} *Estado:* ${labelEstadoMostrar}${tagEspecialidad}\n📝 *Registro:* _"${indicacionTexto}"_`) + textoDetencionCuantificada;

  const confirmacion = baseConfirmacion;

  await guardarMensajeChat(supabase, phoneClean, "model", confirmacion, "texto", sesion.reporte_activo_id);
  await enviarMensajeWhatsApp(jid, phoneClean, confirmacion, !!audio, geminiKey);

  // Alerta si es falla
  if (estadoHito === "Detenido por Falla" || resultado.es_falla_critica) {
    const { data: rpt } = await supabase
      .from("reportes_diarios")
      .select("supervisor_id, equipos(codigo_interno, patente)")
      .eq("id", sesion.reporte_activo_id)
      .maybeSingle();

    if (rpt?.supervisor_id) {
      await notificarSupervisor(
        supabase,
        rpt.supervisor_id,
        `🔴 Alerta de Terreno - Equipo ${formatEquipoLabel(rpt.equipos)}\nOperador: ${personal.nombre_completo}\n\nReportó: ${resultado.detalles_texto || "Falla técnica"}`
      );
    }
  }

  return res.status(200).json({ success: true, action: "HITO_REGISTRADO" });
}

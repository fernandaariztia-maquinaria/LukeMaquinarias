import { createAdminClient } from "../../lib/supabase-server";
import { projectAccess, limitProjects, projectWithin } from "../../lib/web-access-server";

const BRIDGE_URL = process.env.WA_BRIDGE_URL || "http://localhost:4000/equipos";

async function enviarMensaje(phone, texto) {
  try {
    const formattedNum = phone.includes("@")
      ? phone
      : `${phone.replace(/[^0-9]/g, "")}@s.whatsapp.net`;

    const bridgeSecret = process.env.WA_BRIDGE_SECRET;
    await fetch(`${BRIDGE_URL}/send`, {
      method: "POST",
      headers: { 
        "Content-Type": "application/json",
        ...(bridgeSecret ? { "x-wa-bridge-secret": bridgeSecret } : {})
      },
      body: JSON.stringify({ to: formattedNum, text: texto }),
    });
  } catch (err) {
    console.error("[api/registros] Error enviando WhatsApp de notificación:", err.message);
  }
}

export default async function handler(req, res) {
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", ["GET", "POST"]);
    return res.status(405).json({ success: false, message: "Método no permitido" });
  }
  const supabase = createAdminClient();
  const access = await projectAccess(req, res, supabase, {roles: ["Administrador", "Jefe de Area"]});
  if (!access) return;
  const { actor, projectIds } = access;

  const esJefeDeArea = actor.rol === "Jefe de Area";
  const proyectoDelJefe = actor.proyecto_actual_id;
  if (esJefeDeArea && !proyectoDelJefe) {
    return res.status(403).json({ success: false, error: "Tu cuenta requiere un proyecto asignado" });
  }

  if (req.method === "GET") {
    const proyecto_id = esJefeDeArea ? proyectoDelJefe : req.query.proyecto_id;

    try {
      let query = supabase
        .from("registros_pendientes")
        .select("*")
        .not("nombre_completo", "is", null)
        .order("created_at", { ascending: false });

      if (proyecto_id && proyecto_id !== "null" && proyecto_id !== "undefined") {
        query = query.eq("proyecto_id", proyecto_id);
      }

      const { data, error } = await limitProjects(query, "proyecto_id", projectIds);

      if (error) throw error;
      return res.status(200).json({ success: true, data });
    } catch (e) {
      console.error("[api/registros] Error al obtener registros:", e.message);
      return res.status(500).json({ success: false, error: e.message });
    }
  }

  if (req.method === "POST") {
    const {
      action, id, rut, nombre_completo, rol_solicitado, nota_rechazo,
      proyecto_actual_id
    } = req.body || {};

    const proyectoAsignado = esJefeDeArea ? proyectoDelJefe : (proyecto_actual_id || null);

    if (!id || !action) {
      return res.status(400).json({ success: false, message: "Falta id o action en el body" });
    }

    try {
      // 1. Obtener la solicitud actual
      const { data: registro, error: errGet } = await supabase
        .from("registros_pendientes")
        .select("*")
        .eq("id", id)
        .maybeSingle();

      if (errGet || !registro || !projectWithin(projectIds, registro.proyecto_id) || (esJefeDeArea && registro.proyecto_id !== proyectoDelJefe)) {
        return res.status(404).json({ success: false, message: "Solicitud no encontrada" });
      }

      if (action === "aprobar") {
        if (!rut || !rut.trim()) {
          return res.status(400).json({ success: false, message: "El RUT es obligatorio para aprobar" });
        }

        if (!projectWithin(projectIds, proyectoAsignado)) return res.status(403).json({ success: false, error: "Obra no autorizada" });
        const nombreFinal = nombre_completo || registro.nombre_completo;
        const rolFinal = rol_solicitado || registro.rol_solicitado || "Operador";
        if (!["Operador", "Supervisor", "Rigger", "Jefe de Area"].includes(rolFinal)) {
          return res.status(400).json({ success: false, error: "Rol no válido para solicitudes por WhatsApp" });
        }

        // A. Verificar si el RUT ya existe en la base de datos (activo o inactivo)
        const cleanRut = rut.trim();
        const { data: existente, error: errPersonal } = await supabase
          .from("personal")
          .select("id, rol, proyecto_actual_id")
          .eq("rut", cleanRut)
          .maybeSingle();
        if (errPersonal) throw errPersonal;
        if (existente && (!projectWithin(projectIds, existente.proyecto_actual_id) ||
            (esJefeDeArea && (existente.rol === "Administrador" || existente.proyecto_actual_id !== proyectoDelJefe)))) {
          return res.status(403).json({ success: false, error: "La ficha requiere revisión de un administrador general" });
        }

        let errUpsert;
        if (existente) {
          // Si ya existe (inactivo o activo), lo actualizamos y lo reactivamos
          const { error } = await supabase
            .from("personal")
            .update({
              nombre_completo: nombreFinal.trim(),
              whatsapp: registro.whatsapp,
              rol: rolFinal,
              activo: true, // Reactivar
              proyecto_actual_id: proyectoAsignado
            })
            .eq("id", existente.id);
          errUpsert = error;
        } else {
          // Si no existe, hacemos la inserción normal
          const { error } = await supabase
            .from("personal")
            .insert({
              rut: cleanRut,
              nombre_completo: nombreFinal.trim(),
              whatsapp: registro.whatsapp,
              rol: rolFinal,
              activo: true,
              proyecto_actual_id: proyectoAsignado
            });
          errUpsert = error;
        }

        if (errUpsert) {
          console.error("[api/registros] Error guardando personal (upsert):", errUpsert.message);
          return res.status(500).json({ success: false, error: `Error al guardar personal: ${errUpsert.message}` });
        }

        // B. Actualizar solicitud
        const { error: errUpdate } = await supabase
          .from("registros_pendientes")
          .update({
            estado: "aprobado",
            nombre_completo: nombreFinal,
            rol_solicitado: rolFinal
          })
          .eq("id", id);

        if (errUpdate) throw errUpdate;

        // C. Enviar WhatsApp de bienvenida
        const mensajeBienvenida = `👷‍♂️ *¡Tu solicitud ha sido Aprobada!* 🎉\n\nHola *${nombreFinal}*, el Administrador ha aprobado tu registro como *${rolFinal}* en LukeEquipos.\n\nPara iniciar tu jornada diaria, por favor escanea el código QR del equipo o escribe:\n\n*REPORTE:CODIGO_EQUIPO*\n\nEjemplo: REPORTE:EIMI00387`;
        await enviarMensaje(registro.whatsapp, mensajeBienvenida);

        return res.status(200).json({ success: true, message: "Solicitud aprobada y personal creado" });
      }

      if (action === "rechazar") {
        // A. Actualizar solicitud
        const { error: errUpdate } = await supabase
          .from("registros_pendientes")
          .update({
            estado: "rechazado",
            nota_rechazo: nota_rechazo || "No cumple con los requisitos."
          })
          .eq("id", id);

        if (errUpdate) throw errUpdate;

        // B. Enviar WhatsApp de rechazo
        const mensajeRechazo = `❌ *Solicitud de Registro Rechazada*\n\nHola *${registro.nombre_completo || "Usuario"}*, tu solicitud de registro en LukeEquipos ha sido rechazada por el Administrador.\n\n*Motivo:* ${nota_rechazo || "No cumple con los requisitos de la faena."}\n\nSi deseas volver a solicitar el registro, puedes responder a este chat indicando tu *Nombre Completo*.`;
        await enviarMensaje(registro.whatsapp, mensajeRechazo);

        return res.status(200).json({ success: true, message: "Solicitud rechazada" });
      }

      return res.status(400).json({ success: false, message: "Acción no válida. Usar 'aprobar' o 'rechazar'" });
    } catch (e) {
      console.error("[api/registros] Error en procesamiento:", e.message);
      return res.status(500).json({ success: false, error: e.message });
    }
  }

}

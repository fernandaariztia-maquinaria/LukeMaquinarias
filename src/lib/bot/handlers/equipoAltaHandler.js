import { randomBytes } from "node:crypto";
import { enviarMensajeWhatsApp } from "../services/messageService.js";

const start = /^alta\s+(?:de\s+)?equipo\b[\s:.,-]*/i;
const confirmationCommand = /^confirmar\s+alta\b/i;
const confirm = /^confirmar\s+alta\s+([0-9a-f]{8})[.!]?$/i;
const cancel = /^cancelar\s+alta[.!]?$/i;
const collapse = value => value.replace(/\s+/g, " ").trim();
const instructions = "Envía un audio con: Alta de equipo, código interno [código], descripción [equipo], patente [patente si aplica] y proveedor [nombre].";

export function extraerDatosAlta(texto) {
  const body = texto.replace(start, "");
  const labels = [...body.matchAll(/\b(c[oó]digo(?:\s+interno)?|descripci[oó]n|patente|proveedor|obra(?=\s*:?\s*EIMI\s*\d))\b\s*:?\s*/giu)];
  const fields = new Map();
  for (const [index, label] of labels.entries()) {
    const key = label[1].normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/\s+/)[0];
    if (fields.has(key)) return null;
    const value = body.slice(label.index + label[0].length, labels[index + 1]?.index)
      .replace(/[.,;:\s]+$/, "").replace(/\s+(?:y|con)\s*$/i, "").trim();
    fields.set(key, collapse(value));
  }
  const codigo = fields.get("codigo")?.toUpperCase().replace(/\s*[-–]\s*/g, "-").replace(/\s/g, "");
  const descripcion = fields.get("descripcion") || "";
  const proveedor = fields.get("proveedor") ?? "EIMISA";
  const patente = fields.get("patente")?.toUpperCase().replace(/[\s.-]/g, "") ?? null;
  if (!/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(codigo || "") || descripcion.length < 3 || descripcion.length > 160
    || !proveedor || proveedor.length > 80 || (patente !== null && !/^[A-Z]{2,4}[0-9]{2,4}$/.test(patente))
    || (/\bcami[oó]n\b/i.test(descripcion) && !patente)) return null;
  const obra = fields.get("obra")?.replace(/\s+/g, "").toUpperCase();
  return { codigo_interno: codigo, descripcion, patente, proveedor, ...(obra ? { obra } : {}) };
}

export async function handleEquipoAlta(ctx, res, transcript, bridgeAuthenticated) {
  const texto = transcript.trim();
  const confirmation = texto.match(confirm);
  const confirming = confirmationCommand.test(texto);
  const canceling = cancel.test(texto);
  if (!start.test(texto) && !confirming && !canceling) return false;

  const { supabase, personal, jid, phoneClean, audio } = ctx;
  const reply = async (msg, action) => {
    await enviarMensajeWhatsApp(jid, phoneClean, msg);
    res.status(200).json({ success: true, action });
    return true;
  };

  if (jid.endsWith("@g.us")) {
    res.status(200).json({ success: true, action: "ALTA_REQUIERE_CHAT_PRIVADO" });
    return true;
  }
  if (!bridgeAuthenticated || personal.rol !== "Administrador" || !personal.proyecto_actual_id) {
    return reply("El alta por WhatsApp requiere una cuenta de Administrador con una obra asignada.", "ALTA_NO_AUTORIZADA");
  }
  if (audio && (confirming || canceling)) {
    return reply("Para confirmar o cancelar, envía por texto el comando del resumen.", "ALTA_REQUIERE_TEXTO");
  }
  if (confirming && !confirmation) {
    return reply("Copia el comando CONFIRMAR ALTA y el código de ocho caracteres del resumen.", "ALTA_CONFIRMACION_INCOMPLETA");
  }

  if (confirmation) {
    const { data, error } = await supabase.rpc("confirmar_alta_equipo_whatsapp", {
      p_personal: personal.id, p_confirmacion: confirmation[1].toUpperCase(),
    });
    if (error) throw error;
    const responses = {
      creado: "Equipo registrado en tu obra. Puedes buscarlo por código o patente en Equipos.",
      duplicado: "Ya existe un equipo con ese código o patente. Revisa la lista antes de intentar otra alta.",
      obra_cambiada: "Tu obra cambió desde que se preparó el alta. Envía una nueva solicitud.",
      sin_permiso: "Tu cuenta ya no tiene permiso para registrar el equipo.",
      sin_confirmacion: "Ese código de confirmación venció, ya fue usado o no corresponde a tu solicitud.",
    };
    return reply(responses[data] || "No se pudo registrar el equipo.", data === "creado" ? "ALTA_CONFIRMADA" : "ALTA_NO_REGISTRADA");
  }

  const pending = supabase.from("altas_equipos_whatsapp");
  if (canceling) {
    const { error } = await pending.delete().eq("personal_id", personal.id);
    if (error) throw error;
    return reply("Solicitud de alta cancelada.", "ALTA_CANCELADA");
  }

  const fields = extraerDatosAlta(texto);
  if (!fields) return reply(instructions, "ALTA_FALTAN_DATOS");
  const { obra, ...datosEquipo } = fields;
  if (obra && obra !== personal.proyectos?.codigo_cc?.toUpperCase()) {
    return reply("Solo puedes registrar equipos en tu obra asignada. Revisa el código de obra y vuelve a enviar el alta.", "ALTA_OBRA_NO_AUTORIZADA");
  }
  const code = randomBytes(4).toString("hex").toUpperCase();
  const { error } = await pending.upsert({
    personal_id: personal.id,
    proyecto_id: personal.proyecto_actual_id,
    confirmacion: code,
    vence_en: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    ...datosEquipo,
  }, { onConflict: "personal_id" });
  if (error) throw error;

  const project = personal.proyectos?.nombre_proyecto || "tu obra asignada";
  return reply(`Revisa el alta en ${project}.\nCódigo: ${fields.codigo_interno}\nEquipo: ${fields.descripcion}\nPatente: ${fields.patente || "Sin patente"}\nProveedor: ${fields.proveedor}\n\nSi está correcto, escribe CONFIRMAR ALTA ${code}. Tienes 15 minutos. Para descartarlo, escribe CANCELAR ALTA.`, "ALTA_PENDIENTE");
}

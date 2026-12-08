import { randomBytes } from "node:crypto";
import { PASSWORD_RESET_URL } from "../../auth-return-url.js";
import { createInviteMailer } from "../../invite-email.js";
import { ADMIN_GENERAL_EMAIL } from "../../web-access.js";
import { enviarMensajeWhatsApp } from "../services/messageService.js";

const begin = /^(?:crear\s+(?:un\s+)?usuario|alta\s+(?:de\s+)?personal)\b[\s.,:-]*/i;
const cancel = /^cancelar\s+usuario[.!]?$/i;
const confirm = /^confirmar\s+usuario\s+([0-9a-f]{8})[.!]?$/i;
const norm = value => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const roles = new Map([["operador", "Operador"], ["supervisor", "Supervisor"], ["rigger", "Rigger"], ["jefe de area", "Jefe de Area"]]);
const labels = /\b(nombre(?:\s+completo)?|rut|whatsapp|rol|obra|correo)\b\s*:?\s*/giu;

function readFields(text) {
  const matches = [...text.matchAll(labels)];
  if (!matches.length || matches[0].index !== 0) return null;
  return Object.fromEntries(matches.map((match, i) => [norm(match[1]).split(/\s+/)[0],
    text.slice(match.index + match[0].length, matches[i+1]?.index)
      .replace(/[\s.,;:]+$/, "").replace(/\s+y\s*$/i, "").trim()]));
}

function validRut(value) {
  const clean = value.toUpperCase().replace(/[\s.-]/g, "");
  if (!/^\d{7,8}[0-9K]$/.test(clean)) return null;
  const body = clean.slice(0, -1);
  const sum = [...body].reverse().reduce((total, digit, i) => total + Number(digit) * (2 + i % 6), 0);
  const check = 11 - sum % 11;
  if (clean.at(-1) !== (check === 11 ? "0" : check === 10 ? "K" : String(check))) return null;
  return `${body.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}-${clean.at(-1)}`;
}

function validEmail(value) {
  const email = norm(value).replace(/\barroba\b/g, "@").replace(/\bpunto\b/g, ".").replace(/\s/g, "");
  return email !== ADMIN_GENERAL_EMAIL && /^[^<>\s@,;]+@[^<>\s@,;]+\.[^<>\s@,;]+$/.test(email) && email.length <= 254 ? email : null;
}

function validateFields(fields) {
  const number = fields.whatsapp?.replace(/[\s()+-]/g, "");
  const values = {
    nombre: fields.nombre?.length >= 3 && fields.nombre.length <= 100 ? fields.nombre : null,
    rut: fields.rut ? validRut(fields.rut) : null,
    whatsapp: /^(?:56)?9\d{8}$/.test(number || "") ? `56${number.slice(-9)}` : null,
    rol: fields.rol ? roles.get(norm(fields.rol)) : null,
    obra: fields.obra?.toUpperCase(),
    correo: fields.correo ? validEmail(fields.correo) : null,
  };
  return Object.fromEntries(Object.keys(fields).map(key => [key, values[key] || null]));
}

async function notifyWebAccess(supabase, email) {
  try {
    const mailer = createInviteMailer();
    const { data, error } = await supabase.auth.admin.generateLink({ type: "invite", email, options: { redirectTo: PASSWORD_RESET_URL } });
    if (["email_exists", "user_already_exists"].includes(error?.code)) {
      return "La cuenta web ya existe. Comparte https://equipos.lukeapp.cl/admin-maquinaria con la persona.";
    }
    if (error || !data?.properties?.hashed_token) throw error || new Error("Invitación sin código");
    await mailer.send(email, data.properties.hashed_token);
    return "Se envió la invitación web de LukeEquipos.";
  } catch (error) {
    console.error("[personalAlta] Invitación fallida:", error.code || error.name);
    return "La ficha quedó guardada. Reintenta el envío desde Personal → Dar acceso web.";
  }
}

export async function handlePersonalAlta(ctx, res, transcript, bridgeAuthenticated) {
  const texto = transcript.trim();
  const starting = begin.test(texto);
  const finishing = /^confirmar\s+usuario\b/i.test(texto);
  const canceling = cancel.test(texto);
  const body = starting ? texto.replace(begin, "") : texto;
  const fields = readFields(body);
  const answer = norm(texto.replace(/[.!?¿]/g, "")).trim();
  const yesOrNo = ["si", "no"].includes(answer);
  const explicit = starting || finishing || canceling;
  if (!explicit && !fields && !yesOrNo) return false;

  const { supabase, personal, jid, phoneClean, audio } = ctx;
  const reply = async (message, action) => {
    if (!jid.endsWith("@g.us")) await enviarMensajeWhatsApp(jid, phoneClean, message);
    res.status(200).json({ success: true, action });
    return true;
  };
  if (!bridgeAuthenticated || personal.rol !== "Administrador" || jid.endsWith("@g.us")) {
    return explicit ? reply("El alta directa de Personal está disponible para administradores en un chat privado.", "PERSONAL_ALTA_NO_AUTORIZADA") : false;
  }

  const drafts = supabase.from("altas_personal_whatsapp");
  let pending;
  if (!starting) {
    const { data, error } = await drafts.select("proyecto_id, etapa, datos, confirmacion")
      .eq("administrador_id", personal.id).gt("vence_en", new Date().toISOString()).maybeSingle();
    if (error) throw error;
    pending = data;
    if (!pending) return explicit ? reply("No hay un alta pendiente. Escribe o di «Crear usuario» para comenzar.", "PERSONAL_ALTA_SIN_BORRADOR") : false;
  }

  if (canceling) {
    const { error } = await drafts.delete().eq("administrador_id", personal.id);
    if (error) throw error;
    return reply("Alta de Personal cancelada.", "PERSONAL_ALTA_CANCELADA");
  }
  if (finishing) {
    const code = texto.match(confirm)?.[1]?.toUpperCase();
    if (audio || !code || pending.etapa !== "confirmar" || pending.confirmacion !== code) {
      return reply("Copia por texto el comando de confirmación del resumen.", "PERSONAL_ALTA_CONFIRMACION_INCORRECTA");
    }
    const { data, error } = await supabase.rpc("confirmar_alta_personal_whatsapp", { p_administrador: personal.id, p_confirmacion: code });
    if (error) throw error;
    if (data === "duplicado") return reply("El RUT, WhatsApp o correo ya está vinculado a una ficha. Revísala en Personal.", "PERSONAL_ALTA_DUPLICADA");
    if (data !== "creado") return reply("El alta venció o tu autorización de obra cambió. Inicia una nueva solicitud.", "PERSONAL_ALTA_NO_REGISTRADA");
    const result = pending.datos.web ? await notifyWebAccess(supabase, pending.datos.correo) : "La persona quedó habilitada según su ficha y rol.";
    return reply(`Ficha de Personal guardada. ${result}`, "PERSONAL_ALTA_CONFIRMADA");
  }

  const data = { ...pending?.datos, ...validateFields(fields || {}) };
  const projectCode = personal.proyectos?.codigo_cc?.toUpperCase();
  if (!personal.proyecto_actual_id && data.obra) {
    return reply("Tu perfil de administrador no tiene una obra autorizada. El Administrador General puede seleccionar la obra y completar el alta desde Personal.", "PERSONAL_ALTA_SIN_ALCANCE");
  }
  if (data.obra && data.obra !== projectCode) {
    return reply(projectCode ? `Tu obra autorizada es ${projectCode}. Revisa el código que indicaste.` : "No se pudo verificar el código de tu obra. Consulta al Administrador General.", "PERSONAL_ALTA_OBRA_DISTINTA");
  }

  const save = async (etapa, message, action, confirmation = null) => {
    const { error } = await drafts.upsert({ administrador_id: personal.id, proyecto_id: personal.proyecto_actual_id,
      etapa, datos: data, confirmacion: confirmation, vence_en: new Date(Date.now() + 15 * 60 * 1000).toISOString() }, { onConflict: "administrador_id" });
    if (error) throw error;
    return reply(message, action);
  };

  const missing = ["nombre", "rut", "whatsapp", "rol"].filter(key => !data[key]);
  if (!personal.proyecto_actual_id) missing.push("obra (código EIMI)");
  if (missing.length) {
    if (!starting && !fields) return false;
    return save("datos", `Para crear la ficha, envía los datos con su etiqueta. Falta o debes revisar: ${missing.join(", ")}. Roles: Operador, Supervisor, Rigger o Jefe de Área.`, "PERSONAL_ALTA_DATOS");
  }
  if (pending?.etapa === "acceso" && yesOrNo) {
    data.web = answer === "si";
  }
  if (typeof data.web !== "boolean") {
    return save("acceso", "Los datos de la ficha son válidos. ¿Le darás acceso web a LukeEquipos? Responde Sí o No.", "PERSONAL_ALTA_PREGUNTA_ACCESO");
  }
  if (data.web && !data.correo) {
    return save("correo", "Indica el correo de la persona. Ejemplo: correo nombre@empresa.cl.", "PERSONAL_ALTA_PIDE_CORREO");
  }
  if (pending?.etapa === "confirmar" && !fields) return false;

  const code = randomBytes(4).toString("hex").toUpperCase();
  const webLabel = data.web ? `Sí, ${data.correo}` : "No";
  return save("confirmar", `Revisa la ficha antes de guardar.\nNombre: ${data.nombre}\nRUT: ${data.rut}\nWhatsApp: ${data.whatsapp}\nRol: ${data.rol}\nObra: ${projectCode || "tu obra asignada"}\nAcceso web: ${webLabel}\n\nEscribe CONFIRMAR USUARIO ${code} o CANCELAR USUARIO.`, "PERSONAL_ALTA_PENDIENTE", code);
}

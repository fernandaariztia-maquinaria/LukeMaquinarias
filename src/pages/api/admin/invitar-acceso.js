import { PASSWORD_RESET_URL } from "../../../lib/auth-return-url";
import { createInviteMailer } from "../../../lib/invite-email";
import { createAdminClient } from "../../../lib/supabase-server";
import { projectAccess, limitProjects } from "../../../lib/web-access-server";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    return res.status(405).json({ success: false, message: "Método no permitido" });
  }

  const supabase = createAdminClient();
  const access = await projectAccess(req, res, supabase, { roles: ["Administrador"] });
  if (!access) return;

  const { personal_id, email } = req.body || {};

  if (!personal_id || typeof email !== "string" || !email.trim()) {
    return res.status(400).json({ success: false, message: "Falta personal_id o email" });
  }

  const cleanEmail = email.trim().toLowerCase();
  if (!/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(cleanEmail)) {
    return res.status(400).json({ success: false, message: "Ingresa un correo válido" });
  }

  try {
    const lookup = supabase
      .from("personal")
      .select("id")
      .eq("id", personal_id)
      .eq("activo", true);
    const { data: persona, error: errLookup } = await limitProjects(lookup, "proyecto_actual_id", access.projectIds).maybeSingle();

    if (errLookup) throw errLookup;
    if (!persona) {
      return res.status(404).json({ success: false, error: "No se encontró una ficha de personal activa" });
    }

    const { data: estados, error: estadoError } = await supabase.rpc("estado_acceso_web_personal", { p_personal_ids: [persona.id] });
    if (estadoError) throw estadoError;
    if (estados?.[0]?.estado === "activo") {
      return res.status(409).json({ success: false, error: "Esta ficha ya tiene acceso web activo. Comparte el enlace de ingreso." });
    }

    const mailer = createInviteMailer();
    const { data: invitation, error: errInvite } = await supabase.auth.admin.generateLink({
      type: "invite",
      email: cleanEmail,
      options: { redirectTo: PASSWORD_RESET_URL },
    });

    if (errInvite) {
      if (errInvite.code === "email_exists" || errInvite.code === "user_already_exists") {
        return res.status(409).json({ success: false, error: "El correo ya tiene una cuenta activa. Para crear otra contraseña, usa la recuperación desde el ingreso." });
      }
      throw errInvite;
    }
    const tokenHash = invitation?.properties?.hashed_token;
    if (!tokenHash) throw new Error("Supabase no entregó el código de invitación");

    const update = supabase
      .from("personal")
      .update({ email: cleanEmail })
      .eq("id", personal_id)
      .eq("activo", true)
      .select("id");
    const { data: updated, error: errUpdate } = await limitProjects(update, "proyecto_actual_id", access.projectIds).maybeSingle();

    if (errUpdate || !updated) {
      return res.status(500).json({
        success: false,
        error: "No se pudo vincular el correo a una ficha de personal activa."
      });
    }

    await mailer.send(cleanEmail, tokenHash);
    return res.status(200).json({ success: true, message: "Invitación de acceso web enviada" });
  } catch (e) {
    console.error("[api/admin/invitar-acceso] Error:", e.code || e.name);
    return res.status(502).json({ success: false, error: "No pudimos enviar la invitación de LukeEquipos. Puedes volver a intentarlo." });
  }
}

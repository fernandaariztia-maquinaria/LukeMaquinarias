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

  const { personal_id, email, redirectTo } = req.body || {};

  if (!personal_id || typeof email !== "string" || !email.trim()) {
    return res.status(400).json({ success: false, message: "Falta personal_id o email" });
  }

  const cleanEmail = email.trim().toLowerCase();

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

    const { error: errInvite } = await supabase.auth.admin.inviteUserByEmail(cleanEmail, {
      redirectTo: redirectTo || undefined
    });

    if (errInvite) {
      return res.status(400).json({ success: false, error: errInvite.message });
    }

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
        error: "Se envió la invitación. Falta vincular el correo a una ficha de personal activa."
      });
    }

    return res.status(200).json({ success: true, message: "Invitación de acceso web enviada" });
  } catch (e) {
    console.error("[api/admin/invitar-acceso] Error:", e.message);
    return res.status(500).json({ success: false, error: e.message });
  }
}

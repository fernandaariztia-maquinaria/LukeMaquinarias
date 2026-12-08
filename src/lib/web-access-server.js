import { ADMIN_GENERAL_EMAIL, authorizedProjects } from "./web-access";
import { validResourceSignature } from "./report-access-link";

export async function authorizeWebAccess(req, res, supabase, { roles } = {}) {
  const token = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) {
    res.status(401).json({ success: false, error: "Inicia sesión para continuar" });
    return false;
  }

  const { data, error: authError } = await supabase.auth.getUser(token);
  const email = data?.user?.email?.trim().toLowerCase();
  if (authError || !email) {
    res.status(401).json({ success: false, error: "Sesión inválida o vencida" });
    return false;
  }
  if (email === ADMIN_GENERAL_EMAIL) return { rol: "Administrador", proyecto_actual_id: null, projectIds: null };

  const { data: persona, error } = await supabase
    .from("personal")
    .select("rol, proyecto_actual_id")
    .eq("email", email)
    .eq("activo", true)
    .maybeSingle();

  if (error) {
    res.status(500).json({ success: false, error: "No se pudieron verificar los permisos" });
    return false;
  }
  if (!persona || (roles && !roles.includes(persona.rol))) {
    res.status(403).json({ success: false, error: "Tu cuenta no tiene permiso para esta operación" });
    return false;
  }
  return { ...persona, projectIds: authorizedProjects(email, persona.proyecto_actual_id) };
}

export function projectWithin(projectIds, projectId) {
  return projectIds === null || projectIds.includes(projectId);
}

export async function projectAccess(req, res, supabase, options = {}) {
  res.setHeader("Cache-Control", "private, no-store");
  const actor = await authorizeWebAccess(req, res, supabase, options);
  if (!actor) return null;
  const value = options.requested;
  const requested = typeof value === "string"
    ? value.split(",").map(id => id.trim()).filter(id => id && !["ALL", "null", "undefined"].includes(id))
    : [];
  if (Array.isArray(value) || actor.projectIds?.length === 0 ||
      requested.some(id => !projectWithin(actor.projectIds, id)) ||
      (options.globalOnly && actor.projectIds !== null)) {
    res.status(403).json({ success: false, error: "No tienes acceso a esa obra u operación" });
    return null;
  }
  return { actor, projectIds: requested.length ? requested : actor.projectIds };
}

export function limitProjects(query, column, projectIds) {
  if (!projectIds) return query;
  return projectIds.length === 1 ? query.eq(column, projectIds[0]) : query.in(column, projectIds);
}

export function limitHistoricalEquipment(query, projectIds) {
  return projectIds ? query.overlaps("proyectos_historial", projectIds) : query;
}

export async function availabilityAccess(req, res, supabase) {
  const { proyecto_id, exp, firma } = req.query;
  if (typeof proyecto_id === "string" &&
      /^[a-f0-9-]{36}$/i.test(proyecto_id) &&
      validResourceSignature("/pod-publico?proyecto_id=" + proyecto_id, exp, firma)) {
    res.setHeader("Cache-Control", "private, no-store");
    return { projectIds: [proyecto_id] };
  }
  return projectAccess(req, res, supabase, { requested: proyecto_id });
}

export async function requireProjectRecord(supabase, res, { table, id, projectIds, select = "id", column = "proyecto_actual_id" }) {
  if (projectIds === null) return true;
  if (typeof id !== "string" || !id) {
    res.status(400).json({ success: false, error: "Falta el identificador del registro" });
    return false;
  }
  const { data, error } = await limitProjects(supabase.from(table).select(select).eq("id", id), column, projectIds).maybeSingle();
  if (error || !data) {
    res.status(error ? 500 : 404).json({ success: false, error: error ? "No se pudo verificar la obra" : "Registro no encontrado" });
    return false;
  }
  return true;
}

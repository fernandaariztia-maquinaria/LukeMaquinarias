import { createHmac, timingSafeEqual } from "node:crypto";

function digest(resource, expires) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("Falta la clave del servicio de reportes");
  return createHmac("sha256", key).update(`luke-resource:${resource}:${expires}`).digest("hex");
}

export function signedResourcePath(resource) {
  const expires = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
  return `${resource}${resource.includes("?") ? "&" : "?"}exp=${expires}&firma=${digest(resource, expires)}`;
}

export function validResourceSignature(resource, expires, signature) {
  if (typeof expires !== "string" || !/^\d{10}$/.test(expires) ||
      typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature) ||
      Number(expires) <= Date.now() / 1000) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(digest(resource, expires), "hex"));
}

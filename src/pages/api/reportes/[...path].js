import fs from "node:fs";
import path from "node:path";
import { createAdminClient } from "../../../lib/supabase-server";
import { projectAccess, requireProjectRecord } from "../../../lib/web-access-server";
import { validResourceSignature } from "../../../lib/report-access-link";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).json({ error: "Método no permitido" });
  }

  const { path: parts, exp, firma } = req.query;
  if (!Array.isArray(parts) || parts.length !== 3 || !/^\d{4}$/.test(parts[0]) ||
      !/^(0[1-9]|1[0-2])$/.test(parts[1]) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.pdf$/i.test(parts[2])) {
    return res.status(400).json({ error: "Ruta de reporte inválida" });
  }
  const reportId = parts[2].slice(0, -4);
  const supabase = createAdminClient();
  res.setHeader("Cache-Control", "private, no-store");
  if (!validResourceSignature("/reportes/" + parts.join("/"), exp, firma)) {
    const access = await projectAccess(req, res, supabase);
    if (!access) return;
    if (!(await requireProjectRecord(supabase, res, {
      table: "reportes_diarios", id: reportId, projectIds: access.projectIds,
      column: "proyecto_registro",
    }))) return;
  }

  const sendPdf = (data) => {
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'inline; filename="' + parts[2] + '"');
    return res.status(200).send(data);
  };

  for (const dir of [".reportes", "public/reportes"]) {
    try {
      const pdf = await fs.promises.readFile(path.join(process.cwd(), dir, ...parts));
      return sendPdf(pdf);
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("[api/reportes] Error leyendo respaldo local:", error.code);
      }
    }
  }

  const storagePath = "reportes/" + parts.join("/");
  const legacyBucket = process.env.SUPABASE_STORAGE_BUCKET || "evidencias-montaje";
  for (const bucket of ["reportes-privados", legacyBucket]) {
    const { data } = await supabase.storage.from(bucket).download(storagePath);
    if (data) return sendPdf(Buffer.from(await data.arrayBuffer()));
  }
  return res.status(404).json({ error: "El archivo del reporte no fue encontrado" });
}

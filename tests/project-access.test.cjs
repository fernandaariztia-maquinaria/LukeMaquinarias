const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHmac } = require("node:crypto");
const http = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");

const obraA = "a5f2e764-582d-4746-8f73-9f799d6e6a42";
const obraB = "59afe319-7567-4552-bd9d-b0d313dd1072";
const thirdProject = "b0e99899-1a31-45b4-9c9e-c95de8e4a800";
const reportA = "df3be6d0-5274-46bb-a68d-5084d92c810a";
const reportB = "7a41a657-eece-4662-9e21-4bc7455f821c";
const movedReport = "b1236d22-4da4-4084-bf8a-b7c215f88f63";
const date = "2026-12-08";
const testKey = "clave-ficticia-para-pruebas-locales";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function response(res, status, body, extra = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...extra });
  res.end(JSON.stringify(body));
}

function localSupabase() {
  const projects = [
    { id: obraA, codigo_cc: "EIMI00418", nombre_proyecto: "Spence" },
    { id: obraB, codigo_cc: "EIMI00413", nombre_proyecto: "Andina" },
    { id: thirdProject, codigo_cc: "EIMI00001", nombre_proyecto: "Tercera obra" },
  ];
  const people = [
    { id: "persona-A", email: "operador@example.test", rol: "Operador", proyecto_actual_id: obraA, activo: true },
    { id: "persona-B", email: "admin@example.test", rol: "Administrador", proyecto_actual_id: obraB, activo: true },
    { id: "persona-multi", email: "jcovalle@eimontajes.cl", rol: "Supervisor", proyecto_actual_id: obraA, activo: true },
    { id: "persona-sin-obra", email: "sin-obra@example.test", rol: "Operador", proyecto_actual_id: null, activo: true },
    { id: "persona-admin-spence", email: "admin-spence@example.test", rol: "Administrador", proyecto_actual_id: obraA, activo: true },
  ];
  const equipment = [
    { id: "equipo-A", codigo_interno: "EIMI-A", patente: "AABB11", proyecto_actual_id: obraA, proyectos_historial: [obraA] },
    { id: "equipo-B", codigo_interno: "EIMI-B", patente: "AABB22", proyecto_actual_id: obraB, proyectos_historial: [obraB] },
  ];
  const tables = {
    proyectos: projects,
    personal: people,
    equipos: equipment,
    reportes_diarios: equipment.map((eq, i) => ({
      id: i ? reportB : reportA, fecha: date, equipo_id: eq.id, equipos: eq, proyecto_registro: eq.proyecto_actual_id,
    })),
    planificacion_bloques_pod: equipment.map((eq, i) => ({
      id: "bloque-" + i, fecha: date, equipo_id: eq.id, equipos: eq,
    })),
    telemetria_viajes: equipment.map((eq, i) => ({
      id: "viaje-" + i, equipo_id: eq.id, equipo: eq, patente: eq.patente,
      fecha: date, tiempo_min: 60, km_recorridos: 40, latitud_fin: -33.4, longitud_fin: -70.6,
      proyecto_registro: eq.proyecto_actual_id,
    })),
    telemetria_posiciones: [],
  };
  const tokens = {
    A: people[0].email, B: people[1].email, multi: people[2].email,
    sinObra: people[3].email, adminSpence: people[4].email, general: "cristianluke@gmail.com",
  };
  let writes = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/auth/v1/user") {
      const email = tokens[req.headers.authorization?.slice("Bearer ".length)];
      return email ? response(res, 200, { email }) : response(res, 401, { message: "Invalid JWT" });
    }
    if (url.pathname.startsWith("/storage/v1/object/")) {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      return res.end("%PDF-ficticio");
    }
    if (url.pathname.endsWith("/rpc/fechas_telemetria_por_obra")) {
      let input = "";
      for await (const chunk of req) input += chunk;
      const { p_proyectos } = JSON.parse(input);
      const dates = [...new Set(tables.telemetria_viajes
        .filter(row => p_proyectos.includes(row.proyecto_registro)).map(row => row.fecha))].sort().reverse();
      return response(res, 200, dates.map(fecha => ({ fecha })));
    }
    if (url.pathname.endsWith("/rpc/estado_acceso_web_personal")) {
      let input = "";
      for await (const chunk of req) input += chunk;
      const { p_personal_ids } = JSON.parse(input);
      return response(res, 200, p_personal_ids.map(personal_id => ({
        personal_id,
        estado: personal_id === "persona-admin-spence" ? "activo" : "sin_cuenta",
      })));
    }
    if (req.method !== "GET") writes++;
    const table = url.pathname.split("/").at(-1);
    const rows = (tables[table] || []).filter(row => [...url.searchParams].every(([key, value]) => {
      const field = key.split(".").reduce((nested, part) => nested?.[part], row);
      if (value.startsWith("eq.")) return String(field) === value.slice(3);
      if (value.startsWith("in.(")) return value.slice(4, -1).split(",").includes(field);
      if (value.startsWith("ov.{")) return value.slice(4, -1).split(",").some(id => field?.includes(id));
      if (value.startsWith("gte.")) return field >= value.slice(4);
      if (value.startsWith("lte.")) return field <= value.slice(4);
      return true;
    }));
    const contentRange = "0-" + Math.max(0, rows.length - 1) + "/" + rows.length;
    return response(res, 200, rows, { "Content-Range": contentRange });
  });
  return {
    server,
    writes: () => writes,
    transferEquipment() {
      const eq = equipment[0];
      eq.proyecto_actual_id = obraB;
      eq.proyectos_historial = [obraA, obraB];
      eq.latitud_actual = -33.4;
      eq.longitud_actual = -70.6;
      eq.proyecto_ultima_ubicacion = obraA;
      const nextDate = "2026-12-10";
      tables.reportes_diarios.push({
        id: movedReport, fecha: nextDate, equipo_id: eq.id, equipos: eq, proyecto_registro: obraB,
      });
      tables.telemetria_viajes.push({
        id: "viaje-traslado", fecha: nextDate, equipo_id: eq.id, equipo: eq, patente: eq.patente,
        latitud_fin: -33.2, longitud_fin: -70.4, tiempo_min: 20, km_recorridos: 9, proyecto_registro: obraB,
      });
      tables.telemetria_posiciones.push(
        { equipo_id: eq.id, patente: eq.patente, fecha_hora: date + "T11:00:00Z", fecha_local_chile: date,
          latitud: -33.4, longitud: -70.6, proyecto_registro: obraA },
        { equipo_id: eq.id, patente: eq.patente, fecha_hora: nextDate + "T11:00:00Z", fecha_local_chile: nextDate,
          latitud: -33.2, longitud: -70.4, proyecto_registro: obraB },
      );
    },
  };
}

test("dos obras, cuenta con dos obras autorizadas y Administrador General en la app compilada", { timeout: 30000 }, async t => {
  const backend = localSupabase();
  const dbPort = await listen(backend.server);
  t.after(() => {
    backend.server.closeAllConnections();
    backend.server.close();
  });
  const reserve = http.createServer();
  const port = await listen(reserve);
  await new Promise(resolve => reserve.close(resolve));
  const base = "http://127.0.0.1:" + port;
  const localDb = "http://127.0.0.1:" + dbPort;
  const app = spawn(process.execPath, [
    require.resolve("next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port),
  ], {
    env: {
      ...process.env, SUPABASE_URL_INTERNO: localDb, NEXT_PUBLIC_SUPABASE_URL: localDb,
      SUPABASE_SERVICE_ROLE_KEY: testKey, WA_BRIDGE_URL: localDb, NEXT_TELEMETRY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => app.kill());
  let logs = "";
  for (const stream of [app.stdout, app.stderr]) stream.on("data", chunk => { logs = (logs + chunk).slice(-3000); });
  for (let i = 0; i < 50; i++) {
    try { await fetch(base + "/api/proyectos"); break; } catch {}
    assert.equal(app.exitCode, null, logs);
    await delay(150);
  }

  async function get(url, token, expected = 200, options = {}) {
    const req = await fetch(base + url, {
      ...options,
      headers: { ...(options.headers || {}), ...(token ? { Authorization: "Bearer " + token } : {}) },
    });
    const body = req.headers.get("content-type")?.includes("application/pdf") ? await req.text() : await req.json();
    assert.equal(req.status, expected, url + " " + JSON.stringify(body));
    return body;
  }
  const ids = data => data.map(row => row.id);
  for (const [token, own, other, equipmentId, otherPlate, report, alternateReport] of [
    ["A", obraA, obraB, "equipo-A", "AABB22", reportA, reportB],
    ["B", obraB, obraA, "equipo-B", "AABB11", reportB, reportA],
  ]) {
    assert.deepEqual(ids((await get("/api/proyectos", token)).data), [own]);
    assert.deepEqual(ids((await get("/api/equipos", token)).data), [equipmentId]);
    assert.deepEqual(ids((await get("/api/reportes", token)).data), [report]);
    const people = (await get("/api/personal", token)).data;
    assert.ok(people.length);
    assert.ok(people.every(person => person.proyecto_actual_id === own));
    const dashboards = await get("/api/admin/telemetria/dashboards?user_rol=Administrador&user_proyecto_id=" + other, token);
    assert.deepEqual(ids(dashboards.proyectos_disponibles), [own]);
    assert.deepEqual(ids(dashboards.equipos_disponibles), [equipmentId]);
    const map = await get("/api/admin/telemetria?action=mapa&fecha=" + date, token);
    assert.deepEqual(ids(map.proyectos), [own]);
    assert.deepEqual((await get("/api/admin/telemetria?action=lista&fecha=" + date, token)).data.map(row => row.equipo_id), [equipmentId]);
    assert.deepEqual(ids((await get("/api/admin/telemetria/recorrido?action=lista_equipos", token)).equipos), [equipmentId]);
    const pod = (await get("/api/pod/bloques?fecha=" + date, token)).data;
    assert.equal(pod.length, 1);
    assert.equal(pod[0].equipos.proyecto_actual_id, own);
    await get("/api/proyectos?ids=" + other, token, 403);
    await get("/api/equipos?proyecto_id=" + [own, other].join(","), token, 403);
    await get("/api/reportes?proyecto_id=" + other, token, 403);
    await get("/api/admin/telemetria/dashboards?proyecto_id=" + other, token, 403);
    await get("/api/pod/bloques?fecha=" + date + "&proyecto_id=" + other, token, 403);
    await get("/api/admin/telemetria/recorrido?patente=" + otherPlate, token, 404);
    await get("/reportes/2026/12/" + alternateReport + ".pdf", token, 404);
    assert.equal(await get("/reportes/2026/12/" + report + ".pdf", token), "%PDF-ficticio");
  }

  assert.deepEqual(ids((await get("/api/proyectos", "multi")).data), [obraA, obraB]);
  assert.deepEqual(ids((await get("/api/proyectos", "adminSpence")).data), [obraA]);
  const spencePeople = (await get("/api/personal?limit=15", "adminSpence")).data;
  assert.equal(spencePeople.find(person => person.id === "persona-admin-spence").estado_acceso_web, "activo");
  assert.equal(spencePeople.find(person => person.id === "persona-A").estado_acceso_web, "sin_cuenta");
  assert.ok(spencePeople.every(person => person.proyecto_actual_id === obraA));
  await get("/api/personal?id=persona-B", "adminSpence", 404, { method: "DELETE" });
  await get("/api/especialidades?id=global", "adminSpence", 403, { method: "DELETE" });
  await get("/api/admin/telemetria/dashboards?proyecto_id=" + obraB, "adminSpence", 403);
  assert.deepEqual(ids((await get("/api/proyectos", "general")).data), [obraA, obraB, thirdProject]);
  assert.deepEqual(ids((await get("/api/equipos", "general")).data), ["equipo-A", "equipo-B"]);
  await get("/api/proyectos", "sinObra", 403);
  await get("/api/eimiplanner", "B", 403);
  await get("/api/personal", undefined, 401);
  await get("/api/personal?id=persona-A", "B", 404, { method: "DELETE" });
  await get("/api/equipos?vista=disponibilidad", undefined, 401);
  const exp = String(Math.floor(Date.now() / 1000) + 120);
  const firma = createHmac("sha256", testKey).update("luke-resource:/pod-publico?proyecto_id=" + obraA + ":" + exp).digest("hex");
  const signature = "&exp=" + exp + "&firma=" + firma;
  assert.deepEqual(ids((await get("/api/equipos?vista=disponibilidad&proyecto_id=" + obraA + signature)).data), ["equipo-A"]);
  await get("/api/equipos?vista=disponibilidad&proyecto_id=" + obraB + signature, undefined, 401);

  backend.transferEquipment();
  const timeline = "/api/admin/telemetria/recorrido?patente=AABB11&desde=2026-12-08&hasta=2026-12-10";
  const sameEquipment = "/api/reportes?equipo_id=equipo-A";
  assert.deepEqual(ids((await get(sameEquipment, "A")).data), [reportA]);
  assert.deepEqual(ids((await get(sameEquipment, "B")).data), [movedReport]);
  assert.deepEqual(ids((await get(sameEquipment, "general")).data).sort(), [reportA, movedReport].sort());
  assert.deepEqual(ids((await get("/api/equipos/historial?id=equipo-A", "A")).data), [reportA]);
  assert.deepEqual(ids((await get("/api/equipos/historial?id=equipo-A", "B")).data), [movedReport]);
  await get("/reportes/2026/12/" + reportA + ".pdf", "B", 404);
  await get("/reportes/2026/12/" + movedReport + ".pdf", "A", 404);

  const tripA = await get(timeline, "A");
  const tripB = await get(timeline, "B");
  assert.equal(tripA.resumen.total_viajes, 1);
  assert.equal(tripB.resumen.total_viajes, 1);
  assert.equal(tripA.resumen.total_km, 40);
  assert.equal(tripB.resumen.total_km, 9);
  assert.equal(tripA.resumen.total_puntos_gps, 1);
  assert.equal(tripB.resumen.total_puntos_gps, 1);
  assert.equal(tripA.equipo.proyecto, "Spence");
  assert.equal(tripB.equipo.proyecto, "Andina");
  const oldDash = await get("/api/admin/telemetria/dashboards?desde=2026-12-08&hasta=2026-12-10", "A");
  assert.equal(oldDash.rankings.top_kilometraje[0].proyecto_id, obraA);
  assert.equal(oldDash.rankings.top_kilometraje[0].proyecto_nombre, "Spence");
  assert.deepEqual((await get("/api/admin/telemetria?action=fechas_disponibles", "A")).fechas, [date]);
  const mapAfterTransfer = await get("/api/admin/telemetria?action=mapa&desde=2026-12-11", "B");
  assert.deepEqual(mapAfterTransfer.unidades, []);
  assert.equal(backend.writes(), 0);
});

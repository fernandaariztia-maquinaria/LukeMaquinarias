CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA maquinaria;

CREATE TABLE maquinaria.proyectos (
  id uuid PRIMARY KEY,
  nombre_proyecto text NOT NULL,
  codigo_cc text
);
CREATE TABLE maquinaria.equipos (
  id uuid PRIMARY KEY,
  proyecto_actual_id uuid REFERENCES maquinaria.proyectos(id),
  ultima_ubicacion_fecha timestamptz
);
CREATE TABLE maquinaria.configuracion_bot (clave text PRIMARY KEY, valor text);
CREATE TABLE maquinaria.reportes_diarios (id integer PRIMARY KEY, equipo_id uuid, fecha date);
CREATE TABLE maquinaria.telemetria_diaria (id integer PRIMARY KEY, equipo_id uuid, fecha date);
CREATE TABLE maquinaria.telemetria_viajes (
  id integer PRIMARY KEY, equipo_id uuid, fecha date, hora_inicio time, hora_fin time, tiempo_min numeric
);
CREATE TABLE maquinaria.telemetria_posiciones (
  id integer PRIMARY KEY, equipo_id uuid, patente text, fecha_hora timestamptz
);

INSERT INTO maquinaria.proyectos VALUES
  ('10000000-0000-4000-8000-000000000001','Spence','EIMI00418'),
  ('10000000-0000-4000-8000-000000000002','Andina','EIMI00413');
INSERT INTO maquinaria.equipos (id, proyecto_actual_id) VALUES
  ('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001'),
  ('20000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000002'),
  ('20000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000001');

-- Equipo con historial en el formato que existe en la instalación antigua.
INSERT INTO maquinaria.configuracion_bot VALUES ('equipos_historial_ubicaciones', '[
  {
    "equipo_id":"20000000-0000-4000-8000-000000000001",
    "proyecto_id":"10000000-0000-4000-8000-000000000001",
    "proyecto_nombre":"Spence",
    "fecha_inicio":"2026-10-01",
    "estado":"ACTIVA",
    "created_at":"2026-10-01T08:00:00-03:00"
  },
  {"equipo_id":"no-es-uuid", "estado":"ACTIVA"}
]');

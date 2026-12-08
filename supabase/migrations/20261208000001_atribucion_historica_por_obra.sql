BEGIN;

-- Algunas instalaciones guardaron el historial inicial en configuracion_bot.
-- Importar ese respaldo solo si el equipo aún no tiene un historial canónico.
DO $$
DECLARE
  respaldo jsonb;
  fila jsonb;
  equipo uuid;
  obra uuid;
  equipos_importados uuid[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT equipo_id), ARRAY[]::uuid[])
    INTO equipos_importados
    FROM maquinaria.historial_ubicaciones_equipos;

  BEGIN
    SELECT valor::jsonb INTO respaldo
    FROM maquinaria.configuracion_bot
    WHERE clave = 'equipos_historial_ubicaciones';
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE WARNING 'El respaldo de asignaciones no es JSON válido';
    RETURN;
  END;

  IF jsonb_typeof(respaldo) IS DISTINCT FROM 'array' THEN RETURN; END IF;

  FOR fila IN SELECT value FROM jsonb_array_elements(respaldo) LOOP
    BEGIN
      equipo := (fila->>'equipo_id')::uuid;
      obra := (fila->>'proyecto_id')::uuid;
      IF equipo IS NULL OR equipo = ANY(equipos_importados) THEN CONTINUE; END IF;
      IF coalesce(fila->>'estado', '') NOT IN ('ACTIVA', 'FINALIZADA') THEN CONTINUE; END IF;

      INSERT INTO maquinaria.historial_ubicaciones_equipos
        (equipo_id, proyecto_id, proyecto_nombre, proyecto_cc, fecha_inicio,
         fecha_fin_estimada, fecha_fin_real, estado, motivo_traslado, registrado_por, created_at)
      SELECT equipo, obra, coalesce(nullif(fila->>'proyecto_nombre', ''), 'Obra asignada'),
        fila->>'proyecto_cc', (fila->>'fecha_inicio')::date,
        nullif(fila->>'fecha_fin_estimada', '')::date, nullif(fila->>'fecha_fin_real', '')::date,
        fila->>'estado', fila->>'motivo_traslado', fila->>'registrado_por',
        coalesce(nullif(fila->>'created_at', '')::timestamptz, now())
      WHERE EXISTS (SELECT 1 FROM maquinaria.equipos WHERE id = equipo)
        AND (obra IS NULL OR EXISTS (SELECT 1 FROM maquinaria.proyectos WHERE id = obra));
    EXCEPTION WHEN data_exception OR not_null_violation THEN
      RAISE WARNING 'Se omitió una asignación incompleta o inválida del respaldo';
    END;
  END LOOP;
END;
$$;

-- Las fichas generadas al abrir el modal usaban la fecha de creación del equipo.
-- Su fecha de observación es la primera evidencia disponible de esa asignación.
UPDATE maquinaria.historial_ubicaciones_equipos
SET fecha_inicio = greatest(fecha_inicio, (created_at AT TIME ZONE 'America/Santiago')::date + 1)
WHERE motivo_traslado = 'Asignación inicial registrada' AND registrado_por = 'Sistema';

-- El destino actual acredita la asignación desde el día siguiente a esta
-- constatación, pero no permite adjudicar retrospectivamente los días anteriores.
INSERT INTO maquinaria.historial_ubicaciones_equipos
  (equipo_id, proyecto_id, proyecto_nombre, proyecto_cc, fecha_inicio, estado, motivo_traslado, registrado_por)
SELECT e.id, p.id, p.nombre_proyecto, p.codigo_cc,
  (now() AT TIME ZONE 'America/Santiago')::date + 1,
  'ACTIVA', 'Asignación constatada al habilitar el historial por obra', 'Sistema'
FROM maquinaria.equipos e
JOIN maquinaria.proyectos p ON p.id = e.proyecto_actual_id
WHERE NOT EXISTS (
  SELECT 1 FROM maquinaria.historial_ubicaciones_equipos h
  WHERE h.equipo_id = e.id AND h.estado <> 'CANCELADA'
);

CREATE INDEX IF NOT EXISTS idx_historial_ub_equipo_periodo
  ON maquinaria.historial_ubicaciones_equipos (equipo_id, fecha_inicio, fecha_fin_real)
  WHERE estado <> 'CANCELADA';

-- Ambas fechas se registran por día local. Dos obras en el día de un traspaso
-- o cualquier día sin respaldo dejan el registro sin atribución.
CREATE OR REPLACE FUNCTION maquinaria.obra_equipo_en_dia(uuid, date)
RETURNS uuid
LANGUAGE sql
STABLE STRICT
SET search_path = ''
AS $$
  SELECT CASE
    WHEN count(DISTINCT h.proyecto_id) = 1 AND count(*) = count(h.proyecto_id)
      THEN min(h.proyecto_id::text)::uuid
  END
  FROM maquinaria.historial_ubicaciones_equipos h
  WHERE h.equipo_id = $1 AND h.estado IN ('ACTIVA', 'FINALIZADA')
    AND h.fecha_inicio <= $2
    AND (h.fecha_fin_real >= $2 OR (h.estado = 'ACTIVA' AND h.fecha_fin_real IS NULL));
$$;

CREATE OR REPLACE FUNCTION maquinaria.proyecto_registro(maquinaria.reportes_diarios)
RETURNS uuid LANGUAGE sql STABLE STRICT SET search_path = ''
AS $$ SELECT maquinaria.obra_equipo_en_dia($1.equipo_id, $1.fecha); $$;

CREATE OR REPLACE FUNCTION maquinaria.proyecto_registro(maquinaria.telemetria_diaria)
RETURNS uuid LANGUAGE sql STABLE STRICT SET search_path = ''
AS $$ SELECT maquinaria.obra_equipo_en_dia($1.equipo_id, $1.fecha); $$;

CREATE OR REPLACE FUNCTION maquinaria.proyecto_registro(maquinaria.telemetria_posiciones)
RETURNS uuid LANGUAGE sql STABLE STRICT SET search_path = ''
AS $$
  SELECT maquinaria.obra_equipo_en_dia($1.equipo_id, ($1.fecha_hora AT TIME ZONE 'America/Santiago')::date);
$$;

CREATE OR REPLACE FUNCTION maquinaria.fecha_local_chile(maquinaria.telemetria_posiciones)
RETURNS date LANGUAGE sql STABLE STRICT SET search_path = ''
AS $$ SELECT ($1.fecha_hora AT TIME ZONE 'America/Santiago')::date; $$;

CREATE INDEX IF NOT EXISTS idx_posiciones_patente_fecha_chile
  ON maquinaria.telemetria_posiciones (patente, ((fecha_hora AT TIME ZONE 'America/Santiago')::date));

CREATE OR REPLACE FUNCTION maquinaria.proyecto_registro(maquinaria.telemetria_viajes)
RETURNS uuid LANGUAGE sql STABLE STRICT SET search_path = ''
AS $$
  SELECT CASE
    WHEN $1.tiempo_min > 2880 THEN NULL
    WHEN inicio IS DISTINCT FROM manana AND cruza_un_dia THEN NULL
    WHEN inicio IS DISTINCT FROM pasado AND cruza_dos_dias THEN NULL
    ELSE inicio
  END
  FROM (
    SELECT maquinaria.obra_equipo_en_dia($1.equipo_id, $1.fecha) AS inicio,
      maquinaria.obra_equipo_en_dia($1.equipo_id, $1.fecha + 1) AS manana,
      maquinaria.obra_equipo_en_dia($1.equipo_id, $1.fecha + 2) AS pasado,
      ($1.hora_fin < $1.hora_inicio OR
        extract(epoch FROM $1.hora_inicio) / 60 + coalesce($1.tiempo_min, 0) >= 1440) AS cruza_un_dia,
      (extract(epoch FROM $1.hora_inicio) / 60 + coalesce($1.tiempo_min, 0) >= 2880) AS cruza_dos_dias
  ) rango;
$$;

CREATE OR REPLACE FUNCTION maquinaria.proyectos_historial(maquinaria.equipos)
RETURNS uuid[] LANGUAGE sql STABLE STRICT SET search_path = ''
AS $$
  SELECT coalesce(array_agg(DISTINCT h.proyecto_id ORDER BY h.proyecto_id), ARRAY[]::uuid[])
  FROM maquinaria.historial_ubicaciones_equipos h
  WHERE h.equipo_id = $1.id AND h.estado IN ('ACTIVA', 'FINALIZADA') AND h.proyecto_id IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION maquinaria.proyecto_ultima_ubicacion(maquinaria.equipos)
RETURNS uuid LANGUAGE sql STABLE STRICT SET search_path = ''
AS $$
  SELECT maquinaria.obra_equipo_en_dia($1.id, ($1.ultima_ubicacion_fecha AT TIME ZONE 'America/Santiago')::date);
$$;

CREATE OR REPLACE FUNCTION maquinaria.fechas_telemetria_por_obra(p_proyectos uuid[])
RETURNS TABLE(fecha date) LANGUAGE sql STABLE SET search_path = ''
AS $$
  SELECT DISTINCT v.fecha
  FROM maquinaria.telemetria_viajes v
  WHERE maquinaria.proyecto_registro(v) = ANY(p_proyectos)
  ORDER BY v.fecha DESC;
$$;

CREATE OR REPLACE FUNCTION maquinaria.registrar_traslado_equipo(
  p_equipo uuid, p_obra uuid, p_inicio date, p_fin_estimado date, p_salida_anterior date,
  p_motivo text, p_registrado_por text
)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  inicio date := coalesce(p_inicio, (now() AT TIME ZONE 'America/Santiago')::date);
  salida date := coalesce(p_salida_anterior, inicio);
BEGIN
  PERFORM 1 FROM maquinaria.equipos WHERE id = p_equipo FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Equipo no encontrado'; END IF;
  IF p_obra IS NOT NULL AND NOT EXISTS (SELECT 1 FROM maquinaria.proyectos WHERE id = p_obra) THEN
    RAISE EXCEPTION 'Obra no encontrada';
  END IF;

  UPDATE maquinaria.historial_ubicaciones_equipos
  SET fecha_fin_real = CASE WHEN fecha_inicio <= salida THEN salida END,
    estado = CASE WHEN fecha_inicio <= salida THEN 'FINALIZADA' ELSE 'CANCELADA' END,
    dias_reales = greatest(0, salida - fecha_inicio),
    updated_at = now()
  WHERE equipo_id = p_equipo AND estado = 'ACTIVA';

  IF p_obra IS NOT NULL THEN
    INSERT INTO maquinaria.historial_ubicaciones_equipos
      (equipo_id, proyecto_id, proyecto_nombre, proyecto_cc, fecha_inicio,
       fecha_fin_estimada, estado, motivo_traslado, registrado_por)
    SELECT p_equipo, p.id, p.nombre_proyecto, p.codigo_cc, inicio, p_fin_estimado,
      'ACTIVA', coalesce(p_motivo, 'Asignación de obra'), p_registrado_por
    FROM maquinaria.proyectos p WHERE p.id = p_obra;
  END IF;

  UPDATE maquinaria.equipos SET proyecto_actual_id = p_obra WHERE id = p_equipo;
END;
$$;

REVOKE EXECUTE ON FUNCTION maquinaria.obra_equipo_en_dia(uuid, date),
  maquinaria.proyecto_registro(maquinaria.reportes_diarios),
  maquinaria.proyecto_registro(maquinaria.telemetria_diaria),
  maquinaria.proyecto_registro(maquinaria.telemetria_posiciones),
  maquinaria.fecha_local_chile(maquinaria.telemetria_posiciones),
  maquinaria.proyecto_registro(maquinaria.telemetria_viajes),
  maquinaria.proyectos_historial(maquinaria.equipos),
  maquinaria.proyecto_ultima_ubicacion(maquinaria.equipos),
  maquinaria.fechas_telemetria_por_obra(uuid[]),
  maquinaria.registrar_traslado_equipo(uuid, uuid, date, date, date, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION maquinaria.obra_equipo_en_dia(uuid, date),
  maquinaria.proyecto_registro(maquinaria.reportes_diarios),
  maquinaria.proyecto_registro(maquinaria.telemetria_diaria),
  maquinaria.proyecto_registro(maquinaria.telemetria_posiciones),
  maquinaria.fecha_local_chile(maquinaria.telemetria_posiciones),
  maquinaria.proyecto_registro(maquinaria.telemetria_viajes),
  maquinaria.proyectos_historial(maquinaria.equipos),
  maquinaria.proyecto_ultima_ubicacion(maquinaria.equipos),
  maquinaria.fechas_telemetria_por_obra(uuid[]),
  maquinaria.registrar_traslado_equipo(uuid, uuid, date, date, date, text, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;

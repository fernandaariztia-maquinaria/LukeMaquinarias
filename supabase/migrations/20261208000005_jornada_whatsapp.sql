BEGIN;

ALTER TABLE maquinaria.sesiones_whatsapp DROP CONSTRAINT IF EXISTS sesiones_whatsapp_estado_espera_check;
ALTER TABLE maquinaria.sesiones_whatsapp ADD CONSTRAINT sesiones_whatsapp_estado_espera_check
  CHECK (estado_espera IN (
    'ESPERANDO_CHECKIN_AUDIO', 'SESION_ABIERTA_INTERMEDIA', 'ESPERANDO_CHECKOUT_AUDIO',
    'ESPERANDO_CHECKOUT_PLATAFORMA', 'ESPERANDO_CHECKOUT_PLATAFORMA_DETALLE',
    'ESPERANDO_CONFIRMACION_TURNO_LARGO', 'ESPERANDO_CHECKOUT_COMBUSTIBLE',
    'ESPERANDO_CHECKOUT_FALLA', 'ESPERANDO_CHECKOUT_FALLA_DETALLE', 'ESPERANDO_MOTIVO_FALLA'
  ) OR estado_espera ~ '^ESPERANDO_CAMBIO_EQUIPO:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');

CREATE OR REPLACE FUNCTION maquinaria.cambiar_equipo_whatsapp(
  p_operador uuid, p_sesion uuid, p_reporte uuid, p_equipo uuid,
  p_entrega numeric, p_recepcion numeric
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE
  operador maquinaria.personal%ROWTYPE;
  actual maquinaria.reportes_diarios%ROWTYPE;
  anterior maquinaria.equipos%ROWTYPE;
  siguiente maquinaria.equipos%ROWTYPE;
  nuevo_reporte uuid;
  hoy date := (now() AT TIME ZONE 'America/Santiago')::date;
BEGIN
  PERFORM 1 FROM maquinaria.sesiones_whatsapp
  WHERE id = p_sesion AND reporte_activo_id = p_reporte
    AND estado_espera = 'ESPERANDO_CAMBIO_EQUIPO:' || p_equipo::text FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('estado', 'sesion_cambiada'); END IF;

  SELECT * INTO operador FROM maquinaria.personal WHERE id = p_operador FOR SHARE;
  SELECT * INTO actual FROM maquinaria.reportes_diarios WHERE id = p_reporte FOR UPDATE;
  IF operador.activo IS NOT TRUE OR operador.rol <> 'Operador'
    OR actual.operador_id IS DISTINCT FROM p_operador
    OR actual.estado_final = 'Cerrado' OR actual.pdf_url IS NOT NULL
    OR actual.horometro_final IS NOT NULL OR actual.km_final IS NOT NULL
    OR actual.created_at <= now() - interval '12 hours' OR actual.equipo_id = p_equipo THEN
    RETURN jsonb_build_object('estado', 'sesion_cambiada');
  END IF;

  PERFORM 1 FROM maquinaria.equipos WHERE id IN (actual.equipo_id, p_equipo) ORDER BY id FOR NO KEY UPDATE;
  SELECT * INTO anterior FROM maquinaria.equipos WHERE id = actual.equipo_id;
  SELECT * INTO siguiente FROM maquinaria.equipos WHERE id = p_equipo;
  IF operador.proyecto_actual_id IS NULL
    OR anterior.proyecto_actual_id IS DISTINCT FROM operador.proyecto_actual_id
    OR siguiente.proyecto_actual_id IS DISTINCT FROM operador.proyecto_actual_id THEN
    UPDATE maquinaria.sesiones_whatsapp SET estado_espera = 'SESION_ABIERTA_INTERMEDIA', updated_at = now()
    WHERE id = p_sesion;
    RETURN jsonb_build_object('estado', 'obra_cambiada');
  END IF;
  IF siguiente.seguimiento_completo IS FALSE THEN
    RETURN jsonb_build_object('estado', 'sin_seguimiento');
  END IF;

  IF p_entrega IS NULL OR p_recepcion IS NULL
    OR p_entrega::text IN ('NaN', 'Infinity', '-Infinity')
    OR p_recepcion::text IN ('NaN', 'Infinity', '-Infinity')
    OR p_entrega < 0 OR p_recepcion < 0
    OR p_entrega < (CASE WHEN anterior.tipo_seguimiento = 'vehiculo' THEN actual.km_inicial ELSE actual.horometro_inicio END) THEN
    RETURN jsonb_build_object('estado', 'lecturas_invalidas');
  END IF;

  INSERT INTO maquinaria.reportes_diarios (equipo_id, operador_id, fecha, horometro_inicio, km_inicial)
  VALUES (p_equipo, p_operador, hoy,
    CASE WHEN siguiente.tipo_seguimiento = 'vehiculo' THEN 0 ELSE p_recepcion END,
    CASE WHEN siguiente.tipo_seguimiento = 'vehiculo' THEN p_recepcion END)
  ON CONFLICT (equipo_id, operador_id, fecha) DO NOTHING RETURNING id INTO nuevo_reporte;
  IF nuevo_reporte IS NULL THEN RETURN jsonb_build_object('estado', 'reporte_existente'); END IF;

  UPDATE maquinaria.reportes_diarios SET estado_final = 'Disponible',
    km_final = CASE WHEN anterior.tipo_seguimiento = 'vehiculo' THEN p_entrega END,
    horometro_final = CASE WHEN anterior.tipo_seguimiento IS DISTINCT FROM 'vehiculo' THEN p_entrega END
  WHERE id = p_reporte;

  INSERT INTO maquinaria.eventos_jornada (reporte_id, estado_hito, hora_evento, nota_transcripcion)
  VALUES (p_reporte, 'Disponible', now(),
    format('Término de tramo por cambio a %s. Lectura de entrega: %s.', siguiente.codigo_interno, p_entrega)),
    (nuevo_reporte, 'Trabajando', now(),
    format('Inicio de tramo por cambio desde %s. Lectura inicial: %s.', anterior.codigo_interno, p_recepcion));

  UPDATE maquinaria.sesiones_whatsapp SET reporte_activo_id = nuevo_reporte,
    estado_espera = 'SESION_ABIERTA_INTERMEDIA', updated_at = now() WHERE id = p_sesion;
  RETURN jsonb_build_object('estado', 'completado', 'reporte_id', nuevo_reporte);
END;
$$;

CREATE OR REPLACE FUNCTION maquinaria.vincular_rigger_whatsapp(p_rigger uuid, p_equipo uuid)
RETURNS text LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE
  rigger maquinaria.personal%ROWTYPE;
  equipo maquinaria.equipos%ROWTYPE;
  reporte uuid;
  reportes uuid[];
  asociado uuid;
BEGIN
  SELECT * INTO rigger FROM maquinaria.personal WHERE id = p_rigger FOR SHARE;
  SELECT * INTO equipo FROM maquinaria.equipos WHERE id = p_equipo;
  IF rigger.activo IS NOT TRUE OR rigger.rol <> 'Rigger' OR rigger.proyecto_actual_id IS NULL
    OR equipo.proyecto_actual_id IS DISTINCT FROM rigger.proyecto_actual_id
    OR equipo.seguimiento_completo IS FALSE THEN RETURN 'obra_invalida'; END IF;

  SELECT array_agg(candidatos.id) INTO reportes FROM (
    SELECT rd.id FROM maquinaria.sesiones_whatsapp s
    JOIN maquinaria.reportes_diarios rd ON rd.id = s.reporte_activo_id
    JOIN maquinaria.personal op ON op.id = rd.operador_id
    WHERE rd.equipo_id = p_equipo AND s.estado_espera = 'SESION_ABIERTA_INTERMEDIA'
      AND rd.created_at > now() - interval '12 hours'
      AND rd.estado_final IS DISTINCT FROM 'Cerrado' AND rd.pdf_url IS NULL
      AND rd.horometro_final IS NULL AND rd.km_final IS NULL
      AND CASE WHEN equipo.tipo_seguimiento = 'vehiculo' THEN rd.km_inicial >= 0 ELSE rd.horometro_inicio >= 0 END
      AND op.activo AND op.rol = 'Operador' AND op.proyecto_actual_id = rigger.proyecto_actual_id
    ORDER BY s.id FOR UPDATE OF s, rd
  ) candidatos;
  IF reportes IS NULL THEN RETURN 'sin_operador'; END IF;
  IF cardinality(reportes) > 1 THEN RETURN 'varios_operadores'; END IF;
  reporte := reportes[1];

  SELECT * INTO equipo FROM maquinaria.equipos WHERE id = p_equipo FOR SHARE;
  IF equipo.proyecto_actual_id IS DISTINCT FROM rigger.proyecto_actual_id
    OR equipo.seguimiento_completo IS FALSE THEN RETURN 'obra_invalida'; END IF;

  SELECT rigger_id INTO asociado FROM maquinaria.reportes_diarios WHERE id = reporte;
  IF asociado = p_rigger THEN RETURN 'ya_vinculado'; END IF;
  IF asociado IS NOT NULL THEN RETURN 'ocupado'; END IF;
  UPDATE maquinaria.reportes_diarios SET rigger_id = p_rigger WHERE id = reporte;
  RETURN 'vinculado';
END;
$$;

REVOKE ALL ON FUNCTION maquinaria.cambiar_equipo_whatsapp(uuid, uuid, uuid, uuid, numeric, numeric),
  maquinaria.vincular_rigger_whatsapp(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION maquinaria.cambiar_equipo_whatsapp(uuid, uuid, uuid, uuid, numeric, numeric),
  maquinaria.vincular_rigger_whatsapp(uuid, uuid) TO service_role;

COMMIT;

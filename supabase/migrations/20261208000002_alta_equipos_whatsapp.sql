CREATE TABLE maquinaria.altas_equipos_whatsapp (
  personal_id uuid PRIMARY KEY REFERENCES maquinaria.personal(id) ON DELETE CASCADE,
  proyecto_id uuid NOT NULL REFERENCES maquinaria.proyectos(id) ON DELETE CASCADE,
  confirmacion text NOT NULL CHECK (confirmacion ~ '^[0-9A-F]{8}$'),
  codigo_interno text NOT NULL CHECK (codigo_interno ~ '^[A-Z0-9][A-Z0-9-]{1,29}$'),
  descripcion text NOT NULL CHECK (char_length(descripcion) BETWEEN 3 AND 160),
  patente text CHECK (patente ~ '^[A-Z]{2,4}[0-9]{2,4}$'),
  proveedor text NOT NULL CHECK (char_length(proveedor) BETWEEN 1 AND 80),
  vence_en timestamptz NOT NULL
);

ALTER TABLE maquinaria.altas_equipos_whatsapp ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON maquinaria.altas_equipos_whatsapp FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON maquinaria.altas_equipos_whatsapp TO service_role;

CREATE FUNCTION maquinaria.confirmar_alta_equipo_whatsapp(p_personal uuid, p_confirmacion text)
RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  ficha maquinaria.personal%ROWTYPE;
  alta maquinaria.altas_equipos_whatsapp%ROWTYPE;
  equipo uuid;
BEGIN
  SELECT * INTO ficha FROM maquinaria.personal WHERE id = p_personal FOR SHARE;
  IF NOT FOUND OR ficha.activo IS DISTINCT FROM true OR ficha.rol <> 'Administrador'
      OR ficha.proyecto_actual_id IS NULL THEN
    RETURN 'sin_permiso';
  END IF;

  SELECT * INTO alta FROM maquinaria.altas_equipos_whatsapp
  WHERE personal_id = p_personal AND confirmacion = p_confirmacion AND vence_en > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'sin_confirmacion'; END IF;
  IF alta.proyecto_id <> ficha.proyecto_actual_id THEN RETURN 'obra_cambiada'; END IF;

  LOCK TABLE maquinaria.equipos IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM maquinaria.equipos e
    WHERE upper(btrim(e.codigo_interno)) = alta.codigo_interno
       OR (alta.patente IS NOT NULL AND regexp_replace(upper(e.patente), '[^A-Z0-9]', '', 'g') = alta.patente)
  ) THEN
    RETURN 'duplicado';
  END IF;

  INSERT INTO maquinaria.equipos (codigo_interno, descripcion_equipo, patente, proveedor,
    proyecto_actual_id, seguimiento_completo, clasificacion_comercial)
  VALUES (alta.codigo_interno, alta.descripcion, alta.patente, alta.proveedor,
    alta.proyecto_id, true, 'OPERATIVO - EN USO') RETURNING id INTO equipo;

  PERFORM maquinaria.registrar_traslado_equipo(equipo, alta.proyecto_id, NULL, NULL, NULL,
    'Alta de equipo por WhatsApp', ficha.nombre_completo);
  DELETE FROM maquinaria.altas_equipos_whatsapp WHERE personal_id = p_personal;
  RETURN 'creado';
END;
$$;

REVOKE ALL ON FUNCTION maquinaria.confirmar_alta_equipo_whatsapp(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION maquinaria.confirmar_alta_equipo_whatsapp(uuid, text) TO service_role;

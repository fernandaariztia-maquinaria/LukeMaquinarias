CREATE TABLE maquinaria.altas_personal_whatsapp (
  administrador_id uuid PRIMARY KEY REFERENCES maquinaria.personal(id) ON DELETE CASCADE,
  proyecto_id uuid REFERENCES maquinaria.proyectos(id) ON DELETE CASCADE,
  etapa text NOT NULL CHECK (etapa IN ('datos', 'acceso', 'correo', 'confirmar')),
  datos jsonb NOT NULL DEFAULT '{}',
  confirmacion text CHECK (confirmacion ~ '^[0-9A-F]{8}$'),
  vence_en timestamptz NOT NULL
);

ALTER TABLE maquinaria.altas_personal_whatsapp ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON maquinaria.altas_personal_whatsapp FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON maquinaria.altas_personal_whatsapp TO service_role;

CREATE FUNCTION maquinaria.confirmar_alta_personal_whatsapp(p_administrador uuid, p_confirmacion text)
RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  administrador maquinaria.personal%ROWTYPE;
  alta maquinaria.altas_personal_whatsapp%ROWTYPE;
  nuevo jsonb;
BEGIN
  SELECT * INTO administrador FROM maquinaria.personal WHERE id = p_administrador FOR SHARE;
  IF NOT FOUND OR administrador.activo IS DISTINCT FROM true OR administrador.rol <> 'Administrador'
      OR administrador.proyecto_actual_id IS NULL THEN
    RETURN 'sin_permiso';
  END IF;

  SELECT * INTO alta FROM maquinaria.altas_personal_whatsapp
  WHERE administrador_id = p_administrador AND confirmacion = p_confirmacion
    AND etapa = 'confirmar' AND vence_en > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'sin_confirmacion'; END IF;
  IF alta.proyecto_id IS DISTINCT FROM administrador.proyecto_actual_id THEN RETURN 'obra_cambiada'; END IF;
  nuevo := alta.datos;

  IF coalesce(nuevo->>'nombre', '') = '' OR coalesce(nuevo->>'rut', '') = ''
     OR coalesce(nuevo->>'whatsapp', '') !~ '^569[0-9]{8}$'
     OR coalesce(nuevo->>'rol', '') NOT IN ('Operador','Supervisor','Rigger','Jefe de Area')
     OR (nuevo->>'web' = 'true' AND coalesce(nuevo->>'correo', '') = '') THEN
    RETURN 'datos_invalidos';
  END IF;

  LOCK TABLE maquinaria.personal IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM maquinaria.personal p
    WHERE regexp_replace(upper(p.rut), '[^0-9K]', '', 'g') = regexp_replace(nuevo->>'rut', '[^0-9K]', '', 'g')
       OR right(regexp_replace(p.whatsapp, '[^0-9]', '', 'g'), 9) = right(nuevo->>'whatsapp', 9)
       OR (nuevo->>'web' = 'true' AND lower(p.email) = nuevo->>'correo')
  ) THEN RETURN 'duplicado'; END IF;

  INSERT INTO maquinaria.personal (rut, nombre_completo, whatsapp, rol, proyecto_actual_id, email, activo)
  VALUES (nuevo->>'rut', nuevo->>'nombre', nuevo->>'whatsapp', nuevo->>'rol', alta.proyecto_id,
    CASE WHEN nuevo->>'web' = 'true' THEN nuevo->>'correo' END, true);
  DELETE FROM maquinaria.altas_personal_whatsapp WHERE administrador_id = p_administrador;
  RETURN 'creado';
END;
$$;

REVOKE ALL ON FUNCTION maquinaria.confirmar_alta_personal_whatsapp(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION maquinaria.confirmar_alta_personal_whatsapp(uuid, text) TO service_role;

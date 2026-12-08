CREATE FUNCTION maquinaria.estado_acceso_web_personal(p_personal_ids uuid[])
RETURNS TABLE(personal_id uuid, estado text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p.id,
    CASE
      WHEN bool_or(u.email_confirmed_at IS NOT NULL) THEN 'activo'
      WHEN count(u.id) > 0 THEN 'pendiente'
      ELSE 'sin_cuenta'
    END
  FROM maquinaria.personal p
  LEFT JOIN auth.users u ON lower(u.email) = lower(btrim(p.email))
  WHERE p.id = ANY(p_personal_ids) AND p.activo
  GROUP BY p.id;
$$;

REVOKE ALL ON FUNCTION maquinaria.estado_acceso_web_personal(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION maquinaria.estado_acceso_web_personal(uuid[]) TO service_role;

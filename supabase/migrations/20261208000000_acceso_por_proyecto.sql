BEGIN;

DROP POLICY IF EXISTS proyectos_select_authenticated ON maquinaria.proyectos;
CREATE POLICY proyectos_select_authenticated ON maquinaria.proyectos
  FOR SELECT TO authenticated
  USING (
    lower(auth.jwt() ->> 'email') = 'cristianluke@gmail.com'
    OR EXISTS (
      SELECT 1 FROM maquinaria.personal p
      WHERE p.activo
        AND p.email = lower(auth.jwt() ->> 'email')
        AND (
          p.proyecto_actual_id = proyectos.id
          OR (p.email = 'jcovalle@eimontajes.cl' AND proyectos.id IN (
            'a5f2e764-582d-4746-8f73-9f799d6e6a42',
            '59afe319-7567-4552-bd9d-b0d313dd1072'
          ))
        )
    )
  );

-- Las APIs de la aplicación aplican el alcance de la cuenta antes de leer estos datos.
REVOKE ALL ON TABLE maquinaria.telemetria_diaria,
  maquinaria.telemetria_viajes,
  maquinaria.telemetria_posiciones,
  maquinaria.telemetria_sincronizaciones,
  maquinaria.telemetria_fechas_disponibles,
  maquinaria.telemetria_asignaciones_gerencia,
  maquinaria.historial_fallas_equipos,
  maquinaria.historial_ubicaciones_equipos
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION maquinaria.get_telemetria_kpis
  FROM PUBLIC, anon, authenticated;

INSERT INTO storage.buckets (id, name, public)
VALUES ('reportes-privados', 'reportes-privados', false)
ON CONFLICT (id) DO UPDATE SET public = false;

COMMIT;

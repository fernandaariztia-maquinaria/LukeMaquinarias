-- Ejecutar sobre una base desechable después del fixture y las migraciones 20261109 y 20261208000001.
INSERT INTO maquinaria.historial_ubicaciones_equipos (equipo_id, proyecto_id, proyecto_nombre, fecha_inicio, fecha_fin_real, estado)
VALUES
  ('20000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','Spence','2026-10-01','2026-10-15','FINALIZADA'),
  ('20000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000002','Andina','2026-10-15',null,'ACTIVA');

INSERT INTO maquinaria.reportes_diarios VALUES
  (1, '20000000-0000-4000-8000-000000000001', '2026-10-05'),
  (2, '20000000-0000-4000-8000-000000000001', '2026-10-18'),
  (3, '20000000-0000-4000-8000-000000000001', '2026-10-11'),
  (4, '20000000-0000-4000-8000-000000000002', '2026-10-15'),
  (5, '20000000-0000-4000-8000-000000000003', '2026-10-05');

INSERT INTO maquinaria.telemetria_diaria SELECT id, equipo_id, fecha FROM maquinaria.reportes_diarios;
INSERT INTO maquinaria.telemetria_viajes VALUES
  (1, '20000000-0000-4000-8000-000000000001', '2026-10-05', '08:00', '09:00', 60),
  (2, '20000000-0000-4000-8000-000000000001', '2026-10-18', '08:00', '09:00', 60),
  (3, '20000000-0000-4000-8000-000000000001', '2026-10-10', '23:30', '00:30', 60),
  (4, null, '2026-10-05', '08:00', '09:00', 60),
  (5, '20000000-0000-4000-8000-000000000003', '2026-10-05', '08:00', '09:00', 60);
INSERT INTO maquinaria.telemetria_posiciones VALUES
  (1, '20000000-0000-4000-8000-000000000001', 'PRUEBA', '2026-10-11T02:00:00Z'),
  (2, '20000000-0000-4000-8000-000000000001', 'PRUEBA', '2026-10-11T04:00:00Z'),
  (3, '20000000-0000-4000-8000-000000000001', 'PRUEBA', '2026-10-18T12:00:00Z'),
  (4, null, 'PRUEBA', '2026-10-18T12:00:00Z');

SELECT maquinaria.registrar_traslado_equipo(
  '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002',
  '2026-10-12', null, '2026-10-10', 'Traslado de prueba', 'Prueba local'
);
UPDATE maquinaria.equipos SET ultima_ubicacion_fecha = '2026-10-10T16:00:00Z'
WHERE id = '20000000-0000-4000-8000-000000000001';

DO $$
DECLARE
  obra_a uuid := '10000000-0000-4000-8000-000000000001';
  obra_b uuid := '10000000-0000-4000-8000-000000000002';
  equipo uuid := '20000000-0000-4000-8000-000000000001';
BEGIN
  IF (SELECT proyecto_actual_id FROM maquinaria.equipos WHERE id = equipo) IS DISTINCT FROM obra_b THEN
    RAISE EXCEPTION 'La asignación actual no cambió a la segunda obra';
  END IF;
  IF (SELECT maquinaria.proyectos_historial(e) FROM maquinaria.equipos e WHERE e.id = equipo)
      IS DISTINCT FROM ARRAY[obra_a, obra_b] THEN
    RAISE EXCEPTION 'El equipo debe pertenecer al historial de ambas obras';
  END IF;
  IF (SELECT maquinaria.proyecto_ultima_ubicacion(e) FROM maquinaria.equipos e WHERE e.id = equipo)
      IS DISTINCT FROM obra_a THEN
    RAISE EXCEPTION 'La última coordenada no cambia de obra al trasladar el equipo';
  END IF;

  IF (SELECT array_agg(maquinaria.proyecto_registro(r) ORDER BY id) FROM maquinaria.reportes_diarios r)
      IS DISTINCT FROM ARRAY[obra_a, obra_b, null, null, null] THEN
    RAISE EXCEPTION 'Atribución incorrecta de reportes, intervalo sin obra o día ambiguo';
  END IF;
  IF (SELECT array_agg(maquinaria.proyecto_registro(d) ORDER BY id) FROM maquinaria.telemetria_diaria d)
      IS DISTINCT FROM ARRAY[obra_a, obra_b, null, null, null] THEN
    RAISE EXCEPTION 'Atribución incorrecta de los resúmenes diarios';
  END IF;
  IF (SELECT array_agg(maquinaria.proyecto_registro(v) ORDER BY id) FROM maquinaria.telemetria_viajes v)
      IS DISTINCT FROM ARRAY[obra_a, obra_b, null, null, null] THEN
    RAISE EXCEPTION 'Atribución incorrecta de viajes, cruce de medianoche o viaje sin equipo';
  END IF;
  IF (SELECT array_agg(maquinaria.proyecto_registro(p) ORDER BY id) FROM maquinaria.telemetria_posiciones p)
      IS DISTINCT FROM ARRAY[obra_a, null, obra_b, null] THEN
    RAISE EXCEPTION 'Atribución incorrecta de GPS o del día local de Chile';
  END IF;
  IF (SELECT array_agg(fecha) FROM maquinaria.fechas_telemetria_por_obra(ARRAY[obra_a]))
      IS DISTINCT FROM ARRAY[date '2026-10-05'] THEN
    RAISE EXCEPTION 'Las fechas de telemetría mostraron otra obra o un viaje sin atribución';
  END IF;
  IF has_function_privilege('authenticated', 'maquinaria.obra_equipo_en_dia(uuid,date)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Los usuarios de navegador no deben ejecutar el resolutor directamente';
  END IF;
END;
$$;

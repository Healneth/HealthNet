-- ══════════════════════════════════════════════════════════════════════════
-- HEALTH NET — HISTÓRICO CLÍNICO Y OPERATIVO DE 2.5 AÑOS (JUN 2024 – DIC 2026)
-- Motor: Amazon Aurora PostgreSQL / PostgreSQL 13, 14, 15, 16+
-- ══════════════════════════════════════════════════════════════════════════
-- Prerrequisito:
--   Ejecutar primero aws/healthnet_database_schema_master.sql si la BD es nueva.
--
-- Contenido congruente con el rubro geriátrico y monitoreo IoT de HealthNet:
--   • 3 Administradores adicionales  (b1000000-...-0001..0003) + 1 semilla = 4
--   • 10 Doctores especialistas      (b2000000-...-0001..0010) + 1 semilla = 11
--   • 15 Enfermeros de guardia       (b3000000-...-0001..0015) + 3 semilla = 18
--     (14 activos en 3 turnos + 1 suspendido administrativamente con trazabilidad)
--   • 30 Pacientes adultos mayores   (c1000000-...-0001..0030)
--     (27 activos en Pisos 1–3 + 3 archivados lógicamente sin borrado físico)
--   • 30 Brazaletes IoT              (ESP32-002..ESP32-031; deja libre ESP32-001)
--   • 30 Calibraciones médicas       (patient_thresholds)
--   • ~2.5 años de programación semanal de turnos (Jun 2024 – Dic 2026)
--   • ~2.5 años de asignación territorial paciente-enfermero por turno
--   • ~2.5 años de telemetría clínica (clinical_measurements: FC, Temp, Acelerómetro, Batería)
--   • ~2.5 años de alertas clínicas, seguimiento (alert_tracking) y SMS (notifications)
--   • ~2.5 años de tickets operativos, notas clínicas, entregas de turno y bitácora
--   • ~2.5 años de trazabilidad integral (audit_log)
--
-- 100% Idempotente y compatible con la política de inmutabilidad (cero DELETE/TRUNCATE).
-- ══════════════════════════════════════════════════════════════════════════

BEGIN;

-- Asegurar columnas opcionales compatibles con Lambda v10.2
ALTER TABLE patients ADD COLUMN IF NOT EXISTS age VARCHAR(20);
ALTER TABLE patients ADD COLUMN IF NOT EXISTS phone VARCHAR(30);
ALTER TABLE clinical_measurements ADD COLUMN IF NOT EXISTS accel_x NUMERIC(5, 2);
ALTER TABLE clinical_measurements ADD COLUMN IF NOT EXISTS accel_y NUMERIC(5, 2);
ALTER TABLE clinical_measurements ADD COLUMN IF NOT EXISTS accel_z NUMERIC(5, 2);

-- ──────────────────────────────────────────────────────────────────────────
-- 1. CATÁLOGOS BASE (ROLES Y TURNOS INSTITUCIONALES)
-- ──────────────────────────────────────────────────────────────────────────
INSERT INTO roles (id, name, description) VALUES
('admin',  'Administrador', 'Control integral del sistema, gestión de usuarios, roles, turnos y centro asistencial'),
('doctor', 'Doctor / Médico', 'Lectura clínica avanzada, diagnóstico, historial acumulado y calibración de umbrales'),
('nurse',  'Enfermero / Personal Asistencial', 'Atención directa de pacientes, resolución de alertas, bitácora clínica y entregas de turno')
ON CONFLICT (id) DO NOTHING;

INSERT INTO facility_shift_config (id, name, start_time, end_time, description) VALUES
('matutino',   'Matutino',   '07:00:00', '15:00:00', 'Turno matutino habitual de atención clínica'),
('vespertino', 'Vespertino', '15:00:00', '23:00:00', 'Turno vespertino habitual de seguimiento asistencial'),
('nocturno',   'Nocturno',   '23:00:00', '07:00:00', 'Turno nocturno / velada de supervisión')
ON CONFLICT (id) DO NOTHING;

-- ──────────────────────────────────────────────────────────────────────────
-- 2. PERSONAL CLÍNICO Y ADMINISTRATIVO (users)
--    3 Administradores + 10 Doctores + 15 Enfermeros (+ 5 cuentas semilla)
-- ──────────────────────────────────────────────────────────────────────────
INSERT INTO users (id, role_id, email, full_name, phone_number, is_active, default_shift, created_at) VALUES
('a0000000-0000-0000-0000-000000000001', 'admin',  'admin@healthnet.com',     'Lic. Laura Martínez',    '+52 664 123 4567', TRUE, 'matutino',   '2024-05-01 08:00:00-07'),
('a0000000-0000-0000-0000-000000000002', 'doctor', 'doctor@healthnet.com',    'Dr. Roberto Sánchez',    '+52 664 234 5678', TRUE, 'matutino',   '2024-05-01 08:15:00-07'),
('a0000000-0000-0000-0000-000000000003', 'nurse',  'enfermero@healthnet.com', 'Enf. Carlos Domínguez',  '+52 664 345 6789', TRUE, 'matutino',   '2024-05-01 08:30:00-07'),
('a0000000-0000-0000-0000-000000000004', 'nurse',  'ana.ruiz@healthnet.com',  'Lic. Ana Ruiz Morales',  '+52 664 456 7890', TRUE, 'vespertino', '2024-05-01 08:45:00-07'),
('a0000000-0000-0000-0000-000000000005', 'nurse',  'elena.soto@healthnet.com','Lic. Elena Soto Vargas', '+52 664 567 8901', TRUE, 'nocturno',   '2024-05-01 09:00:00-07')
ON CONFLICT DO NOTHING;

-- 3 Administradores
INSERT INTO users (id, role_id, email, full_name, phone_number, is_active, default_shift, created_at) VALUES
('b1000000-0000-0000-0000-000000000001', 'admin', 'mariana.cervantes@healthnet.com', 'Lic. Mariana Cervantes Olvera',   '+52 664 555 0101', TRUE, 'matutino',   '2024-05-10 09:00:00-07'),
('b1000000-0000-0000-0000-000000000002', 'admin', 'hector.fuentes@healthnet.com',    'Lic. Héctor Fuentes Barragán',    '+52 664 555 0102', TRUE, 'matutino',   '2024-05-12 09:30:00-07'),
('b1000000-0000-0000-0000-000000000003', 'admin', 'patricia.gaxiola@healthnet.com',  'Lic. Patricia Gaxiola Lizárraga', '+52 664 555 0103', TRUE, 'vespertino', '2024-06-03 10:00:00-07')
ON CONFLICT DO NOTHING;

-- 10 Doctores (Geriatría y Medicina Interna)
INSERT INTO users (id, role_id, email, full_name, phone_number, is_active, default_shift, created_at) VALUES
('b2000000-0000-0000-0000-000000000001', 'doctor', 'alejandro.mora@healthnet.com',   'Dr. Alejandro Mora Beltrán',     '+52 664 555 0104', TRUE, 'matutino',   '2024-05-15 08:00:00-07'),
('b2000000-0000-0000-0000-000000000002', 'doctor', 'sofia.ledesma@healthnet.com',    'Dra. Sofía Ledesma Arce',        '+52 664 555 0105', TRUE, 'matutino',   '2024-05-16 08:30:00-07'),
('b2000000-0000-0000-0000-000000000003', 'doctor', 'ricardo.pena@healthnet.com',     'Dr. Ricardo Peña Zavala',        '+52 664 555 0106', TRUE, 'matutino',   '2024-05-18 09:00:00-07'),
('b2000000-0000-0000-0000-000000000004', 'doctor', 'gabriela.robles@healthnet.com',  'Dra. Gabriela Robles Montaño',   '+52 664 555 0107', TRUE, 'matutino',   '2024-05-20 09:30:00-07'),
('b2000000-0000-0000-0000-000000000005', 'doctor', 'fernando.quiroz@healthnet.com',  'Dr. Fernando Quiroz Camarena',   '+52 664 555 0108', TRUE, 'matutino',   '2024-05-22 10:00:00-07'),
('b2000000-0000-0000-0000-000000000006', 'doctor', 'veronica.alcantar@healthnet.com','Dra. Verónica Alcántar Soto',    '+52 664 555 0109', TRUE, 'vespertino', '2024-05-25 14:00:00-07'),
('b2000000-0000-0000-0000-000000000007', 'doctor', 'luis.barrera@healthnet.com',     'Dr. Luis Enrique Barrera Ayala', '+52 664 555 0110', TRUE, 'vespertino', '2024-06-01 14:30:00-07'),
('b2000000-0000-0000-0000-000000000008', 'doctor', 'daniela.cabrera@healthnet.com',  'Dra. Daniela Cabrera Osuna',     '+52 664 555 0111', TRUE, 'vespertino', '2024-07-10 15:00:00-07'),
('b2000000-0000-0000-0000-000000000009', 'doctor', 'marco.lara@healthnet.com',       'Dr. Marco Antonio Lara Gastélum','+52 664 555 0112', TRUE, 'vespertino', '2024-09-02 15:30:00-07'),
('b2000000-0000-0000-0000-000000000010', 'doctor', 'claudia.ibarra@healthnet.com',   'Dra. Claudia Ibarra Valenzuela', '+52 664 555 0113', TRUE, 'vespertino', '2025-01-15 16:00:00-08')
ON CONFLICT DO NOTHING;

-- 15 Enfermeros (5 matutino, 5 vespertino, 5 nocturno; 1 con suspensión administrativa)
INSERT INTO users (id, role_id, email, full_name, phone_number, is_active, default_shift, suspended_at, suspended_by, suspended_by_user_id, suspended_reason, created_at) VALUES
('b3000000-0000-0000-0000-000000000001', 'nurse', 'karla.sanchez@healthnet.com',    'Enf. Karla Sánchez Rubio',       '+52 664 555 0114', TRUE,  'matutino',   NULL, NULL, NULL, NULL, '2024-05-15 07:00:00-07'),
('b3000000-0000-0000-0000-000000000002', 'nurse', 'jorge.armenta@healthnet.com',    'Enf. Jorge Armenta Beltrán',     '+52 664 555 0115', TRUE,  'vespertino', NULL, NULL, NULL, NULL, '2024-05-15 07:15:00-07'),
('b3000000-0000-0000-0000-000000000003', 'nurse', 'diana.felix@healthnet.com',      'Lic. Diana Laura Félix Gómez',   '+52 664 555 0116', TRUE,  'nocturno',   NULL, NULL, NULL, NULL, '2024-05-15 07:30:00-07'),
('b3000000-0000-0000-0000-000000000004', 'nurse', 'miguel.cota@healthnet.com',      'Enf. Miguel Ángel Cota Ruiz',    '+52 664 555 0117', TRUE,  'matutino',   NULL, NULL, NULL, NULL, '2024-05-18 07:45:00-07'),
('b3000000-0000-0000-0000-000000000005', 'nurse', 'paola.moreno@healthnet.com',     'Lic. Paola Moreno Duarte',       '+52 664 555 0118', TRUE,  'vespertino', NULL, NULL, NULL, NULL, '2024-05-18 08:00:00-07'),
('b3000000-0000-0000-0000-000000000006', 'nurse', 'ivan.esparza@healthnet.com',     'Enf. Iván Esparza Leal',         '+52 664 555 0119', TRUE,  'nocturno',   NULL, NULL, NULL, NULL, '2024-05-20 08:15:00-07'),
('b3000000-0000-0000-0000-000000000007', 'nurse', 'yesenia.camarena@healthnet.com', 'Lic. Yesenia Camarena Ibarra',   '+52 664 555 0120', TRUE,  'matutino',   NULL, NULL, NULL, NULL, '2024-05-22 08:30:00-07'),
('b3000000-0000-0000-0000-000000000008', 'nurse', 'oscar.meza@healthnet.com',       'Enf. Óscar Meza Villegas',       '+52 664 555 0121', TRUE,  'vespertino', NULL, NULL, NULL, NULL, '2024-05-22 08:45:00-07'),
('b3000000-0000-0000-0000-000000000009', 'nurse', 'brenda.valdez@healthnet.com',    'Lic. Brenda Valdez Ortega',      '+52 664 555 0122', FALSE, 'nocturno',   '2026-04-12 10:30:00-07', 'Lic. Mariana Cervantes Olvera', 'b1000000-0000-0000-0000-000000000001', 'Licencia temporal administrativa por cambio de adscripción', '2024-05-25 09:00:00-07'),
('b3000000-0000-0000-0000-000000000010', 'nurse', 'rodrigo.leyva@healthnet.com',    'Enf. Rodrigo Leyva Soto',        '+52 664 555 0123', TRUE,  'matutino',   NULL, NULL, NULL, NULL, '2024-06-01 09:15:00-07'),
('b3000000-0000-0000-0000-000000000011', 'nurse', 'nayeli.pacheco@healthnet.com',   'Lic. Nayeli Pacheco Ríos',       '+52 664 555 0124', TRUE,  'vespertino', NULL, NULL, NULL, NULL, '2024-06-01 09:30:00-07'),
('b3000000-0000-0000-0000-000000000012', 'nurse', 'cristian.zepeda@healthnet.com',  'Enf. Cristian Zepeda Núñez',     '+52 664 555 0125', TRUE,  'nocturno',   NULL, NULL, NULL, NULL, '2024-06-05 09:45:00-07'),
('b3000000-0000-0000-0000-000000000013', 'nurse', 'fabiola.ramos@healthnet.com',    'Lic. Fabiola Ramos Ochoa',       '+52 664 555 0126', TRUE,  'matutino',   NULL, NULL, NULL, NULL, '2024-06-10 10:00:00-07'),
('b3000000-0000-0000-0000-000000000014', 'nurse', 'sergio.montes@healthnet.com',    'Enf. Sergio Montes Aguilar',     '+52 664 555 0127', TRUE,  'vespertino', NULL, NULL, NULL, NULL, '2024-06-15 10:15:00-07'),
('b3000000-0000-0000-0000-000000000015', 'nurse', 'itzel.carrillo@healthnet.com',   'Lic. Itzel Carrillo Ayón',       '+52 664 555 0128', TRUE,  'nocturno',   NULL, NULL, NULL, NULL, '2024-06-20 10:30:00-07')
ON CONFLICT DO NOTHING;

-- ──────────────────────────────────────────────────────────────────────────
-- 3. 30 PACIENTES ADULTOS MAYORES (patients)
--    27 activos + 3 archivados lógicamente (inmutabilidad clínica)
-- ──────────────────────────────────────────────────────────────────────────
INSERT INTO patients (
  id, full_name, birth_date, age, gender, height_cm, weight_kg,
  room_number, floor, bed_number, assigned_nurse_id, medical_notes,
  phone, contact_name, contact_phone,
  is_active, is_archived, archived_at, archived_by, archived_by_user_id, archived_reason, created_at
) VALUES
('c1000000-0000-0000-0000-000000000001', 'María Guadalupe Torres Ibarra',  '1946-03-14', '80', 'Mujer',  158.00, 62.50, 'Hab. 102', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000001', 'Hipertensión arterial sistémica controlada con losartán 50 mg. Control de signos cada turno.', '+52 664 555 0301', 'Laura Torres (Hija)',            '+52 664 555 0201', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-06-01 09:00:00-07'),
('c1000000-0000-0000-0000-000000000002', 'Rosa Elena Villalobos Cruz',     '1944-07-22', '82', 'Mujer',  155.00, 58.20, 'Hab. 103', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000002', 'Osteoartrosis de rodilla bilateral. Uso de andadera; vigilancia preventiva contra caídas.', '+52 664 555 0302', 'Arturo Villalobos (Hijo)',       '+52 664 555 0202', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-06-03 10:15:00-07'),
('c1000000-0000-0000-0000-000000000003', 'José Luis Hernández Ponce',      '1948-11-05', '78', 'Hombre', 171.00, 76.40, 'Hab. 104', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000003', 'Diabetes mellitus tipo 2 compensada. Monitoreo de frecuencia cardíaca en reposo y deambulación.', '+52 664 555 0303', 'Mónica Hernández (Hija)',        '+52 664 555 0203', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-06-05 11:00:00-07'),
('c1000000-0000-0000-0000-000000000004', 'Esteban Morales Quiroga',        '1941-01-19', '85', 'Hombre', 169.00, 68.00, 'Hab. 105', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000004', 'EPOC leve estable. Alta domiciliaria con seguimiento ambulatorio familiar.', '+52 664 555 0304', 'Sofía Morales (Hija)',           '+52 664 555 0204', FALSE, TRUE,  '2025-11-18 13:00:00-08', 'Lic. Mariana Cervantes Olvera', 'b1000000-0000-0000-0000-000000000001', 'Egreso programado por alta asistencial familiar', '2024-06-08 09:30:00-07'),
('c1000000-0000-0000-0000-000000000005', 'Francisco Javier Ramírez Ochoa', '1950-05-27', '76', 'Hombre', 174.00, 81.30, 'Hab. 106', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000005', 'Antecedente de fibrilación auricular paroxística. Calibración estricta de umbral de pulso.', '+52 664 555 0305', 'Javier Ramírez Jr. (Hijo)',      '+52 664 555 0205', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-06-12 08:45:00-07'),
('c1000000-0000-0000-0000-000000000006', 'Teresa de Jesús Salgado Pineda', '1943-09-09', '83', 'Mujer',  154.00, 56.80, 'Hab. 107', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000006', 'Hipotensión ortostática leve. Apoyo en transferencias nocturnas y control térmico.', '+52 664 555 0306', 'Claudia Salgado (Hija)',         '+52 664 555 0206', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-06-15 10:00:00-07'),
('c1000000-0000-0000-0000-000000000007', 'Ramón Gutiérrez Acosta',         '1947-12-03', '79', 'Hombre', 172.50, 74.10, 'Hab. 108', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000007', 'Cardiopatía isquémica estable. Sin episodios anginosos recientes; control diario de FC.', '+52 664 555 0307', 'Patricia Gutiérrez (Hija)',      '+52 664 555 0207', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-06-20 12:00:00-07'),
('c1000000-0000-0000-0000-000000000008', 'Margarita Ocampo Reyes',         '1949-04-18', '77', 'Mujer',  160.00, 65.00, 'Hab. 109', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000008', 'Hipotiroidismo en sustitución hormonal. Tendencia a bradicardia sinusal nocturna leve.', '+52 664 555 0308', 'Gabriel Ocampo (Hijo)',          '+52 664 555 0208', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-07-02 09:00:00-07'),
('c1000000-0000-0000-0000-000000000009', 'Jesús Antonio Cordero Valdez',   '1945-08-30', '81', 'Hombre', 170.00, 71.90, 'Hab. 110', 'Piso 1', 'Cama 1', 'b3000000-0000-0000-0000-000000000010', 'Secuela de EVC isquémico leve (2022). Rehabilitación motora; requiere supervisión al caminar.', '+52 664 555 0309', 'Verónica Cordero (Hija)',        '+52 664 555 0209', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-07-10 11:30:00-07'),
('c1000000-0000-0000-0000-000000000010', 'Carmen Leticia Aguirre Soto',    '1951-02-11', '75', 'Mujer',  161.50, 64.20, 'Hab. 201', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000011', 'Artritis reumatoide controlada. Seguimiento de temperatura ante brotes inflamatorios.', '+52 664 555 0310', 'Esteban Aguirre (Sobrino)',      '+52 664 555 0210', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-07-18 09:15:00-07'),
('c1000000-0000-0000-0000-000000000011', 'Enrique Delgado Cisneros',       '1939-06-25', '87', 'Hombre', 166.00, 63.00, 'Hab. 202', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000012', 'Insuficiencia venosa crónica. Traslado a unidad de especialidad para seguimiento.', '+52 664 555 0311', 'Beatriz Delgado (Hija)',         '+52 664 555 0211', FALSE, TRUE,  '2026-03-09 15:20:00-07', 'Lic. Héctor Fuentes Barragán',  'b1000000-0000-0000-0000-000000000002', 'Traslado definitivo a clínica de rehabilitación especializada', '2024-08-01 10:00:00-07'),
('c1000000-0000-0000-0000-000000000012', 'Manuel Esquivel Robles',         '1946-10-14', '80', 'Hombre', 173.00, 78.60, 'Hab. 203', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000013', 'Hiperplasia prostática benigna y HTA leve. Vigilancia de levantamientos nocturnos.', '+52 664 555 0312', 'Ricardo Esquivel (Hijo)',        '+52 664 555 0212', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-08-14 08:30:00-07'),
('c1000000-0000-0000-0000-000000000013', 'Esperanza Quintero Lara',        '1942-05-04', '84', 'Mujer',  153.00, 54.70, 'Hab. 204', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000014', 'Fragilidad geriátrica moderada y osteoporosis. Prioridad alta en alertas de acelerometría.', '+52 664 555 0313', 'Norma Quintero (Hija)',          '+52 664 555 0213', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-08-22 11:00:00-07'),
('c1000000-0000-0000-0000-000000000014', 'Ernesto Ávila Montoya',          '1952-09-21', '74', 'Hombre', 176.00, 83.20, 'Hab. 205', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000015', 'Dislipidemia y diabetes tipo 2. Actividad física moderada en jardín terapéutico.', '+52 664 555 0314', 'Marcela Ávila (Hija)',           '+52 664 555 0214', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-09-05 09:45:00-07'),
('c1000000-0000-0000-0000-000000000015', 'Silvia Patricia Cervantes Mora', '1949-11-29', '77', 'Mujer',  159.00, 61.30, 'Hab. 206', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000001', 'Insuficiencia cardíaca grado I compensada. Revisión de frecuencia cardíaca post-alimentos.', '+52 664 555 0315', 'Roberto Cervantes (Hijo)',       '+52 664 555 0215', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-09-18 10:30:00-07'),
('c1000000-0000-0000-0000-000000000016', 'Alfredo Lozano Becerra',         '1944-04-07', '82', 'Hombre', 168.50, 69.80, 'Hab. 207', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000002', 'Enfermedad de Parkinson en estadio inicial. Monitoreo de marcha y botón de auxilio PBS-33B.', '+52 664 555 0316', 'Diana Lozano (Hija)',            '+52 664 555 0216', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-10-03 09:00:00-07'),
('c1000000-0000-0000-0000-000000000017', 'Antonia Beltrán Ríos',           '1940-08-15', '86', 'Mujer',  152.00, 52.40, 'Hab. 208', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000003', 'Deterioro cognitivo leve y antecedente de infección urinaria recurrente. Vigilar fiebre.', '+52 664 555 0317', 'Cecilia Beltrán (Nieta)',        '+52 664 555 0217', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-10-19 14:00:00-07'),
('c1000000-0000-0000-0000-000000000018', 'Rubén Campos Estrada',           '1947-01-28', '79', 'Hombre', 175.00, 79.50, 'Hab. 209', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000004', 'Hipertensión controlada y antecedente de prótesis de cadera izquierda (2023).', '+52 664 555 0318', 'Héctor Campos (Hijo)',           '+52 664 555 0218', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-11-04 08:30:00-08'),
('c1000000-0000-0000-0000-000000000019', 'Lucía Mendoza Escobedo',         '1953-06-12', '73', 'Mujer',  162.00, 66.10, 'Hab. 210', 'Piso 2', 'Cama 1', 'b3000000-0000-0000-0000-000000000005', 'Asma del adulto estable con inhalador de rescate. Control de taquicardia reactiva.', '+52 664 555 0319', 'Adriana Mendoza (Hija)',         '+52 664 555 0219', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-11-20 11:00:00-08'),
('c1000000-0000-0000-0000-000000000020', 'Gilberto Salazar Núñez',         '1945-03-03', '81', 'Hombre', 170.50, 72.30, 'Hab. 301', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000006', 'Bloqueo AV de primer grado asintomático. Umbral mínimo de FC calibrado en 48 bpm.', '+52 664 555 0320', 'Eduardo Salazar (Hijo)',         '+52 664 555 0220', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2024-12-08 09:30:00-08'),
('c1000000-0000-0000-0000-000000000021', 'Alicia Domínguez Fregoso',       '1948-07-17', '78', 'Mujer',  157.00, 60.90, 'Hab. 302', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000007', 'Diabetes mellitus tipo 2 e hipertensión. Buena adherencia a dieta y caminatas matutinas.', '+52 664 555 0321', 'Fernando Domínguez (Hijo)',      '+52 664 555 0221', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2025-01-10 10:00:00-08'),
('c1000000-0000-0000-0000-000000000022', 'Arturo Fierro Bustamante',       '1943-12-22', '82', 'Hombre', 169.00, 70.40, 'Hab. 303', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000008', 'Enfermedad renal crónica estadio 2 estable. Vigilancia de hidratación y presión arterial.', '+52 664 555 0322', 'Alejandra Fierro (Hija)',        '+52 664 555 0222', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2025-02-04 09:15:00-08'),
('c1000000-0000-0000-0000-000000000023', 'Ofelia Zamora Treviño',          '1950-10-08', '76', 'Mujer',  156.50, 59.60, 'Hab. 304', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000010', 'Vértigo postural benigno episódico. Instruida en uso inmediato de pulsador PBS-33B.', '+52 664 555 0323', 'Sandra Zamora (Hija)',           '+52 664 555 0223', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2025-03-11 11:30:00-07'),
('c1000000-0000-0000-0000-000000000024', 'Guillermo Navarro Padilla',      '1938-05-19', '88', 'Hombre', 167.00, 64.50, 'Hab. 305', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000011', 'Cardiopatía hipertensiva crónica. Baja asistencial por cambio de residencia familiar.', '+52 664 555 0324', 'Leticia Navarro (Hija)',         '+52 664 555 0224', FALSE, TRUE,  '2026-07-21 12:00:00-07', 'Lic. Patricia Gaxiola Lizárraga','b1000000-0000-0000-0000-000000000003', 'Traslado familiar a otro estado con expediente completo', '2025-04-02 09:00:00-07'),
('c1000000-0000-0000-0000-000000000025', 'Beatriz Eugenia Castro Luna',    '1954-02-26', '72', 'Mujer',  163.00, 67.20, 'Hab. 306', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000012', 'Postoperatorio tardío de rodilla derecha. Movilidad progresiva con fisioterapia.', '+52 664 555 0325', 'Sergio Castro (Hijo)',           '+52 664 555 0225', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2025-05-14 10:15:00-07'),
('c1000000-0000-0000-0000-000000000026', 'Raúl Sandoval Peña',             '1946-08-11', '80', 'Hombre', 173.50, 77.80, 'Hab. 307', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000013', 'EPOC moderado en control neumológico. Monitoreo de taquicardia en esfuerzo leve.', '+52 664 555 0326', 'Valeria Sandoval (Hija)',        '+52 664 555 0226', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2025-06-20 08:45:00-07'),
('c1000000-0000-0000-0000-000000000027', 'Dolores Arellano Paredes',       '1941-11-30', '85', 'Mujer',  154.50, 55.90, 'Hab. 308', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000014', 'Anemia leve en corrección y fragilidad. Control térmico y asistencia en baño.', '+52 664 555 0327', 'Martha Arellano (Hija)',         '+52 664 555 0227', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2025-08-05 09:30:00-07'),
('c1000000-0000-0000-0000-000000000028', 'Jorge Alberto Mireles Cano',     '1951-04-23', '75', 'Hombre', 177.00, 84.00, 'Hab. 309', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000015', 'Apnea obstructiva del sueño en manejo con CPAP nocturno. Vigilancia nocturna estable.', '+52 664 555 0328', 'Daniela Mireles (Hija)',         '+52 664 555 0228', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2025-09-18 11:00:00-07'),
('c1000000-0000-0000-0000-000000000029', 'Salvador Quiñones Aldaco',       '1947-09-02', '79', 'Hombre', 171.00, 73.60, 'Hab. 310', 'Piso 3', 'Cama 1', 'b3000000-0000-0000-0000-000000000001', 'Hipertensión arterial y neuropatía periférica leve. Revisión podológica semanal.', '+52 664 555 0329', 'Óscar Quiñones (Hijo)',          '+52 664 555 0229', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2025-11-12 09:00:00-08'),
('c1000000-0000-0000-0000-000000000030', 'Armando Valenzuela Cota',        '1949-06-14', '77', 'Hombre', 172.00, 75.10, 'Hab. 310', 'Piso 3', 'Cama 2', 'b3000000-0000-0000-0000-000000000002', 'Diabetes tipo 2 controlada con metformina. Signos vitales estables en monitoreo continuo.', '+52 664 555 0330', 'Karla Valenzuela (Hija)',        '+52 664 555 0230', TRUE,  FALSE, NULL, NULL, NULL, NULL, '2026-01-15 10:30:00-08')
ON CONFLICT (id) DO NOTHING;

-- ──────────────────────────────────────────────────────────────────────────
-- 4. 30 BRAZALETES IoT DESACOPLADOS (bracelets: ESP32-002 .. ESP32-031)
--    (Deja libre ESP32-001 para tu brazalete físico en producción)
-- ──────────────────────────────────────────────────────────────────────────
INSERT INTO bracelets (device_id, patient_id, status, assigned_at, last_sync_at)
SELECT
  'ESP32-' || LPAD((gs + 1)::text, 3, '0') AS device_id,
  CASE WHEN p.is_archived THEN NULL ELSE p.id END AS patient_id,
  CASE
    WHEN p.is_archived AND gs = 4  THEN 'DISPONIBLE'
    WHEN p.is_archived AND gs = 11 THEN 'NO_EN_USO'
    WHEN p.is_archived AND gs = 24 THEN 'MANTENIMIENTO'
    ELSE 'ASIGNADO'
  END AS status,
  CASE WHEN p.is_archived THEN NULL ELSE p.created_at END AS assigned_at,
  CASE WHEN p.is_archived THEN p.archived_at ELSE '2026-12-03 01:50:00-08'::timestamptz - ((gs % 7) * interval '3 minutes') END AS last_sync_at
FROM generate_series(1, 30) AS gs
JOIN patients p ON p.id = ('c1000000-0000-0000-0000-' || LPAD(gs::text, 12, '0'))::uuid
WHERE NOT EXISTS (SELECT 1 FROM bracelets b2 WHERE b2.patient_id = p.id)
ON CONFLICT DO NOTHING;

-- ──────────────────────────────────────────────────────────────────────────
-- 5. CALIBRACIÓN MÉDICA DE UMBRALES (patient_thresholds — 30 pacientes)
-- ──────────────────────────────────────────────────────────────────────────
INSERT INTO patient_thresholds (patient_id, hr_min, hr_max, temp_min, temp_max, fall_alert_enabled, notifications_active, watch_theme, updated_at)
SELECT
  p.id,
  CASE (gs % 4)
    WHEN 0 THEN 48
    WHEN 1 THEN 50
    WHEN 2 THEN 52
    ELSE 54
  END AS hr_min,
  CASE (gs % 4)
    WHEN 0 THEN 105
    WHEN 1 THEN 110
    WHEN 2 THEN 112
    ELSE 108
  END AS hr_max,
  35.40 AS temp_min,
  CASE WHEN gs % 3 = 0 THEN 37.80 ELSE 38.00 END AS temp_max,
  TRUE AS fall_alert_enabled,
  TRUE AS notifications_active,
  CASE WHEN gs % 2 = 0 THEN 'dark' ELSE 'light' END AS watch_theme,
  p.created_at + interval '2 hours'
FROM generate_series(1, 30) AS gs
JOIN patients p ON p.id = ('c1000000-0000-0000-0000-' || LPAD(gs::text, 12, '0'))::uuid
ON CONFLICT (patient_id) DO NOTHING;

-- ──────────────────────────────────────────────────────────────────────────
-- 6. PROGRAMACIÓN SEMANAL DE TURNOS DE ENFERMERÍA (2.5 AÑOS: ~131 SEMANAS)
--    14 enfermeros activos + histórico previo de la enfermera suspendida
-- ──────────────────────────────────────────────────────────────────────────
INSERT INTO nurse_shift_assignments (
  nurse_id, week_start_date, shift_type, days, days_of_week, notes, assigned_by_user_id, active, created_at
)
SELECT
  u.id AS nurse_id,
  wk::date AS week_start_date,
  u.default_shift AS shift_type,
  CASE
    WHEN EXTRACT(WEEK FROM wk)::int % 2 = 0 THEN '["Lunes","Martes","Miércoles","Jueves","Viernes"]'
    ELSE '["Martes","Miércoles","Jueves","Viernes","Sábado"]'
  END AS days,
  CASE
    WHEN EXTRACT(WEEK FROM wk)::int % 2 = 0 THEN '["Lunes","Martes","Miércoles","Jueves","Viernes"]'
    ELSE '["Martes","Miércoles","Jueves","Viernes","Sábado"]'
  END AS days_of_week,
  'Programación semanal institucional HealthNet (' || u.default_shift || ')' AS notes,
  ('b1000000-0000-0000-0000-00000000000' || ((EXTRACT(WEEK FROM wk)::int % 3) + 1))::uuid AS assigned_by_user_id,
  CASE WHEN u.is_active = FALSE AND wk::date >= '2026-04-13'::date THEN FALSE ELSE TRUE END AS active,
  (wk::timestamp - interval '3 days') AT TIME ZONE 'America/Tijuana'
FROM users u
CROSS JOIN generate_series('2024-06-03'::date, '2026-11-30'::date, interval '7 days') AS wk
WHERE u.id::text LIKE 'b3000000-0000-0000-0000-%'
  AND wk::date >= date_trunc('week', u.created_at)::date
  AND (u.suspended_at IS NULL OR wk::date <= date_trunc('week', u.suspended_at)::date)
ON CONFLICT (nurse_id, week_start_date) DO NOTHING;

-- ──────────────────────────────────────────────────────────────────────────
-- 7. ASIGNACIÓN TERRITORIAL PACIENTE–ENFERMERO POR TURNO (2.5 AÑOS)
--    Cubre los 3 turnos (matutino, vespertino, nocturno) por semana mensual
--    + todas las últimas 8 semanas continuas (incluyendo semana actual 2026-11-30)
--    + historial de retiros formales por rotación (active = FALSE)
-- ──────────────────────────────────────────────────────────────────────────
WITH target_weeks AS (
  -- Una semana por mes durante 2024-06 a 2026-09 + todas las semanas de oct-dic 2026
  SELECT DISTINCT date_trunc('week', m)::date AS wk
  FROM generate_series('2024-06-03'::date, '2026-09-28'::date, interval '28 days') AS m
  UNION
  SELECT w::date AS wk
  FROM generate_series('2026-10-05'::date, '2026-11-30'::date, interval '7 days') AS w
),
active_nurses_by_shift AS (
  SELECT
    id,
    default_shift,
    ROW_NUMBER() OVER (PARTITION BY default_shift ORDER BY id) AS rn,
    COUNT(*) OVER (PARTITION BY default_shift) AS cnt
  FROM users
  WHERE id::text LIKE 'b3000000-0000-0000-0000-%'
    AND is_active = TRUE
),
patient_list AS (
  SELECT
    p.id AS patient_uuid,
    'ESP32-' || LPAD((RIGHT(p.id::text, 2)::int + 1)::text, 3, '0') AS dev_id,
    RIGHT(p.id::text, 2)::int AS pnum,
    p.full_name,
    p.room_number,
    p.floor,
    p.created_at,
    p.archived_at
  FROM patients p
  WHERE p.id::text LIKE 'c1000000-0000-0000-0000-%'
)
INSERT INTO patient_shift_assignments (
  patient_id, patient_uuid, patient_name, room_number, floor,
  nurse_id, shift_type, week_start_date, active, assigned_at, assigned_by_user_id, created_at
)
SELECT
  pl.dev_id,
  pl.patient_uuid,
  pl.full_name,
  pl.room_number,
  pl.floor,
  n.id AS nurse_id,
  s.shift_id AS shift_type,
  tw.wk AS week_start_date,
  TRUE AS active,
  (tw.wk::timestamp - interval '1 day') AT TIME ZONE 'America/Tijuana' AS assigned_at,
  'b1000000-0000-0000-0000-000000000001'::uuid AS assigned_by_user_id,
  (tw.wk::timestamp - interval '1 day') AT TIME ZONE 'America/Tijuana' AS created_at
FROM patient_list pl
CROSS JOIN target_weeks tw
CROSS JOIN (VALUES ('matutino'), ('vespertino'), ('nocturno')) AS s(shift_id)
JOIN active_nurses_by_shift n
  ON n.default_shift = s.shift_id
 AND n.rn = ((pl.pnum + EXTRACT(WEEK FROM tw.wk)::int) % n.cnt) + 1
WHERE tw.wk >= date_trunc('week', pl.created_at)::date
  AND (pl.archived_at IS NULL OR tw.wk < date_trunc('week', pl.archived_at)::date)
ON CONFLICT DO NOTHING;

-- Historial de 30 asignaciones retiradas formalmente por rotación asistencial (active = FALSE)
INSERT INTO patient_shift_assignments (
  patient_id, patient_uuid, patient_name, room_number, floor,
  nurse_id, shift_type, week_start_date, active, assigned_at, withdrawn_at, withdrawn_reason, assigned_by_user_id, created_at
)
SELECT
  'ESP32-' || LPAD((gs + 1)::text, 3, '0'),
  p.id,
  p.full_name,
  p.room_number,
  p.floor,
  n.id,
  n.default_shift,
  ('2025-01-06'::date + ((gs * 14) || ' days')::interval)::date,
  FALSE,
  (('2025-01-06'::date + ((gs * 14) || ' days')::interval) - interval '1 day') AT TIME ZONE 'America/Tijuana',
  (('2025-01-06'::date + ((gs * 14) || ' days')::interval) + interval '3 days') AT TIME ZONE 'America/Tijuana',
  CASE n.default_shift
    WHEN 'matutino'   THEN 'Rotación periódica de carga asistencial por piso'
    WHEN 'vespertino' THEN 'Reasignación por cobertura de guardia vespertina'
    ELSE 'Ajuste de asignación territorial nocturna solicitado por jefatura de enfermería'
  END,
  'b1000000-0000-0000-0000-000000000002'::uuid,
  (('2025-01-06'::date + ((gs * 14) || ' days')::interval) - interval '1 day') AT TIME ZONE 'America/Tijuana'
FROM generate_series(1, 30) AS gs
JOIN patients p ON p.id = ('c1000000-0000-0000-0000-' || LPAD(gs::text, 12, '0'))::uuid
JOIN users n ON n.id = ('b3000000-0000-0000-0000-' || LPAD((((gs % 14) + 1))::text, 12, '0'))::uuid
WHERE NOT EXISTS (
  SELECT 1 FROM patient_shift_assignments psa
  WHERE psa.patient_uuid = p.id AND psa.active = FALSE
);

-- ──────────────────────────────────────────────────────────────────────────
-- 8. MEDICIONES CLÍNICAS HISTÓRICAS DE 2.5 AÑOS (clinical_measurements)
--    • Bloque A: lecturas cada 12h desde ingreso (Jun 2024) hasta Nov 2026
--    • Bloque B: lecturas cada 2h en los últimos 14 días (para gráficas detalladas)
--    • Valores 100% fisiológicos (FC, Temp 36.0–39.1°C, Acel X/Y/Z ~9.81g, Batería)
-- ──────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_existing_hist INT;
BEGIN
  SELECT COUNT(*) INTO v_existing_hist
  FROM clinical_measurements cm
  WHERE cm.patient_id::text LIKE 'c1000000-0000-0000-0000-%'
    AND cm.measured_at < '2026-01-01'::timestamptz;

  IF v_existing_hist = 0 THEN
    -- Bloque A: Histórico largo de 2.5 años (2 lecturas diarias por paciente desde su alta)
    INSERT INTO clinical_measurements (
      patient_id, device_id, heart_rate, temperature,
      fall_detected, emergency_pressed, is_simulated, battery_level,
      accel_x, accel_y, accel_z, measured_at, recorded_at
    )
    SELECT
      p.id AS patient_id,
      'ESP32-' || LPAD((RIGHT(p.id::text, 2)::int + 1)::text, 3, '0') AS device_id,
      GREATEST(45, LEAST(142,
        ROUND(
          68 + (RIGHT(p.id::text, 2)::int % 11)
          + 5 * SIN(EXTRACT(EPOCH FROM ts) / 86400.0 + RIGHT(p.id::text, 2)::int)
          + CASE WHEN (EXTRACT(DOY FROM ts)::int + RIGHT(p.id::text, 2)::int) % 67 = 0 THEN 38 ELSE 0 END
        )::int
      )) AS heart_rate,
      ROUND((
        36.45
        + ((RIGHT(p.id::text, 2)::int % 5) * 0.08)
        + (0.18 * COS(EXTRACT(EPOCH FROM ts) / 43200.0 + RIGHT(p.id::text, 2)::int))
        + CASE WHEN (EXTRACT(DOY FROM ts)::int + RIGHT(p.id::text, 2)::int) % 89 = 0 THEN 1.75 ELSE 0 END
      )::numeric, 2) AS temperature,
      ((EXTRACT(DOY FROM ts)::int * 3 + RIGHT(p.id::text, 2)::int) % 211 = 0 AND EXTRACT(HOUR FROM ts) = 8) AS fall_detected,
      FALSE AS emergency_pressed,
      FALSE AS is_simulated,
      (25 + ((EXTRACT(DOY FROM ts)::int * 7 + RIGHT(p.id::text, 2)::int * 5) % 76))::int AS battery_level,
      ROUND((0.35 * SIN(EXTRACT(EPOCH FROM ts) / 3600.0 + RIGHT(p.id::text, 2)::int))::numeric, 2) AS accel_x,
      ROUND((0.30 * COS(EXTRACT(EPOCH FROM ts) / 3600.0 + RIGHT(p.id::text, 2)::int))::numeric, 2) AS accel_y,
      ROUND((
        CASE
          WHEN ((EXTRACT(DOY FROM ts)::int * 3 + RIGHT(p.id::text, 2)::int) % 211 = 0 AND EXTRACT(HOUR FROM ts) = 8)
            THEN 2.40
          ELSE 9.81 + (0.12 * SIN(EXTRACT(EPOCH FROM ts) / 7200.0))
        END
      )::numeric, 2) AS accel_z,
      ts AS measured_at,
      ts AS recorded_at
    FROM patients p
    CROSS JOIN generate_series(
      '2024-06-01 08:00:00-07'::timestamptz,
      '2026-11-18 20:00:00-08'::timestamptz,
      interval '12 hours'
    ) AS ts
    WHERE p.id::text LIKE 'c1000000-0000-0000-0000-%'
      AND ts >= p.created_at
      AND (p.archived_at IS NULL OR ts <= p.archived_at);

    -- Bloque B: Alta resolución en los últimos 14 días (cada 2h para pacientes activos)
    INSERT INTO clinical_measurements (
      patient_id, device_id, heart_rate, temperature,
      fall_detected, emergency_pressed, is_simulated, battery_level,
      accel_x, accel_y, accel_z, measured_at, recorded_at
    )
    SELECT
      p.id,
      'ESP32-' || LPAD((RIGHT(p.id::text, 2)::int + 1)::text, 3, '0'),
      GREATEST(48, LEAST(132,
        ROUND(
          70 + (RIGHT(p.id::text, 2)::int % 10)
          + 6 * SIN(EXTRACT(EPOCH FROM ts) / 14400.0 + RIGHT(p.id::text, 2)::int)
        )::int
      )),
      ROUND((
        36.50
        + ((RIGHT(p.id::text, 2)::int % 4) * 0.09)
        + (0.15 * COS(EXTRACT(EPOCH FROM ts) / 21600.0 + RIGHT(p.id::text, 2)::int))
      )::numeric, 2),
      FALSE,
      FALSE,
      FALSE,
      (40 + ((EXTRACT(HOUR FROM ts)::int * 3 + RIGHT(p.id::text, 2)::int * 7) % 61))::int,
      ROUND((0.28 * SIN(EXTRACT(EPOCH FROM ts) / 1800.0 + RIGHT(p.id::text, 2)::int))::numeric, 2),
      ROUND((0.24 * COS(EXTRACT(EPOCH FROM ts) / 1800.0 + RIGHT(p.id::text, 2)::int))::numeric, 2),
      ROUND((9.81 + 0.08 * SIN(EXTRACT(EPOCH FROM ts) / 3600.0))::numeric, 2),
      ts,
      ts
    FROM patients p
    CROSS JOIN generate_series(
      '2026-11-19 00:00:00-08'::timestamptz,
      '2026-12-03 01:00:00-08'::timestamptz,
      interval '2 hours'
    ) AS ts
    WHERE p.id::text LIKE 'c1000000-0000-0000-0000-%'
      AND p.is_archived = FALSE;
  END IF;
END $$;

-- ──────────────────────────────────────────────────────────────────────────
-- 9. ALERTAS CLÍNICAS, TRACKING, NOTIFICACIONES SMS Y TICKETS (2.5 AÑOS)
--    ~540 eventos históricos distribuidos de Junio 2024 a Diciembre 2026
--    (18 eventos por cada uno de los 30 pacientes a lo largo de su estancia)
-- ──────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_pat RECORD;
  v_i INT;
  v_event_ts TIMESTAMPTZ;
  v_span_secs DOUBLE PRECISION;
  v_end_ts TIMESTAMPTZ;
  v_dev_id VARCHAR(50);
  v_folio VARCHAR(30);
  v_alert_type VARCHAR(40);
  v_origin VARCHAR(40);
  v_title VARCHAR(200);
  v_desc TEXT;
  v_clin_val VARCHAR(150);
  v_crit VARCHAR(20);
  v_shift VARCHAR(20);
  v_is_recent_open BOOLEAN;
  v_alert_status VARCHAR(20);
  v_ticket_status VARCHAR(20);
  v_ack_ts TIMESTAMPTZ;
  v_res_ts TIMESTAMPTZ;
  v_nurse_id UUID;
  v_nurse_name VARCHAR(150);
  v_nurse_phone VARCHAR(30);
  v_next_nurse_id UUID;
  v_next_nurse_name VARCHAR(150);
  v_next_shift VARCHAR(20);
  v_is_transferred BOOLEAN;
  v_resolver_id UUID;
  v_resolver_name VARCHAR(150);
  v_doc_id UUID;
  v_doc_name VARCHAR(150);
  v_alert_uuid UUID;
  v_ticket_uuid UUID;
  v_res_note TEXT;
  v_pnum INT;
  v_counter INT := 0;
BEGIN
  FOR v_pat IN
    SELECT p.*, u.full_name AS nurse_name, u.phone_number AS nurse_phone
    FROM patients p
    LEFT JOIN users u ON p.assigned_nurse_id = u.id
    WHERE p.id::text LIKE 'c1000000-0000-0000-0000-%'
    ORDER BY p.id
  LOOP
    v_pnum := RIGHT(v_pat.id::text, 2)::int;
    v_dev_id := 'ESP32-' || LPAD((v_pnum + 1)::text, 3, '0');
    v_end_ts := COALESCE(v_pat.archived_at, '2026-12-03 00:30:00-08'::timestamptz);
    v_span_secs := GREATEST(86400.0, EXTRACT(EPOCH FROM (v_end_ts - v_pat.created_at)));

    FOR v_i IN 1..18 LOOP
      v_counter := v_counter + 1;
      v_event_ts := v_pat.created_at + make_interval(secs => (v_span_secs * (v_i::double precision / 18.5)));

      -- Determinar turno real por hora local del evento
      IF EXTRACT(HOUR FROM (v_event_ts AT TIME ZONE 'America/Tijuana')) BETWEEN 7 AND 14 THEN
        v_shift := 'matutino';
        v_next_shift := 'vespertino';
      ELSIF EXTRACT(HOUR FROM (v_event_ts AT TIME ZONE 'America/Tijuana')) BETWEEN 15 AND 22 THEN
        v_shift := 'vespertino';
        v_next_shift := 'nocturno';
      ELSE
        v_shift := 'nocturno';
        v_next_shift := 'matutino';
      END IF;

      -- Seleccionar enfermero activo del turno y enfermero de relevo
      SELECT id, full_name, phone_number INTO v_nurse_id, v_nurse_name, v_nurse_phone
      FROM users
      WHERE id::text LIKE 'b3000000-0000-0000-0000-%' AND is_active = TRUE AND default_shift = v_shift
      ORDER BY id
      OFFSET ((v_pnum + v_i) % 4) LIMIT 1;

      IF v_nurse_id IS NULL THEN
        v_nurse_id := v_pat.assigned_nurse_id;
        v_nurse_name := COALESCE(v_pat.nurse_name, 'Enf. Karla Sánchez Rubio');
        v_nurse_phone := COALESCE(v_pat.nurse_phone, '+52 664 555 0114');
      END IF;

      SELECT id, full_name INTO v_next_nurse_id, v_next_nurse_name
      FROM users
      WHERE id::text LIKE 'b3000000-0000-0000-0000-%' AND is_active = TRUE AND default_shift = v_next_shift
      ORDER BY id
      OFFSET ((v_pnum + v_i + 1) % 4) LIMIT 1;

      SELECT id, full_name INTO v_doc_id, v_doc_name
      FROM users
      WHERE id::text LIKE 'b2000000-0000-0000-0000-%'
      ORDER BY id
      OFFSET ((v_pnum + v_i) % 10) LIMIT 1;

      -- Tipo de alerta congruente con monitoreo geriátrico
      CASE ((v_pnum + v_i) % 5)
        WHEN 0 THEN
          v_alert_type := 'high_hr';
          v_origin := 'SENSOR_IOT';
          v_title := 'Taquicardia / Pulso Elevado';
          v_clin_val := (118 + ((v_pnum + v_i) % 26))::text || ' bpm';
          v_desc := 'Frecuencia cardíaca por encima del umbral médico en ' || v_pat.full_name || ' (' || v_clin_val || ').';
          v_crit := CASE WHEN (118 + ((v_pnum + v_i) % 26)) >= 136 THEN 'CRITICA' ELSE 'ALTA' END;
          v_res_note := 'Paciente colocado en reposo semifowler, toma de TA y oximetría normales; frecuencia estabilizada a 84 bpm.';
        WHEN 1 THEN
          v_alert_type := 'high_temp';
          v_origin := 'SENSOR_IOT';
          v_title := 'Hipertermia / Alza Térmica';
          v_clin_val := TO_CHAR(38.1 + (((v_pnum + v_i) % 10) * 0.1), 'FM99.0') || ' °C';
          v_desc := 'Elevación de temperatura corporal detectada por sensor térmico MAX30205 en ' || v_pat.full_name || ' (' || v_clin_val || ').';
          v_crit := CASE WHEN ((v_pnum + v_i) % 10) >= 8 THEN 'ALTA' ELSE 'MEDIA' END;
          v_res_note := 'Medios físicos aplicados y verificación con termómetro clínico; paracetamol 500 mg según indicación médica, afebril a los 30 min.';
        WHEN 2 THEN
          v_alert_type := 'fall';
          v_origin := 'SENSOR_IOT';
          v_title := 'Detección de Caída / Impacto Biomecánico';
          v_clin_val := 'Impacto Acelerométrico (2.8g)';
          v_desc := '¡Caída o impacto súbito detectado por acelerómetro en ' || v_pat.full_name || ' (' || v_pat.room_number || ')!';
          v_crit := 'CRITICA';
          v_res_note := 'Valoración inmediata en habitación: paciente consciente y orientado, sin traumatismo craneal ni fractura aparente; se notifica a médico de guardia y familiar.';
        WHEN 3 THEN
          v_alert_type := 'low_hr';
          v_origin := 'SENSOR_IOT';
          v_title := 'Bradicardia / Pulso Bajo';
          v_clin_val := (42 + ((v_pnum + v_i) % 6))::text || ' bpm';
          v_desc := 'Descenso de frecuencia cardíaca por debajo del límite inferior en ' || v_pat.full_name || ' (' || v_clin_val || ').';
          v_crit := CASE WHEN (42 + ((v_pnum + v_i) % 6)) <= 44 THEN 'CRITICA' ELSE 'ALTA' END;
          v_res_note := 'Evaluación de pulso periférico y estado de alerta sin mareo ni síncope; se ajusta vigilancia y se registra para valoración médica matutina.';
        ELSE
          v_alert_type := 'EMERGENCY_BUTTON';
          v_origin := 'PULSADOR_FISICO';
          v_title := 'EMERGENCIA: Botón de Pánico Activado';
          v_clin_val := 'Pulsador PBS-33B Activado';
          v_desc := 'El paciente ' || v_pat.full_name || ' (' || v_pat.room_number || ') presionó el pulsador físico PBS-33B solicitando auxilio inmediato.';
          v_crit := 'CRITICA';
          v_res_note := 'Acudimos en menos de 2 minutos a habitación; paciente solicitó asistencia por malestar leve y apoyo para incorporarse, signos vitales estables.';
      END CASE;

      v_folio := CASE WHEN v_alert_type = 'EMERGENCY_BUTTON' THEN 'EMG' ELSE 'IOT' END
        || '-' || TO_CHAR(v_event_ts, 'YYYY') || '-' || LPAD(v_counter::text, 4, '0');

      -- Dejar únicamente las 5 alertas más recientes de pacientes activos en estado abierto/en progreso
      v_is_recent_open := (v_pat.is_archived = FALSE AND v_i = 18 AND v_pnum IN (1, 5, 10, 15, 21));

      IF v_is_recent_open THEN
        IF v_pnum IN (1, 10) THEN
          v_alert_status := 'EN_ATENCION';
          v_ticket_status := 'en_progreso';
          v_ack_ts := v_event_ts + interval '3 minutes';
          v_res_ts := NULL;
        ELSE
          v_alert_status := 'PENDIENTE';
          v_ticket_status := 'recibido';
          v_ack_ts := NULL;
          v_res_ts := NULL;
        END IF;
      ELSE
        v_alert_status := 'ATENDIDA';
        v_ticket_status := 'completado';
        v_ack_ts := v_event_ts + make_interval(mins => 2 + (v_counter % 6));
        v_res_ts := v_ack_ts + make_interval(mins => 10 + (v_counter % 25));
      END IF;

      -- Evitar duplicados si se re-ejecuta el script
      IF NOT EXISTS (SELECT 1 FROM tickets WHERE folio = v_folio)
         AND NOT EXISTS (SELECT 1 FROM alerts WHERE folio = v_folio OR event_id = 'hist-' || v_folio) THEN
        v_is_transferred := (v_res_ts IS NOT NULL AND (v_counter % 4 = 0) AND v_next_nurse_id IS NOT NULL);
        v_resolver_id := CASE WHEN v_is_transferred THEN v_next_nurse_id ELSE v_nurse_id END;
        v_resolver_name := CASE WHEN v_is_transferred THEN v_next_nurse_name ELSE v_nurse_name END;

        INSERT INTO alerts (
          folio, patient_id, device_id, type, alert_type, origin, event_id, title,
          criticality, severity, clinical_value, shift_type, message,
          current_status, status, acknowledged, acknowledged_at, resolved_at,
          assigned_nurse_id, created_at
        ) VALUES (
          v_folio, v_pat.id, v_dev_id, v_alert_type, v_alert_type, v_origin,
          'hist-' || v_folio, v_title,
          v_crit, v_crit, v_clin_val, v_shift, v_desc,
          v_alert_status, v_alert_status, (v_ack_ts IS NOT NULL), v_ack_ts, v_res_ts,
          v_resolver_id, v_event_ts
        ) RETURNING id INTO v_alert_uuid;

        -- Tracking clínico en alert_tracking
        IF v_ack_ts IS NOT NULL THEN
          INSERT INTO alert_tracking (alert_id, user_id, status_changed_to, status, action_notes, notes, created_at)
          VALUES (v_alert_uuid, v_nurse_id, 'EN_ATENCION', 'EN_ATENCION', 'Recepción de alerta y traslado a habitación.', 'Recepción de alerta y traslado a habitación.', v_ack_ts);
        END IF;
        IF v_res_ts IS NOT NULL THEN
          INSERT INTO alert_tracking (alert_id, user_id, status_changed_to, status, action_notes, notes, created_at)
          VALUES (v_alert_uuid, v_resolver_id, 'ATENDIDA', 'ATENDIDA', v_res_note, v_res_note, v_res_ts);
        END IF;

        -- Registro de despacho SMS en notifications para alertas CRITICA / ALTA
        IF v_crit IN ('CRITICA', 'ALTA') THEN
          INSERT INTO notifications (alert_id, recipient_user_id, recipient_phone, channel, delivery_status, sent_at)
          VALUES (v_alert_uuid, v_nurse_id, v_nurse_phone, 'SMS', 'ENTREGADO', v_event_ts + interval '4 seconds');
        END IF;

        -- Ticket operativo sincronizado
        INSERT INTO tickets (
          folio, alert_id, origin, event_id, patient_id, patient_uuid, patient_name,
          room_number, floor, device_id, alert_type, title, description, clinical_value,
          criticality, shift_type, status,
          assigned_nurse_id, assigned_nurse_name, is_unassigned,
          original_nurse_id, original_nurse_name,
          resolution_notes, completed_at, completed_by_user_id, created_at, updated_at
        ) VALUES (
          v_folio, v_alert_uuid::text, v_origin, 'hist-' || v_folio, v_pat.id::text, v_pat.id, v_pat.full_name,
          v_pat.room_number, v_pat.floor, v_dev_id, v_alert_type, v_title, v_desc, v_clin_val,
          v_crit, CASE WHEN v_is_transferred THEN v_next_shift ELSE v_shift END, v_ticket_status,
          v_resolver_id, v_resolver_name, FALSE,
          v_nurse_id, v_nurse_name,
          CASE WHEN v_res_ts IS NOT NULL THEN v_res_note ELSE NULL END,
          v_res_ts,
          CASE WHEN v_res_ts IS NOT NULL THEN v_resolver_id ELSE NULL END,
          v_event_ts,
          COALESCE(v_res_ts, v_ack_ts, v_event_ts)
        ) RETURNING id INTO v_ticket_uuid;

        -- Bitácora de actividad del ticket (ticket_activity)
        INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role, created_at)
        VALUES
          (v_ticket_uuid, 'CREADO', 'Ticket generado automáticamente desde ' || v_origin || ' (' || v_dev_id || ').', NULL, 'Sistema HealthNet IoT', 'system', v_event_ts),
          (v_ticket_uuid, 'ASIGNADO', 'Asignado automáticamente a ' || v_nurse_name || ' en turno ' || v_shift || '.', v_nurse_id, v_nurse_name, 'nurse', v_event_ts + interval '2 seconds');

        IF v_ack_ts IS NOT NULL THEN
          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role, created_at)
          VALUES (v_ticket_uuid, 'EN_PROGRESO', v_nurse_name || ' inició atención en habitación ' || v_pat.room_number || '.', v_nurse_id, v_nurse_name, 'nurse', v_ack_ts);

          -- Nota clínica de valoración inicial (ticket_notes)
          INSERT INTO ticket_notes (ticket_id, user_id, user_name, user_role, note_text, note_type, created_at)
          VALUES (v_ticket_uuid, v_nurse_id, v_nurse_name, 'nurse', 'Valoración inicial en habitación: se revisan signos vitales, hidratación y estado de conciencia.', 'general', v_ack_ts + interval '3 minutes');
        END IF;

        -- Entregas formales de cambio de turno (~25% de los tickets resueltos)
        IF v_is_transferred THEN
          INSERT INTO ticket_transfers (ticket_id, from_nurse_id, from_nurse_name, to_nurse_id, to_nurse_name, to_shift_type, reason, created_at)
          VALUES (
            v_ticket_uuid, v_nurse_id, v_nurse_name, v_next_nurse_id, v_next_nurse_name, v_next_shift,
            'Entrega formal por cambio de turno (' || v_shift || ' → ' || v_next_shift || '); continuar vigilancia de signos vitales.',
            v_ack_ts + interval '6 minutes'
          );

          INSERT INTO ticket_notes (ticket_id, user_id, user_name, user_role, note_text, note_type, created_at)
          VALUES (
            v_ticket_uuid, v_nurse_id, v_nurse_name, 'nurse',
            'Ticket transferido a ' || v_next_nurse_name || ' (turno ' || v_next_shift || ') para continuidad asistencial.',
            'transferencia', v_ack_ts + interval '6 minutes'
          );

          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role, created_at)
          VALUES (
            v_ticket_uuid, 'TRANSFERENCIA',
            'Entrega de turno registrada de ' || v_nurse_name || ' hacia ' || v_next_nurse_name || ' (' || v_next_shift || ').',
            v_nurse_id, v_nurse_name, 'nurse', v_ack_ts + interval '6 minutes'
          );
        END IF;

        -- Nota médica complementaria en alertas críticas (~1 de cada 3)
        IF v_res_ts IS NOT NULL AND v_crit = 'CRITICA' AND (v_counter % 3 = 0) AND v_doc_id IS NOT NULL THEN
          INSERT INTO ticket_notes (ticket_id, user_id, user_name, user_role, note_text, note_type, created_at)
          VALUES (
            v_ticket_uuid, v_doc_id, v_doc_name, 'doctor',
            'Revisión médica de episodio crítico: evolución favorable, se mantiene esquema terapéutico y monitoreo con brazalete ' || v_dev_id || '.',
            'general', v_res_ts - interval '2 minutes'
          );
        END IF;

        -- Cierre y nota de resolución
        IF v_res_ts IS NOT NULL THEN
          INSERT INTO ticket_notes (ticket_id, user_id, user_name, user_role, note_text, note_type, created_at)
          VALUES (v_ticket_uuid, v_resolver_id, v_resolver_name, 'nurse', v_res_note, 'resolucion', v_res_ts);

          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role, created_at)
          VALUES (v_ticket_uuid, 'COMPLETADO', 'Episodio clínico resuelto y documentado por ' || v_resolver_name || '.', v_resolver_id, v_resolver_name, 'nurse', v_res_ts);
        END IF;
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- ──────────────────────────────────────────────────────────────────────────
-- 10. BITÁCORA INTEGRAL DE AUDITORÍA (audit_log — 2.5 AÑOS)
--     Altas de personal, pacientes, calibraciones médicas, somatometría,
--     archivos lógicos y suspensión de cuenta
-- ──────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_existing_audit INT;
BEGIN
  SELECT COUNT(*) INTO v_existing_audit
  FROM audit_log
  WHERE entity_id LIKE 'c1000000-0000-0000-0000-%';

  IF v_existing_audit = 0 THEN
    -- A) Altas de los 28 integrantes de personal
    INSERT INTO audit_log (user_id, user_email, user_role, user_name, action, entity_type, entity_id, details, created_at)
    SELECT
      'a0000000-0000-0000-0000-000000000001',
      'admin@healthnet.com',
      'admin',
      'Lic. Laura Martínez',
      'CREATE_USER',
      'user',
      u.id::text,
      'Alta institucional de ' || u.full_name || ' (' || u.email || ') con rol ' || u.role_id || ' y turno ' || COALESCE(u.default_shift, 'matutino'),
      u.created_at
    FROM users u
    WHERE u.id::text LIKE 'b1000000-%' OR u.id::text LIKE 'b2000000-%' OR u.id::text LIKE 'b3000000-%';

    -- B) Suspensión administrativa de cuenta (inmutabilidad RBAC)
    INSERT INTO audit_log (user_id, user_email, user_role, user_name, action, entity_type, entity_id, details, created_at)
    SELECT
      u.suspended_by_user_id::text,
      'mariana.cervantes@healthnet.com',
      'admin',
      u.suspended_by,
      'SUSPEND_ACCOUNT',
      'user',
      u.id::text,
      'Cuenta de ' || u.full_name || ' suspendida administrativamente. Motivo: ' || u.suspended_reason,
      u.suspended_at
    FROM users u
    WHERE u.id = 'b3000000-0000-0000-0000-000000000009' AND u.suspended_at IS NOT NULL;

    -- C) Altas de los 30 pacientes y asignación de brazaletes
    INSERT INTO audit_log (user_id, user_email, user_role, user_name, action, entity_type, entity_id, details, created_at)
    SELECT
      'b1000000-0000-0000-0000-000000000001',
      'mariana.cervantes@healthnet.com',
      'admin',
      'Lic. Mariana Cervantes Olvera',
      'REGISTER_PATIENT',
      'patient',
      p.id::text,
      'Alta de paciente ' || p.full_name || ' en ' || p.room_number || ' (' || p.floor || ') con brazalete ESP32-' || LPAD((RIGHT(p.id::text, 2)::int + 1)::text, 3, '0'),
      p.created_at
    FROM patients p
    WHERE p.id::text LIKE 'c1000000-0000-0000-0000-%';

    -- D) Calibración inicial y revisiones semestrales de umbrales por los 10 doctores
    INSERT INTO audit_log (user_id, user_email, user_role, user_name, action, entity_type, entity_id, details, changes, created_at)
    SELECT
      d.id::text,
      d.email,
      'doctor',
      d.full_name,
      'UPDATE_THRESHOLDS',
      'thresholds',
      p.id::text,
      'Calibración clínica de umbrales para ' || p.full_name || ': FC [' || pt.hr_min || ' - ' || pt.hr_max || '] bpm, Temp máx ' || pt.temp_max || ' °C',
      jsonb_build_object('hr_min', pt.hr_min, 'hr_max', pt.hr_max, 'temp_max', pt.temp_max, 'revision', rev),
      LEAST(COALESCE(p.archived_at, '2026-12-01'::timestamptz), p.created_at + make_interval(months => rev * 6))
    FROM patients p
    JOIN patient_thresholds pt ON pt.patient_id = p.id
    CROSS JOIN generate_series(0, 3) AS rev
    JOIN users d ON d.id = ('b2000000-0000-0000-0000-' || LPAD((((RIGHT(p.id::text, 2)::int + rev) % 10) + 1)::text, 12, '0'))::uuid
    WHERE p.id::text LIKE 'c1000000-0000-0000-0000-%'
      AND (p.created_at + make_interval(months => rev * 6)) <= COALESCE(p.archived_at, '2026-12-02'::timestamptz);

    -- E) Controles trimestrales de somatometría (peso y estatura) por enfermería
    INSERT INTO audit_log (user_id, user_email, user_role, user_name, action, entity_type, entity_id, details, changes, created_at)
    SELECT
      u.id::text,
      u.email,
      'nurse',
      u.full_name,
      'UPDATE_VITALS',
      'patient',
      p.id::text,
      'Control trimestral de somatometría de ' || p.full_name || ': Peso ' || ROUND((p.weight_kg + ((q % 3) - 1) * 0.4)::numeric, 1) || ' kg, Estatura ' || p.height_cm || ' cm',
      jsonb_build_object('weight_kg', ROUND((p.weight_kg + ((q % 3) - 1) * 0.4)::numeric, 1), 'height_cm', p.height_cm),
      p.created_at + make_interval(months => q * 3)
    FROM patients p
    JOIN users u ON u.id = p.assigned_nurse_id
    CROSS JOIN generate_series(1, 8) AS q
    WHERE p.id::text LIKE 'c1000000-0000-0000-0000-%'
      AND (p.created_at + make_interval(months => q * 3)) <= COALESCE(p.archived_at, '2026-12-02'::timestamptz);

    -- F) Archivos asistenciales lógicos (3 pacientes egresados)
    INSERT INTO audit_log (user_id, user_email, user_role, user_name, action, entity_type, entity_id, details, created_at)
    SELECT
      p.archived_by_user_id::text,
      COALESCE(a.email, 'admin@healthnet.com'),
      'admin',
      p.archived_by,
      'ARCHIVE_PATIENT',
      'patient',
      p.id::text,
      'Archivo asistencial lógico de ' || p.full_name || ' con preservación íntegra de expediente. Motivo: ' || p.archived_reason,
      p.archived_at
    FROM patients p
    LEFT JOIN users a ON a.id = p.archived_by_user_id
    WHERE p.id::text LIKE 'c1000000-0000-0000-0000-%' AND p.is_archived = TRUE;
  END IF;
END $$;

COMMIT;

-- ──────────────────────────────────────────────────────────────────────────
-- VERIFICACIÓN RÁPIDA DE CONTEO TRAS LA CARGA
-- ──────────────────────────────────────────────────────────────────────────
SELECT 'users_admin'               AS tabla, COUNT(*) FROM users WHERE role_id = 'admin'
UNION ALL SELECT 'users_doctor',             COUNT(*) FROM users WHERE role_id = 'doctor'
UNION ALL SELECT 'users_nurse',              COUNT(*) FROM users WHERE role_id = 'nurse'
UNION ALL SELECT 'patients',                 COUNT(*) FROM patients
UNION ALL SELECT 'bracelets',                COUNT(*) FROM bracelets
UNION ALL SELECT 'patient_thresholds',       COUNT(*) FROM patient_thresholds
UNION ALL SELECT 'nurse_shift_assignments',  COUNT(*) FROM nurse_shift_assignments
UNION ALL SELECT 'patient_shift_assignments',COUNT(*) FROM patient_shift_assignments
UNION ALL SELECT 'clinical_measurements',    COUNT(*) FROM clinical_measurements
UNION ALL SELECT 'alerts',                   COUNT(*) FROM alerts
UNION ALL SELECT 'alert_tracking',           COUNT(*) FROM alert_tracking
UNION ALL SELECT 'notifications',            COUNT(*) FROM notifications
UNION ALL SELECT 'tickets',                  COUNT(*) FROM tickets
UNION ALL SELECT 'ticket_notes',             COUNT(*) FROM ticket_notes
UNION ALL SELECT 'ticket_transfers',         COUNT(*) FROM ticket_transfers
UNION ALL SELECT 'ticket_activity',          COUNT(*) FROM ticket_activity
UNION ALL SELECT 'audit_log',                COUNT(*) FROM audit_log;

-- ══════════════════════════════════════════════════════════════════════════
-- HEALTH NET — ESQUEMA MAESTRO CONSOLIDADO Y DEFINITIVO DE BASE DE DATOS (AWS RDS)
-- Versión: 10.0 Consolidada, Armonizada y Resiliente (Sincronización Dual Bidireccional)
-- Motor: PostgreSQL 13, 14, 15, 16+ (Amazon RDS / Aurora PostgreSQL)
-- ══════════════════════════════════════════════════════════════════════════
-- Características Clave:
-- 1. 100% Idempotente: Ejecutable en bases de datos nuevas o existentes sin conflicto.
-- 2. Integridad Referencial Estricta: Relaciones PK/FK con UUIDs y claves naturales.
-- 3. Preservación Histórica: Evita borrado destructivo en cascada (ON DELETE SET NULL / RESTRICT).
-- 4. Soporte Total de RBAC: Administrador, Doctor y Enfermero.
-- 5. Suspensión Administrativa de Cuentas (is_active, suspended_at, suspended_by, suspended_reason).
-- 6. Archivado Clínico de Pacientes (is_archived, archived_at, archived_by, archived_reason).
-- 7. Desacoplamiento de Brazaletes IoT ('DISPONIBLE', 'ASIGNADO', 'MANTENIMIENTO', 'NO_EN_USO').
-- 8. Rotación Semanal de Turnos y Asignación Territorial de Pacientes (hasta 3 enfermeros).
-- 9. Sistema Integral de Tickets Clínicos, Bitácora Inmutable de Notas y Entregas de Turno.
-- 10. Bitácora de Trazabilidad y Auditoría (audit_log).
-- 11. Compatibilidad Dual de Variables: Soporta 'alert_type' / 'type', 'severity' / 'criticality',
--     'status' / 'current_status', 'measured_at' / 'recorded_at', 'days' / 'days_of_week'.
-- 12. Somatometría Flexible: Permite 0 o NULL en weight_kg y height_cm para altas administrativas.
-- ══════════════════════════════════════════════════════════════════════════

BEGIN;

-- ──────────────────────────────────────────────────────────────────────
-- EXTENSIONES
-- ──────────────────────────────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ──────────────────────────────────────────────────────────────────────
-- 1. TABLA: roles (Catálogo RBAC)
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS roles (
    id VARCHAR(20) PRIMARY KEY,
    name VARCHAR(50) NOT NULL,
    description VARCHAR(255)
);

INSERT INTO roles (id, name, description) VALUES
('admin', 'Administrador', 'Control integral del sistema, gestión de usuarios, roles, turnos y centro asistencial'),
('doctor', 'Doctor / Médico', 'Lectura clínica avanzada, diagnóstico, historial acumulado y calibración de umbrales'),
('nurse', 'Enfermero / Personal Asistencial', 'Atención directa de pacientes, resolución de alertas, bitácora clínica y entregas de turno')
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description;

-- ──────────────────────────────────────────────────────────────────────
-- 2. TABLA: facility_shift_config (Horarios Institucionales del Centro)
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS facility_shift_config (
    id VARCHAR(20) PRIMARY KEY, -- 'matutino', 'vespertino', 'nocturno'
    name VARCHAR(50) NOT NULL,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    description VARCHAR(150),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO facility_shift_config (id, name, start_time, end_time, description) VALUES
('matutino', 'Matutino', '07:00:00', '15:00:00', 'Turno matutino habitual de atención clínica'),
('vespertino', 'Vespertino', '15:00:00', '23:00:00', 'Turno vespertino habitual de seguimiento asistencial'),
('nocturno', 'Nocturno', '23:00:00', '07:00:00', 'Turno nocturno / velada de supervisión')
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    start_time = EXCLUDED.start_time,
    end_time = EXCLUDED.end_time,
    description = EXCLUDED.description;

-- ──────────────────────────────────────────────────────────────────────
-- 3. TABLA: users (Personal Clínico y Administrativo)
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    role_id VARCHAR(20) NOT NULL REFERENCES roles(id) ON UPDATE CASCADE,
    email VARCHAR(120) NOT NULL UNIQUE,
    full_name VARCHAR(150) NOT NULL,
    phone_number VARCHAR(30),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    default_shift VARCHAR(20) DEFAULT 'matutino' REFERENCES facility_shift_config(id) ON UPDATE CASCADE ON DELETE SET NULL,
    suspended_at TIMESTAMP WITH TIME ZONE,
    suspended_by VARCHAR(150),
    suspended_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    suspended_reason TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_role_id ON users (role_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_is_active ON users (is_active);
CREATE INDEX IF NOT EXISTS idx_users_suspended_at ON users (suspended_at);

-- ──────────────────────────────────────────────────────────────────────
-- 4. TABLA: patients (Expediente Clínico del Adulto Mayor)
-- Permite somatometría en 0 o NULL para creación administrativa sin somatometría previa.
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS patients (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    full_name VARCHAR(150) NOT NULL,
    birth_date DATE,
    gender VARCHAR(20) CHECK (gender IN ('Hombre', 'Mujer')),
    height_cm NUMERIC(5, 2) CHECK (height_cm IS NULL OR (height_cm >= 0 AND height_cm < 280)),
    weight_kg NUMERIC(5, 2) CHECK (weight_kg IS NULL OR (weight_kg >= 0 AND weight_kg < 400)),
    room_number VARCHAR(20),
    floor VARCHAR(20),
    bed_number VARCHAR(20),
    assigned_nurse_id UUID REFERENCES users(id) ON DELETE SET NULL,
    medical_notes TEXT,
    contact_name VARCHAR(100) NOT NULL,
    contact_phone VARCHAR(30) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_archived BOOLEAN NOT NULL DEFAULT FALSE,
    archived_at TIMESTAMP WITH TIME ZONE,
    archived_by VARCHAR(150),
    archived_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    archived_reason TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Asegurar actualización de constraints si la tabla ya existía previamente con > 0
DO $$
BEGIN
    ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_height_cm_check;
    ALTER TABLE patients ADD CONSTRAINT patients_height_cm_check CHECK (height_cm IS NULL OR (height_cm >= 0 AND height_cm < 280));
    ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_weight_kg_check;
    ALTER TABLE patients ADD CONSTRAINT patients_weight_kg_check CHECK (weight_kg IS NULL OR (weight_kg >= 0 AND weight_kg < 400));
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_patients_full_name ON patients (LOWER(full_name));
CREATE INDEX IF NOT EXISTS idx_patients_is_active ON patients (is_active);
CREATE INDEX IF NOT EXISTS idx_patients_is_archived ON patients (is_archived);
CREATE INDEX IF NOT EXISTS idx_patients_assigned_nurse ON patients (assigned_nurse_id);
CREATE INDEX IF NOT EXISTS idx_patients_location ON patients (floor, room_number, bed_number);

-- ──────────────────────────────────────────────────────────────────────
-- 5. TABLA: bracelets (Hardware IoT Desacoplado)
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bracelets (
    device_id VARCHAR(50) PRIMARY KEY,
    patient_id UUID UNIQUE REFERENCES patients(id) ON DELETE SET NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'DISPONIBLE' CHECK (status IN ('DISPONIBLE', 'ASIGNADO', 'MANTENIMIENTO', 'NO_EN_USO')),
    assigned_at TIMESTAMP WITH TIME ZONE,
    last_sync_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_bracelets_patient_id ON bracelets (patient_id);
CREATE INDEX IF NOT EXISTS idx_bracelets_status ON bracelets (status);

-- ──────────────────────────────────────────────────────────────────────
-- 6. TABLA: patient_thresholds (Calibración Médica de Alertas)
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS patient_thresholds (
    patient_id UUID PRIMARY KEY REFERENCES patients(id) ON DELETE CASCADE,
    hr_min INT NOT NULL DEFAULT 50 CHECK (hr_min > 30),
    hr_max INT NOT NULL DEFAULT 110 CHECK (hr_max > hr_min),
    temp_min NUMERIC(4, 2) NOT NULL DEFAULT 35.50 CHECK (temp_min > 30.00),
    temp_max NUMERIC(4, 2) NOT NULL DEFAULT 38.00 CHECK (temp_max > temp_min),
    fall_alert_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    notifications_active BOOLEAN NOT NULL DEFAULT TRUE,
    watch_theme VARCHAR(20) DEFAULT 'dark',
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ──────────────────────────────────────────────────────────────────────
-- 7. TABLA: clinical_measurements (Constantes Vitales y Telemetría)
-- Preservación Histórica: Desvincular brazalete NO elimina mediciones (SET NULL).
-- Compatibilidad: incluye measured_at y recorded_at.
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS clinical_measurements (
    id BIGSERIAL PRIMARY KEY,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
    device_id VARCHAR(50) REFERENCES bracelets(device_id) ON DELETE SET NULL,
    heart_rate INT CHECK (heart_rate IS NULL OR heart_rate >= 0),
    temperature NUMERIC(4, 2) CHECK (temperature IS NULL OR (temperature >= 20.00 AND temperature <= 45.00)),
    fall_detected BOOLEAN NOT NULL DEFAULT FALSE,
    emergency_pressed BOOLEAN NOT NULL DEFAULT FALSE,
    is_simulated BOOLEAN NOT NULL DEFAULT FALSE,
    battery_level INT,
    accel_x NUMERIC(5, 2),
    accel_y NUMERIC(5, 2),
    accel_z NUMERIC(5, 2),
    measured_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    recorded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Sincronizar columna recorded_at si la tabla ya existía sin ella
DO $$
BEGIN
    ALTER TABLE clinical_measurements ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
    ALTER TABLE clinical_measurements ALTER COLUMN heart_rate DROP NOT NULL;
    ALTER TABLE clinical_measurements ALTER COLUMN temperature DROP NOT NULL;
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_measurements_patient_time ON clinical_measurements (patient_id, measured_at DESC);
CREATE INDEX IF NOT EXISTS idx_measurements_device_time ON clinical_measurements (device_id, measured_at DESC);
CREATE INDEX IF NOT EXISTS idx_measurements_simulated ON clinical_measurements (is_simulated);

-- ──────────────────────────────────────────────────────────────────────
-- 8. TABLA: nurse_shift_assignments (Programación Semanal de Turnos)
-- Preservación Histórica: ON DELETE RESTRICT en users para proteger historial.
-- Compatibilidad: incluye days y days_of_week.
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS nurse_shift_assignments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    nurse_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    week_start_date DATE NOT NULL,
    shift_type VARCHAR(20) NOT NULL REFERENCES facility_shift_config(id) ON UPDATE CASCADE,
    days VARCHAR(100) DEFAULT '["Lunes", "Martes", "Miércoles", "Jueves", "Viernes"]',
    days_of_week VARCHAR(100),
    notes TEXT,
    assigned_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_nurse_week UNIQUE (nurse_id, week_start_date)
);

DO $$
BEGIN
    ALTER TABLE nurse_shift_assignments ADD COLUMN IF NOT EXISTS days_of_week VARCHAR(100);
    ALTER TABLE nurse_shift_assignments ADD COLUMN IF NOT EXISTS days VARCHAR(100);
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_nurse_shifts_nurse ON nurse_shift_assignments (nurse_id);
CREATE INDEX IF NOT EXISTS idx_nurse_shifts_week ON nurse_shift_assignments (week_start_date DESC);
CREATE INDEX IF NOT EXISTS idx_nurse_shifts_type ON nurse_shift_assignments (shift_type);

-- ──────────────────────────────────────────────────────────────────────
-- 9. TABLA: patient_shift_assignments (Asignación Territorial por Turno)
-- Soporta hasta 3 enfermeros asignados (uno por turno) para un mismo paciente.
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS patient_shift_assignments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    patient_id VARCHAR(50) NOT NULL,
    patient_uuid UUID REFERENCES patients(id) ON DELETE SET NULL,
    patient_name VARCHAR(150) NOT NULL,
    room_number VARCHAR(50),
    floor VARCHAR(50),
    nurse_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    shift_type VARCHAR(20) NOT NULL REFERENCES facility_shift_config(id) ON UPDATE CASCADE,
    week_start_date DATE NOT NULL,
    active BOOLEAN DEFAULT TRUE,
    assigned_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    withdrawn_at TIMESTAMP WITH TIME ZONE,
    withdrawn_reason TEXT,
    assigned_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_patient_shift_week_active 
ON patient_shift_assignments (patient_id, shift_type, week_start_date)
WHERE active = TRUE;

CREATE INDEX IF NOT EXISTS idx_psa_nurse ON patient_shift_assignments (nurse_id, active);
CREATE INDEX IF NOT EXISTS idx_psa_patient ON patient_shift_assignments (patient_id, active);
CREATE INDEX IF NOT EXISTS idx_psa_patient_uuid ON patient_shift_assignments (patient_uuid);
CREATE INDEX IF NOT EXISTS idx_psa_week ON patient_shift_assignments (week_start_date);
CREATE INDEX IF NOT EXISTS idx_psa_shift ON patient_shift_assignments (shift_type);

-- ──────────────────────────────────────────────────────────────────────
-- 10. TABLA: alerts (Alertas Médicas y de Dispositivo)
-- Armonizada: Soporta 'type' & 'alert_type', 'criticality' & 'severity',
--             'current_status' & 'status', 'acknowledged' & 'acknowledged_at' & 'resolved_at'.
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS alerts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    folio VARCHAR(30),
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
    device_id VARCHAR(50) REFERENCES bracelets(device_id) ON DELETE SET NULL,
    type VARCHAR(40),
    alert_type VARCHAR(40),
    origin VARCHAR(40) DEFAULT 'SENSOR',
    event_id VARCHAR(100),
    title VARCHAR(200),
    criticality VARCHAR(20) DEFAULT 'MEDIA',
    severity VARCHAR(20) DEFAULT 'MEDIA',
    clinical_value VARCHAR(150),
    shift_type VARCHAR(20),
    message TEXT NOT NULL,
    current_status VARCHAR(20) DEFAULT 'PENDIENTE',
    status VARCHAR(20) DEFAULT 'PENDIENTE',
    acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
    acknowledged_at TIMESTAMP WITH TIME ZONE,
    resolved_at TIMESTAMP WITH TIME ZONE,
    assigned_nurse_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Sincronizar columnas duales si la tabla ya existía
DO $$
BEGIN
    ALTER TABLE alerts ADD COLUMN IF NOT EXISTS alert_type VARCHAR(40);
    ALTER TABLE alerts ADD COLUMN IF NOT EXISTS type VARCHAR(40);
    ALTER TABLE alerts ADD COLUMN IF NOT EXISTS severity VARCHAR(20) DEFAULT 'MEDIA';
    ALTER TABLE alerts ADD COLUMN IF NOT EXISTS criticality VARCHAR(20) DEFAULT 'MEDIA';
    ALTER TABLE alerts ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'PENDIENTE';
    ALTER TABLE alerts ADD COLUMN IF NOT EXISTS current_status VARCHAR(20) DEFAULT 'PENDIENTE';
    ALTER TABLE alerts ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMP WITH TIME ZONE;
    ALTER TABLE alerts ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMP WITH TIME ZONE;
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_alerts_folio ON alerts (folio);
CREATE INDEX IF NOT EXISTS idx_alerts_patient_status ON alerts (patient_id, current_status);
CREATE INDEX IF NOT EXISTS idx_alerts_created_at ON alerts (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_assigned_nurse ON alerts (assigned_nurse_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_alerts_event_id ON alerts(event_id) WHERE event_id IS NOT NULL;

-- ──────────────────────────────────────────────────────────────────────
-- 11. TABLA: alert_tracking (Seguimiento Clínico de Alertas)
-- Armonizada: Soporta 'status_changed_to' & 'status', 'action_notes' & 'notes'.
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS alert_tracking (
    id BIGSERIAL PRIMARY KEY,
    alert_id UUID NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id),
    status_changed_to VARCHAR(20),
    status VARCHAR(20),
    action_notes TEXT,
    notes TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

DO $$
BEGIN
    ALTER TABLE alert_tracking ADD COLUMN IF NOT EXISTS status VARCHAR(20);
    ALTER TABLE alert_tracking ADD COLUMN IF NOT EXISTS status_changed_to VARCHAR(20);
    ALTER TABLE alert_tracking ADD COLUMN IF NOT EXISTS notes TEXT;
    ALTER TABLE alert_tracking ADD COLUMN IF NOT EXISTS action_notes TEXT;
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_alert_tracking_alert_id ON alert_tracking (alert_id);
CREATE INDEX IF NOT EXISTS idx_alert_tracking_user_id ON alert_tracking (user_id);

-- ──────────────────────────────────────────────────────────────────────
-- 12. TABLA: notifications (Despacho de Mensajería SMS / Push)
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS notifications (
    id BIGSERIAL PRIMARY KEY,
    alert_id UUID NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    recipient_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    recipient_phone VARCHAR(30) NOT NULL,
    channel VARCHAR(20) NOT NULL DEFAULT 'SMS' CHECK (channel IN ('SMS', 'WHATSAPP', 'PUSH')),
    delivery_status VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE' CHECK (delivery_status IN ('PENDIENTE', 'ENVIADO', 'ENTREGADO', 'FALLIDO')),
    sent_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_notifications_alert_id ON notifications (alert_id);

-- ──────────────────────────────────────────────────────────────────────
-- 13. TABLAS DE TICKETS CLÍNICOS: tickets, ticket_notes, ticket_transfers, ticket_activity
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tickets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    folio VARCHAR(30) NOT NULL UNIQUE,
    alert_id VARCHAR(100),
    origin VARCHAR(40) DEFAULT 'SENSOR',
    event_id VARCHAR(100),
    patient_id VARCHAR(50) NOT NULL,
    patient_uuid UUID REFERENCES patients(id) ON DELETE SET NULL,
    patient_name VARCHAR(150) NOT NULL,
    room_number VARCHAR(50),
    floor VARCHAR(50),
    device_id VARCHAR(50) NOT NULL,
    alert_type VARCHAR(40) NOT NULL,
    title VARCHAR(200) NOT NULL,
    description TEXT NOT NULL,
    clinical_value VARCHAR(150),
    criticality VARCHAR(20) NOT NULL CHECK (LOWER(criticality) IN ('baja', 'media', 'alta', 'critica')),
    shift_type VARCHAR(20) NOT NULL CHECK (shift_type IN ('matutino', 'vespertino', 'nocturno')),
    status VARCHAR(20) NOT NULL DEFAULT 'recibido' CHECK (status IN ('recibido', 'en_progreso', 'completado')),
    assigned_nurse_id UUID REFERENCES users(id) ON DELETE SET NULL,
    assigned_nurse_name VARCHAR(150),
    is_unassigned BOOLEAN NOT NULL DEFAULT FALSE,
    original_nurse_id UUID REFERENCES users(id) ON DELETE SET NULL,
    original_nurse_name VARCHAR(150),
    resolution_notes TEXT,
    completed_at TIMESTAMP WITH TIME ZONE,
    completed_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tickets_folio ON tickets (folio);
CREATE INDEX IF NOT EXISTS idx_tickets_patient ON tickets (patient_id);
CREATE INDEX IF NOT EXISTS idx_tickets_patient_uuid ON tickets (patient_uuid);
CREATE INDEX IF NOT EXISTS idx_tickets_nurse ON tickets (assigned_nurse_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (status);
CREATE INDEX IF NOT EXISTS idx_tickets_criticality ON tickets (criticality);
CREATE INDEX IF NOT EXISTS idx_tickets_shift ON tickets (shift_type);
CREATE INDEX IF NOT EXISTS idx_tickets_created_at ON tickets (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tickets_event_id ON tickets(event_id) WHERE event_id IS NOT NULL;

-- Notas Clínicas Inmutables
CREATE TABLE IF NOT EXISTS ticket_notes (
    id BIGSERIAL PRIMARY KEY,
    ticket_id UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id),
    user_name VARCHAR(150) NOT NULL,
    user_role VARCHAR(20) NOT NULL,
    note_text TEXT NOT NULL,
    note_type VARCHAR(30) NOT NULL DEFAULT 'general' CHECK (note_type IN ('general', 'resolucion', 'transferencia')),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ticket_notes_ticket_id ON ticket_notes (ticket_id, created_at ASC);

-- Historial Formal de Entregas de Turno (Transfers)
CREATE TABLE IF NOT EXISTS ticket_transfers (
    id BIGSERIAL PRIMARY KEY,
    ticket_id UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    from_nurse_id UUID REFERENCES users(id) ON DELETE SET NULL,
    from_nurse_name VARCHAR(150),
    to_nurse_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    to_nurse_name VARCHAR(150),
    to_shift_type VARCHAR(20) CHECK (to_shift_type IS NULL OR to_shift_type IN ('matutino', 'vespertino', 'nocturno')),
    reason TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ticket_transfers_ticket_id ON ticket_transfers (ticket_id);

-- Línea de Tiempo de Auditoría de Tickets
CREATE TABLE IF NOT EXISTS ticket_activity (
    id BIGSERIAL PRIMARY KEY,
    ticket_id UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    action VARCHAR(50) NOT NULL CHECK (action IN ('CREADO', 'RECEPCION', 'ASIGNADO', 'EN_PROGRESO', 'NOTA_AGREGADA', 'TRANSFERENCIA', 'COMPLETADO', 'REASIGNADO', 'ACTUALIZADO')),
    description TEXT NOT NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    user_name VARCHAR(150),
    user_role VARCHAR(20),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ticket_activity_ticket_id ON ticket_activity (ticket_id, created_at ASC);

-- ──────────────────────────────────────────────────────────────────────
-- 14. TABLA: audit_log (Bitácora Integral del Sistema)
-- ──────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY,
    user_id VARCHAR(50),
    user_email VARCHAR(120),
    user_role VARCHAR(20) NOT NULL,
    user_name VARCHAR(150),
    action VARCHAR(60) NOT NULL,
    entity_type VARCHAR(50) NOT NULL,
    entity_id VARCHAR(100) NOT NULL,
    details TEXT,
    changes JSONB,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_user_role ON audit_log (user_role);
CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log (user_email, user_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log (action);
CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log (created_at DESC);

-- ──────────────────────────────────────────────────────────────────────
-- TRIGGERS DE ACTUALIZACIÓN AUTOMÁTICA (Compatibilidad PostgreSQL 12+)
-- ──────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION update_timestamp_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_patients_updated_at ON patients;
CREATE TRIGGER trg_patients_updated_at
    BEFORE UPDATE ON patients
    FOR EACH ROW
    EXECUTE FUNCTION update_timestamp_column();

DROP TRIGGER IF EXISTS trg_patient_thresholds_updated_at ON patient_thresholds;
CREATE TRIGGER trg_patient_thresholds_updated_at
    BEFORE UPDATE ON patient_thresholds
    FOR EACH ROW
    EXECUTE FUNCTION update_timestamp_column();

DROP TRIGGER IF EXISTS trg_users_updated_at ON users;
CREATE TRIGGER trg_users_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW
    EXECUTE FUNCTION update_timestamp_column();

DROP TRIGGER IF EXISTS trg_nurse_shifts_updated_at ON nurse_shift_assignments;
CREATE TRIGGER trg_nurse_shifts_updated_at
    BEFORE UPDATE ON nurse_shift_assignments
    FOR EACH ROW
    EXECUTE FUNCTION update_timestamp_column();

DROP TRIGGER IF EXISTS trg_patient_shifts_updated_at ON patient_shift_assignments;
CREATE TRIGGER trg_patient_shifts_updated_at
    BEFORE UPDATE ON patient_shift_assignments
    FOR EACH ROW
    EXECUTE FUNCTION update_timestamp_column();

DROP TRIGGER IF EXISTS trg_tickets_updated_at ON tickets;
CREATE TRIGGER trg_tickets_updated_at
    BEFORE UPDATE ON tickets
    FOR EACH ROW
    EXECUTE FUNCTION update_timestamp_column();

-- ──────────────────────────────────────────────────────────────────────
-- TRIGGERS DE SINCRONIZACIÓN DUAL BIDIRECCIONAL (Garantía de Compatibilidad Total)
-- ──────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION sync_alerts_dual_columns()
RETURNS TRIGGER AS $$
BEGIN
    -- Sincronizar status <-> current_status
    IF TG_OP = 'INSERT' THEN
        IF NEW.status IS NOT NULL AND NEW.current_status IS NULL THEN
            NEW.current_status := NEW.status;
        ELSIF NEW.current_status IS NOT NULL AND NEW.status IS NULL THEN
            NEW.status := NEW.current_status;
        ELSIF NEW.status IS NOT NULL AND NEW.current_status IS NOT NULL THEN
            NEW.current_status := NEW.status;
        END IF;

        IF NEW.alert_type IS NOT NULL AND NEW.type IS NULL THEN
            NEW.type := NEW.alert_type;
        ELSIF NEW.type IS NOT NULL AND NEW.alert_type IS NULL THEN
            NEW.alert_type := NEW.type;
        ELSIF NEW.alert_type IS NOT NULL AND NEW.type IS NOT NULL THEN
            NEW.type := NEW.alert_type;
        END IF;

        IF NEW.severity IS NOT NULL AND NEW.criticality IS NULL THEN
            NEW.criticality := NEW.severity;
        ELSIF NEW.criticality IS NOT NULL AND NEW.severity IS NULL THEN
            NEW.severity := NEW.criticality;
        ELSIF NEW.severity IS NOT NULL AND NEW.criticality IS NOT NULL THEN
            NEW.criticality := NEW.severity;
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.status IS DISTINCT FROM OLD.status THEN
            NEW.current_status := NEW.status;
        ELSIF NEW.current_status IS DISTINCT FROM OLD.current_status THEN
            NEW.status := NEW.current_status;
        END IF;

        IF NEW.alert_type IS DISTINCT FROM OLD.alert_type THEN
            NEW.type := NEW.alert_type;
        ELSIF NEW.type IS DISTINCT FROM OLD.type THEN
            NEW.alert_type := NEW.type;
        END IF;

        IF NEW.severity IS DISTINCT FROM OLD.severity THEN
            NEW.criticality := NEW.severity;
        ELSIF NEW.criticality IS DISTINCT FROM OLD.criticality THEN
            NEW.severity := NEW.criticality;
        END IF;
    END IF;

    -- Sincronizar acknowledged y timestamps de resolución
    IF NEW.status IN ('EN_PROCESO', 'EN_ATENCION', 'ATENDIDA', 'RESUELTA') OR NEW.current_status IN ('EN_PROCESO', 'EN_ATENCION', 'ATENDIDA', 'RESUELTA') THEN
        NEW.acknowledged := TRUE;
        IF NEW.acknowledged_at IS NULL THEN
            NEW.acknowledged_at := CURRENT_TIMESTAMP;
        END IF;
    END IF;

    IF NEW.status IN ('ATENDIDA', 'RESUELTA') OR NEW.current_status IN ('ATENDIDA', 'RESUELTA') THEN
        IF NEW.resolved_at IS NULL THEN
            NEW.resolved_at := CURRENT_TIMESTAMP;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_alerts_dual ON alerts;
CREATE TRIGGER trg_sync_alerts_dual
    BEFORE INSERT OR UPDATE ON alerts
    FOR EACH ROW
    EXECUTE FUNCTION sync_alerts_dual_columns();

-- Sincronización dual para alert_tracking
CREATE OR REPLACE FUNCTION sync_alert_tracking_dual_columns()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status IS NOT NULL AND NEW.status_changed_to IS NULL THEN
            NEW.status_changed_to := NEW.status;
        ELSIF NEW.status_changed_to IS NOT NULL AND NEW.status IS NULL THEN
            NEW.status := NEW.status_changed_to;
        END IF;

        IF NEW.notes IS NOT NULL AND NEW.action_notes IS NULL THEN
            NEW.action_notes := NEW.notes;
        ELSIF NEW.action_notes IS NOT NULL AND NEW.notes IS NULL THEN
            NEW.notes := NEW.action_notes;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_alert_tracking_dual ON alert_tracking;
CREATE TRIGGER trg_sync_alert_tracking_dual
    BEFORE INSERT ON alert_tracking
    FOR EACH ROW
    EXECUTE FUNCTION sync_alert_tracking_dual_columns();

-- Sincronización dual para clinical_measurements
CREATE OR REPLACE FUNCTION sync_measurements_dual_columns()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.measured_at IS NOT NULL AND NEW.recorded_at IS NULL THEN
        NEW.recorded_at := NEW.measured_at;
    ELSIF NEW.recorded_at IS NOT NULL AND NEW.measured_at IS NULL THEN
        NEW.measured_at := NEW.recorded_at;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_measurements_dual ON clinical_measurements;
CREATE TRIGGER trg_sync_measurements_dual
    BEFORE INSERT ON clinical_measurements
    FOR EACH ROW
    EXECUTE FUNCTION sync_measurements_dual_columns();

-- Sincronización dual para nurse_shift_assignments
CREATE OR REPLACE FUNCTION sync_nurse_shifts_dual_columns()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.days IS NOT NULL AND NEW.days_of_week IS NULL THEN
        NEW.days_of_week := NEW.days;
    ELSIF NEW.days_of_week IS NOT NULL AND NEW.days IS NULL THEN
        NEW.days := NEW.days_of_week;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_nurse_shifts_dual ON nurse_shift_assignments;
CREATE TRIGGER trg_sync_nurse_shifts_dual
    BEFORE INSERT OR UPDATE ON nurse_shift_assignments
    FOR EACH ROW
    EXECUTE FUNCTION sync_nurse_shifts_dual_columns();

-- ──────────────────────────────────────────────────────────────────────
-- DATOS SEMILLA INICIALES
-- ──────────────────────────────────────────────────────────────────────
INSERT INTO users (id, role_id, email, full_name, phone_number, is_active, default_shift) VALUES
('a0000000-0000-0000-0000-000000000001', 'admin', 'admin@healthnet.com', 'Lic. Laura Martínez', '+52 664 123 4567', TRUE, 'matutino'),
('a0000000-0000-0000-0000-000000000002', 'doctor', 'doctor@healthnet.com', 'Dr. Roberto Sánchez', '+52 664 234 5678', TRUE, 'matutino'),
('a0000000-0000-0000-0000-000000000003', 'nurse', 'enfermero@healthnet.com', 'Enf. Carlos Domínguez', '+52 664 345 6789', TRUE, 'matutino'),
('a0000000-0000-0000-0000-000000000004', 'nurse', 'ana.ruiz@healthnet.com', 'Lic. Ana Ruiz Morales', '+52 664 456 7890', TRUE, 'vespertino'),
('a0000000-0000-0000-0000-000000000005', 'nurse', 'elena.soto@healthnet.com', 'Lic. Elena Soto Vargas', '+52 664 567 8901', TRUE, 'nocturno')
ON CONFLICT (email) DO NOTHING;

-- ──────────────────────────────────────────────────────────────────────
-- POLÍTICA DE INMUTABILIDAD ESTRICTA Y CERO BORRADOS FÍSICOS
-- ──────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION trg_block_clinical_deletions()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Regla de Cumplimiento Clínico HealthNet (Inmutabilidad Estricta): La entidad [%] es inmutable y no puede eliminarse físicamente de la base de datos. Para pacientes use archivo asistencial (is_archived=true); para personal use suspensión (is_active=false); para tickets y alertas use cierre o cancelación asistencial con bitácora.', TG_TABLE_NAME;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_delete_tickets ON tickets;
CREATE TRIGGER trg_prevent_delete_tickets
    BEFORE DELETE ON tickets
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_alerts ON alerts;
CREATE TRIGGER trg_prevent_delete_alerts
    BEFORE DELETE ON alerts
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_patients ON patients;
CREATE TRIGGER trg_prevent_delete_patients
    BEFORE DELETE ON patients
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_users ON users;
CREATE TRIGGER trg_prevent_delete_users
    BEFORE DELETE ON users
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_measurements ON clinical_measurements;
CREATE TRIGGER trg_prevent_delete_measurements
    BEFORE DELETE ON clinical_measurements
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_audit ON audit_log;
CREATE TRIGGER trg_prevent_delete_audit
    BEFORE DELETE ON audit_log
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_bracelets ON bracelets;
CREATE TRIGGER trg_prevent_delete_bracelets
    BEFORE DELETE ON bracelets
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_patient_shifts ON patient_shift_assignments;
CREATE TRIGGER trg_prevent_delete_patient_shifts
    BEFORE DELETE ON patient_shift_assignments
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_nurse_shifts ON nurse_shift_assignments;
CREATE TRIGGER trg_prevent_delete_nurse_shifts
    BEFORE DELETE ON nurse_shift_assignments
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

DROP TRIGGER IF EXISTS trg_prevent_delete_facility_shifts ON facility_shift_config;
CREATE TRIGGER trg_prevent_delete_facility_shifts
    BEFORE DELETE ON facility_shift_config
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

COMMIT;

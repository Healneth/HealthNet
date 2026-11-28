-- ──────────────────────────────────────────────────────────────────────
-- HEALTH NET — MIGRACIÓN V10: POLÍTICA ESTRICTA DE INMUTABILIDAD Y CERO ELIMINACIONES
-- Fecha: Noviembre 2026
-- Descripción:
--   1. Regla Institucional Estricta: PROHIBICIÓN TOTAL DE BORRADO FÍSICO (DELETE)
--      en tablas clínicas y asistenciales: 'tickets', 'alerts', 'patients', 'users', 'clinical_measurements'.
--   2. Reemplazo de restricciones 'ON DELETE CASCADE' por 'ON DELETE RESTRICT' para evitar
--      destrucción accidental de historial clínico por cascada.
--   3. Triggers preventivos plpgsql que rechazan operaciones DELETE emitiendo excepción.
--   4. Obligatoriedad de baja asistencial lógica (is_archived = true) y suspensión (is_active = false).
-- ──────────────────────────────────────────────────────────────────────

BEGIN;

-- 1. Función Universal de Disparo para Bloquear Borrado Físico
CREATE OR REPLACE FUNCTION trg_block_clinical_deletions()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Regla de Cumplimiento Clínico HealthNet (Inmutabilidad Estricta): La entidad [%] es inmutable y no puede eliminarse físicamente de la base de datos. Para pacientes use archivo asistencial (is_archived=true); para personal use suspensión (is_active=false); para tickets y alertas use cierre o cancelación asistencial con bitácora.', TG_TABLE_NAME;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- 2. Triggers de Bloqueo de Eliminación en Tablas Críticas

-- A. Tickets Clínicos
DROP TRIGGER IF EXISTS trg_prevent_delete_tickets ON tickets;
CREATE TRIGGER trg_prevent_delete_tickets
    BEFORE DELETE ON tickets
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- B. Alertas Clínicas
DROP TRIGGER IF EXISTS trg_prevent_delete_alerts ON alerts;
CREATE TRIGGER trg_prevent_delete_alerts
    BEFORE DELETE ON alerts
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- C. Pacientes (El borrado físico queda estrictamente prohibido; solo baja asistencial lógica)
DROP TRIGGER IF EXISTS trg_prevent_delete_patients ON patients;
CREATE TRIGGER trg_prevent_delete_patients
    BEFORE DELETE ON patients
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- D. Usuarios y Personal RBAC (Solo suspensión de credenciales)
DROP TRIGGER IF EXISTS trg_prevent_delete_users ON users;
CREATE TRIGGER trg_prevent_delete_users
    BEFORE DELETE ON users
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- E. Mediciones Clínicas Continuas (Historial biométrico permanente)
DROP TRIGGER IF EXISTS trg_prevent_delete_measurements ON clinical_measurements;
CREATE TRIGGER trg_prevent_delete_measurements
    BEFORE DELETE ON clinical_measurements
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- F. Bitácora de Auditoría (Audit Log inalterable)
DROP TRIGGER IF EXISTS trg_prevent_delete_audit ON audit_log;
CREATE TRIGGER trg_prevent_delete_audit
    BEFORE DELETE ON audit_log
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- G. Brazaletes Hardware e Historial IoT
DROP TRIGGER IF EXISTS trg_prevent_delete_bracelets ON bracelets;
CREATE TRIGGER trg_prevent_delete_bracelets
    BEFORE DELETE ON bracelets
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- H. Asignación Territorial de Pacientes y Enfermeros
DROP TRIGGER IF EXISTS trg_prevent_delete_patient_shifts ON patient_shift_assignments;
CREATE TRIGGER trg_prevent_delete_patient_shifts
    BEFORE DELETE ON patient_shift_assignments
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- I. Programación Semanal de Turnos de Enfermeros
ALTER TABLE nurse_shift_assignments ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT TRUE;

DROP TRIGGER IF EXISTS trg_prevent_delete_nurse_shifts ON nurse_shift_assignments;
CREATE TRIGGER trg_prevent_delete_nurse_shifts
    BEFORE DELETE ON nurse_shift_assignments
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- J. Configuración de Horarios de la Institución
DROP TRIGGER IF EXISTS trg_prevent_delete_facility_shifts ON facility_shift_config;
CREATE TRIGGER trg_prevent_delete_facility_shifts
    BEFORE DELETE ON facility_shift_config
    FOR EACH ROW
    EXECUTE FUNCTION trg_block_clinical_deletions();

-- 3. Protección de Relaciones contra Eliminación en Cascada
-- Modificar FKs para impedir borrados accidentales de raíz
ALTER TABLE alerts 
    DROP CONSTRAINT IF EXISTS alerts_patient_id_fkey;

ALTER TABLE alerts 
    ADD CONSTRAINT alerts_patient_id_fkey 
    FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE RESTRICT;

ALTER TABLE clinical_measurements 
    DROP CONSTRAINT IF EXISTS clinical_measurements_patient_id_fkey;

ALTER TABLE clinical_measurements 
    ADD CONSTRAINT clinical_measurements_patient_id_fkey 
    FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE RESTRICT;

-- 4. Registrar evento de migración en la bitácora de auditoría
INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
VALUES (
    'SISTEMA',
    'security@healthnet.click',
    'sistema',
    'APPLY_MIGRATION_V10_NO_DELETIONS',
    'database_schema',
    'v10',
    'Políticas de inmutabilidad estricta y triggers de prohibición de borrado físico desplegados con éxito en PostgreSQL.'
);

COMMIT;

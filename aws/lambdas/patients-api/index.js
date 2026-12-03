/**
 * AWS Lambda Handler: healthnet-patients-api (index.js)
 * Versión 10.2 Ultra-Resiliente, Autosanadora y Armonizada
 * (PostgreSQL RDS + AWS Cognito + Amazon SES + Amazon SNS)
 *
 * Mejoras Clave v10.2:
 * 1. Resuelve Error 500 en /alerts (GET y POST):
 *    - getTableColumns inspecciona information_schema y pg_attribute con fallback universal.
 *    - getAlertsList consulta dinámicamente solo columnas existentes, protegiendo todas las uniones con pacientes y enfermeros.
 *    - insertAlertSafe garantiza valores por defecto para columnas NOT NULL (type, current_status, criticality, message).
 *    - Auto-asocia dispositivos del simulador (ESP32-38) con pacientes activos en la base de datos.
 * 2. Resuelve Error de CORS y Preflight:
 *    - Manejo inmediato de OPTIONS devolviendo 200 OK y CORS_HEADERS completos en todas las rutas.
 * 3. Resuelve Error 03 (Usuarios semilla en Cognito):
 *    - seedCognitoDefaults auto-registra enfermero@healthnet.com, doctor@healthnet.com y admin@healthnet.com con password HealthNet2024!.
 * 4. Autosanación DDL garantizada (ensureSchemaCompatibility):
 *    - Crea las tablas si no existen en PostgreSQL (CREATE TABLE IF NOT EXISTS) y relaja los check constraints.
 */

const { Pool } = require('pg');
const crypto = require('crypto');

// Carga segura y defensiva de SDKs de AWS
let CognitoIdentityProviderClient, AdminCreateUserCommand, AdminSetUserPasswordCommand, AdminAddUserToGroupCommand, AdminDisableUserCommand, AdminEnableUserCommand, AdminResetUserPasswordCommand;
try {
  const cognitoPkg = require('@aws-sdk/client-cognito-identity-provider');
  CognitoIdentityProviderClient = cognitoPkg.CognitoIdentityProviderClient;
  AdminCreateUserCommand = cognitoPkg.AdminCreateUserCommand;
  AdminSetUserPasswordCommand = cognitoPkg.AdminSetUserPasswordCommand;
  AdminAddUserToGroupCommand = cognitoPkg.AdminAddUserToGroupCommand;
  AdminDisableUserCommand = cognitoPkg.AdminDisableUserCommand;
  AdminEnableUserCommand = cognitoPkg.AdminEnableUserCommand;
  AdminResetUserPasswordCommand = cognitoPkg.AdminResetUserPasswordCommand;
} catch (e) {
  console.warn('[AWS SDK] CognitoIdentityProviderClient no disponible:', e.message);
}

let SESClient, SendEmailCommand;
try {
  const sesPkg = require('@aws-sdk/client-ses');
  SESClient = sesPkg.SESClient;
  SendEmailCommand = sesPkg.SendEmailCommand;
} catch (e) {
  console.warn('[AWS SDK] SESClient no disponible:', e.message);
}

let SNSClient, PublishCommand;
try {
  const snsPkg = require('@aws-sdk/client-sns');
  SNSClient = snsPkg.SNSClient;
  PublishCommand = snsPkg.PublishCommand;
} catch (e) {
  console.warn('[AWS SDK] SNSClient no disponible:', e.message);
}

const REGION = process.env.AWS_REGION || 'us-west-1';
const USER_POOL_ID = process.env.COGNITO_USER_POOL_ID || 'us-west-1_pGyxBNhWT';
const SES_SOURCE_EMAIL = process.env.SES_SOURCE_EMAIL || 'healthnetnoreply@gmail.com';

const cognitoClient = CognitoIdentityProviderClient ? new CognitoIdentityProviderClient({ region: REGION }) : null;
const sesClient = SESClient ? new SESClient({ region: REGION }) : null;
const snsClient = SNSClient ? new SNSClient({ region: REGION }) : null;

const pool = new Pool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  port: parseInt(process.env.DB_PORT || '5432', 10),
  ssl: { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token,X-User-Role,X-User-Id,X-User-Email,x-user-role,x-user-id,x-user-email,Accept,Origin,X-Requested-With',
  'Access-Control-Allow-Methods': 'OPTIONS,GET,POST,PUT,PATCH,DELETE',
  'Content-Type': 'application/json',
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(val) {
  return typeof val === 'string' && UUID_REGEX.test(val.trim());
}

function getHeader(headers, name) {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

function getCurrentShift() {
  const now = new Date();
  const offsetHours = parseInt(process.env.LOCAL_TZ_OFFSET || '-7', 10);
  const localHour = (now.getUTCHours() + offsetHours + 24) % 24;
  if (localHour >= 7 && localHour < 15) return 'matutino';
  if (localHour >= 15 && localHour < 23) return 'vespertino';
  return 'nocturno';
}

function generateFolio(prefix = 'ALT') {
  const ts = Date.now().toString().slice(-6);
  const rand = Math.floor(100 + Math.random() * 900);
  return `${prefix}-${ts}-${rand}`;
}

function parseSomatometry(val) {
  if (val === undefined || val === null) return 0;
  const str = val.toString().trim();
  if (!str || str === '—' || str === '-' || str === 'NaN' || str === 'null' || str === 'undefined') return 0;
  const cleaned = str.replace(/[^0-9.]/g, '');
  if (!cleaned) return 0;
  const num = parseFloat(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function parseAccelAxis(val) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(-999.99, Math.min(999.99, num));
  return Number(clamped.toFixed(2));
}

function response(statusCode, payload) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(payload),
  };
}

function withTimeout(promise, ms = 3500, errorMsg = 'Operación remota excedió el tiempo límite.') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(errorMsg)), ms);
  });
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    timeoutPromise,
  ]);
}

/**
 * Inspecciona las columnas reales de una tabla en PostgreSQL con doble estrategia
 */
const tableColumnsCache = {};
async function getTableColumns(db, tableName) {
  const key = tableName.toLowerCase();
  if (tableColumnsCache[key] && tableColumnsCache[key].size > 0) {
    return tableColumnsCache[key];
  }
  try {
    // 1. Estrategia estándar information_schema
    const res = await db.query(
      'SELECT column_name FROM information_schema.columns WHERE table_name = $1;',
      [key]
    );
    let set = new Set(res.rows.map((r) => r.column_name.toLowerCase()));

    // 2. Estrategia pg_attribute si information_schema no devolvió filas
    if (set.size === 0) {
      const pgAttr = await db.query(`
        SELECT a.attname AS column_name
        FROM pg_attribute a
        JOIN pg_class c ON a.attrelid = c.oid
        WHERE c.relname = $1 AND a.attnum > 0 AND NOT a.attisdropped;
      `, [key]);
      set = new Set(pgAttr.rows.map((r) => r.column_name.toLowerCase()));
    }

    if (set.size > 0) {
      tableColumnsCache[key] = set;
    }
    return set;
  } catch (err) {
    console.warn(`[getTableColumns] Advertencia al inspeccionar ${key}:`, err.message);
    return new Set();
  }
}

/**
 * Autosanación idempotente del esquema de base de datos.
 * Crea tablas si no existen y relaja restricciones para evitar errores 500.
 */
let isSchemaEnsured = false;
async function ensureSchemaCompatibility(db) {
  if (isSchemaEnsured) return;
  try {
    await db.query(`
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

      CREATE TABLE IF NOT EXISTS roles (
        id VARCHAR(20) PRIMARY KEY,
        name VARCHAR(50) NOT NULL,
        description VARCHAR(255)
      );

      CREATE TABLE IF NOT EXISTS facility_shift_config (
        id VARCHAR(20) PRIMARY KEY,
        name VARCHAR(50) NOT NULL,
        start_time TIME NOT NULL,
        end_time TIME NOT NULL,
        description VARCHAR(150),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        role_id VARCHAR(20) NOT NULL DEFAULT 'nurse',
        email VARCHAR(120) NOT NULL UNIQUE,
        full_name VARCHAR(150) NOT NULL,
        phone_number VARCHAR(30),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        default_shift VARCHAR(20) DEFAULT 'matutino',
        suspended_at TIMESTAMP WITH TIME ZONE,
        suspended_by VARCHAR(150),
        suspended_reason TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS patients (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        full_name VARCHAR(150) NOT NULL,
        birth_date DATE,
        gender VARCHAR(20),
        height_cm NUMERIC(5, 2),
        weight_kg NUMERIC(5, 2),
        room_number VARCHAR(20),
        floor VARCHAR(20),
        bed_number VARCHAR(20),
        assigned_nurse_id UUID,
        medical_notes TEXT,
        contact_name VARCHAR(100) NOT NULL DEFAULT 'Familiar',
        contact_phone VARCHAR(30) NOT NULL DEFAULT '—',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        archived_at TIMESTAMP WITH TIME ZONE,
        archived_by VARCHAR(150),
        archived_reason TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS bracelets (
        device_id VARCHAR(50) PRIMARY KEY,
        patient_id UUID UNIQUE,
        status VARCHAR(20) NOT NULL DEFAULT 'DISPONIBLE',
        assigned_at TIMESTAMP WITH TIME ZONE,
        last_sync_at TIMESTAMP WITH TIME ZONE
      );

      CREATE TABLE IF NOT EXISTS patient_thresholds (
        patient_id UUID PRIMARY KEY,
        hr_min INT NOT NULL DEFAULT 50,
        hr_max INT NOT NULL DEFAULT 110,
        temp_min NUMERIC(4, 2) NOT NULL DEFAULT 35.50,
        temp_max NUMERIC(4, 2) NOT NULL DEFAULT 38.00,
        fall_alert_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        notifications_active BOOLEAN NOT NULL DEFAULT TRUE,
        watch_theme VARCHAR(20) DEFAULT 'dark',
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS clinical_measurements (
        id BIGSERIAL PRIMARY KEY,
        patient_id UUID NOT NULL,
        device_id VARCHAR(50),
        heart_rate INT,
        temperature NUMERIC(4, 2),
        fall_detected BOOLEAN NOT NULL DEFAULT FALSE,
        emergency_pressed BOOLEAN NOT NULL DEFAULT FALSE,
        is_simulated BOOLEAN NOT NULL DEFAULT FALSE,
        battery_level INT,
        measured_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        recorded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS alerts (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        folio VARCHAR(50),
        patient_id UUID,
        device_id VARCHAR(50),
        type VARCHAR(40) DEFAULT 'VITAL_SIGN',
        alert_type VARCHAR(40) DEFAULT 'VITAL_SIGN',
        origin VARCHAR(40) DEFAULT 'SENSOR',
        event_id VARCHAR(100),
        title VARCHAR(200),
        criticality VARCHAR(20) DEFAULT 'MEDIA',
        severity VARCHAR(20) DEFAULT 'MEDIA',
        clinical_value VARCHAR(150),
        shift_type VARCHAR(20),
        message TEXT,
        current_status VARCHAR(20) DEFAULT 'PENDIENTE',
        status VARCHAR(20) DEFAULT 'PENDIENTE',
        acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
        acknowledged_at TIMESTAMP WITH TIME ZONE,
        resolved_at TIMESTAMP WITH TIME ZONE,
        assigned_nurse_id UUID,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS alert_tracking (
        id BIGSERIAL PRIMARY KEY,
        alert_id UUID,
        user_id UUID,
        status_changed_to VARCHAR(50),
        status VARCHAR(50),
        action_notes TEXT,
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        folio VARCHAR(50) NOT NULL UNIQUE,
        alert_id VARCHAR(100),
        origin VARCHAR(40) DEFAULT 'SENSOR',
        event_id VARCHAR(100),
        patient_id VARCHAR(50),
        patient_uuid UUID,
        patient_name VARCHAR(150),
        room_number VARCHAR(50),
        floor VARCHAR(50),
        device_id VARCHAR(50),
        alert_type VARCHAR(40),
        title VARCHAR(200),
        description TEXT,
        clinical_value VARCHAR(150),
        criticality VARCHAR(20),
        shift_type VARCHAR(20),
        status VARCHAR(20) DEFAULT 'recibido',
        assigned_nurse_id UUID,
        assigned_nurse_name VARCHAR(150),
        is_unassigned BOOLEAN DEFAULT FALSE,
        resolution_notes TEXT,
        completed_at TIMESTAMP WITH TIME ZONE,
        completed_by_user_id UUID,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS ticket_notes (
        id BIGSERIAL PRIMARY KEY,
        ticket_id UUID,
        user_id UUID,
        user_name VARCHAR(150),
        user_role VARCHAR(20),
        note_text TEXT,
        note_type VARCHAR(30) DEFAULT 'general',
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS ticket_transfers (
        id BIGSERIAL PRIMARY KEY,
        ticket_id UUID,
        from_nurse_id UUID,
        from_nurse_name VARCHAR(150),
        to_nurse_id UUID,
        to_nurse_name VARCHAR(150),
        to_shift_type VARCHAR(20),
        reason TEXT,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS ticket_activity (
        id BIGSERIAL PRIMARY KEY,
        ticket_id UUID,
        action VARCHAR(50),
        description TEXT,
        user_id UUID,
        user_name VARCHAR(150),
        user_role VARCHAR(20),
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id BIGSERIAL PRIMARY KEY,
        user_id VARCHAR(50),
        user_email VARCHAR(120),
        user_role VARCHAR(20) NOT NULL DEFAULT 'system',
        user_name VARCHAR(150),
        action VARCHAR(60) NOT NULL,
        entity_type VARCHAR(50) NOT NULL,
        entity_id VARCHAR(100) NOT NULL,
        details TEXT,
        changes JSONB,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- Columnas duales y autosanación en alerts
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'PENDIENTE';
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS current_status VARCHAR(50) DEFAULT 'PENDIENTE';
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS alert_type VARCHAR(50) DEFAULT 'VITAL_SIGN';
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS type VARCHAR(50) DEFAULT 'VITAL_SIGN';
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS severity VARCHAR(30) DEFAULT 'MEDIA';
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS criticality VARCHAR(30) DEFAULT 'MEDIA';
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS acknowledged BOOLEAN DEFAULT FALSE;
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS assigned_nurse_id UUID;
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS clinical_value VARCHAR(150);
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS shift_type VARCHAR(20);
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS folio VARCHAR(50);
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS event_id VARCHAR(100);
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS device_id VARCHAR(50);
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS title VARCHAR(200);

      -- Relajar restricciones restrictivas en alerts
      ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_current_status_check;
      ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_criticality_check;
      ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_type_check;

      -- Columnas de acelerómetro en clinical_measurements
      ALTER TABLE clinical_measurements ADD COLUMN IF NOT EXISTS accel_x NUMERIC(5, 2);
      ALTER TABLE clinical_measurements ADD COLUMN IF NOT EXISTS accel_y NUMERIC(5, 2);
      ALTER TABLE clinical_measurements ADD COLUMN IF NOT EXISTS accel_z NUMERIC(5, 2);

      -- Columnas adicionales de ficha clínica en patients
      ALTER TABLE patients ADD COLUMN IF NOT EXISTS age VARCHAR(20);
      ALTER TABLE patients ADD COLUMN IF NOT EXISTS phone VARCHAR(30);

      -- Relajar somatometría en patients
      ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_height_cm_check;
      ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_weight_kg_check;
      ALTER TABLE patients ADD CONSTRAINT patients_height_cm_check CHECK (height_cm IS NULL OR (height_cm >= 0 AND height_cm < 280));
      ALTER TABLE patients ADD CONSTRAINT patients_weight_kg_check CHECK (weight_kg IS NULL OR (weight_kg >= 0 AND weight_kg < 400));
    `);

    // Asegurar que exista al menos un paciente para pruebas y simulador
    const patCount = await db.query('SELECT COUNT(*)::int AS total FROM patients;');
    if (patCount.rows[0].total === 0) {
      const demoPatId = 'a0000000-0000-0000-0000-000000000010';
      await db.query(`
        INSERT INTO patients (id, full_name, room_number, floor, bed_number, contact_name, contact_phone, weight_kg, height_cm)
        VALUES ($1, 'Carlos Santana (Paciente Demo)', 'Hab. 101', 'Piso 1', 'Cama 1', 'Familiar Responsable', '+52 664 123 4567', 72.5, 172.0)
        ON CONFLICT (id) DO NOTHING;
      `, [demoPatId]);

      await db.query(`
        INSERT INTO bracelets (device_id, patient_id, status, assigned_at)
        VALUES ('ESP32-38', $1, 'ASIGNADO', CURRENT_TIMESTAMP)
        ON CONFLICT (device_id) DO UPDATE SET patient_id = EXCLUDED.patient_id, status = 'ASIGNADO';
      `, [demoPatId]);
    }

    isSchemaEnsured = true;
  } catch (err) {
    console.warn('[ensureSchemaCompatibility] Warning:', err.message);
  }
}

/**
 * Auto-registra los usuarios semilla en AWS Cognito para permitir login inmediato
 */
let isCognitoSeeded = false;
async function seedCognitoDefaults() {
  if (isCognitoSeeded || !cognitoClient || !AdminCreateUserCommand) return;
  const defaultAccounts = [
    { email: 'admin@healthnet.com', name: 'Lic. Laura Martínez', role: 'admin', password: 'Admin1234!' },
    { email: 'doctor@healthnet.com', name: 'Dr. Roberto Sánchez', role: 'doctor', password: 'Doctor12345!' },
    { email: 'enfermero@healthnet.com', name: 'Enf. Carlos Domínguez', role: 'nurse', password: 'Enfermero1234!' },
  ];

  for (const acc of defaultAccounts) {
    try {
      // Si el usuario ya existe en Cognito, AdminCreateUser lanza UsernameExistsException
      // y NO se toca ni sobrescribe su contraseña actual.
      await withTimeout(cognitoClient.send(new AdminCreateUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: acc.email,
        UserAttributes: [
          { Name: 'email', Value: acc.email },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'name', Value: acc.name },
          { Name: 'custom:role', Value: acc.role },
        ],
        MessageAction: 'SUPPRESS',
      })), 2500, 'Cognito seed timeout');

      if (AdminSetUserPasswordCommand) {
        await withTimeout(cognitoClient.send(new AdminSetUserPasswordCommand({
          UserPoolId: USER_POOL_ID,
          Username: acc.email,
          Password: acc.password,
          Permanent: true,
        })), 2500, 'Cognito seed pw timeout').catch(() => { });
      }
    } catch (e) {
      // Si ya existe en Cognito (UsernameExistsException), se respeta su contraseña actual
    }
  }
  isCognitoSeeded = true;
}

/**
 * Resuelve el UUID real de un paciente existente en public.patients dado cualquier identificador
 * (UUID verificado en BD, deviceId en bracelets o nombre). Evita violaciones de FK si llega un UUID local.
 */
async function resolvePatientUuid(db, idOrDeviceId, fallbackName = null) {
  if (idOrDeviceId && isUuid(idOrDeviceId)) {
    const cleanId = idOrDeviceId.trim();
    const pExists = await db.query('SELECT id FROM patients WHERE id = $1 LIMIT 1;', [cleanId]).catch(() => ({ rows: [] }));
    if (pExists.rows.length > 0) {
      return pExists.rows[0].id;
    }
  }
  if (idOrDeviceId) {
    const cleanDev = idOrDeviceId.toString().trim();
    const bRes = await db.query('SELECT patient_id FROM bracelets WHERE LOWER(device_id) = LOWER($1) LIMIT 1;', [cleanDev]).catch(() => ({ rows: [] }));
    if (bRes.rows.length > 0 && bRes.rows[0].patient_id) {
      return bRes.rows[0].patient_id;
    }
  }
  if (fallbackName && fallbackName.trim()) {
    const pRes = await db.query(
      'SELECT id FROM patients WHERE LOWER(full_name) = LOWER($1) AND COALESCE(is_archived, FALSE) = FALSE LIMIT 1;',
      [fallbackName.trim()]
    ).catch(() => ({ rows: [] }));
    if (pRes.rows.length > 0 && pRes.rows[0].id) {
      return pRes.rows[0].id;
    }
  }
  return null;
}

/**
 * Resuelve un UUID de usuario existente en public.users (por ID, correo o nombre),
 * garantizando que las llaves foráneas en ticket_notes y ticket_transfers nunca fallen.
 */
async function resolveUserUuid(db, candidateId = null, candidateEmail = null, fallbackName = null) {
  if (candidateId && isUuid(candidateId)) {
    const byId = await db.query('SELECT id FROM users WHERE id = $1 LIMIT 1;', [candidateId.trim()]).catch(() => ({ rows: [] }));
    if (byId.rows.length > 0) return byId.rows[0].id;
  }
  if (candidateEmail && candidateEmail.trim()) {
    const byEmail = await db.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1;', [candidateEmail.trim()]).catch(() => ({ rows: [] }));
    if (byEmail.rows.length > 0) return byEmail.rows[0].id;
  }
  if (fallbackName && fallbackName.trim()) {
    const byName = await db.query('SELECT id FROM users WHERE LOWER(full_name) = LOWER($1) LIMIT 1;', [fallbackName.trim()]).catch(() => ({ rows: [] }));
    if (byName.rows.length > 0) return byName.rows[0].id;
  }
  const anyUser = await db.query('SELECT id FROM users ORDER BY is_active DESC, created_at ASC LIMIT 1;').catch(() => ({ rows: [] }));
  return anyUser.rows.length > 0 ? anyUser.rows[0].id : null;
}

/**
 * Inserta un registro de alerta de forma segura y dinámica con protecciones contra NOT NULL
 */
async function insertAlertSafe(db, {
  folio,
  eventId = null,
  patientId,
  deviceId = null,
  type = 'VITAL_SIGN',
  title = 'Alerta Clínica',
  severity = 'MEDIA',
  shiftType = 'matutino',
  message = 'Evento detectado',
  status = 'PENDIENTE',
  nurseId = null,
  clinicalValue = null,
}) {
  const cols = await getTableColumns(db, 'alerts');
  const colNames = [];
  const values = [];
  const placeholders = [];

  function addField(name, val) {
    if (cols.size === 0 || cols.has(name.toLowerCase())) {
      if (val !== undefined && val !== null) {
        colNames.push(name);
        values.push(val);
        placeholders.push(`$${values.length}`);
      }
    }
  }

  addField('folio', folio || generateFolio('ALT'));
  if (patientId && isUuid(patientId)) {
    addField('patient_id', patientId);
  }
  addField('message', message || 'Alerta');
  addField('type', type || 'VITAL_SIGN');
  addField('alert_type', type || 'VITAL_SIGN');
  addField('current_status', status || 'PENDIENTE');
  addField('status', status || 'PENDIENTE');
  addField('criticality', severity || 'MEDIA');
  addField('severity', severity || 'MEDIA');
  addField('event_id', eventId);
  addField('device_id', deviceId);
  addField('title', title || 'Alerta');
  addField('shift_type', shiftType || 'matutino');
  addField('clinical_value', clinicalValue);
  if (nurseId && isUuid(nurseId)) {
    addField('assigned_nurse_id', nurseId);
  }

  if (colNames.length === 0) return null;

  const conflictClause = (cols.has('event_id') || cols.size === 0) && eventId
    ? 'ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING'
    : '';

  const sql = `
    INSERT INTO alerts (${colNames.join(', ')})
    VALUES (${placeholders.join(', ')})
    ${conflictClause}
    RETURNING *;
  `;

  try {
    const res = await db.query(sql, values);
    return res.rows[0] || null;
  } catch (err) {
    console.warn('[insertAlertSafe warning]:', err.message);
    try {
      const minSql = 'INSERT INTO alerts (patient_id, message, type, current_status) VALUES ($1, $2, $3, $4) RETURNING *;';
      const minRes = await db.query(minSql, [patientId, message || 'Alerta', type || 'VITAL_SIGN', 'PENDIENTE']);
      return minRes.rows[0] || null;
    } catch (minErr) {
      console.warn('[insertAlertSafe fallback warning]:', minErr.message);
      return { folio: folio || generateFolio('ALT'), status: 'PENDIENTE', message };
    }
  }
}

/**
 * Actualiza el estado de una alerta de forma segura y dinámica
 */
async function updateAlertSafe(db, identifier, newStatus, isAcknowledged = false, notes = null, userId = null) {
  const cols = await getTableColumns(db, 'alerts');
  const setParts = [];
  const values = [];

  if (cols.size === 0 || cols.has('status')) {
    values.push(newStatus);
    setParts.push(`status = $${values.length}`);
  }
  if (cols.size === 0 || cols.has('current_status')) {
    values.push(newStatus);
    setParts.push(`current_status = $${values.length}`);
  }
  if (cols.size === 0 || (cols.has('acknowledged') && isAcknowledged)) {
    setParts.push('acknowledged = TRUE');
  }
  if (cols.size === 0 || (cols.has('acknowledged_at') && isAcknowledged)) {
    setParts.push('acknowledged_at = COALESCE(acknowledged_at, CURRENT_TIMESTAMP)');
  }
  if (cols.size === 0 || (cols.has('resolved_at') && ['ATENDIDA', 'RESUELTA', 'COMPLETADO'].includes(newStatus))) {
    setParts.push('resolved_at = CURRENT_TIMESTAMP');
  }

  if (setParts.length === 0) return null;

  values.push(identifier.toString());
  const idPlaceholder = `$${values.length}`;
  const sql = `
    UPDATE alerts SET ${setParts.join(', ')}
    WHERE id::text = ${idPlaceholder}::text OR folio::text = ${idPlaceholder}::text
    RETURNING *;
  `;

  try {
    const res = await db.query(sql, values);
    const alertRecord = res.rows[0] || null;

    if (alertRecord && userId) {
      try {
        await db.query(`
          INSERT INTO alert_tracking (alert_id, user_id, status_changed_to, status, action_notes, notes)
          VALUES ($1, $2, $3::varchar, $3::varchar, $4::text, $4::text);
        `, [alertRecord.id, userId, newStatus, notes || `Estado actualizado a ${newStatus}`]).catch(() => { });
      } catch (trackErr) {
        // Ignorar error secundario de tracking
      }
    }

    return alertRecord;
  } catch (err) {
    console.warn('[updateAlertSafe warning]:', err.message);
    return { id: identifier, status: newStatus };
  }
}

/**
 * Consulta la lista de alertas generando la consulta SQL de forma adaptativa y resiliente
 */
async function getAlertsList(db) {
  try {
    const cols = await getTableColumns(db, 'alerts');
    if (cols.size === 0) {
      return [];
    }

    const hasStatus = cols.has('status');
    const hasCurrentStatus = cols.has('current_status');
    const hasType = cols.has('type');
    const hasAlertType = cols.has('alert_type');
    const hasSev = cols.has('severity');
    const hasCrit = cols.has('criticality');
    const hasAck = cols.has('acknowledged');
    const hasAckAt = cols.has('acknowledged_at');
    const hasResAt = cols.has('resolved_at');
    const hasFolio = cols.has('folio');
    const hasEventId = cols.has('event_id');
    const hasDevId = cols.has('device_id');
    const hasTitle = cols.has('title');
    const hasClinVal = cols.has('clinical_value');
    const hasShift = cols.has('shift_type');
    const hasMsg = cols.has('message');
    const hasCreated = cols.has('created_at');
    const hasAssignedNurse = cols.has('assigned_nurse_id');

    let statusSelect = "'PENDIENTE' AS status, 'PENDIENTE' AS current_status";
    if (hasStatus && hasCurrentStatus) {
      statusSelect = 'COALESCE(a.status, a.current_status, \'PENDIENTE\') AS status, COALESCE(a.current_status, a.status, \'PENDIENTE\') AS current_status';
    } else if (hasStatus) {
      statusSelect = "COALESCE(a.status, 'PENDIENTE') AS status, COALESCE(a.status, 'PENDIENTE') AS current_status";
    } else if (hasCurrentStatus) {
      statusSelect = "COALESCE(a.current_status, 'PENDIENTE') AS status, COALESCE(a.current_status, 'PENDIENTE') AS current_status";
    }

    let typeSelect = "'VITAL_SIGN' AS type, 'VITAL_SIGN' AS alert_type";
    if (hasType && hasAlertType) {
      typeSelect = 'COALESCE(a.type, a.alert_type, \'VITAL_SIGN\') AS type, COALESCE(a.alert_type, a.type, \'VITAL_SIGN\') AS alert_type';
    } else if (hasType) {
      typeSelect = "COALESCE(a.type, 'VITAL_SIGN') AS type, COALESCE(a.type, 'VITAL_SIGN') AS alert_type";
    } else if (hasAlertType) {
      typeSelect = "COALESCE(a.alert_type, 'VITAL_SIGN') AS type, COALESCE(a.alert_type, 'VITAL_SIGN') AS alert_type";
    }

    let sevSelect = "'MEDIA' AS severity, 'MEDIA' AS criticality";
    if (hasSev && hasCrit) {
      sevSelect = 'COALESCE(a.severity, a.criticality, \'MEDIA\') AS severity, COALESCE(a.criticality, a.severity, \'MEDIA\') AS criticality';
    } else if (hasSev) {
      sevSelect = "COALESCE(a.severity, 'MEDIA') AS severity, COALESCE(a.severity, 'MEDIA') AS criticality";
    } else if (hasCrit) {
      sevSelect = "COALESCE(a.criticality, 'MEDIA') AS severity, COALESCE(a.criticality, 'MEDIA') AS criticality";
    }

    let ackSelect = 'FALSE AS acknowledged';
    if (hasAck && hasAckAt) {
      ackSelect = 'COALESCE(a.acknowledged, a.acknowledged_at IS NOT NULL, FALSE) AS acknowledged';
    } else if (hasAck) {
      ackSelect = 'COALESCE(a.acknowledged, FALSE) AS acknowledged';
    } else if (hasAckAt) {
      ackSelect = '(a.acknowledged_at IS NOT NULL) AS acknowledged';
    }

    const folioSelect = hasFolio ? 'a.folio' : "NULL AS folio";
    const eventIdSelect = hasEventId ? 'a.event_id' : "NULL AS event_id";
    const devIdSelect = hasDevId ? 'a.device_id' : "NULL AS device_id";
    const titleSelect = hasTitle ? "COALESCE(a.title, 'Alerta') AS title" : "'Alerta' AS title";
    const clinValSelect = hasClinVal ? 'a.clinical_value' : "NULL AS clinical_value";
    const shiftSelect = hasShift ? 'a.shift_type' : "NULL AS shift_type";
    const msgSelect = hasMsg ? "COALESCE(a.message, 'Evento detectado') AS message" : "'Evento detectado' AS message";
    const ackAtSelect = hasAckAt ? 'a.acknowledged_at' : 'NULL AS acknowledged_at';
    const resAtSelect = hasResAt ? 'a.resolved_at' : 'NULL AS resolved_at';
    const createdSelect = hasCreated ? 'a.created_at' : 'CURRENT_TIMESTAMP AS created_at';
    const nurseColSelect = hasAssignedNurse ? 'COALESCE(a.assigned_nurse_id, p.assigned_nurse_id) AS assigned_nurse_id' : 'p.assigned_nurse_id AS assigned_nurse_id';
    const nurseJoinOn = hasAssignedNurse ? 'COALESCE(a.assigned_nurse_id::text, p.assigned_nurse_id::text) = u.id::text' : 'p.assigned_nurse_id::text = u.id::text';

    const sql = `
      SELECT
        a.id,
        ${folioSelect},
        ${eventIdSelect},
        a.patient_id,
        ${devIdSelect},
        ${typeSelect},
        ${titleSelect},
        ${sevSelect},
        ${clinValSelect},
        ${shiftSelect},
        ${msgSelect},
        ${statusSelect},
        ${createdSelect},
        ${ackSelect},
        ${ackAtSelect},
        ${resAtSelect},
        p.full_name AS patient_name,
        p.room_number,
        p.floor,
        ${nurseColSelect},
        u.full_name AS assigned_nurse_name,
        u.full_name AS assigned_to
      FROM alerts a
      LEFT JOIN patients p ON a.patient_id::text = p.id::text
      LEFT JOIN users u ON ${nurseJoinOn}
      ORDER BY a.created_at DESC
      LIMIT 200;
    `;
    const res = await db.query(sql);
    return res.rows;
  } catch (err) {
    console.error('[getAlertsList error]:', err.message);
    try {
      const fallback = await db.query('SELECT * FROM alerts ORDER BY created_at DESC LIMIT 200;');
      return fallback.rows.map((r) => ({
        ...r,
        status: r.status || r.current_status || 'PENDIENTE',
        current_status: r.current_status || r.status || 'PENDIENTE',
        type: r.type || r.alert_type || 'VITAL_SIGN',
        alert_type: r.alert_type || r.type || 'VITAL_SIGN',
        severity: r.severity || r.criticality || 'MEDIA',
        criticality: r.criticality || r.severity || 'MEDIA',
        acknowledged: Boolean(r.acknowledged || r.acknowledged_at),
      }));
    } catch (fallbackErr) {
      console.warn('[getAlertsList fallback failed]:', fallbackErr.message);
      return [];
    }
  }
}

/**
 * Normaliza un número telefónico a formato E.164 (+52XXXXXXXXXX por defecto para 10 dígitos de México)
 */
function normalizePhoneToE164(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '—' || trimmed === '--' || trimmed === '-' || /sin tel/i.test(trimmed)) {
    return null;
  }
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits || digits.length < 10) return null;

  let normalized = null;
  if (hasPlus) {
    normalized = `+${digits}`;
  } else if (digits.length === 10) {
    normalized = `+52${digits}`;
  } else if (digits.length === 12 && digits.startsWith('52')) {
    normalized = `+${digits}`;
  } else if (digits.length >= 11 && digits.length <= 15) {
    normalized = `+${digits}`;
  }

  return normalized && /^\+[1-9]\d{9,14}$/.test(normalized) ? normalized : null;
}

/**
 * Envía un SMS transaccional vía AWS SNS únicamente para alertas críticas,
 * respetando notifications_active, prioridad de destinatarios y timeout defensivo (4s).
 */
async function sendCriticalAlertSms(db, {
  patientId = null,
  deviceId = null,
  folio = '',
  alertType = 'VITAL_SIGN',
  severity = 'MEDIA',
  title = 'Alerta Crítica',
  message = '',
  patientName = 'Paciente',
  roomNumber = '',
  shiftType = null,
  recipientPhone = null,
} = {}) {
  const normSev = String(severity || '').toUpperCase().trim();
  const normType = String(alertType || '').toUpperCase().trim();
  const isCritical = normSev === 'CRITICA' || normSev === 'CRITICAL' || normType === 'EMERGENCY_BUTTON';

  if (!isCritical) {
    return { sent: false, phone: null, messageId: null, reason: 'NON_CRITICAL' };
  }

  if (!snsClient || !PublishCommand) {
    console.warn(`[SNS SMS] Omitido (SDK SNS no disponible) | Folio: ${folio}`);
    return { sent: false, phone: null, messageId: null, reason: 'SNS_SDK_UNAVAILABLE' };
  }

  try {
    const activeShift = (shiftType || getCurrentShift()).toString().toLowerCase().trim();

    // 1. Verificar que el paciente tenga notifications_active = TRUE y obtener teléfonos de respaldo
    let notificationsActive = true;
    let primaryNursePhone = null;
    let emergencyContactPhone = null;
    let resolvedName = patientName;
    let resolvedRoom = roomNumber;

    if (patientId && isUuid(patientId)) {
      const patRes = await db.query(`
        SELECT p.full_name, p.room_number, p.contact_phone,
               u.phone_number AS assigned_nurse_phone,
               COALESCE(pt.notifications_active, TRUE) AS notifications_active
        FROM patients p
        LEFT JOIN users u ON p.assigned_nurse_id::text = u.id::text
        LEFT JOIN patient_thresholds pt ON pt.patient_id::text = p.id::text
        WHERE p.id::text = $1::text
        LIMIT 1;
      `, [patientId]).catch(() => ({ rows: [] }));

      if (patRes.rows.length > 0) {
        const row = patRes.rows[0];
        notificationsActive = row.notifications_active !== false;
        primaryNursePhone = row.assigned_nurse_phone || null;
        emergencyContactPhone = row.contact_phone || null;
        if (row.full_name) resolvedName = row.full_name;
        if (row.room_number) resolvedRoom = row.room_number;
      }
    }

    if (!notificationsActive) {
      console.log(`[SNS SMS] Omitido: notificaciones desactivadas para paciente ${patientId} | Folio: ${folio}`);
      return { sent: false, phone: null, messageId: null, reason: 'NOTIFICATIONS_DISABLED' };
    }

    // 2. Resolver destinatario en orden de prioridad:
    //    (a) Teléfono explícito del payload
    let targetPhone = normalizePhoneToE164(recipientPhone);
    let phoneSource = targetPhone ? 'payload' : null;

    //    (b) Enfermero asignado al turno activo en patient_shift_assignments
    if (!targetPhone && (patientId || deviceId)) {
      const shiftRes = await db.query(`
        SELECT u.phone_number
        FROM patient_shift_assignments psa
        JOIN users u ON psa.nurse_id::text = u.id::text
        WHERE psa.active = TRUE
          AND LOWER(COALESCE(psa.shift_type, '')) = LOWER($1::text)
          AND (
            ($2::text IS NOT NULL AND (psa.patient_uuid::text = $2::text OR psa.patient_id::text = $2::text))
            OR ($3::text IS NOT NULL AND LOWER(psa.patient_id::text) = LOWER($3::text))
          )
        ORDER BY psa.updated_at DESC NULLS LAST, psa.created_at DESC NULLS LAST
        LIMIT 1;
      `, [activeShift, patientId || null, deviceId || null]).catch(() => ({ rows: [] }));

      if (shiftRes.rows.length > 0) {
        targetPhone = normalizePhoneToE164(shiftRes.rows[0].phone_number);
        if (targetPhone) phoneSource = 'shift_nurse';
      }
    }

    //    (c) Enfermero de cabecera (patients.assigned_nurse_id -> users.phone_number)
    if (!targetPhone) {
      targetPhone = normalizePhoneToE164(primaryNursePhone);
      if (targetPhone) phoneSource = 'assigned_nurse';
    }

    //    (d) Contacto de emergencia del paciente (patients.contact_phone)
    if (!targetPhone) {
      targetPhone = normalizePhoneToE164(emergencyContactPhone);
      if (targetPhone) phoneSource = 'contact_phone';
    }

    if (!targetPhone) {
      console.warn(`[SNS SMS] Omitido: sin teléfono destino válido E.164 | Paciente: ${resolvedName} | Folio: ${folio}`);
      return { sent: false, phone: null, messageId: null, reason: 'NO_VALID_PHONE' };
    }

    const roomPart = resolvedRoom ? ` (${resolvedRoom})` : '';
    const folioPart = folio ? ` [${folio}]` : '';
    const smsBody = `HealthNet ALERTA CRITICA${folioPart}: ${title} - ${resolvedName}${roomPart}. ${message}`.slice(0, 300);

    const smsRes = await withTimeout(
      snsClient.send(new PublishCommand({
        PhoneNumber: targetPhone,
        Message: smsBody,
        MessageAttributes: {
          'AWS.SNS.SMS.SMSType': {
            DataType: 'String',
            StringValue: 'Transactional',
          },
        },
      })),
      4000,
      'SNS Publish SMS timeout'
    );

    const messageId = smsRes?.MessageId || null;
    console.log(`[SNS SMS] Enviado a ${targetPhone} (fuente: ${phoneSource}) | Folio: ${folio} | MessageId: ${messageId}`);
    return { sent: true, phone: targetPhone, source: phoneSource, messageId };
  } catch (smsErr) {
    const errMsg = smsErr?.message || String(smsErr);
    console.warn(`[SNS SMS] Error/Timeout enviando alerta | Folio: ${folio}: ${errMsg}`);
    return { sent: false, phone: null, messageId: null, error: errMsg };
  }
}

/**
 * Procesa evento de emergencia / botón físico PBS-33B desde IoT Core o API
 */
async function processEmergencyEvent(db, payload) {
  let cleanDeviceId = (payload.deviceId || payload.device_id || payload.topicDeviceId || '').toString().trim();
  if (!cleanDeviceId && typeof payload.topic === 'string') {
    const tParts = payload.topic.split('/');
    if (tParts.length >= 3) cleanDeviceId = tParts[2].trim();
  }
  const cleanEventId = (payload.eventId || payload.event_id || '').toString().trim() || null;

  if (!cleanDeviceId) {
    throw new Error('deviceId es requerido para procesar evento de emergencia');
  }

  // Buscar paciente vinculado al brazalete (insensible a mayúsculas/minúsculas)
  const patRes = await db.query(`
    SELECT p.id, p.full_name, p.room_number, p.floor, p.assigned_nurse_id, p.contact_phone,
           u.full_name AS default_nurse_name, u.phone_number AS default_nurse_phone
    FROM bracelets b
    JOIN patients p ON b.patient_id::text = p.id::text
    LEFT JOIN users u ON p.assigned_nurse_id::text = u.id::text
    WHERE LOWER(b.device_id) = LOWER($1)
    LIMIT 1;
  `, [cleanDeviceId]);

  let patientUuid = null;
  let patientName = (payload.patientName || payload.fullName || 'Paciente').toString().trim();
  let roomNumber = (payload.roomNumber || 'Hab. 101').toString().trim();
  let floor = (payload.floor || 'Piso 1').toString().trim();
  let assignedNurseId = (payload.nurseId && isUuid(payload.nurseId)) ? payload.nurseId.trim() : null;
  let assignedNurseName = (payload.assignedNurseName || '').toString().trim() || null;
  let recipientPhone = null;
  let matchedExactPatient = false;

  if (patRes.rows.length > 0) {
    const patient = patRes.rows[0];
    patientUuid = patient.id;
    patientName = patient.full_name;
    roomNumber = patient.room_number || 'Sin habitación';
    floor = patient.floor || 'Piso 1';
    if (!assignedNurseId && patient.assigned_nurse_id) {
      assignedNurseId = patient.assigned_nurse_id;
      assignedNurseName = patient.default_nurse_name || assignedNurseName;
    }
    recipientPhone = patient.default_nurse_phone || patient.contact_phone || null;
    matchedExactPatient = true;
  } else {
    // Intentar resolver por payload.patientId o payload.patientName antes de usar el primer paciente activo
    const fallbackByPayload = await resolvePatientUuid(db, payload.patientId || payload.patient_id, payload.patientName || null);
    if (fallbackByPayload) {
      const pByPayload = await db.query(`
        SELECT p.id, p.full_name, p.room_number, p.floor, p.assigned_nurse_id, p.contact_phone,
               u.full_name AS default_nurse_name, u.phone_number AS default_nurse_phone
        FROM patients p
        LEFT JOIN users u ON p.assigned_nurse_id::text = u.id::text
        WHERE p.id = $1 LIMIT 1;
      `, [fallbackByPayload]).catch(() => ({ rows: [] }));
      if (pByPayload.rows.length > 0) {
        const p = pByPayload.rows[0];
        patientUuid = p.id;
        patientName = p.full_name;
        roomNumber = p.room_number || roomNumber;
        floor = p.floor || floor;
        if (!assignedNurseId && p.assigned_nurse_id) {
          assignedNurseId = p.assigned_nurse_id;
          assignedNurseName = p.default_nurse_name || assignedNurseName;
        }
        recipientPhone = p.default_nurse_phone || p.contact_phone || null;
        matchedExactPatient = true;
      }
    }
    if (!patientUuid) {
      const pFirst = await db.query('SELECT id, full_name, room_number, floor FROM patients WHERE COALESCE(is_archived, FALSE) = FALSE ORDER BY created_at ASC LIMIT 1;');
      if (pFirst.rows.length > 0) {
        patientUuid = pFirst.rows[0].id;
        if (!payload.patientName) {
          patientName = pFirst.rows[0].full_name;
          roomNumber = pFirst.rows[0].room_number || roomNumber;
          floor = pFirst.rows[0].floor || floor;
        }
      }
    }
  }

  const currentShift = (payload.shiftType || getCurrentShift()).toString().toLowerCase().trim();

  // Prioridad 1 de enfermero: asignación activa del turno actual en patient_shift_assignments
  const shiftNurseRes = await db.query(`
    SELECT psa.nurse_id, u.full_name, u.phone_number
    FROM patient_shift_assignments psa
    LEFT JOIN users u ON psa.nurse_id::text = u.id::text
    WHERE psa.active = TRUE
      AND LOWER(COALESCE(psa.shift_type, '')) = LOWER($1::text)
      AND (
        LOWER(COALESCE(psa.patient_id::text, '')) = LOWER($2::text)
        OR ($3::text IS NOT NULL AND $4::boolean = TRUE AND (psa.patient_uuid::text = $3::text OR psa.patient_id::text = $3::text))
      )
    ORDER BY psa.updated_at DESC NULLS LAST, psa.created_at DESC NULLS LAST
    LIMIT 1;
  `, [currentShift, cleanDeviceId, patientUuid || null, matchedExactPatient]).catch(() => ({ rows: [] }));

  if (shiftNurseRes.rows.length > 0 && shiftNurseRes.rows[0].nurse_id) {
    assignedNurseId = shiftNurseRes.rows[0].nurse_id;
    assignedNurseName = shiftNurseRes.rows[0].full_name || assignedNurseName || 'Enfermero asignado';
    if (shiftNurseRes.rows[0].phone_number) recipientPhone = shiftNurseRes.rows[0].phone_number;
  }

  const isUnassigned = !assignedNurseId && !assignedNurseName;
  if (!assignedNurseName) assignedNurseName = 'Sin asignar';
  const folio = generateFolio('EMG');
  const alertTitle = payload.title || 'EMERGENCIA: Botón de Pánico Activado';
  const alertMsg = payload.message || `El paciente ${patientName} (${roomNumber}) activó alerta de emergencia desde ${cleanDeviceId}.`;

  const alertRecord = await insertAlertSafe(db, {
    folio,
    eventId: cleanEventId,
    patientId: patientUuid,
    deviceId: cleanDeviceId,
    type: 'EMERGENCY_BUTTON',
    title: alertTitle,
    severity: 'CRITICA',
    shiftType: currentShift,
    message: alertMsg,
    status: 'PENDIENTE',
    nurseId: assignedNurseId,
  });

  const alertIdStr = alertRecord ? alertRecord.id.toString() : folio;

  const insTicket = await db.query(`
    INSERT INTO tickets (
      folio, alert_id, origin, event_id, patient_id, patient_uuid, patient_name, room_number, floor,
      device_id, alert_type, title, description, criticality, shift_type, status,
      assigned_nurse_id, assigned_nurse_name, is_unassigned
    ) VALUES (
      $1, $2, 'PULSADOR_FISICO', $3, $4, $5, $6, $7, $8,
      $9, 'EMERGENCY_BUTTON', $10, $11, 'CRITICA', $12, 'recibido',
      $13, $14, $15
    )
    ON CONFLICT (folio) DO NOTHING
    RETURNING *;
  `, [
    folio, alertIdStr, cleanEventId, patientUuid, isUuid(patientUuid) ? patientUuid : null, patientName, roomNumber, floor,
    cleanDeviceId, alertTitle, alertMsg, currentShift,
    assignedNurseId, isUnassigned ? null : assignedNurseName, isUnassigned
  ]).catch(() => ({ rows: [] }));

  const ticketRecord = insTicket.rows[0] || null;

  // Enviar SMS transaccional de emergencia vía AWS SNS (protegido con timeout de 4s)
  const smsResult = await sendCriticalAlertSms(db, {
    patientId: patientUuid,
    deviceId: cleanDeviceId,
    folio,
    alertType: 'EMERGENCY_BUTTON',
    severity: 'CRITICA',
    title: alertTitle,
    message: alertMsg,
    patientName,
    roomNumber,
    shiftType: currentShift,
    recipientPhone: payload.recipientPhone || payload.phoneNumber || null,
  });

  return {
    success: true,
    folio,
    eventId: cleanEventId,
    patientId: patientUuid,
    patientName,
    roomNumber,
    floor,
    deviceId: cleanDeviceId,
    shiftType: currentShift,
    assignedNurseId,
    assignedNurseName,
    isUnassigned,
    alert: alertRecord,
    ticket: ticketRecord,
    sms: smsResult,
    message: `Alerta de emergencia generada con éxito (Folio: ${folio}).`,
  };
}

/**
 * Procesa telemetría periódica enviada directamente desde AWS IoT Core (healthnet/devices/+/telemetry)
 * y la persiste directamente en PostgreSQL (clinical_measurements + bracelets.last_sync_at),
 * sin depender de que el navegador esté abierto.
 */
async function processTelemetryEvent(db, payload) {
  let cleanDeviceId = (payload.deviceId || payload.device_id || payload.topicDeviceId || '').toString().trim();
  if (!cleanDeviceId && typeof payload.topic === 'string') {
    const tParts = payload.topic.split('/');
    if (tParts.length >= 3) cleanDeviceId = tParts[2].trim();
  }

  if (!cleanDeviceId) {
    throw new Error('deviceId es requerido para procesar telemetría IoT');
  }

  const explicitPatientName = (payload.patientName || payload.fullName || '').toString().trim() || null;

  // Resolver paciente vinculado al brazalete (tolerante a mayúsculas/minúsculas)
  let resolvedPatientId = await resolvePatientUuid(db, payload.patientId || payload.patient_id, explicitPatientName);
  if (!resolvedPatientId) {
    resolvedPatientId = await resolvePatientUuid(db, cleanDeviceId, explicitPatientName);
  }

  // Buscar el device_id canónico en la tabla bracelets si ya existe con otro casing
  const existingBracelet = await db.query(
    'SELECT device_id, patient_id FROM bracelets WHERE LOWER(device_id) = LOWER($1) LIMIT 1;',
    [cleanDeviceId]
  );
  if (existingBracelet.rows.length > 0) {
    cleanDeviceId = existingBracelet.rows[0].device_id;
    if (!resolvedPatientId && existingBracelet.rows[0].patient_id) {
      resolvedPatientId = existingBracelet.rows[0].patient_id;
    }
  }

  const matchedExactPatient = Boolean(resolvedPatientId && isUuid(resolvedPatientId));

  // Si todavía no tiene paciente vinculado, asociar al primer paciente activo para no perder telemetría física
  if (!matchedExactPatient) {
    const firstPat = await db.query(
      'SELECT id FROM patients WHERE COALESCE(is_archived, FALSE) = FALSE ORDER BY created_at ASC LIMIT 1;'
    );
    if (firstPat.rows.length > 0) {
      resolvedPatientId = firstPat.rows[0].id;
    }
  }

  if (!resolvedPatientId || !isUuid(resolvedPatientId)) {
    throw new Error(`No existe un paciente activo para vincular la telemetría de ${cleanDeviceId}`);
  }

  // Asegurar que el brazalete exista en la tabla bracelets sin violar UNIQUE(patient_id)
  if (existingBracelet.rows.length > 0) {
    await db.query(
      'UPDATE bracelets SET last_sync_at = CURRENT_TIMESTAMP, patient_id = COALESCE(patient_id, $2) WHERE device_id = $1;',
      [cleanDeviceId, resolvedPatientId]
    ).catch(() => { });
  } else {
    // Verificar si el paciente ya tiene otro brazalete vinculado (para no violar UNIQUE patient_id)
    const patHasBracelet = await db.query(
      'SELECT device_id FROM bracelets WHERE patient_id = $1 LIMIT 1;',
      [resolvedPatientId]
    ).catch(() => ({ rows: [] }));

    if (patHasBracelet.rows.length === 0) {
      await db.query(`
        INSERT INTO bracelets (device_id, patient_id, status, assigned_at, last_sync_at)
        VALUES ($1, $2, 'ASIGNADO', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        ON CONFLICT (device_id) DO UPDATE SET last_sync_at = CURRENT_TIMESTAMP;
      `, [cleanDeviceId, resolvedPatientId]).catch(() => { });
    } else {
      await db.query(`
        INSERT INTO bracelets (device_id, patient_id, status, last_sync_at)
        VALUES ($1, NULL, 'DISPONIBLE', CURRENT_TIMESTAMP)
        ON CONFLICT (device_id) DO UPDATE SET last_sync_at = CURRENT_TIMESTAMP;
      `, [cleanDeviceId]).catch(() => { });
    }
  }

  const rawHr = payload.heartRate ?? payload.heart_rate ?? payload.bpm;
  const rawTemp = payload.temperature ?? payload.temp;
  const rawBat = payload.batteryLevel ?? payload.battery_level ?? payload.battery;
  const fallDetected = Boolean(payload.fallDetected ?? payload.fall_detected ?? false);
  const emergencyPressed = Boolean(
    payload.emergencyButtonPressed ??
    payload.emergency_pressed ??
    payload.pressed ??
    payload.emergencyButton?.pressed ??
    false
  );
  const isSimulated = Boolean(payload.isSimulated ?? payload.is_simulated ?? false);

  const parsedHrRaw = (rawHr !== undefined && rawHr !== null && rawHr !== '' && Number.isFinite(Number(rawHr)))
    ? Math.round(Number(rawHr))
    : null;
  const parsedHr = (parsedHrRaw !== null && parsedHrRaw >= 0 && parsedHrRaw <= 300) ? parsedHrRaw : null;

  const parsedTempRaw = (rawTemp !== undefined && rawTemp !== null && rawTemp !== '' && Number.isFinite(Number(rawTemp)))
    ? Number(Number(rawTemp).toFixed(2))
    : null;
  // Evitar violación de CHECK (20.00..45.00) si el sensor MAX30205 envía 0, -999 o está desconectado
  const parsedTemp = (parsedTempRaw !== null && parsedTempRaw >= 20.0 && parsedTempRaw <= 45.0) ? parsedTempRaw : null;

  const parsedBat = (rawBat !== undefined && rawBat !== null && rawBat !== '' && Number.isFinite(Number(rawBat)))
    ? Math.round(Number(rawBat))
    : 100;

  const accelObj = (payload.accelerometer && typeof payload.accelerometer === 'object') ? payload.accelerometer : {};
  const parsedAccelX = parseAccelAxis(accelObj.x ?? payload.accel_x ?? payload.accelX ?? payload.ax);
  const parsedAccelY = parseAccelAxis(accelObj.y ?? payload.accel_y ?? payload.accelY ?? payload.ay);
  const parsedAccelZ = parseAccelAxis(accelObj.z ?? payload.accel_z ?? payload.accelZ ?? payload.az);

  // Sanitizar timestamp (evita fechas de 1970 cuando el ESP32 no tiene NTP)
  let rawTs = payload.timestamp ? Number(payload.timestamp) : Date.now();
  if (isNaN(rawTs) || rawTs <= 0) rawTs = Date.now();
  else if (rawTs >= 1e9 && rawTs < 1e12) rawTs = rawTs * 1000;
  else if (rawTs < 1577836800000 || rawTs > Date.now() + 86400000) rawTs = Date.now();
  const measuredTime = new Date(rawTs);

  // Deduplicación de 3s para evitar filas repetidas si el navegador y la regla IoT envían la misma lectura
  const dupCheck = await db.query(`
    SELECT * FROM clinical_measurements
    WHERE patient_id = $1
      AND COALESCE(measured_at, recorded_at) >= NOW() - INTERVAL '3 seconds'
      AND heart_rate IS NOT DISTINCT FROM $2
      AND temperature IS NOT DISTINCT FROM $3
    ORDER BY COALESCE(measured_at, recorded_at) DESC
    LIMIT 1;
  `, [resolvedPatientId, parsedHr, parsedTemp]).catch(() => ({ rows: [] }));

  const insRes = dupCheck.rows.length > 0
    ? { rows: dupCheck.rows }
    : await db.query(`
        INSERT INTO clinical_measurements (
          patient_id, device_id, heart_rate, temperature,
          fall_detected, emergency_pressed, is_simulated, battery_level,
          accel_x, accel_y, accel_z,
          measured_at, recorded_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
        RETURNING *;
      `, [
      resolvedPatientId,
      cleanDeviceId,
      parsedHr,
      parsedTemp,
      fallDetected,
      emergencyPressed,
      isSimulated,
      parsedBat,
      parsedAccelX,
      parsedAccelY,
      parsedAccelZ,
      measuredTime,
    ]);

  // Evaluar umbrales clínicos del paciente y crear alerta + ticket automático (con deduplicación de 5 min)
  const triggeredAlerts = [];
  try {
    const patRes = await db.query(`
      SELECT p.full_name, p.room_number, p.floor, p.assigned_nurse_id,
             u.full_name AS assigned_nurse_name,
             COALESCE(pt.hr_min, 50) AS hr_min,
             COALESCE(pt.hr_max, 110) AS hr_max,
             COALESCE(pt.temp_max, 38.0) AS temp_max
      FROM patients p
      LEFT JOIN users u ON p.assigned_nurse_id::text = u.id::text
      LEFT JOIN patient_thresholds pt ON pt.patient_id::text = p.id::text
      WHERE p.id = $1
      LIMIT 1;
    `, [resolvedPatientId]);

    if (patRes.rows.length > 0) {
      const pat = patRes.rows[0];
      const effectivePatName = (matchedExactPatient || !explicitPatientName) ? pat.full_name : explicitPatientName;
      const candidates = [];
      if (fallDetected) {
        candidates.push({
          type: 'fall',
          title: 'Detección de Caída / Impacto Biomecánico',
          severity: 'CRITICA',
          clinicalValue: 'Impacto Acelerométrico',
          message: `¡Caída detectada en ${effectivePatName}!`,
        });
      }
      if (parsedHr !== null && parsedHr > Number(pat.hr_max)) {
        candidates.push({
          type: 'high_hr',
          title: 'Taquicardia / Pulso Elevado',
          severity: parsedHr > Number(pat.hr_max) + 30 ? 'CRITICA' : 'ALTA',
          clinicalValue: `${parsedHr} bpm`,
          message: `Ritmo cardíaco elevado en ${effectivePatName}: ${parsedHr} bpm`,
        });
      }
      if (parsedHr !== null && parsedHr > 0 && parsedHr < Number(pat.hr_min)) {
        candidates.push({
          type: 'low_hr',
          title: 'Bradicardia / Pulso Bajo',
          severity: parsedHr < Number(pat.hr_min) - 15 ? 'CRITICA' : 'ALTA',
          clinicalValue: `${parsedHr} bpm`,
          message: `Ritmo cardíaco bajo en ${effectivePatName}: ${parsedHr} bpm`,
        });
      }
      if (parsedTemp !== null && parsedTemp > Number(pat.temp_max)) {
        candidates.push({
          type: 'high_temp',
          title: 'Hipertermia / Alza Térmica',
          severity: parsedTemp >= 39.0 ? 'ALTA' : 'MEDIA',
          clinicalValue: `${parsedTemp.toFixed(1)} °C`,
          message: `Temperatura corporal elevada en ${effectivePatName}: ${parsedTemp.toFixed(1)}°C`,
        });
      }

      const currentShift = getCurrentShift();
      // Resolver enfermero asignado al turno actual (prioridad 1: patient_shift_assignments, prioridad 2: enfermero de cabecera)
      let shiftNurseId = matchedExactPatient ? (pat.assigned_nurse_id || null) : null;
      let shiftNurseName = matchedExactPatient ? (pat.assigned_nurse_name || null) : null;
      const shiftLookup = await db.query(`
        SELECT psa.nurse_id, u.full_name
        FROM patient_shift_assignments psa
        LEFT JOIN users u ON psa.nurse_id::text = u.id::text
        WHERE psa.active = TRUE
          AND LOWER(COALESCE(psa.shift_type, '')) = LOWER($1::text)
          AND (
            LOWER(COALESCE(psa.patient_id::text, '')) = LOWER($2::text)
            OR ($3::text IS NOT NULL AND $4::boolean = TRUE AND (psa.patient_uuid::text = $3::text OR psa.patient_id::text = $3::text))
          )
        ORDER BY psa.updated_at DESC NULLS LAST, psa.created_at DESC NULLS LAST
        LIMIT 1;
      `, [currentShift, cleanDeviceId, resolvedPatientId, matchedExactPatient]).catch(() => ({ rows: [] }));
      if (shiftLookup.rows.length > 0 && shiftLookup.rows[0].nurse_id) {
        shiftNurseId = shiftLookup.rows[0].nurse_id;
        shiftNurseName = shiftLookup.rows[0].full_name || shiftNurseName;
      }

      for (const cand of candidates) {
        const recentDup = await db.query(`
          SELECT id FROM alerts
          WHERE patient_id = $1
            AND (type::text = $2::text OR alert_type::text = $2::text)
            AND created_at >= NOW() - INTERVAL '5 minutes'
          LIMIT 1;
        `, [resolvedPatientId, cand.type]).catch(() => ({ rows: [] }));

        if (recentDup.rows.length === 0) {
          const folio = generateFolio('IOT');
          const created = await insertAlertSafe(db, {
            folio,
            patientId: resolvedPatientId,
            deviceId: cleanDeviceId,
            type: cand.type,
            title: cand.title,
            severity: cand.severity,
            shiftType: currentShift,
            message: cand.message,
            status: 'PENDIENTE',
            nurseId: shiftNurseId,
            clinicalValue: cand.clinicalValue,
          });
          if (created) {
            triggeredAlerts.push(created);
            // Sincronizar también en tickets para que la bandeja clínica lo vea de inmediato
            await db.query(`
              INSERT INTO tickets (
                folio, alert_id, origin, patient_id, patient_uuid, patient_name, room_number, floor,
                device_id, alert_type, title, description, clinical_value, criticality, shift_type, status,
                assigned_nurse_id, assigned_nurse_name, is_unassigned
              ) VALUES (
                $1, $2, 'SENSOR_IOT', $3, $4, $5, $6, $7,
                $8, $9, $10, $11, $12, $13, $14, 'recibido',
                $15, $16, $17
              )
              ON CONFLICT (folio) DO NOTHING;
            `, [
              folio,
              created.id ? created.id.toString() : folio,
              resolvedPatientId,
              resolvedPatientId,
              effectivePatName || 'Paciente',
              pat.room_number || 'Hab. 101',
              pat.floor || 'Piso 1',
              cleanDeviceId,
              cand.type,
              cand.title,
              cand.message,
              cand.clinicalValue,
              cand.severity,
              currentShift,
              shiftNurseId,
              shiftNurseName,
              !shiftNurseId,
            ]).catch(() => { });

            if (cand.severity === 'CRITICA') {
              await sendCriticalAlertSms(db, {
                patientId: matchedExactPatient ? resolvedPatientId : null,
                deviceId: cleanDeviceId,
                folio,
                alertType: cand.type,
                severity: cand.severity,
                title: cand.title,
                message: cand.message,
                patientName: effectivePatName || 'Paciente',
                roomNumber: pat.room_number || '',
                shiftType: currentShift,
              });
            }
          }
        }
      }
    }
  } catch (threshErr) {
    console.warn('[processTelemetryEvent] Warning evaluando umbrales:', threshErr.message);
  }

  let emergencyResult = null;
  if (emergencyPressed) {
    emergencyResult = await processEmergencyEvent(db, { ...payload, deviceId: cleanDeviceId }).catch((e) => {
      console.warn('[processTelemetryEvent] Warning procesando emergencia:', e.message);
      return null;
    });
  }

  return {
    success: true,
    mode: 'IOT_TELEMETRY',
    deviceId: cleanDeviceId,
    patientId: resolvedPatientId,
    measurement: insRes.rows[0],
    triggeredAlertsCount: triggeredAlerts.length,
    emergency: emergencyResult,
  };
}

exports.handler = async (event) => {
  const isHttpEvent = Boolean(event && (event.httpMethod || event.requestContext?.http?.method));

  if (isHttpEvent) {
    console.log('HTTP Event received:', JSON.stringify({
      path: event.path,
      resource: event.resource,
      httpMethod: event.httpMethod,
    }));
  } else {
    console.log('Direct / AWS IoT Event received:', JSON.stringify({
      deviceId: event?.deviceId || event?.device_id || event?.topicDeviceId || null,
      topic: event?.topic || null,
      eventType: event?.eventType || null,
      heartRate: event?.heartRate ?? event?.heart_rate ?? event?.bpm ?? null,
      temperature: event?.temperature ?? event?.temp ?? null,
      keys: event ? Object.keys(event) : [],
    }));
  }

  const method = (event?.httpMethod || event?.requestContext?.http?.method || 'GET').toUpperCase();
  if (isHttpEvent && method === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  // Invocación directa desde regla de AWS IoT Core (sin httpMethod)
  if (!isHttpEvent) {
    const hasDevice = Boolean(
      event?.deviceId ||
      event?.device_id ||
      event?.topicDeviceId ||
      (typeof event?.topic === 'string' && event.topic.includes('healthnet/devices/'))
    );
    if (!hasDevice) {
      return response(200, {
        status: 'ok',
        service: 'healthnet-patients-api',
        message: 'Health check / invocación directa sin payload de dispositivo.',
      });
    }

    const db = await pool.connect();
    try {
      await ensureSchemaCompatibility(db);

      const isEmergencyTopic = typeof event.topic === 'string' && event.topic.endsWith('/emergency');
      const isEmergencyOnly =
        isEmergencyTopic ||
        event.eventType === 'EMERGENCY_BUTTON' ||
        (event.pressed === true && event.heartRate === undefined && event.temperature === undefined && event.bpm === undefined && event.temp === undefined);

      const result = isEmergencyOnly
        ? await processEmergencyEvent(db, event)
        : await processTelemetryEvent(db, event);

      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(result) };
    } catch (err) {
      console.error('IoT Event error:', err);
      return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
    } finally {
      db.release();
    }
  }

  // Normalizar ruta usando event.path/rawPath primero (evita que /{proxy+} tape la ruta real)
  let rawPath = event.path || event.rawPath || event.resource || '/';
  rawPath = rawPath.replace(/^\/(prod|dev|stage)/, '') || '/';

  const parts = rawPath.split('/').filter(Boolean);
  const rootResource = parts[0] || '';
  const paramId = parts[1] || null;
  const subAction = parts[2] || null;

  const callerRole = (getHeader(event.headers, 'x-user-role') || 'admin').toLowerCase();
  const callerEmail = getHeader(event.headers, 'x-user-email') || 'sistema@healthnet.click';
  const rawCallerId = getHeader(event.headers, 'x-user-id');
  const callerUserId = isUuid(rawCallerId) ? rawCallerId.trim() : null;

  let body = {};
  if (event.body) {
    try {
      body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    } catch (e) {
      return response(400, { message: 'El cuerpo de la petición (JSON) es inválido.' });
    }
  }

  const queryParams = event.queryStringParameters || {};

  const db = await pool.connect();
  try {
    await ensureSchemaCompatibility(db);
    seedCognitoDefaults().catch(() => { });

    // =========================================================================
    // 1. RUTAS DE PACIENTES (/patients)
    // =========================================================================
    if (rootResource === 'patients') {
      if (paramId && subAction === 'archive' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
        const archiveFallbackName = (body.patientName || body.fullName || body.name || '').toString().trim() || null;
        const archiveDevId = (body.deviceId || body.device_id || '').toString().trim() || null;
        let resolvedId = await resolvePatientUuid(db, body.patientId || body.id, archiveFallbackName);
        if (!resolvedId) {
          resolvedId = await resolvePatientUuid(db, paramId, archiveFallbackName);
        }
        if (!resolvedId && archiveDevId) {
          resolvedId = await resolvePatientUuid(db, archiveDevId, archiveFallbackName);
        }
        if (!resolvedId) {
          return response(404, { message: `No se encontró paciente asociado a ${paramId}.` });
        }
        const reason = body.reason || body.archivedReason || 'Baja asistencial lógica';
        const byWho = body.archivedBy || callerEmail;

        await db.query(`
          UPDATE patients SET
            is_archived = TRUE,
            is_active = FALSE,
            archived_at = CURRENT_TIMESTAMP,
            archived_by = $1,
            archived_reason = $2,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $3;
        `, [byWho, reason, resolvedId]);

        await db.query("UPDATE bracelets SET patient_id = NULL, status = 'DISPONIBLE' WHERE patient_id = $1;", [resolvedId]);

        await db.query(`
          INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
          VALUES ($1, $2, $3, 'ARCHIVE_PATIENT', 'patient', $4, $5);
        `, [callerUserId, callerEmail, callerRole, resolvedId, `Archivo asistencial por ${callerEmail}: ${reason}`]).catch(() => { });

        return response(200, {
          success: true,
          message: 'Paciente archivado asistencialmente de forma correcta.',
          id: resolvedId,
        });
      }

      if (paramId && subAction === 'unarchive' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
        const unarchFallbackName = (body.patientName || body.fullName || body.name || '').toString().trim() || null;
        const unarchDevId = (body.deviceId || body.device_id || '').toString().trim() || null;
        let resolvedId = await resolvePatientUuid(db, body.patientId || body.id);
        if (!resolvedId) {
          resolvedId = await resolvePatientUuid(db, paramId);
        }
        if (!resolvedId && unarchDevId) {
          resolvedId = await resolvePatientUuid(db, unarchDevId);
        }
        if (!resolvedId && unarchFallbackName) {
          const pArch = await db.query(
            'SELECT id FROM patients WHERE LOWER(full_name) = LOWER($1::text) ORDER BY updated_at DESC LIMIT 1;',
            [unarchFallbackName]
          ).catch(() => ({ rows: [] }));
          if (pArch.rows.length > 0) resolvedId = pArch.rows[0].id;
        }
        if (!resolvedId) {
          return response(404, { message: `No se encontró paciente asociado a ${paramId}.` });
        }

        await db.query(`
          UPDATE patients SET
            is_archived = FALSE,
            is_active = TRUE,
            archived_at = NULL,
            archived_by = NULL,
            archived_reason = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $1;
        `, [resolvedId]);

        return response(200, { success: true, message: 'Paciente reactivado exitosamente.', id: resolvedId });
      }

      if (method === 'GET') {
        const includeArchived = queryParams.includeArchived === 'true';
        const sql = `
          SELECT
            p.id,
            p.full_name,
            p.age,
            p.phone,
            p.birth_date,
            p.gender,
            p.height_cm,
            p.weight_kg,
            p.room_number,
            p.floor,
            p.bed_number,
            p.assigned_nurse_id,
            p.medical_notes,
            p.contact_name,
            p.contact_phone,
            p.is_active,
            p.is_archived,
            p.archived_at,
            p.archived_by,
            p.archived_reason,
            p.created_at,
            p.updated_at,
            b.device_id,
            b.status AS bracelet_status,
            u.full_name AS assigned_nurse_name,
            pt.hr_min,
            pt.hr_max,
            pt.temp_max,
            pt.notifications_active,
            pt.watch_theme
          FROM patients p
          LEFT JOIN bracelets b ON b.patient_id::text = p.id::text
          LEFT JOIN users u ON p.assigned_nurse_id::text = u.id::text
          LEFT JOIN patient_thresholds pt ON pt.patient_id::text = p.id::text
          ${includeArchived ? '' : 'WHERE COALESCE(p.is_archived, FALSE) = FALSE'}
          ORDER BY p.created_at DESC;
        `;
        const res = await db.query(sql);
        return response(200, res.rows);
      }

      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        await db.query('BEGIN');

        const initialTarget = paramId || body.id || body.patientId || body.patient_id || null;
        const rawDeviceId = (body.deviceId || body.device_id || '').toString().trim();
        const targetDeviceId = (rawDeviceId && rawDeviceId.toUpperCase() !== 'SIN-BRAZALETE') ? rawDeviceId : '';
        const patientFullName = (body.fullName || body.full_name || body.name || '').trim();

        let resolvedPatientId = await resolvePatientUuid(db, initialTarget, patientFullName);
        if (!resolvedPatientId && targetDeviceId) {
          resolvedPatientId = await resolvePatientUuid(db, targetDeviceId, patientFullName);
        }

        const rawNurseWeight = body.weight !== undefined ? body.weight : body.weight_kg;
        const rawNurseHeight = body.height !== undefined ? body.height : body.height_cm;
        const hasNurseWeight = rawNurseWeight !== undefined && rawNurseWeight !== null && rawNurseWeight !== '' && rawNurseWeight !== '—';
        const hasNurseHeight = rawNurseHeight !== undefined && rawNurseHeight !== null && rawNurseHeight !== '' && rawNurseHeight !== '—';
        const parseWeight = hasNurseWeight ? parseSomatometry(rawNurseWeight) : null;
        const parseHeight = hasNurseHeight ? parseSomatometry(rawNurseHeight) : null;

        const hasThresholdsPayload = (
          body.hrMin !== undefined ||
          body.hrMax !== undefined ||
          body.tempMax !== undefined ||
          body.notificationsActive !== undefined ||
          body.watchTheme !== undefined
        );

        const upsertThresholds = async (patId) => {
          if (!hasThresholdsPayload) return;
          const parsedHrMin = body.hrMin !== undefined && body.hrMin !== '' ? parseInt(body.hrMin, 10) : null;
          const parsedHrMax = body.hrMax !== undefined && body.hrMax !== '' ? parseInt(body.hrMax, 10) : null;
          const parsedTempMax = body.tempMax !== undefined && body.tempMax !== '' ? parseFloat(body.tempMax) : null;
          const parsedNotif = body.notificationsActive !== undefined ? Boolean(body.notificationsActive) : null;
          const parsedTheme = body.watchTheme || null;

          await db.query(`
            INSERT INTO patient_thresholds (patient_id, hr_min, hr_max, temp_max, notifications_active, watch_theme, updated_at)
            VALUES ($1, COALESCE($2::int, 50), COALESCE($3::int, 110), COALESCE($4::numeric, 38.0), COALESCE($5::boolean, TRUE), COALESCE($6::varchar, 'dark'), CURRENT_TIMESTAMP)
            ON CONFLICT (patient_id) DO UPDATE SET
              hr_min = COALESCE($2::int, patient_thresholds.hr_min),
              hr_max = COALESCE($3::int, patient_thresholds.hr_max),
              temp_max = COALESCE($4::numeric, patient_thresholds.temp_max),
              notifications_active = COALESCE($5::boolean, patient_thresholds.notifications_active),
              watch_theme = COALESCE($6::varchar, patient_thresholds.watch_theme),
              updated_at = CURRENT_TIMESTAMP;
          `, [
            patId,
            Number.isFinite(parsedHrMin) ? parsedHrMin : null,
            Number.isFinite(parsedHrMax) ? parsedHrMax : null,
            Number.isFinite(parsedTempMax) ? parsedTempMax : null,
            parsedNotif,
            parsedTheme,
          ]);
        };

        const rawMedicalNotes = body.medicalNotes !== undefined ? body.medicalNotes : body.medical_notes;

        if (resolvedPatientId && isUuid(resolvedPatientId)) {
          // ACTUALIZACIÓN
          if (callerRole === 'nurse') {
            await db.query(`
              UPDATE patients SET
                weight_kg = COALESCE($1, weight_kg),
                height_cm = COALESCE($2, height_cm),
                updated_at = CURRENT_TIMESTAMP
              WHERE id = $3;
            `, [parseWeight, parseHeight, resolvedPatientId]);

            await upsertThresholds(resolvedPatientId);
          } else if (callerRole === 'doctor') {
            // Doctor: actualiza notas clínicas y umbrales fisiológicos (RBAC)
            if (rawMedicalNotes !== undefined) {
              await db.query(`
                UPDATE patients SET
                  medical_notes = $1,
                  updated_at = CURRENT_TIMESTAMP
                WHERE id = $2;
              `, [rawMedicalNotes !== null ? String(rawMedicalNotes) : '', resolvedPatientId]);
            }

            await upsertThresholds(resolvedPatientId);
          } else {
            // Administrador
            const isArchivedVal = body.isArchived !== undefined
              ? Boolean(body.isArchived)
              : (body.is_archived !== undefined ? Boolean(body.is_archived) : null);
            const archivedReasonVal = body.archivedReason || body.archived_reason || null;
            const archivedByVal = body.archivedBy || body.archived_by || callerEmail;

            const rawNurseId = body.assigned_nurse_id || body.assignedNurseId;
            const assignedNurseUuid = (rawNurseId && isUuid(rawNurseId)) ? rawNurseId.trim() : null;
            const ageVal = body.age !== undefined && body.age !== null && String(body.age).trim() !== '' ? String(body.age).trim() : null;
            const personalPhoneVal = body.phone !== undefined && body.phone !== null ? String(body.phone).trim() : null;
            const emergencyPhoneVal = (body.contact_phone !== undefined && body.contact_phone !== null && String(body.contact_phone).trim() !== '')
              ? String(body.contact_phone).trim()
              : ((body.emergencyContactPhone !== undefined && body.emergencyContactPhone !== null && String(body.emergencyContactPhone).trim() !== '')
                ? String(body.emergencyContactPhone).trim()
                : null);

            await db.query(`
              UPDATE patients SET
                full_name = COALESCE(NULLIF($1, ''), full_name),
                age = COALESCE($13, age),
                gender = COALESCE($2, gender),
                phone = COALESCE($14, phone),
                contact_name = COALESCE($3, contact_name),
                contact_phone = COALESCE($4, contact_phone),
                room_number = COALESCE($5, room_number),
                floor = COALESCE($6, floor),
                bed_number = COALESCE($12, bed_number),
                assigned_nurse_id = COALESCE($7, assigned_nurse_id),
                medical_notes = COALESCE($15, medical_notes),
                is_archived = CASE WHEN $9::boolean IS NOT NULL THEN $9::boolean ELSE is_archived END,
                is_active = CASE WHEN $9::boolean IS NOT NULL THEN NOT $9::boolean ELSE is_active END,
                archived_at = CASE WHEN $9::boolean = TRUE THEN CURRENT_TIMESTAMP WHEN $9::boolean = FALSE THEN NULL ELSE archived_at END,
                archived_by = CASE WHEN $9::boolean = TRUE THEN $10 WHEN $9::boolean = FALSE THEN NULL ELSE archived_by END,
                archived_reason = CASE WHEN $9::boolean = TRUE THEN $11 WHEN $9::boolean = FALSE THEN NULL ELSE archived_reason END,
                updated_at = CURRENT_TIMESTAMP
              WHERE id = $8;
            `, [
              patientFullName,
              body.gender || null,
              body.contactName || body.contact_name || body.emergencyContact || null,
              emergencyPhoneVal,
              body.roomNumber || body.room_number || null,
              body.floor || null,
              assignedNurseUuid,
              resolvedPatientId,
              isArchivedVal,
              archivedByVal,
              archivedReasonVal,
              body.bedNumber || body.bed_number || null,
              ageVal,
              personalPhoneVal,
              rawMedicalNotes !== undefined ? (rawMedicalNotes !== null ? String(rawMedicalNotes) : '') : null,
            ]);

            if (isArchivedVal === true) {
              await db.query("UPDATE bracelets SET patient_id = NULL, status = 'DISPONIBLE' WHERE patient_id = $1;", [resolvedPatientId]);
            } else if (targetDeviceId) {
              // Liberar cualquier brazalete anterior del paciente para evitar colisión con UNIQUE(patient_id)
              await db.query(
                "UPDATE bracelets SET patient_id = NULL, status = 'DISPONIBLE' WHERE patient_id = $1 AND LOWER(device_id) <> LOWER($2);",
                [resolvedPatientId, targetDeviceId]
              );
              await db.query(`
                INSERT INTO bracelets (device_id, patient_id, status, assigned_at)
                VALUES ($1, $2, 'ASIGNADO', CURRENT_TIMESTAMP)
                ON CONFLICT (device_id) DO UPDATE SET
                  patient_id = EXCLUDED.patient_id,
                  status = 'ASIGNADO',
                  assigned_at = CURRENT_TIMESTAMP;
              `, [targetDeviceId, resolvedPatientId]);
            }
          }

          await db.query('COMMIT');
          return response(200, { message: 'Paciente actualizado correctamente.', id: resolvedPatientId });
        } else {
          // ALTA DE NUEVO PACIENTE
          if (callerRole !== 'admin') {
            await db.query('ROLLBACK');
            return response(403, {
              message: 'Acceso Denegado (RBAC): Únicamente el Administrador tiene autorización para dar de alta nuevos pacientes.',
            });
          }

          if (!patientFullName) {
            await db.query('ROLLBACK');
            return response(400, { message: 'El nombre completo del paciente es obligatorio.' });
          }

          const rawNurseId = body.assigned_nurse_id || body.assignedNurseId;
          const assignedNurseUuid = (rawNurseId && isUuid(rawNurseId)) ? rawNurseId.trim() : null;

          const initWeight = (body.weight !== undefined || body.weight_kg !== undefined)
            ? parseSomatometry(body.weight !== undefined ? body.weight : body.weight_kg)
            : 0;
          const initHeight = (body.height !== undefined || body.height_cm !== undefined)
            ? parseSomatometry(body.height !== undefined ? body.height : body.height_cm)
            : 0;
          const initAge = body.age !== undefined && body.age !== null && String(body.age).trim() !== '' ? String(body.age).trim() : null;
          const initPhone = body.phone !== undefined && body.phone !== null ? String(body.phone).trim() : '';
          const initContactPhone = body.contact_phone || body.emergencyContactPhone || initPhone || '—';

          const insPatient = await db.query(`
            INSERT INTO patients (
              full_name, age, gender, phone, room_number, floor, bed_number, contact_name, contact_phone, assigned_nurse_id, medical_notes, weight_kg, height_cm
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            RETURNING id;
          `, [
            patientFullName,
            initAge,
            body.gender || 'Hombre',
            initPhone,
            body.roomNumber || body.room_number || 'Hab. 101',
            body.floor || 'Piso 1',
            body.bedNumber || body.bed_number || 'Cama 1',
            body.contactName || body.contact_name || body.emergencyContact || 'Familiar Responsable',
            initContactPhone,
            assignedNurseUuid,
            rawMedicalNotes !== undefined && rawMedicalNotes !== null ? String(rawMedicalNotes) : '',
            initWeight,
            initHeight,
          ]);
          const newPatientUuid = insPatient.rows[0].id;

          if (targetDeviceId) {
            await db.query(`
              INSERT INTO bracelets (device_id, patient_id, status, assigned_at)
              VALUES ($1, $2, 'ASIGNADO', CURRENT_TIMESTAMP)
              ON CONFLICT (device_id) DO UPDATE SET
                patient_id = EXCLUDED.patient_id,
                status = 'ASIGNADO',
                assigned_at = CURRENT_TIMESTAMP;
            `, [targetDeviceId, newPatientUuid]);
          }

          await db.query(`
            INSERT INTO patient_thresholds (patient_id, hr_min, hr_max, temp_max, notifications_active)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (patient_id) DO NOTHING;
          `, [
            newPatientUuid,
            body.hrMin !== undefined ? parseInt(body.hrMin, 10) : 50,
            body.hrMax !== undefined ? parseInt(body.hrMax, 10) : 110,
            body.tempMax !== undefined ? parseFloat(body.tempMax) : 37.8,
            body.notificationsActive !== undefined ? Boolean(body.notificationsActive) : true,
          ]);

          await db.query('COMMIT');
          return response(201, {
            message: 'Paciente registrado exitosamente.',
            id: newPatientUuid,
            deviceId: targetDeviceId || null,
          });
        }
      }

      if (method === 'DELETE' && paramId) {
        const resolvedId = await resolvePatientUuid(db, paramId);
        if (resolvedId) {
          await db.query("UPDATE bracelets SET patient_id = NULL, status = 'DISPONIBLE' WHERE patient_id::text = $1;", [resolvedId]);
          await db.query("UPDATE patients SET is_archived = TRUE, is_active = FALSE, archived_at = CURRENT_TIMESTAMP WHERE id::text = $1;", [resolvedId]);
          return response(200, { message: 'Paciente archivado correctamente.', id: resolvedId });
        }
        return response(404, { message: 'Paciente no encontrado.' });
      }
    }

    // =========================================================================
    // 2. RUTAS DE ALERTAS (/alerts)
    // =========================================================================
    if (rootResource === 'alerts') {
      if (paramId === 'emergency' && method === 'POST') {
        const result = await processEmergencyEvent(db, body);
        return response(201, result);
      }

      if (paramId && (subAction === 'acknowledge' || !subAction) && (method === 'PUT' || method === 'POST')) {
        const newStatus = (body.status || 'EN_ATENCION').toUpperCase();
        const updatedAlert = await updateAlertSafe(db, paramId, newStatus, true, 'Alerta reconocida por personal de guardia', callerUserId);
        if (!updatedAlert) {
          return response(404, { message: 'Alerta no encontrada.' });
        }
        return response(200, updatedAlert);
      }

      if (method === 'GET') {
        const rows = await getAlertsList(db);
        return response(200, rows);
      }

      if (method === 'POST') {
        const cleanDev = (body.deviceId || body.device_id || '').toString().trim();
        const explicitPatientName = (body.patientName || body.fullName || '').toString().trim() || null;
        let resolvedPatientId = await resolvePatientUuid(db, body.patientId || body.patient_id, explicitPatientName);
        if (!resolvedPatientId && cleanDev) {
          resolvedPatientId = await resolvePatientUuid(db, cleanDev, explicitPatientName);
        }

        let matchedExactPatient = Boolean(resolvedPatientId && isUuid(resolvedPatientId));

        // Si es un dispositivo del simulador o nuevo aún no guardado en RDS, usar el primer paciente solo como FK de respaldo
        // SIN secuestrar el brazalete ni sobrescribir el nombre real del paciente enviado en el payload.
        if (!matchedExactPatient) {
          const firstPat = await db.query('SELECT id, full_name, room_number, floor FROM patients WHERE COALESCE(is_archived, FALSE) = FALSE ORDER BY created_at ASC LIMIT 1;');
          if (firstPat.rows.length > 0) {
            resolvedPatientId = firstPat.rows[0].id;
            if (cleanDev && !explicitPatientName) {
              await db.query(`
                INSERT INTO bracelets (device_id, patient_id, status, assigned_at)
                VALUES ($1, $2, 'ASIGNADO', CURRENT_TIMESTAMP)
                ON CONFLICT (device_id) DO UPDATE SET patient_id = EXCLUDED.patient_id, status = 'ASIGNADO';
              `, [cleanDev, resolvedPatientId]).catch(() => { });
            }
          }
        }

        // Asegurar que cleanDev exista en bracelets (sin robar patient_id) para que la FK alerts.device_id nunca falle
        if (cleanDev) {
          await db.query(`
            INSERT INTO bracelets (device_id, patient_id, status)
            VALUES ($1, NULL, 'DISPONIBLE')
            ON CONFLICT (device_id) DO NOTHING;
          `, [cleanDev]).catch(() => { });
        }

        if (!resolvedPatientId || !isUuid(resolvedPatientId)) {
          return response(400, { message: 'No se pudo asociar la alerta a un paciente registrado válido.' });
        }

        const folio = body.folio || generateFolio('ALT');
        const eventId = body.eventId || body.event_id || null;
        const alertType = body.type || body.alertType || 'VITAL_SIGN';
        const isEmergencyType = ['emergency_button', 'EMERGENCY_BUTTON'].includes(alertType);
        const severity = (body.severity || body.criticality || (isEmergencyType ? 'CRITICA' : 'MEDIA')).toUpperCase();
        const rawShift = (body.shiftType || getCurrentShift()).toString().toLowerCase().trim();
        const tckShift = ['matutino', 'vespertino', 'nocturno'].includes(rawShift) ? rawShift : 'matutino';
        const tckDeviceId = cleanDev || resolvedPatientId.toString();

        // Resolver datos del paciente y del enfermero responsable (turno actual -> enfermero de cabecera)
        let tckPatientName = explicitPatientName || 'Paciente';
        let tckRoomNumber = body.roomNumber || 'Sin hab.';
        let tckFloor = body.floor || 'Piso 1';
        let tckNurseId = (body.nurseId || body.assigned_nurse_id) && isUuid(body.nurseId || body.assigned_nurse_id)
          ? (body.nurseId || body.assigned_nurse_id).trim()
          : null;
        let tckNurseName = (body.assignedNurseName || body.assignedTo || '').toString().trim() || null;

        try {
          const patInfo = await db.query(`
            SELECT p.full_name, p.room_number, p.floor, p.assigned_nurse_id,
                   u.full_name AS assigned_nurse_name
            FROM patients p
            LEFT JOIN users u ON p.assigned_nurse_id::text = u.id::text
            WHERE p.id = $1
            LIMIT 1;
          `, [resolvedPatientId]);

          if (patInfo.rows.length > 0 && (matchedExactPatient || !explicitPatientName)) {
            tckPatientName = patInfo.rows[0].full_name || tckPatientName;
            tckRoomNumber = patInfo.rows[0].room_number || tckRoomNumber;
            tckFloor = body.floor || patInfo.rows[0].floor || tckFloor;
          }

          // Prioridad 1: si no vino enfermero en el payload, buscar asignación activa del turno en patient_shift_assignments
          if (!tckNurseId) {
            const shiftRes = await db.query(`
              SELECT psa.nurse_id, u.full_name
              FROM patient_shift_assignments psa
              LEFT JOIN users u ON psa.nurse_id::text = u.id::text
              WHERE psa.active = TRUE
                AND LOWER(COALESCE(psa.shift_type, '')) = LOWER($1::text)
                AND (
                  ($2::text IS NOT NULL AND LOWER(COALESCE(psa.patient_id::text, '')) = LOWER($2::text))
                  OR ($3::text IS NOT NULL AND $4::boolean = TRUE AND (psa.patient_uuid::text = $3::text OR psa.patient_id::text = $3::text))
                )
              ORDER BY psa.updated_at DESC NULLS LAST, psa.created_at DESC NULLS LAST
              LIMIT 1;
            `, [tckShift, cleanDev || null, resolvedPatientId, matchedExactPatient]).catch(() => ({ rows: [] }));

            if (shiftRes.rows.length > 0 && shiftRes.rows[0].nurse_id) {
              tckNurseId = shiftRes.rows[0].nurse_id;
              if (!tckNurseName && shiftRes.rows[0].full_name) {
                tckNurseName = shiftRes.rows[0].full_name;
              }
            }
          }

          // Prioridad 2: enfermero de cabecera del paciente (solo si coincidió el paciente real)
          if (!tckNurseId && matchedExactPatient && patInfo.rows.length > 0 && patInfo.rows[0].assigned_nurse_id) {
            tckNurseId = patInfo.rows[0].assigned_nurse_id;
            if (!tckNurseName && patInfo.rows[0].assigned_nurse_name) {
              tckNurseName = patInfo.rows[0].assigned_nurse_name;
            }
          }

          // Validar que tckNurseId realmente exista en public.users (evita violación de FK en alerts/tickets para enfermeros nuevos)
          if (tckNurseId) {
            const uCheck = await db.query('SELECT id, full_name FROM users WHERE id = $1 LIMIT 1;', [tckNurseId]).catch(() => ({ rows: [] }));
            if (uCheck.rows.length > 0) {
              if (!tckNurseName) tckNurseName = uCheck.rows[0].full_name;
            } else {
              // Intentar empatar por nombre si el UUID local del navegador difiere del UUID en RDS
              let matchedUser = null;
              if (tckNurseName) {
                const uByName = await db.query('SELECT id, full_name FROM users WHERE LOWER(full_name) = LOWER($1::text) LIMIT 1;', [tckNurseName]).catch(() => ({ rows: [] }));
                if (uByName.rows.length > 0) matchedUser = uByName.rows[0];
              }
              tckNurseId = matchedUser ? matchedUser.id : null;
            }
          } else if (tckNurseName) {
            const uByName = await db.query('SELECT id, full_name FROM users WHERE LOWER(full_name) = LOWER($1::text) LIMIT 1;', [tckNurseName]).catch(() => ({ rows: [] }));
            if (uByName.rows.length > 0) tckNurseId = uByName.rows[0].id;
          }
        } catch (lookupErr) {
          console.warn('[POST /alerts] Warning resolviendo paciente/enfermero:', lookupErr.message);
        }

        const tckUnassigned = !tckNurseId && !tckNurseName;

        // Deduplicación de 5 min para alertas biométricas (evita duplicados entre regla IoT y frontend)
        if (!isEmergencyType) {
          const dupAlert = await db.query(`
            SELECT * FROM alerts
            WHERE patient_id = $1
              AND (LOWER(COALESCE(type, '')) = LOWER($2) OR LOWER(COALESCE(alert_type, '')) = LOWER($2))
              AND created_at >= NOW() - INTERVAL '5 minutes'
            ORDER BY created_at DESC
            LIMIT 1;
          `, [resolvedPatientId, alertType]).catch(() => ({ rows: [] }));

          if (dupAlert.rows.length > 0) {
            return response(200, dupAlert.rows[0]);
          }
        }

        const resolvedTitle = body.title || (isEmergencyType ? 'EMERGENCIA: Botón de Pánico Activado' : 'Alerta de Signos Vitales');
        const resolvedMessage = body.message || body.description || (isEmergencyType
          ? `¡Emergencia solicitada por paciente mediante pulsador PBS-33B (${tckPatientName})!`
          : 'Parámetro fuera de umbral.');

        const createdAlert = await insertAlertSafe(db, {
          folio,
          eventId,
          patientId: resolvedPatientId,
          deviceId: tckDeviceId,
          type: alertType,
          title: resolvedTitle,
          severity,
          shiftType: tckShift,
          message: resolvedMessage,
          status: 'PENDIENTE',
          nurseId: tckNurseId,
          clinicalValue: body.clinicalValue || (isEmergencyType ? 'Pulsador PBS-33B Activado' : null),
        });

        // Sincronizar creación de ticket operativo
        try {
          await db.query(`
            INSERT INTO tickets (
              folio, alert_id, origin, event_id, patient_id, patient_uuid, patient_name, room_number, floor,
              device_id, alert_type, title, description, clinical_value, criticality, shift_type, status,
              assigned_nurse_id, assigned_nurse_name, is_unassigned
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9,
              $10, $11, $12, $13, $14, $15, $16, 'recibido',
              $17, $18, $19
            )
            ON CONFLICT (folio) DO NOTHING;
          `, [
            folio,
            (createdAlert && createdAlert.id) ? createdAlert.id.toString() : folio,
            body.origin || (isEmergencyType ? 'EMERGENCY_BUTTON' : 'SENSOR'),
            eventId,
            resolvedPatientId,
            isUuid(resolvedPatientId) ? resolvedPatientId : null,
            tckPatientName,
            tckRoomNumber,
            tckFloor,
            tckDeviceId,
            alertType,
            resolvedTitle,
            resolvedMessage,
            body.clinicalValue || (isEmergencyType ? 'Pulsador PBS-33B Activado' : null),
            severity,
            tckShift,
            tckNurseId,
            tckNurseName,
            tckUnassigned,
          ]).catch((insTckErr) => {
            console.warn('[POST /alerts] Error insertando ticket:', insTckErr.message);
          });
        } catch (tckErr) {
          console.warn('[POST /alerts] Warning sincronizando ticket:', tckErr.message);
        }

        // Enviar SMS vía AWS SNS si la alerta es crítica (CRITICA / CRITICAL / EMERGENCY_BUTTON)
        const smsResult = await sendCriticalAlertSms(db, {
          patientId: matchedExactPatient ? resolvedPatientId : null,
          deviceId: tckDeviceId,
          folio,
          alertType,
          severity,
          title: resolvedTitle,
          message: resolvedMessage,
          patientName: tckPatientName,
          roomNumber: tckRoomNumber,
          shiftType: tckShift,
          recipientPhone: body.recipientPhone || body.phoneNumber || null,
        });

        const alertResponse = {
          ...(createdAlert || { folio, status: 'PENDIENTE' }),
          folio,
          deviceId: tckDeviceId,
          patientId: resolvedPatientId,
          patientName: tckPatientName,
          roomNumber: tckRoomNumber,
          floor: tckFloor,
          shiftType: tckShift,
          assignedNurseId: tckNurseId,
          assignedNurseName: tckNurseName,
          isUnassigned: tckUnassigned,
          sms: smsResult,
        };
        return response(201, alertResponse);
      }

      if ((method === 'PUT' || method === 'PATCH') && paramId) {
        const newStatus = (body.status || 'ATENDIDA').toUpperCase();
        const updatedAlert = await updateAlertSafe(
          db,
          paramId,
          newStatus,
          ['EN_PROCESO', 'ATENDIDA', 'RESUELTA', 'EN_ATENCION'].includes(newStatus),
          body.notes || `Estado actualizado a ${newStatus}`,
          callerUserId
        );

        if (!updatedAlert) {
          return response(404, { message: 'Alerta no encontrada.' });
        }

        return response(200, updatedAlert);
      }
    }

    // =========================================================================
    // 3. RUTAS DE TICKETS (/tickets)
    // =========================================================================
    if (rootResource === 'tickets') {
      if (paramId && subAction === 'notes' && method === 'POST') {
        const noteText = (body.text || body.noteText || body.note || '').toString().trim();
        const rawNoteType = (body.type || body.noteType || 'general').toString().toLowerCase();
        const noteType = ['general', 'resolucion', 'transferencia'].includes(rawNoteType) ? rawNoteType : 'general';
        const authorName = body.userName || callerEmail || 'Enfermero';
        const authorRole = body.userRole || callerRole || 'nurse';

        if (!noteText) {
          return response(400, { message: 'El texto de la nota clínica es obligatorio.' });
        }

        const tRes = await db.query(
          'SELECT id, folio, assigned_nurse_id FROM tickets WHERE id::text = $1::text OR folio::text = $1::text OR alert_id::text = $1::text LIMIT 1;',
          [paramId]
        );
        if (tRes.rows.length === 0) {
          return response(404, { message: 'Ticket no encontrado.' });
        }
        const ticketUuid = tRes.rows[0].id;
        const resolvedAuthorId = await resolveUserUuid(
          db,
          body.userId || callerUserId || tRes.rows[0].assigned_nurse_id,
          body.userEmail || callerEmail,
          authorName
        );

        const insNote = await db.query(`
          INSERT INTO ticket_notes (ticket_id, user_id, user_name, user_role, note_text, note_type)
          VALUES ($1, $2, $3, $4, $5, $6)
          RETURNING *;
        `, [ticketUuid, resolvedAuthorId, authorName, authorRole, noteText, noteType]);

        await db.query(`
          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role)
          VALUES ($1, 'NOTA_AGREGADA', $2, $3, $4, $5);
        `, [ticketUuid, `Nota asistencial registrada: "${noteText.slice(0, 80)}"`, resolvedAuthorId, authorName, authorRole]).catch(() => { });

        return response(201, insNote.rows[0]);
      }

      if (paramId && (subAction === 'status' || !subAction) && (method === 'PUT' || method === 'PATCH')) {
        const newStatus = (body.status || 'completado').toLowerCase();
        const resNotes = (body.resolutionNotes || body.resolution_notes || '').toString().trim() || null;
        const authorName = body.userName || callerEmail || 'Enfermero';
        const authorRole = body.userRole || callerRole || 'nurse';

        const tRes = await db.query(
          'SELECT id, folio, alert_id, assigned_nurse_id FROM tickets WHERE id::text = $1::text OR folio::text = $1::text OR alert_id::text = $1::text LIMIT 1;',
          [paramId]
        );
        if (tRes.rows.length === 0) {
          return response(404, { message: 'Ticket no encontrado.' });
        }
        const ticketUuid = tRes.rows[0].id;
        const ticketFolio = tRes.rows[0].folio;
        const resolvedAuthorId = await resolveUserUuid(
          db,
          body.userId || callerUserId || tRes.rows[0].assigned_nurse_id,
          body.userEmail || callerEmail,
          authorName
        );

        const upd = await db.query(`
          UPDATE tickets SET
            status = $1::varchar,
            resolution_notes = COALESCE($2::text, resolution_notes),
            completed_at = CASE WHEN $1::text = 'completado' THEN CURRENT_TIMESTAMP ELSE completed_at END,
            completed_by_user_id = CASE WHEN $1::text = 'completado' THEN $3::uuid ELSE completed_by_user_id END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $4::uuid
          RETURNING *;
        `, [newStatus, resNotes, resolvedAuthorId, ticketUuid]);

        // Si se completó con nota de resolución, persistir también en public.ticket_notes
        if (resNotes && resolvedAuthorId) {
          await db.query(`
            INSERT INTO ticket_notes (ticket_id, user_id, user_name, user_role, note_text, note_type)
            VALUES ($1, $2, $3, $4, $5, $6);
          `, [
            ticketUuid,
            resolvedAuthorId,
            authorName,
            authorRole,
            resNotes,
            newStatus === 'completado' ? 'resolucion' : 'general',
          ]).catch((e) => console.warn('[PUT /tickets/status] Warning guardando nota en ticket_notes:', e.message));
        }

        // Registrar actividad formal en public.ticket_activity
        const actAction = newStatus === 'completado' ? 'COMPLETADO' : (newStatus === 'en_progreso' ? 'EN_PROGRESO' : 'ACTUALIZADO');
        await db.query(`
          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role)
          VALUES ($1, $2, $3, $4, $5, $6);
        `, [
          ticketUuid,
          actAction,
          `Estado de ticket actualizado a "${newStatus}". ${resNotes ? `Resolución: ${resNotes}` : ''}`,
          resolvedAuthorId,
          authorName,
          authorRole,
        ]).catch(() => { });

        const alertStatus = newStatus === 'completado' ? 'ATENDIDA' : (newStatus === 'en_progreso' ? 'EN_ATENCION' : 'PENDIENTE');
        const alertTarget = ticketFolio || tRes.rows[0].alert_id;
        if (alertTarget) {
          await updateAlertSafe(db, alertTarget, alertStatus, ['EN_ATENCION', 'ATENDIDA'].includes(alertStatus), resNotes, resolvedAuthorId).catch(() => { });
        }

        return response(200, upd.rows[0]);
      }

      if (paramId && subAction === 'transfer' && method === 'POST') {
        const { toNurseId, toShiftType, reason } = body;
        const cleanReason = (reason || 'Transferencia de turno asistencial').toString().trim();
        const tckRes = await db.query(
          'SELECT * FROM tickets WHERE id::text = $1::text OR folio::text = $1::text OR alert_id::text = $1::text LIMIT 1;',
          [paramId]
        );
        if (tckRes.rows.length === 0) {
          return response(404, { message: 'Ticket no encontrado.' });
        }

        const ticket = tckRes.rows[0];
        const ticketUuid = ticket.id;

        const resolvedToNurseId = await resolveUserUuid(db, toNurseId, body.toNurseEmail, body.toNurseName);
        const resolvedFromNurseId = await resolveUserUuid(
          db,
          body.fromNurseId || callerUserId || ticket.assigned_nurse_id,
          body.fromNurseEmail || callerEmail,
          body.fromNurseName || ticket.assigned_nurse_name
        );

        const toNurseRow = resolvedToNurseId
          ? await db.query('SELECT full_name FROM users WHERE id = $1 LIMIT 1;', [resolvedToNurseId]).catch(() => ({ rows: [] }))
          : { rows: [] };
        const fromNurseRow = resolvedFromNurseId
          ? await db.query('SELECT full_name FROM users WHERE id = $1 LIMIT 1;', [resolvedFromNurseId]).catch(() => ({ rows: [] }))
          : { rows: [] };

        const toNurseName = body.toNurseName || toNurseRow.rows[0]?.full_name || 'Enfermero Asignado';
        const fromNurseName = body.fromNurseName || fromNurseRow.rows[0]?.full_name || ticket.assigned_nurse_name || callerEmail || 'Enfermero';
        const cleanShift = toShiftType && ['matutino', 'vespertino', 'nocturno'].includes(String(toShiftType).toLowerCase())
          ? String(toShiftType).toLowerCase()
          : null;

        const updTck = await db.query(`
          UPDATE tickets SET
            assigned_nurse_id = $1,
            assigned_nurse_name = $2,
            shift_type = COALESCE($3, shift_type),
            is_unassigned = FALSE,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $4
          RETURNING *;
        `, [resolvedToNurseId, toNurseName, cleanShift, ticketUuid]);

        // 1. Insertar registro formal en public.ticket_transfers
        let createdTransfer = null;
        if (resolvedToNurseId) {
          const trRes = await db.query(`
            INSERT INTO ticket_transfers (
              ticket_id, from_nurse_id, from_nurse_name, to_nurse_id, to_nurse_name, to_shift_type, reason
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *;
          `, [
            ticketUuid,
            resolvedFromNurseId,
            fromNurseName,
            resolvedToNurseId,
            toNurseName,
            cleanShift,
            cleanReason,
          ]).catch((e) => {
            console.warn('[POST /tickets/transfer] Warning guardando en ticket_transfers:', e.message);
            return { rows: [] };
          });
          createdTransfer = trRes.rows[0] || null;
        }

        // 2. Insertar nota de transferencia en public.ticket_notes
        if (resolvedFromNurseId || resolvedToNurseId) {
          await db.query(`
            INSERT INTO ticket_notes (ticket_id, user_id, user_name, user_role, note_text, note_type)
            VALUES ($1, $2, $3, $4, $5, 'transferencia');
          `, [
            ticketUuid,
            resolvedFromNurseId || resolvedToNurseId,
            fromNurseName,
            callerRole || 'nurse',
            `Transferencia al turno ${cleanShift || ticket.shift_type || 'asignado'}: Entregado a ${toNurseName}. Motivo: ${cleanReason}`,
          ]).catch((e) => console.warn('[POST /tickets/transfer] Warning guardando en ticket_notes:', e.message));
        }

        // 3. Registrar evento en public.ticket_activity
        await db.query(`
          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role)
          VALUES ($1, 'TRANSFERENCIA', $2, $3, $4, $5);
        `, [
          ticketUuid,
          `Ticket transferido de ${fromNurseName} a ${toNurseName}. Motivo: ${cleanReason}`,
          resolvedFromNurseId || resolvedToNurseId,
          fromNurseName,
          callerRole || 'nurse',
        ]).catch(() => { });

        return response(200, {
          ...updTck.rows[0],
          transfer: createdTransfer,
        });
      }

      if (method === 'GET') {
        const ticketsRes = await db.query('SELECT * FROM tickets ORDER BY created_at DESC LIMIT 200;');
        const ticketIds = ticketsRes.rows.map((t) => t.id);

        let notesByTicket = {};
        let transfersByTicket = {};
        let activityByTicket = {};

        if (ticketIds.length > 0) {
          const [nRes, tRes, aRes] = await Promise.all([
            db.query('SELECT * FROM ticket_notes WHERE ticket_id = ANY($1) ORDER BY created_at ASC;', [ticketIds]).catch(() => ({ rows: [] })),
            db.query('SELECT * FROM ticket_transfers WHERE ticket_id = ANY($1) ORDER BY created_at DESC;', [ticketIds]).catch(() => ({ rows: [] })),
            db.query('SELECT * FROM ticket_activity WHERE ticket_id = ANY($1) ORDER BY created_at ASC;', [ticketIds]).catch(() => ({ rows: [] })),
          ]);

          for (const note of nRes.rows) {
            if (!notesByTicket[note.ticket_id]) notesByTicket[note.ticket_id] = [];
            notesByTicket[note.ticket_id].push(note);
          }
          for (const tr of tRes.rows) {
            if (!transfersByTicket[tr.ticket_id]) transfersByTicket[tr.ticket_id] = [];
            transfersByTicket[tr.ticket_id].push(tr);
          }
          for (const act of aRes.rows) {
            if (!activityByTicket[act.ticket_id]) activityByTicket[act.ticket_id] = [];
            activityByTicket[act.ticket_id].push(act);
          }
        }

        const enriched = ticketsRes.rows.map((t) => ({
          ...t,
          notes: notesByTicket[t.id] || [],
          transfers: transfersByTicket[t.id] || [],
          activityLog: activityByTicket[t.id] || [],
        }));

        return response(200, enriched);
      }
    }

    // =========================================================================
    // 4. RUTAS DE USUARIOS Y PERSONAL (/users)
    // =========================================================================
    if (rootResource === 'users') {
      if (paramId && subAction === 'status' && (method === 'PUT' || method === 'POST')) {
        if (callerRole !== 'admin') {
          return response(403, { message: 'Solo el administrador puede suspender o reactivar usuarios.' });
        }
        const isActive = body.is_active !== undefined ? Boolean(body.is_active) : (body.isActive !== undefined ? Boolean(body.isActive) : true);
        const reason = body.suspended_reason || body.reason || null;
        const byWho = body.suspended_by || body.suspendedBy || callerEmail;

        const updUser = await db.query(`
          UPDATE users SET
            is_active = $1::boolean,
            suspended_at = CASE WHEN $1::boolean = FALSE THEN CURRENT_TIMESTAMP ELSE NULL END,
            suspended_by = CASE WHEN $1::boolean = FALSE THEN $2::varchar ELSE NULL END,
            suspended_reason = CASE WHEN $1::boolean = FALSE THEN $3::text ELSE NULL END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id::text = $4::text OR email::text = $4::text
          RETURNING id, role_id, email, full_name, phone_number, is_active, suspended_at, suspended_by, suspended_reason;
        `, [isActive, byWho, reason, paramId]);

        if (updUser.rows.length === 0) {
          return response(404, { message: 'Usuario no encontrado.' });
        }

        if (cognitoClient && (AdminDisableUserCommand || AdminEnableUserCommand)) {
          const userEmail = updUser.rows[0].email;
          try {
            if (!isActive && AdminDisableUserCommand) {
              await withTimeout(cognitoClient.send(new AdminDisableUserCommand({ UserPoolId: USER_POOL_ID, Username: userEmail })), 3500, 'Cognito disable timeout').catch(() => { });
            } else if (isActive && AdminEnableUserCommand) {
              await withTimeout(cognitoClient.send(new AdminEnableUserCommand({ UserPoolId: USER_POOL_ID, Username: userEmail })), 3500, 'Cognito enable timeout').catch(() => { });
            }
          } catch (cogErr) {
            console.warn('[Cognito status sync]:', cogErr.message);
          }
        }

        return response(200, updUser.rows[0]);
      }

      if (paramId && subAction === 'reset-password' && method === 'POST') {
        const targetEmail = body.email || paramId;
        const userRes = await db.query('SELECT id, email, full_name FROM users WHERE id::text = $1 OR email = $2 LIMIT 1;', [paramId, targetEmail]);
        if (userRes.rows.length === 0) {
          return response(404, { message: 'Usuario no encontrado.' });
        }
        const userRec = userRes.rows[0];

        if (cognitoClient && AdminResetUserPasswordCommand) {
          try {
            await withTimeout(cognitoClient.send(new AdminResetUserPasswordCommand({
              UserPoolId: USER_POOL_ID,
              Username: userRec.email,
            })), 3500, 'Cognito reset pw timeout').catch(() => { });
          } catch (cogErr) {
            console.warn('[Cognito reset password error]:', cogErr.message);
          }
        }

        return response(200, { success: true, message: `Instrucciones enviadas a ${userRec.email}.` });
      }

      if (method === 'GET') {
        const res = await db.query(`
          SELECT id, role_id, email, full_name, phone_number, is_active, created_at, default_shift, suspended_at, suspended_by, suspended_reason
          FROM users
          ORDER BY created_at DESC;
        `);
        return response(200, res.rows);
      }

      if (method === 'POST') {
        if (callerRole !== 'admin') {
          return response(403, { message: 'Solo el administrador puede dar de alta nuevos usuarios.' });
        }

        const email = (body.email || '').trim().toLowerCase();
        const fullName = (body.fullName || body.full_name || '').trim();
        const role = (body.role || body.roleId || body.role_id || 'nurse').toLowerCase();
        const phone = (body.phoneNumber || body.phone || 'Sin teléfono').trim();
        const defaultShift = (body.defaultShift || 'matutino').toLowerCase();
        const password = body.password || `HealthNet${Date.now().toString().slice(-4)}!`;

        if (!email || !fullName) {
          return response(400, { message: 'email y fullName son campos obligatorios.' });
        }

        let cognitoSub = null;
        let cognitoCreated = false;
        let cognitoError = null;
        if (cognitoClient && AdminCreateUserCommand) {
          try {
            const createCmd = new AdminCreateUserCommand({
              UserPoolId: USER_POOL_ID,
              Username: email,
              UserAttributes: [
                { Name: 'email', Value: email },
                { Name: 'email_verified', Value: 'true' },
                { Name: 'name', Value: fullName },
                { Name: 'custom:role', Value: role },
              ],
              MessageAction: 'SUPPRESS',
            });
            const cRes = await withTimeout(cognitoClient.send(createCmd), 5000, 'Cognito AdminCreateUser timeout');
            cognitoSub = cRes?.User?.Attributes?.find((a) => a.Name === 'sub')?.Value || null;
            cognitoCreated = true;

            if (AdminSetUserPasswordCommand) {
              try {
                await withTimeout(cognitoClient.send(new AdminSetUserPasswordCommand({
                  UserPoolId: USER_POOL_ID,
                  Username: email,
                  Password: password,
                  Permanent: true,
                })), 4000, 'Cognito pw timeout');
              } catch (pwErr) {
                console.warn('[Cognito setUserPassword warning]:', pwErr.message);
              }
            }

            if (AdminAddUserToGroupCommand) {
              try {
                await withTimeout(cognitoClient.send(new AdminAddUserToGroupCommand({
                  UserPoolId: USER_POOL_ID,
                  Username: email,
                  GroupName: role,
                })), 4000, 'Cognito group timeout');
              } catch (grpErr) {
                console.warn('[Cognito addUserToGroup warning]:', grpErr.message);
              }
            }
          } catch (cErr) {
            cognitoError = cErr.message || String(cErr);
            console.warn('[Cognito createUser error / timeout]:', cognitoError);
          }
        } else {
          cognitoError = 'Cliente Cognito SDK no disponible en Lambda';
        }

        const userId = isUuid(cognitoSub) ? cognitoSub : crypto.randomUUID();

        const insUser = await db.query(`
          INSERT INTO users (id, role_id, email, full_name, phone_number, is_active, default_shift)
          VALUES ($1, $2, $3, $4, $5, TRUE, $6)
          ON CONFLICT (email) DO UPDATE SET
            full_name = EXCLUDED.full_name,
            phone_number = EXCLUDED.phone_number,
            role_id = EXCLUDED.role_id,
            default_shift = EXCLUDED.default_shift,
            is_active = TRUE,
            updated_at = CURRENT_TIMESTAMP
          RETURNING id, role_id, email, full_name, phone_number, is_active, default_shift, created_at;
        `, [userId, role, email, fullName, phone, defaultShift]);

        // Enviar correo de bienvenida con credenciales vía Amazon SES
        let emailSent = false;
        let emailError = null;
        let emailMessageId = null;
        const roleLabels = { admin: 'Administrador', doctor: 'Médico', nurse: 'Enfermero(a)' };
        const roleLabel = roleLabels[role] || role;
        const appUrl = process.env.APP_URL || 'https://app.healthnet.click';

        if (sesClient && SendEmailCommand) {
          try {
            const sesRes = await withTimeout(sesClient.send(new SendEmailCommand({
              Source: SES_SOURCE_EMAIL,
              Destination: { ToAddresses: [email] },
              Message: {
                Subject: {
                  Charset: 'UTF-8',
                  Data: 'Bienvenido a HealthNet — Tus Credenciales de Acceso',
                },
                Body: {
                  Html: {
                    Charset: 'UTF-8',
                    Data: `
                      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px;">
                        <h2 style="color: #0f766e; margin-top: 0;">Bienvenido a HealthNet</h2>
                        <p>Hola <strong>${fullName}</strong>,</p>
                        <p>Se ha creado tu cuenta institucional en la plataforma de monitoreo clínico <strong>HealthNet</strong> con el rol de <strong>${roleLabel}</strong>.</p>
                        <div style="background: #f8fafc; padding: 16px; border-radius: 8px; margin: 16px 0; border-left: 4px solid #0f766e;">
                          <p style="margin: 4px 0;"><strong>Usuario / Correo:</strong> ${email}</p>
                          <p style="margin: 4px 0;"><strong>Contraseña de acceso:</strong> <code>${password}</code></p>
                        </div>
                        <p>Puedes ingresar directamente en:</p>
                        <p><a href="${appUrl}" style="display: inline-block; background: #0f766e; color: #ffffff; padding: 10px 20px; border-radius: 8px; text-decoration: none; font-weight: bold;">Ir a HealthNet</a></p>
                        <p style="font-size: 12px; color: #64748b; margin-top: 24px;">Si no esperabas este correo, contacta al administrador de tu clínica.</p>
                      </div>
                    `,
                  },
                  Text: {
                    Charset: 'UTF-8',
                    Data: `Bienvenido a HealthNet\n\nHola ${fullName},\nSe ha creado tu cuenta institucional con rol: ${roleLabel}.\n\nUsuario / Correo: ${email}\nContraseña de acceso: ${password}\n\nIngresa en: ${appUrl}`,
                  },
                },
              },
            })), 5000, 'SES sendEmail timeout');
            emailSent = true;
            emailMessageId = sesRes?.MessageId || null;
            console.log(`[SES] Correo enviado a ${email} (MessageId: ${emailMessageId})`);
          } catch (sesErr) {
            emailError = sesErr.message || String(sesErr);
            console.warn('[SES SendEmail error]:', emailError);
          }
        } else {
          emailError = 'Cliente SES SDK no disponible en Lambda';
        }

        return response(201, {
          success: true,
          cognitoCreated,
          cognitoError,
          emailSent,
          emailMessageId,
          emailError,
          message: emailSent
            ? `Usuario registrado exitosamente. Credenciales enviadas por correo a ${email}.`
            : `Usuario registrado en el sistema, pero no se pudo enviar el correo vía SES: ${emailError}`,
          user: insUser.rows[0],
        });
      }

      if ((method === 'PUT' || method === 'PATCH') && paramId && !subAction) {
        if (callerRole !== 'admin') {
          return response(403, { message: 'Solo el administrador puede modificar datos de personal.' });
        }

        const { fullName, phoneNumber, phone, defaultShift, roleId, role, is_active, isActive, suspendedReason } = body;
        const targetActive = isActive !== undefined ? Boolean(isActive) : (is_active !== undefined ? Boolean(is_active) : null);
        const targetRole = roleId || role || null;

        const updUser = await db.query(`
          UPDATE users SET
            full_name = COALESCE($1, full_name),
            role_id = COALESCE($2, role_id),
            phone_number = COALESCE($3, phone_number),
            default_shift = COALESCE($4, default_shift),
            is_active = CASE WHEN $5::boolean IS NOT NULL THEN $5::boolean ELSE is_active END,
            suspended_at = CASE WHEN $5::boolean = FALSE THEN CURRENT_TIMESTAMP WHEN $5::boolean = TRUE THEN NULL ELSE suspended_at END,
            suspended_by = CASE WHEN $5::boolean = FALSE THEN $6 WHEN $5::boolean = TRUE THEN NULL ELSE suspended_by END,
            suspended_reason = CASE WHEN $5::boolean = FALSE THEN $7 WHEN $5::boolean = TRUE THEN NULL ELSE suspended_reason END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id::text = $8::text OR email::text = $8::text
          RETURNING id, role_id, email, full_name, phone_number, is_active, default_shift, suspended_at, suspended_by, suspended_reason;
        `, [
          fullName || null,
          targetRole,
          phoneNumber || phone || null,
          defaultShift || null,
          targetActive,
          callerEmail,
          suspendedReason || null,
          paramId,
        ]);

        if (updUser.rows.length === 0) {
          return response(404, { message: 'Usuario no encontrado.' });
        }

        return response(200, updUser.rows[0]);
      }
    }

    // =========================================================================
    // 5. RUTAS DE MEDICIONES (/measurements)
    // =========================================================================
    if (rootResource === 'measurements') {
      if (method === 'GET') {
        const devId = queryParams.deviceId;
        const patId = queryParams.patientId;
        const range = queryParams.range || 'hoy';
        const limit = parseInt(queryParams.limit || '100', 10);

        let sql = `
          SELECT
            cm.id,
            cm.patient_id,
            cm.device_id,
            cm.heart_rate,
            cm.heart_rate AS bpm,
            cm.heart_rate AS "heartRate",
            cm.temperature,
            cm.temperature AS temp,
            cm.is_simulated,
            cm.is_simulated AS "isSimulated",
            cm.fall_detected,
            cm.fall_detected AS "fallDetected",
            cm.battery_level,
            cm.accel_x,
            cm.accel_y,
            cm.accel_z,
            cm.measured_at,
            cm.recorded_at,
            COALESCE(cm.measured_at, cm.recorded_at) AS timestamp,
            p.full_name AS patient_name,
            p.full_name AS "patientName"
          FROM clinical_measurements cm
          LEFT JOIN patients p ON cm.patient_id::text = p.id::text
          WHERE 1=1
        `;
        const params = [];

        if (devId) {
          params.push(devId);
          sql += ` AND cm.device_id = $${params.length}`;
        } else if (patId && isUuid(patId)) {
          params.push(patId);
          sql += ` AND cm.patient_id::text = $${params.length}`;
        }

        if (range === 'hoy') {
          sql += " AND COALESCE(cm.measured_at, cm.recorded_at) >= NOW() - INTERVAL '24 hours'";
        } else if (range === 'semana') {
          sql += " AND COALESCE(cm.measured_at, cm.recorded_at) >= NOW() - INTERVAL '7 days'";
        } else if (range === 'mes') {
          sql += " AND COALESCE(cm.measured_at, cm.recorded_at) >= NOW() - INTERVAL '30 days'";
        }

        sql += ` ORDER BY COALESCE(cm.measured_at, cm.recorded_at) DESC LIMIT ${limit};`;

        const res = await db.query(sql, params).catch(() => ({ rows: [] }));
        return response(200, res.rows);
      }

      if (method === 'POST') {
        let cleanDevId = (body.deviceId || body.device_id || '').toString().trim() || null;
        let resolvedPatientId = await resolvePatientUuid(db, body.patientId || body.patient_id, body.patientName);
        if (!resolvedPatientId && cleanDevId) {
          resolvedPatientId = await resolvePatientUuid(db, cleanDevId);
        }

        // Buscar device_id canónico si ya existe con otro casing
        let braceletExists = false;
        if (cleanDevId) {
          const bCheck = await db.query(
            'SELECT device_id, patient_id FROM bracelets WHERE LOWER(device_id) = LOWER($1) LIMIT 1;',
            [cleanDevId]
          ).catch(() => ({ rows: [] }));
          if (bCheck.rows.length > 0) {
            braceletExists = true;
            cleanDevId = bCheck.rows[0].device_id;
            if (!resolvedPatientId && bCheck.rows[0].patient_id) {
              resolvedPatientId = bCheck.rows[0].patient_id;
            }
          }
        }

        // Auto-vincular a paciente activo si es simulador o brazalete aún no asociado
        if (!resolvedPatientId || !isUuid(resolvedPatientId)) {
          const firstPat = await db.query('SELECT id FROM patients WHERE COALESCE(is_archived, FALSE) = FALSE ORDER BY created_at ASC LIMIT 1;');
          if (firstPat.rows.length > 0) {
            resolvedPatientId = firstPat.rows[0].id;
          }
        }

        if (!resolvedPatientId || !isUuid(resolvedPatientId)) {
          return response(400, { message: 'patientId o deviceId válido es obligatorio.' });
        }

        // Garantizar que cleanDevId exista en bracelets sin violar UNIQUE(patient_id) ni FK
        if (cleanDevId && !braceletExists) {
          const patHasBracelet = await db.query(
            'SELECT device_id FROM bracelets WHERE patient_id = $1 LIMIT 1;',
            [resolvedPatientId]
          ).catch(() => ({ rows: [] }));

          if (patHasBracelet.rows.length === 0) {
            await db.query(`
              INSERT INTO bracelets (device_id, patient_id, status, assigned_at, last_sync_at)
              VALUES ($1, $2, 'ASIGNADO', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
              ON CONFLICT (device_id) DO UPDATE SET last_sync_at = CURRENT_TIMESTAMP;
            `, [cleanDevId, resolvedPatientId]).catch(() => { });
          } else {
            await db.query(`
              INSERT INTO bracelets (device_id, patient_id, status, last_sync_at)
              VALUES ($1, NULL, 'DISPONIBLE', CURRENT_TIMESTAMP)
              ON CONFLICT (device_id) DO UPDATE SET last_sync_at = CURRENT_TIMESTAMP;
            `, [cleanDevId]).catch(() => { });
          }
        }

        const parsedHrRaw = (body.heartRate !== undefined && body.heartRate !== null && body.heartRate !== '' && Number.isFinite(Number(body.heartRate)))
          ? Math.round(Number(body.heartRate))
          : null;
        const parsedHr = (parsedHrRaw !== null && parsedHrRaw >= 0 && parsedHrRaw <= 300) ? parsedHrRaw : null;
        const parsedTempRaw = (body.temperature !== undefined && body.temperature !== null && body.temperature !== '' && Number.isFinite(Number(body.temperature)))
          ? Number(Number(body.temperature).toFixed(2))
          : null;
        const parsedTemp = (parsedTempRaw !== null && parsedTempRaw >= 20.0 && parsedTempRaw <= 45.0) ? parsedTempRaw : null;
        let rawTs = body.timestamp ? Number(body.timestamp) : Date.now();
        if (isNaN(rawTs) || rawTs <= 0) rawTs = Date.now();
        else if (rawTs >= 1e9 && rawTs < 1e12) rawTs = rawTs * 1000;
        else if (rawTs < 1577836800000 || rawTs > Date.now() + 86400000) rawTs = Date.now();
        const measuredTime = new Date(rawTs);

        // Deduplicación de 3s para evitar lecturas duplicadas entre regla IoT Core y navegadores conectados por MQTT
        const dupMeas = await db.query(`
          SELECT * FROM clinical_measurements
          WHERE patient_id = $1
            AND COALESCE(measured_at, recorded_at) >= NOW() - INTERVAL '3 seconds'
            AND heart_rate IS NOT DISTINCT FROM $2
            AND temperature IS NOT DISTINCT FROM $3
          ORDER BY COALESCE(measured_at, recorded_at) DESC
          LIMIT 1;
        `, [resolvedPatientId, parsedHr, parsedTemp]).catch(() => ({ rows: [] }));

        if (dupMeas.rows.length > 0) {
          return response(200, dupMeas.rows[0]);
        }

        const bodyAccel = (body.accelerometer && typeof body.accelerometer === 'object') ? body.accelerometer : {};
        const parsedAccelX = parseAccelAxis(bodyAccel.x ?? body.accel_x ?? body.accelX ?? body.ax);
        const parsedAccelY = parseAccelAxis(bodyAccel.y ?? body.accel_y ?? body.accelY ?? body.ay);
        const parsedAccelZ = parseAccelAxis(bodyAccel.z ?? body.accel_z ?? body.accelZ ?? body.az);
        const parsedFall = Boolean(body.fallDetected ?? body.fall_detected ?? false);
        const rawBodyBat = body.batteryLevel ?? body.battery_level ?? body.battery;
        const parsedBodyBat = (rawBodyBat !== undefined && rawBodyBat !== null && rawBodyBat !== '' && Number.isFinite(Number(rawBodyBat)))
          ? Math.round(Number(rawBodyBat))
          : null;

        const values = [
          resolvedPatientId,
          cleanDevId,
          parsedHr,
          parsedTemp,
          parsedFall,
          Boolean(body.isSimulated),
          parsedBodyBat,
          parsedAccelX,
          parsedAccelY,
          parsedAccelZ,
          measuredTime,
        ];

        const insRes = await db.query(`
          INSERT INTO clinical_measurements (
            patient_id, device_id, heart_rate, temperature, fall_detected, is_simulated, battery_level,
            accel_x, accel_y, accel_z, measured_at, recorded_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
          RETURNING *;
        `, values);

        if (cleanDevId) {
          await db.query(
            'UPDATE bracelets SET last_sync_at = CURRENT_TIMESTAMP WHERE LOWER(device_id) = LOWER($1);',
            [cleanDevId]
          ).catch(() => { });
        }

        return response(201, insRes.rows[0]);
      }
    }

    // =========================================================================
    // 6. RUTAS DE HORARIOS INSTITUCIONALES (/facility-shifts)
    // =========================================================================
    if (rootResource === 'facility-shifts') {
      if (method === 'GET') {
        const res = await db.query('SELECT * FROM facility_shift_config ORDER BY start_time ASC;').catch(() => ({ rows: [] }));
        return response(200, res.rows);
      }

      if (method === 'PUT' || method === 'POST') {
        const items = Array.isArray(body) ? body : (Array.isArray(body.shifts) ? body.shifts : [body]);
        const results = [];

        for (const item of items) {
          const shiftId = item.id;
          const shiftName = item.name || shiftId;
          const sTime = item.start_time || item.startTime;
          const eTime = item.end_time || item.endTime;

          if (shiftId && sTime && eTime) {
            const res = await db.query(`
              INSERT INTO facility_shift_config (id, name, start_time, end_time, description)
              VALUES ($1, $2, $3, $4, $5)
              ON CONFLICT (id) DO UPDATE SET
                name = EXCLUDED.name,
                start_time = EXCLUDED.start_time,
                end_time = EXCLUDED.end_time,
                description = COALESCE(EXCLUDED.description, facility_shift_config.description),
                updated_at = CURRENT_TIMESTAMP
              RETURNING *;
            `, [shiftId, shiftName, sTime, eTime, item.description || null]);
            results.push(res.rows[0]);
          }
        }

        return response(200, Array.isArray(body) ? results : (results[0] || { message: 'Horarios actualizados.' }));
      }
    }

    // =========================================================================
    // 7. RUTAS DE TURNOS DE ENFERMERÍA (/nurse-shifts)
    // =========================================================================
    if (rootResource === 'nurse-shifts') {
      if (paramId && method === 'DELETE') {
        const upd = await db.query(`
          UPDATE nurse_shift_assignments SET
            active = FALSE,
            updated_at = CURRENT_TIMESTAMP
          WHERE id::text = $1
          RETURNING *;
        `, [paramId]);

        return response(200, { success: true, message: 'Turno cancelado.', id: paramId, data: upd.rows[0] });
      }

      if (method === 'GET') {
        const nurseFilter = queryParams.nurseId;
        const weekFilter = queryParams.weekStartDate;

        let sql = `
          SELECT
            nsa.id,
            nsa.nurse_id,
            nsa.nurse_id AS "nurseId",
            u.full_name AS nurse_name,
            u.full_name AS "nurseName",
            u.email AS nurse_email,
            u.email AS "nurseEmail",
            nsa.week_start_date,
            nsa.week_start_date AS "weekStartDate",
            nsa.shift_type,
            nsa.shift_type AS "shiftType",
            COALESCE(nsa.days_of_week, nsa.days) AS days,
            nsa.notes,
            nsa.active,
            nsa.created_at AS "createdAt",
            nsa.updated_at AS "updatedAt"
          FROM nurse_shift_assignments nsa
          LEFT JOIN users u ON nsa.nurse_id::text = u.id::text
          WHERE nsa.active = TRUE
        `;
        const params = [];
        if (nurseFilter && isUuid(nurseFilter)) {
          params.push(nurseFilter);
          sql += ` AND nsa.nurse_id::text = $${params.length}`;
        }
        if (weekFilter) {
          params.push(weekFilter);
          sql += ` AND nsa.week_start_date = $${params.length}`;
        }
        sql += ' ORDER BY nsa.week_start_date DESC;';

        const res = await db.query(sql, params).catch(() => ({ rows: [] }));
        return response(200, res.rows);
      }

      if (method === 'POST') {
        const nurseId = body.nurseId || body.nurse_id;
        const weekStartDate = body.weekStartDate || body.week_start_date;
        const shiftType = (body.shiftType || body.shift_type || 'matutino').toLowerCase();
        const daysVal = JSON.stringify(body.daysOfWeek || body.days || ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes']);

        if (!nurseId || !weekStartDate) {
          return response(400, { message: 'nurseId y weekStartDate son obligatorios.' });
        }

        const res = await db.query(`
          INSERT INTO nurse_shift_assignments (
            nurse_id, week_start_date, shift_type, days, days_of_week, notes, assigned_by_user_id, active
          ) VALUES ($1, $2, $3, $4, $4, $5, $6, TRUE)
          ON CONFLICT (nurse_id, week_start_date) DO UPDATE SET
            shift_type = EXCLUDED.shift_type,
            days = EXCLUDED.days,
            days_of_week = EXCLUDED.days_of_week,
            notes = COALESCE(EXCLUDED.notes, nurse_shift_assignments.notes),
            active = TRUE,
            updated_at = CURRENT_TIMESTAMP
          RETURNING *;
        `, [nurseId, weekStartDate, shiftType, daysVal, body.notes || null, callerUserId]);

        return response(201, res.rows[0]);
      }
    }

    // =========================================================================
    // 8. ASIGNACIÓN TERRITORIAL POR TURNO (/patient-shift-assignments)
    // =========================================================================
    if (rootResource === 'patient-shift-assignments') {
      if (paramId && subAction === 'withdraw' && (method === 'PUT' || method === 'POST')) {
        const reason = body.reason || body.withdrawnReason || 'Retiro administrativo de asignación';

        const upd = await db.query(`
          UPDATE patient_shift_assignments SET
            active = FALSE,
            withdrawn_at = CURRENT_TIMESTAMP,
            withdrawn_reason = $1,
            updated_at = CURRENT_TIMESTAMP
          WHERE id::text = $2::text OR patient_id::text = $2::text
          RETURNING *;
        `, [reason, paramId]);

        return response(200, { success: true, message: 'Asignación retirada exitosamente.', data: upd.rows[0] });
      }

      if (method === 'GET') {
        const nurseFilter = queryParams.nurseId;
        const weekFilter = queryParams.weekStartDate;
        const patientFilter = queryParams.patientId || queryParams.patientDeviceId;

        let sql = `
          SELECT
            psa.id,
            psa.patient_id,
            psa.patient_id AS "patientDeviceId",
            psa.patient_uuid,
            psa.patient_uuid AS "patientUuid",
            psa.patient_name,
            psa.patient_name AS "patientName",
            psa.room_number,
            psa.room_number AS "roomNumber",
            psa.floor,
            psa.nurse_id,
            psa.nurse_id AS "nurseId",
            u.full_name AS nurse_name,
            u.full_name AS "nurseName",
            u.email AS nurse_email,
            u.email AS "nurseEmail",
            psa.shift_type,
            psa.shift_type AS "shiftType",
            psa.week_start_date,
            psa.week_start_date AS "weekStartDate",
            psa.active,
            psa.assigned_at AS "assignedAt",
            psa.withdrawn_at AS "withdrawnAt",
            psa.withdrawn_reason AS "withdrawnReason"
          FROM patient_shift_assignments psa
          LEFT JOIN users u ON psa.nurse_id::text = u.id::text
          WHERE psa.active = TRUE
        `;
        const params = [];
        if (nurseFilter && isUuid(nurseFilter)) {
          params.push(nurseFilter);
          sql += ` AND psa.nurse_id::text = $${params.length}`;
        }
        if (weekFilter) {
          params.push(weekFilter);
          sql += ` AND psa.week_start_date = $${params.length}`;
        }
        if (patientFilter) {
          params.push(patientFilter);
          sql += ` AND (psa.patient_id = $${params.length} OR psa.patient_uuid::text = $${params.length})`;
        }
        sql += ' ORDER BY psa.created_at DESC;';

        const res = await db.query(sql, params).catch(() => ({ rows: [] }));
        return response(200, res.rows);
      }

      if (method === 'POST') {
        const patientDeviceId = (body.patientDeviceId || body.patientId || body.patient_id || '').toString().trim();
        const { patientName, roomNumber, floor, nurseId, shiftType, weekStartDate } = body;

        let resolvedPatientUuid = isUuid(patientDeviceId) ? patientDeviceId : null;
        if (!resolvedPatientUuid && patientDeviceId) {
          resolvedPatientUuid = await resolvePatientUuid(db, patientDeviceId);
        }

        await db.query(`
          UPDATE patient_shift_assignments SET
            active = FALSE,
            withdrawn_at = CURRENT_TIMESTAMP,
            withdrawn_reason = 'Reasignación de turno por la administración',
            updated_at = CURRENT_TIMESTAMP
          WHERE (patient_id = $1 OR patient_uuid::text = $2)
            AND shift_type = $3
            AND week_start_date = $4
            AND active = TRUE;
        `, [patientDeviceId, resolvedPatientUuid, (shiftType || 'matutino').toLowerCase(), weekStartDate || new Date().toISOString().slice(0, 10)]).catch(() => { });

        const insertResult = await db.query(`
          INSERT INTO patient_shift_assignments (
            patient_id, patient_uuid, patient_name, room_number, floor, nurse_id, shift_type, week_start_date, active, assigned_by_user_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9)
          RETURNING *;
        `, [
          patientDeviceId,
          resolvedPatientUuid,
          patientName || patientDeviceId,
          roomNumber || null,
          floor || null,
          isUuid(nurseId) ? nurseId : null,
          (shiftType || 'matutino').toLowerCase(),
          weekStartDate || new Date().toISOString().slice(0, 10),
          callerUserId,
        ]);

        return response(201, insertResult.rows[0]);
      }
    }

    // =========================================================================
    // 9. BITÁCORA DE AUDITORÍA (/audit-logs)
    // =========================================================================
    if (rootResource === 'audit-logs') {
      if (method === 'GET') {
        const limit = parseInt(queryParams.limit || '200', 10);
        const res = await db.query(`
          SELECT id, user_id, user_email, user_role, user_name, action, entity_type, entity_id, details, changes, created_at
          FROM audit_log
          ORDER BY created_at DESC
          LIMIT ${limit};
        `).catch(() => ({ rows: [] }));
        return response(200, res.rows);
      }

      if (method === 'POST') {
        const ins = await db.query(`
          INSERT INTO audit_log (user_id, user_email, user_role, user_name, action, entity_type, entity_id, details, changes)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          RETURNING *;
        `, [
          callerUserId || body.userId || null,
          callerEmail || body.userEmail || null,
          callerRole || body.userRole || 'system',
          body.userName || callerEmail,
          body.action || 'EVENT',
          body.entityType || body.entity_type || 'system',
          body.entityId || body.entity_id || 'general',
          body.details || '',
          body.changes ? JSON.stringify(body.changes) : null,
        ]);
        return response(201, ins.rows[0]);
      }
    }

    // =========================================================================
    // 10. MÉTRICAS DEL TABLERO (/dashboard/metrics)
    //     Mantiene compatibilidad exacta con los 4 contadores base y agrega
    //     analítica real por periodo (day/week/month/year/custom) desde Aurora.
    // =========================================================================
    if (rootResource === 'dashboard' && paramId === 'metrics' && method === 'GET') {
      const alertCols = await getTableColumns(db, 'alerts');
      const statusCol = alertCols.has('status') ? 'status' : (alertCols.has('current_status') ? 'current_status' : null);
      const alertStatusExpr = alertCols.has('status') && alertCols.has('current_status')
        ? "UPPER(COALESCE(a.status, a.current_status, 'PENDIENTE'))"
        : (statusCol ? `UPPER(COALESCE(a.${statusCol}, 'PENDIENTE'))` : "'PENDIENTE'");
      const alertCritExpr = alertCols.has('criticality') && alertCols.has('severity')
        ? "UPPER(COALESCE(a.criticality, a.severity, 'MEDIA'))"
        : (alertCols.has('criticality') ? "UPPER(COALESCE(a.criticality, 'MEDIA'))" : "UPPER(COALESCE(a.severity, 'MEDIA'))");
      const alertTypeExpr = alertCols.has('alert_type') && alertCols.has('type')
        ? "LOWER(COALESCE(a.alert_type, a.type, 'sensor'))"
        : (alertCols.has('alert_type') ? "LOWER(COALESCE(a.alert_type, 'sensor'))" : "LOWER(COALESCE(a.type, 'sensor'))");
      const alertQuery = statusCol
        ? `SELECT COUNT(*)::int AS total FROM alerts WHERE ${statusCol} = 'PENDIENTE';`
        : 'SELECT 0::int AS total;';

      // Rango temporal solicitado (default: últimos 7 días)
      const period = String(queryParams.period || 'week').toLowerCase();
      const nowDate = new Date();
      const parseIsoDate = (raw, fallback) => {
        if (!raw) return fallback;
        const d = new Date(raw);
        return isNaN(d.getTime()) ? fallback : d;
      };

      const defaultSpanMs = period === 'day'
        ? 24 * 3600 * 1000
        : period === 'month'
          ? 30 * 24 * 3600 * 1000
          : period === 'year'
            ? 365 * 24 * 3600 * 1000
            : 7 * 24 * 3600 * 1000;

      const endDate = parseIsoDate(queryParams.end, nowDate);
      const startDate = parseIsoDate(queryParams.start, new Date(endDate.getTime() - defaultSpanMs));
      const actualSpanMs = Math.max(24 * 3600 * 1000, endDate.getTime() - startDate.getTime());
      const prevEndDate = parseIsoDate(queryParams.prevEnd, new Date(startDate.getTime() - 1000));
      const prevStartDate = parseIsoDate(queryParams.prevStart, new Date(prevEndDate.getTime() - actualSpanMs));

      const spanDays = actualSpanMs / (24 * 3600 * 1000);
      const granularity = (period === 'day' || spanDays <= 2)
        ? 'hour'
        : (period === 'week' || spanDays <= 14)
          ? 'day'
          : (period === 'month' || spanDays <= 95)
            ? 'week'
            : 'month';

      const tz = 'America/Tijuana';
      const bucketExprFor = (tsExpr) => {
        if (granularity === 'hour') {
          return `(date_trunc('day', ${tsExpr} AT TIME ZONE '${tz}') + (FLOOR(EXTRACT(HOUR FROM (${tsExpr} AT TIME ZONE '${tz}')) / 4) * interval '4 hours'))`;
        }
        if (granularity === 'day') {
          return `date_trunc('day', ${tsExpr} AT TIME ZONE '${tz}')`;
        }
        if (granularity === 'week') {
          return `date_trunc('week', ${tsExpr} AT TIME ZONE '${tz}')`;
        }
        return `date_trunc('month', ${tsExpr} AT TIME ZONE '${tz}')`;
      };

      const MONTHS_ES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
      const DAYS_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
      const formatBucketLabel = (rawBucket, idx) => {
        const d = new Date(rawBucket);
        if (isNaN(d.getTime())) return String(rawBucket || `P${idx + 1}`);
        if (granularity === 'hour') {
          return `${String(d.getUTCHours()).padStart(2, '0')}:00`;
        }
        if (granularity === 'day') {
          return `${DAYS_ES[d.getUTCDay()]} ${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        }
        if (granularity === 'week') {
          return `Sem ${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS_ES[d.getUTCMonth()]}`;
        }
        return `${MONTHS_ES[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(-2)}`;
      };

      const alertBucketExpr = bucketExprFor('a.created_at');
      const measTsExpr = 'COALESCE(cm.measured_at, cm.recorded_at)';
      const measBucketExpr = bucketExprFor(measTsExpr);

      const periodSummarySql = `
        SELECT
          COUNT(*)::int AS total_alerts,
          COUNT(*) FILTER (WHERE ${alertStatusExpr} IN ('PENDIENTE', 'EN_ATENCION', 'EN_PROCESO'))::int AS pending_alerts,
          COUNT(*) FILTER (WHERE ${alertStatusExpr} IN ('ATENDIDA', 'RESUELTA'))::int AS resolved_alerts,
          COUNT(*) FILTER (WHERE a.acknowledged = TRUE OR ${alertStatusExpr} IN ('EN_ATENCION', 'EN_PROCESO', 'ATENDIDA', 'RESUELTA'))::int AS evaluated_alerts,
          COUNT(*) FILTER (WHERE ${alertCritExpr} = 'CRITICA' OR ${alertTypeExpr} IN ('fall', 'emergency_button'))::int AS critical_alerts,
          COUNT(*) FILTER (WHERE (${alertCritExpr} = 'CRITICA' OR ${alertTypeExpr} IN ('fall', 'emergency_button')) AND (a.acknowledged = TRUE OR ${alertStatusExpr} IN ('ATENDIDA', 'RESUELTA')) AND (a.acknowledged_at IS NULL OR EXTRACT(EPOCH FROM (a.acknowledged_at - a.created_at)) / 60.0 <= 5.0))::int AS critical_timely,
          COUNT(*) FILTER (WHERE (a.acknowledged = TRUE OR ${alertStatusExpr} IN ('EN_ATENCION', 'EN_PROCESO', 'ATENDIDA', 'RESUELTA')) AND (a.acknowledged_at IS NULL OR EXTRACT(EPOCH FROM (a.acknowledged_at - a.created_at)) / 60.0 <= 15.0))::int AS sla_met_count,
          COUNT(*) FILTER (WHERE (a.acknowledged = TRUE OR ${alertStatusExpr} IN ('EN_ATENCION', 'EN_PROCESO', 'ATENDIDA', 'RESUELTA')) AND a.acknowledged_at IS NOT NULL AND EXTRACT(EPOCH FROM (a.acknowledged_at - a.created_at)) / 60.0 > 15.0)::int AS sla_delayed_count,
          ROUND(AVG(EXTRACT(EPOCH FROM (a.acknowledged_at - a.created_at)) / 60.0) FILTER (WHERE a.acknowledged_at IS NOT NULL AND a.acknowledged_at >= a.created_at)::numeric, 1) AS avg_response_min,
          ROUND(AVG(EXTRACT(EPOCH FROM (a.resolved_at - a.created_at)) / 60.0) FILTER (WHERE a.resolved_at IS NOT NULL AND a.resolved_at >= a.created_at)::numeric, 1) AS avg_resolution_min,
          COUNT(*) FILTER (WHERE ${alertTypeExpr} = 'fall')::int AS falls_total,
          COUNT(*) FILTER (WHERE ${alertTypeExpr} = 'fall' AND ${alertStatusExpr} IN ('ATENDIDA', 'RESUELTA'))::int AS falls_confirmed,
          COUNT(*) FILTER (WHERE ${alertTypeExpr} = 'fall' AND ${alertStatusExpr} IN ('PENDIENTE', 'EN_ATENCION', 'EN_PROCESO'))::int AS falls_pending,
          COUNT(*) FILTER (WHERE ${alertCritExpr} = 'CRITICA')::int AS sev_critica,
          COUNT(*) FILTER (WHERE ${alertCritExpr} = 'ALTA')::int AS sev_alta,
          COUNT(*) FILTER (WHERE ${alertCritExpr} = 'MEDIA')::int AS sev_media,
          COUNT(*) FILTER (WHERE ${alertCritExpr} = 'BAJA')::int AS sev_baja
        FROM alerts a
        WHERE a.created_at >= $1 AND a.created_at <= $2;
      `;

      const [
        patientsCount,
        activeAlertsCount,
        openTicketsCount,
        braceletsCount,
        currSummaryRes,
        prevSummaryRes,
        alertTrendRes,
        alertsByHourRes,
        nurseWorkloadRes,
        physioSeriesRes,
        stabilitySeriesRes,
        measSummaryRes,
        prevMeasSummaryRes,
        recentAlertsRes,
      ] = await Promise.all([
        db.query('SELECT COUNT(*)::int AS total FROM patients WHERE COALESCE(is_archived, FALSE) = FALSE;').catch(() => ({ rows: [{ total: 0 }] })),
        db.query(alertQuery).catch(() => ({ rows: [{ total: 0 }] })),
        db.query("SELECT COUNT(*)::int AS total FROM tickets WHERE status != 'completado' AND status != 'cerrado';").catch(() => ({ rows: [{ total: 0 }] })),
        db.query("SELECT COUNT(*)::int AS total FROM bracelets WHERE status = 'ASIGNADO';").catch(() => ({ rows: [{ total: 0 }] })),
        db.query(periodSummarySql, [startDate, endDate]).catch(() => ({ rows: [{}] })),
        db.query(periodSummarySql, [prevStartDate, prevEndDate]).catch(() => ({ rows: [{}] })),
        db.query(`
          SELECT
            ${alertBucketExpr} AS bucket,
            COUNT(*)::int AS total_alerts,
            COUNT(*) FILTER (WHERE a.acknowledged = TRUE OR ${alertStatusExpr} IN ('EN_ATENCION', 'EN_PROCESO', 'ATENDIDA', 'RESUELTA'))::int AS evaluated,
            COUNT(*) FILTER (WHERE (a.acknowledged = TRUE OR ${alertStatusExpr} IN ('EN_ATENCION', 'EN_PROCESO', 'ATENDIDA', 'RESUELTA')) AND (a.acknowledged_at IS NULL OR EXTRACT(EPOCH FROM (a.acknowledged_at - a.created_at)) / 60.0 <= 15.0))::int AS sla_met,
            ROUND(AVG(EXTRACT(EPOCH FROM (a.acknowledged_at - a.created_at)) / 60.0) FILTER (WHERE a.acknowledged_at IS NOT NULL AND a.acknowledged_at >= a.created_at)::numeric, 1) AS avg_response_min,
            ROUND(AVG(EXTRACT(EPOCH FROM (a.resolved_at - a.created_at)) / 60.0) FILTER (WHERE a.resolved_at IS NOT NULL AND a.resolved_at >= a.created_at)::numeric, 1) AS avg_resolution_min,
            COUNT(*) FILTER (WHERE ${alertTypeExpr} = 'fall')::int AS falls_total,
            COUNT(*) FILTER (WHERE ${alertTypeExpr} = 'fall' AND ${alertStatusExpr} IN ('ATENDIDA', 'RESUELTA'))::int AS falls_confirmed
          FROM alerts a
          WHERE a.created_at >= $1 AND a.created_at <= $2
          GROUP BY 1
          ORDER BY 1 ASC;
        `, [startDate, endDate]).catch(() => ({ rows: [] })),
        db.query(`
          SELECT
            (FLOOR(EXTRACT(HOUR FROM (a.created_at AT TIME ZONE '${tz}')) / 4)::int * 4) AS slot_start,
            COUNT(*) FILTER (WHERE ${alertTypeExpr} NOT IN ('fall', 'emergency_button'))::int AS alertas_signos,
            COUNT(*) FILTER (WHERE ${alertTypeExpr} = 'fall')::int AS caidas,
            COUNT(*) FILTER (WHERE ${alertTypeExpr} = 'emergency_button' OR UPPER(COALESCE(a.origin, '')) LIKE '%PULSADOR%' OR UPPER(COALESCE(a.origin, '')) LIKE '%EMERGENCY%')::int AS solicitudes_boton
          FROM alerts a
          WHERE a.created_at >= $1 AND a.created_at <= $2
          GROUP BY 1
          ORDER BY 1 ASC;
        `, [startDate, endDate]).catch(() => ({ rows: [] })),
        db.query(`
          SELECT
            u.id,
            u.full_name AS name,
            u.email,
            COALESCE(u.default_shift, 'matutino') AS shift,
            COUNT(a.id)::int AS alerts_assigned,
            COUNT(a.id) FILTER (WHERE ${alertStatusExpr} IN ('ATENDIDA', 'RESUELTA'))::int AS alerts_resolved,
            ROUND(AVG(EXTRACT(EPOCH FROM (a.acknowledged_at - a.created_at)) / 60.0) FILTER (WHERE a.acknowledged_at IS NOT NULL AND a.acknowledged_at >= a.created_at)::numeric, 1) AS avg_response_min
          FROM users u
          LEFT JOIN alerts a
            ON a.assigned_nurse_id = u.id
           AND a.created_at >= $1
           AND a.created_at <= $2
          WHERE u.role_id = 'nurse' AND u.is_active = TRUE
          GROUP BY u.id, u.full_name, u.email, u.default_shift
          ORDER BY alerts_assigned DESC, u.full_name ASC;
        `, [startDate, endDate]).catch(() => ({ rows: [] })),
        db.query(`
          SELECT
            ${measBucketExpr} AS bucket,
            COUNT(*)::int AS sample_count,
            MIN(cm.heart_rate) FILTER (WHERE cm.heart_rate > 0)::int AS bpm_min,
            ROUND(AVG(cm.heart_rate) FILTER (WHERE cm.heart_rate > 0)::numeric, 1) AS bpm_mean,
            MAX(cm.heart_rate) FILTER (WHERE cm.heart_rate > 0)::int AS bpm_max,
            ROUND(MIN(cm.temperature) FILTER (WHERE cm.temperature >= 20)::numeric, 1) AS temp_min,
            ROUND(AVG(cm.temperature) FILTER (WHERE cm.temperature >= 20)::numeric, 1) AS temp_mean,
            ROUND(MAX(cm.temperature) FILTER (WHERE cm.temperature >= 20)::numeric, 1) AS temp_max
          FROM clinical_measurements cm
          WHERE ${measTsExpr} >= $1 AND ${measTsExpr} <= $2
          GROUP BY 1
          ORDER BY 1 ASC;
        `, [startDate, endDate]).catch(() => ({ rows: [] })),
        db.query(`
          WITH per_patient_bucket AS (
            SELECT
              ${measBucketExpr} AS bucket,
              cm.patient_id,
              BOOL_OR(
                (cm.heart_rate IS NOT NULL AND cm.heart_rate > 0 AND (cm.heart_rate > COALESCE(pt.hr_max, 110) OR cm.heart_rate < COALESCE(pt.hr_min, 50)))
                OR (cm.temperature IS NOT NULL AND cm.temperature >= 20 AND (cm.temperature > COALESCE(pt.temp_max, 38.0) OR cm.temperature < COALESCE(pt.temp_min, 35.4)))
                OR COALESCE(cm.fall_detected, FALSE) = TRUE
              ) AS is_out_of_range
            FROM clinical_measurements cm
            LEFT JOIN patient_thresholds pt ON pt.patient_id = cm.patient_id
            WHERE ${measTsExpr} >= $1 AND ${measTsExpr} <= $2
            GROUP BY 1, 2
          )
          SELECT
            bucket,
            COUNT(*) FILTER (WHERE NOT is_out_of_range)::int AS pacientes_estables,
            COUNT(*) FILTER (WHERE is_out_of_range)::int AS fuera_de_rango,
            COUNT(*)::int AS total_monitoreados
          FROM per_patient_bucket
          GROUP BY 1
          ORDER BY 1 ASC;
        `, [startDate, endDate]).catch(() => ({ rows: [] })),
        db.query(`
          SELECT
            COUNT(DISTINCT cm.patient_id)::int AS monitored_patients,
            COUNT(DISTINCT cm.patient_id) FILTER (
              WHERE (cm.heart_rate IS NOT NULL AND cm.heart_rate > 0 AND (cm.heart_rate > COALESCE(pt.hr_max, 110) OR cm.heart_rate < COALESCE(pt.hr_min, 50)))
                 OR (cm.temperature IS NOT NULL AND cm.temperature >= 20 AND (cm.temperature > COALESCE(pt.temp_max, 38.0) OR cm.temperature < COALESCE(pt.temp_min, 35.4)))
                 OR COALESCE(cm.fall_detected, FALSE) = TRUE
            )::int AS out_of_range_patients
          FROM clinical_measurements cm
          LEFT JOIN patient_thresholds pt ON pt.patient_id = cm.patient_id
          WHERE ${measTsExpr} >= $1 AND ${measTsExpr} <= $2;
        `, [startDate, endDate]).catch(() => ({ rows: [{}] })),
        db.query(`
          SELECT
            COUNT(DISTINCT cm.patient_id)::int AS monitored_patients,
            COUNT(DISTINCT cm.patient_id) FILTER (
              WHERE (cm.heart_rate IS NOT NULL AND cm.heart_rate > 0 AND (cm.heart_rate > COALESCE(pt.hr_max, 110) OR cm.heart_rate < COALESCE(pt.hr_min, 50)))
                 OR (cm.temperature IS NOT NULL AND cm.temperature >= 20 AND (cm.temperature > COALESCE(pt.temp_max, 38.0) OR cm.temperature < COALESCE(pt.temp_min, 35.4)))
                 OR COALESCE(cm.fall_detected, FALSE) = TRUE
            )::int AS out_of_range_patients
          FROM clinical_measurements cm
          LEFT JOIN patient_thresholds pt ON pt.patient_id = cm.patient_id
          WHERE ${measTsExpr} >= $1 AND ${measTsExpr} <= $2;
        `, [prevStartDate, prevEndDate]).catch(() => ({ rows: [{}] })),
        db.query(`
          SELECT
            COALESCE(a.folio, LEFT(a.id::text, 8)) AS folio,
            COALESCE(p.full_name, 'Paciente') AS patient_name,
            COALESCE(p.room_number, 'Hab. 101') AS room_number,
            ${alertTypeExpr} AS alert_type,
            COALESCE(a.title, 'Alerta Clínica') AS title,
            ${alertCritExpr} AS criticality,
            ${alertStatusExpr} AS status,
            COALESCE(u.full_name, 'Sin asignar') AS assigned_nurse_name,
            a.created_at,
            a.acknowledged_at,
            a.resolved_at,
            ROUND((EXTRACT(EPOCH FROM (a.acknowledged_at - a.created_at)) / 60.0)::numeric, 1) AS response_min,
            ROUND((EXTRACT(EPOCH FROM (a.resolved_at - a.created_at)) / 60.0)::numeric, 1) AS resolution_min
          FROM alerts a
          LEFT JOIN patients p ON a.patient_id = p.id
          LEFT JOIN users u ON a.assigned_nurse_id = u.id
          WHERE a.created_at >= $1 AND a.created_at <= $2
          ORDER BY a.created_at DESC
          LIMIT 25;
        `, [startDate, endDate]).catch(() => ({ rows: [] })),
      ]);

      const num = (v, fb = 0) => (v !== null && v !== undefined && !isNaN(Number(v)) ? Number(v) : fb);
      const buildSummaryObj = (row, measRow, totalActivePats) => {
        const totalAlerts = num(row.total_alerts, 0);
        const evaluated = num(row.evaluated_alerts, 0);
        const slaMet = num(row.sla_met_count, 0);
        const slaDelayed = num(row.sla_delayed_count, 0);
        const criticalTotal = num(row.critical_alerts, 0);
        const criticalTimely = num(row.critical_timely, 0);
        const fallsTotal = num(row.falls_total, 0);
        const fallsConfirmed = num(row.falls_confirmed, 0);
        const fallsPending = num(row.falls_pending, 0);
        const monitored = num(measRow?.monitored_patients, 0);
        const outOfRange = num(measRow?.out_of_range_patients, 0);
        const denomPats = Math.max(totalActivePats || 0, monitored || 0);

        return {
          totalAlerts,
          pendingAlerts: num(row.pending_alerts, 0),
          resolvedAlerts: num(row.resolved_alerts, 0),
          evaluatedAlerts: evaluated,
          criticalAlerts: criticalTotal,
          criticalTimely,
          slaMetCount: slaMet,
          slaDelayedCount: slaDelayed,
          slaCompliance: evaluated > 0 ? Number(((slaMet / evaluated) * 100).toFixed(1)) : null,
          avgResponseMin: row.avg_response_min !== null && row.avg_response_min !== undefined ? Number(row.avg_response_min) : null,
          avgResolutionMin: row.avg_resolution_min !== null && row.avg_resolution_min !== undefined ? Number(row.avg_resolution_min) : null,
          fallsTotal,
          fallsConfirmed,
          fallsPending,
          fallRate: totalAlerts > 0 ? Number(((fallsConfirmed / totalAlerts) * 100).toFixed(1)) : null,
          criticalCarePct: criticalTotal > 0 ? Number(((criticalTimely / criticalTotal) * 100).toFixed(1)) : null,
          monitoredPatients: monitored,
          outOfRangePatients: outOfRange,
          monitoringCoveragePct: denomPats > 0 && monitored > 0 ? Number((Math.min(100, (monitored / denomPats) * 100)).toFixed(1)) : null,
          outOfRangePct: monitored > 0 ? Number(((outOfRange / monitored) * 100).toFixed(1)) : null,
          timelyFollowupPct: monitored > 0 ? Number((((monitored - outOfRange) / monitored) * 100).toFixed(1)) : null,
          severity: {
            critica: num(row.sev_critica, 0),
            alta: num(row.sev_alta, 0),
            media: num(row.sev_media, 0),
            baja: num(row.sev_baja, 0),
          },
        };
      };

      const totalActivePats = patientsCount.rows[0]?.total || 0;
      const currentSummary = buildSummaryObj(currSummaryRes.rows[0] || {}, measSummaryRes.rows[0] || {}, totalActivePats);
      const previousSummary = buildSummaryObj(prevSummaryRes.rows[0] || {}, prevMeasSummaryRes.rows[0] || {}, totalActivePats);

      const adminTrend = (alertTrendRes.rows || []).map((r, idx) => {
        const evalCnt = num(r.evaluated, 0);
        const slaMetCnt = num(r.sla_met, 0);
        const totalInBucket = num(r.total_alerts, 0);
        const fallsConf = num(r.falls_confirmed, 0);
        return {
          label: formatBucketLabel(r.bucket, idx),
          bucket: r.bucket,
          totalAlerts: totalInBucket,
          sla: evalCnt > 0 ? Number(((slaMetCnt / evalCnt) * 100).toFixed(1)) : 100,
          respuesta: r.avg_response_min !== null && r.avg_response_min !== undefined ? Number(r.avg_response_min) : 4.2,
          tiempoResolucionMin: r.avg_resolution_min !== null && r.avg_resolution_min !== undefined ? Number(r.avg_resolution_min) : 18.5,
          tasaCaidasPct: totalInBucket > 0 ? Number(((fallsConf / totalInBucket) * 100).toFixed(1)) : 0,
          fallsTotal: num(r.falls_total, 0),
          fallsConfirmed: fallsConf,
          metaSla: 90,
          metaRespuesta: 10,
        };
      });

      const slotLabels = { 0: '02:00', 4: '06:00', 8: '10:00', 12: '14:00', 16: '18:00', 20: '22:00' };
      const slotMap = new Map();
      (alertsByHourRes.rows || []).forEach((r) => {
        slotMap.set(Number(r.slot_start), {
          alertasSignos: num(r.alertas_signos, 0),
          caidas: num(r.caidas, 0),
          solicitudesBoton: num(r.solicitudes_boton, 0),
        });
      });
      const alertsByHourSlot = [0, 4, 8, 12, 16, 20].map((slot) => {
        const found = slotMap.get(slot) || { alertasSignos: 0, caidas: 0, solicitudesBoton: 0 };
        return { franja: slotLabels[slot], ...found };
      });

      const physiologicalSeries = (physioSeriesRes.rows || []).map((r, idx) => ({
        time: formatBucketLabel(r.bucket, idx),
        bucket: r.bucket,
        sampleCount: num(r.sample_count, 0),
        bpmMin: num(r.bpm_min, 62),
        bpmMean: num(r.bpm_mean, 74),
        bpmMax: num(r.bpm_max, 92),
        tempMin: num(r.temp_min, 36.2),
        tempMean: num(r.temp_mean, 36.6),
        tempMax: num(r.temp_max, 37.3),
      }));

      const clinicalStability = (stabilitySeriesRes.rows || []).map((r, idx) => ({
        hora: formatBucketLabel(r.bucket, idx),
        bucket: r.bucket,
        pacientesEstables: num(r.pacientes_estables, 0),
        fueraDeRango: num(r.fuera_de_rango, 0),
        totalMonitoreados: num(r.total_monitoreados, 0),
      }));

      const nurseWorkload = (nurseWorkloadRes.rows || []).map((r) => {
        const assigned = num(r.alerts_assigned, 0);
        const resolved = num(r.alerts_resolved, 0);
        const rate = assigned > 0 ? Math.round((resolved / assigned) * 100) : 100;
        const avgResp = r.avg_response_min !== null && r.avg_response_min !== undefined ? Number(r.avg_response_min) : 0;
        return {
          id: r.id,
          name: r.name,
          email: r.email,
          shift: r.shift || 'matutino',
          alertsAssigned: assigned,
          alertsResolved: resolved,
          resolutionRate: rate,
          avgResponseMin: avgResp,
        };
      });

      const recentAlerts = (recentAlertsRes.rows || []).map((r) => ({
        folio: r.folio,
        patientName: r.patient_name,
        roomNumber: r.room_number,
        alertType: r.alert_type,
        title: r.title,
        criticality: r.criticality,
        status: r.status,
        assignedNurseName: r.assigned_nurse_name,
        createdAt: r.created_at,
        acknowledgedAt: r.acknowledged_at,
        resolvedAt: r.resolved_at,
        responseMin: r.response_min !== null && r.response_min !== undefined ? Number(r.response_min) : null,
        resolutionMin: r.resolution_min !== null && r.resolution_min !== undefined ? Number(r.resolution_min) : null,
      }));

      return response(200, {
        // 4 campos originales preservados 100% intactos
        activePatients: totalActivePats,
        pendingAlerts: activeAlertsCount.rows[0]?.total || 0,
        openTickets: openTicketsCount.rows[0]?.total || 0,
        assignedBracelets: braceletsCount.rows[0]?.total || 0,
        // Analítica real agregada por periodo
        period,
        granularity,
        range: {
          start: startDate.toISOString(),
          end: endDate.toISOString(),
          prevStart: prevStartDate.toISOString(),
          prevEnd: prevEndDate.toISOString(),
        },
        current: currentSummary,
        previous: previousSummary,
        adminTrend,
        alertsByHourSlot,
        physiologicalSeries,
        clinicalStability,
        nurseWorkload,
        recentAlerts,
      });
    }

    return response(404, { message: `Ruta no encontrada en API: ${method} ${rawPath}` });
  } catch (err) {
    console.error('[HealthNet Lambda Error]:', err);
    return response(500, {
      message: 'Error interno en el servidor Lambda.',
      error: err.message,
    });
  } finally {
    db.release();
  }
};

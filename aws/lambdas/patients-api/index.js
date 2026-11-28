/**
 * AWS Lambda Handler: healthnet-patients-api (index.js)
 * Versión 10.0 Consolidada, Armonizada y Completa
 * (PostgreSQL RDS + AWS Cognito + Amazon SES + Amazon SNS)
 *
 * Módulos Integrados y 100% Cubiertos:
 * 1. PACIENTES (/patients):
 *    - GET /patients (listado con soporte includeArchived)
 *    - POST /patients (alta de paciente por admin o actualización por enfermero/admin)
 *    - PUT/PATCH /patients/:id (actualización)
 *    - PUT /patients/:id/archive (archivo asistencial lógico)
 *    - PUT /patients/:id/unarchive (reactivación asistencial)
 *    - DELETE /patients/:id (archivo lógico para cumplimiento clínico)
 * 2. ALERTAS (/alerts):
 *    - GET /alerts (historial de alertas con compatibilidad dual)
 *    - POST /alerts (creación de alertas + sincronización con tickets)
 *    - POST /alerts/emergency (evento directo de botón físico o simulado PBS-33B)
 *    - PUT /alerts/:id/acknowledge (reconocimiento clínico)
 *    - PUT/PATCH /alerts/:id (cambio de estado / resolución)
 * 3. TICKETS OPERATIVOS (/tickets):
 *    - GET /tickets (tickets completos con notas, transferencias y bitácora)
 *    - POST /tickets/:id/notes (notas clínicas inmutables)
 *    - PUT /tickets/:id/status (cambio de estado y resolución)
 *    - POST /tickets/:id/transfer (transferencia entre enfermeros de turno)
 * 4. USUARIOS Y PERSONAL (/users):
 *    - GET /users (listado con roles y estado)
 *    - POST /users (alta en Cognito + PostgreSQL)
 *    - PUT /users/:id/status (suspensión / reactivación)
 *    - POST /users/:id/reset-password (restablecimiento de contraseña)
 *    - DELETE /users/:id (suspensión asistencial)
 * 5. MEDICIONES Y TELEMETRÍA (/measurements):
 *    - GET /measurements (telemetría con filtros por deviceId y rangos hoy/semana/mes)
 *    - POST /measurements (ingesta de telemetría de signos vitales)
 * 6. HORARIOS INSTITUCIONALES (/facility-shifts):
 *    - GET /facility-shifts (horarios institucionales)
 *    - PUT /facility-shifts (actualización individual o por lote)
 * 7. TURNOS DE ENFERMERÍA (/nurse-shifts):
 *    - GET /nurse-shifts (programación semanal)
 *    - POST /nurse-shifts (asignación o actualización de turno)
 *    - DELETE /nurse-shifts/:id (cancelación / baja de turno)
 * 8. ASIGNACIÓN TERRITORIAL (/patient-shift-assignments):
 *    - GET /patient-shift-assignments (cobertura por turno y enfermero)
 *    - POST /patient-shift-assignments (asignación territorial de paciente)
 *    - PUT /patient-shift-assignments/:id/withdraw (retiro formal de asignación)
 * 9. BITÁCORA DE AUDITORÍA (/audit-logs):
 *    - GET /audit-logs (registros inmutables de auditoría)
 *    - POST /audit-logs (registro de evento del sistema)
 * 10. MÉTRICAS DEL TABLERO (/dashboard/metrics):
 *    - GET /dashboard/metrics (conteo de pacientes, alertas, tickets y brazaletes)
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
const SES_SOURCE_EMAIL = process.env.SES_SOURCE_EMAIL || 'notificaciones@healthnet.click';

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
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token,X-User-Role,X-User-Id,X-User-Email,x-user-role,x-user-id,x-user-email',
  'Access-Control-Allow-Methods': 'OPTIONS,GET,POST,PUT,PATCH,DELETE',
  'Content-Type': 'application/json',
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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

/**
 * Parsea valores de peso o estatura a número flotante >= 0.
 * Si recibe null, undefined, '', '—', '-' o 'NaN', retorna 0 de forma segura.
 */
function parseSomatometry(val) {
  if (val === undefined || val === null) return 0;
  const str = val.toString().trim();
  if (!str || str === '—' || str === '-' || str === 'NaN' || str === 'null' || str === 'undefined') return 0;
  const cleaned = str.replace(/[^0-9.]/g, '');
  if (!cleaned) return 0;
  const num = parseFloat(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function response(statusCode, payload) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(payload),
  };
}

/**
 * Resuelve el UUID del paciente dado cualquier identificador (UUID, deviceId o nombre).
 */
async function resolvePatientUuid(db, idOrDeviceId, fallbackName = null) {
  if (idOrDeviceId && isUuid(idOrDeviceId)) {
    return idOrDeviceId.trim();
  }
  if (idOrDeviceId) {
    const cleanDev = idOrDeviceId.toString().trim();
    const bRes = await db.query('SELECT patient_id FROM bracelets WHERE device_id = $1 LIMIT 1;', [cleanDev]);
    if (bRes.rows.length > 0 && bRes.rows[0].patient_id) {
      return bRes.rows[0].patient_id;
    }
  }
  if (fallbackName && fallbackName.trim()) {
    const pRes = await db.query(
      'SELECT id FROM patients WHERE LOWER(full_name) = LOWER($1) AND COALESCE(is_archived, FALSE) = FALSE LIMIT 1;',
      [fallbackName.trim()]
    );
    if (pRes.rows.length > 0 && pRes.rows[0].id) {
      return pRes.rows[0].id;
    }
  }
  return null;
}

/**
 * Procesa evento de emergencia / botón físico PBS-33B desde IoT Core o API
 */
async function processEmergencyEvent(db, payload) {
  const cleanDeviceId = (payload.deviceId || payload.device_id || '').toString().trim();
  const cleanEventId = (payload.eventId || payload.event_id || '').toString().trim() || null;

  if (!cleanDeviceId) {
    throw new Error('deviceId es requerido para procesar evento de emergencia');
  }

  // Buscar paciente vinculado al brazalete
  const patRes = await db.query(`
    SELECT p.id, p.full_name, p.room_number, p.floor, p.assigned_nurse_id, p.contact_phone,
           u.full_name AS default_nurse_name, u.phone_number AS default_nurse_phone
    FROM bracelets b
    JOIN patients p ON b.patient_id = p.id
    LEFT JOIN users u ON p.assigned_nurse_id = u.id
    WHERE b.device_id = $1
    LIMIT 1;
  `, [cleanDeviceId]);

  if (patRes.rows.length === 0) {
    throw new Error(`No existe paciente asignado al dispositivo ${cleanDeviceId}`);
  }

  const patient = patRes.rows[0];
  const patientUuid = patient.id;
  const patientName = patient.full_name;
  const roomNumber = patient.room_number || 'Sin habitación';
  const floor = patient.floor || 'Piso 1';
  const currentShift = (payload.shiftType || getCurrentShift()).toString().toLowerCase().trim();

  // Buscar enfermero asignado al turno actual en patient_shift_assignments
  const shiftRes = await db.query(`
    SELECT psa.nurse_id, u.full_name AS nurse_name, u.phone_number AS nurse_phone
    FROM patient_shift_assignments psa
    JOIN users u ON psa.nurse_id = u.id
    WHERE (psa.patient_id = $1::text OR psa.patient_uuid = $1::uuid OR psa.patient_id = $2)
      AND psa.shift_type = $3
      AND psa.active = true
      AND u.role_id = 'nurse'
      AND u.is_active = true
    LIMIT 1;
  `, [patientUuid, cleanDeviceId, currentShift]);

  let assignedNurseId = patient.assigned_nurse_id || null;
  let assignedNurseName = patient.default_nurse_name || 'Sin asignar';
  let recipientPhone = patient.default_nurse_phone || patient.contact_phone || null;

  if (shiftRes.rows.length > 0) {
    assignedNurseId = shiftRes.rows[0].nurse_id;
    assignedNurseName = shiftRes.rows[0].nurse_name;
    recipientPhone = shiftRes.rows[0].nurse_phone || recipientPhone;
  }

  const isUnassigned = !assignedNurseId;
  const folio = generateFolio('EMG');
  const alertTitle = payload.title || 'EMERGENCIA: Botón de Pánico Activado';
  const alertMsg = payload.message || `El paciente ${patientName} (${roomNumber}) activó alerta de emergencia desde ${cleanDeviceId}.`;

  // Insertar en tabla alerts
  const insAlert = await db.query(`
    INSERT INTO alerts (
      folio, event_id, patient_id, device_id, type, alert_type, title, criticality, severity,
      shift_type, message, current_status, status, assigned_nurse_id
    ) VALUES (
      $1, $2, $3, $4, 'EMERGENCY_BUTTON', 'EMERGENCY_BUTTON', $5, 'CRITICA', 'CRITICA',
      $6, $7, 'PENDIENTE', 'PENDIENTE', $8
    )
    ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING
    RETURNING *;
  `, [folio, cleanEventId, patientUuid, cleanDeviceId, alertTitle, currentShift, alertMsg, assignedNurseId]);

  const alertRecord = insAlert.rows[0] || null;
  const alertIdStr = alertRecord ? alertRecord.id.toString() : folio;

  // Insertar ticket operativo asociado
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
    folio, alertIdStr, cleanEventId, patientUuid, patientUuid, patientName, roomNumber, floor,
    cleanDeviceId, alertTitle, alertMsg, currentShift,
    assignedNurseId, isUnassigned ? null : assignedNurseName, isUnassigned
  ]);

  const ticketRecord = insTicket.rows[0] || null;
  const ticketId = ticketRecord ? ticketRecord.id : null;

  // Bitácora formal en ticket_activity
  const activityNote = isUnassigned
    ? `ALERTA CRÍTICA SIN ASIGNAR: El paciente ${patientName} (${roomNumber}) activó el pulsador pero no cuenta con enfermero asignado para el turno ${currentShift}.`
    : `Alerta de emergencia recibida. Asignado a enfermero responsable ${assignedNurseName} para el turno ${currentShift}.`;

  if (ticketId && isUuid(ticketId)) {
    try {
      await db.query(`
        INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role)
        VALUES ($1, 'CREADO', $2, NULL, 'Sistema HealthNet (AWS IoT)', 'sistema');
      `, [ticketId, activityNote]);
    } catch (actErr) {
      console.warn('[processEmergencyEvent] Error registrando bitácora:', actErr.message);
    }
  }

  // Notificación SMS vía SNS si hay teléfono
  if (snsClient && PublishCommand && recipientPhone) {
    let cleanPhone = recipientPhone.trim().replace(/[\s\-\(\)\.]/g, '');
    if (!cleanPhone.startsWith('+')) cleanPhone = cleanPhone.length === 10 ? '+52' + cleanPhone : '+' + cleanPhone;
    if (/^\+[1-9]\d{7,14}$/.test(cleanPhone)) {
      try {
        await snsClient.send(new PublishCommand({
          PhoneNumber: cleanPhone,
          Message: `[HealthNet ALERTA] ${patientName} (${roomNumber}): ${alertTitle}. Folio: ${folio}`,
        }));
      } catch (snsErr) {
        console.warn('[processEmergencyEvent] Error enviando SMS SNS:', snsErr.message);
      }
    }
  }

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
    message: isUnassigned
      ? `Alerta de emergencia generada con éxito (Folio: ${folio}). Sin enfermero asignado para turno ${currentShift}.`
      : `Alerta de emergencia generada con éxito (Folio: ${folio}) y asignada al enfermero ${assignedNurseName}.`,
  };
}

exports.handler = async (event) => {
  console.log('HTTP Event received:', JSON.stringify({
    path: event.path,
    resource: event.resource,
    httpMethod: event.httpMethod,
  }));

  const method = (event.httpMethod || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  // Invocación directa desde regla de AWS IoT Core (sin httpMethod)
  if (!event.httpMethod && (event.deviceId || event.device_id)) {
    const db = await pool.connect();
    try {
      const result = await processEmergencyEvent(db, event);
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(result) };
    } catch (err) {
      console.error('IoT Event error:', err);
      return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
    } finally {
      db.release();
    }
  }

  // Normalizar ruta removiendo prefijo de stage si viene en event.path
  let rawPath = event.resource || event.path || '/';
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
    // =========================================================================
    // 1. RUTAS DE PACIENTES (/patients)
    // =========================================================================
    if (rootResource === 'patients') {
      // 1.1 ARCHIVO ASISTENCIAL LÓGICO (PUT /patients/:id/archive)
      if (paramId && subAction === 'archive' && (method === 'PUT' || method === 'POST')) {
        const resolvedId = await resolvePatientUuid(db, paramId);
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
        `, [callerUserId, callerEmail, callerRole, paramId, `Archivo asistencial de paciente: ${reason}`]);

        return response(200, { message: 'Paciente archivado exitosamente.', id: resolvedId });
      }

      // 1.2 REACTIVACIÓN ASISTENCIAL (PUT /patients/:id/unarchive)
      if (paramId && subAction === 'unarchive' && (method === 'PUT' || method === 'POST')) {
        const resolvedId = await resolvePatientUuid(db, paramId);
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

        await db.query(`
          INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
          VALUES ($1, $2, $3, 'UNARCHIVE_PATIENT', 'patient', $4, 'Reactivación de expediente asistencial');
        `, [callerUserId, callerEmail, callerRole, paramId]);

        return response(200, { message: 'Paciente reactivado exitosamente.', id: resolvedId });
      }

      // 1.3 LISTADO DE PACIENTES (GET /patients)
      if (method === 'GET') {
        const includeArchived = queryParams.includeArchived === 'true';
        const sql = `
          SELECT
            p.id,
            p.full_name,
            p.birth_date,
            p.gender,
            p.room_number,
            p.floor,
            p.bed_number,
            p.contact_name,
            p.contact_phone,
            p.weight_kg,
            p.height_cm,
            p.weight_kg AS weight,
            p.height_cm AS height,
            p.assigned_nurse_id,
            p.medical_notes,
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
          LEFT JOIN bracelets b ON b.patient_id = p.id
          LEFT JOIN users u ON p.assigned_nurse_id = u.id
          LEFT JOIN patient_thresholds pt ON pt.patient_id = p.id
          ${includeArchived ? '' : 'WHERE COALESCE(p.is_archived, FALSE) = FALSE'}
          ORDER BY p.created_at DESC;
        `;
        const res = await db.query(sql);
        return response(200, res.rows);
      }

      // 1.4 CREACIÓN O ACTUALIZACIÓN (POST /patients, PUT /patients/:id)
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        await db.query('BEGIN');

        const initialTarget = paramId || body.id || body.patientId || body.patient_id || null;
        const targetDeviceId = (body.deviceId || body.device_id || '').toString().trim();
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

            if (body.hrMin !== undefined || body.hrMax !== undefined || body.tempMax !== undefined) {
              await db.query(`
                INSERT INTO patient_thresholds (patient_id, hr_min, hr_max, temp_max, notifications_active)
                VALUES ($1, $2, $3, $4, $5)
                ON CONFLICT (patient_id) DO UPDATE SET
                  hr_min = COALESCE(EXCLUDED.hr_min, patient_thresholds.hr_min),
                  hr_max = COALESCE(EXCLUDED.hr_max, patient_thresholds.hr_max),
                  temp_max = COALESCE(EXCLUDED.temp_max, patient_thresholds.temp_max),
                  notifications_active = COALESCE(EXCLUDED.notifications_active, patient_thresholds.notifications_active);
              `, [
                resolvedPatientId,
                body.hrMin !== undefined ? parseInt(body.hrMin, 10) : 50,
                body.hrMax !== undefined ? parseInt(body.hrMax, 10) : 110,
                body.tempMax !== undefined ? parseFloat(body.tempMax) : 37.8,
                body.notificationsActive !== undefined ? Boolean(body.notificationsActive) : true,
              ]);
            }

            await db.query(`
              INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
              VALUES ($1, $2, $3, 'UPDATE_CLINICAL', 'patient', $4, 'Actualización de somatometría y umbrales por enfermería');
            `, [callerUserId, callerEmail, callerRole, resolvedPatientId]);
          } else {
            // Administrador
            const isArchivedVal = body.isArchived !== undefined
              ? Boolean(body.isArchived)
              : (body.is_archived !== undefined ? Boolean(body.is_archived) : null);
            const archivedReasonVal = body.archivedReason || body.archived_reason || null;
            const archivedByVal = body.archivedBy || body.archived_by || callerEmail;

            const rawNurseId = body.assigned_nurse_id || body.assignedNurseId;
            const assignedNurseUuid = (rawNurseId && isUuid(rawNurseId)) ? rawNurseId.trim() : null;

            await db.query(`
              UPDATE patients SET
                full_name = COALESCE(NULLIF($1, ''), full_name),
                gender = COALESCE($2, gender),
                contact_name = COALESCE($3, contact_name),
                contact_phone = COALESCE($4, contact_phone),
                room_number = COALESCE($5, room_number),
                floor = COALESCE($6, floor),
                bed_number = COALESCE($12, bed_number),
                assigned_nurse_id = COALESCE($7, assigned_nurse_id),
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
              body.phone || body.contact_phone || null,
              body.roomNumber || body.room_number || null,
              body.floor || null,
              assignedNurseUuid,
              resolvedPatientId,
              isArchivedVal,
              archivedByVal,
              archivedReasonVal,
              body.bedNumber || body.bed_number || null,
            ]);

            if (targetDeviceId) {
              await db.query(`
                INSERT INTO bracelets (device_id, patient_id, status, assigned_at)
                VALUES ($1, $2, 'ASIGNADO', CURRENT_TIMESTAMP)
                ON CONFLICT (device_id) DO UPDATE SET
                  patient_id = EXCLUDED.patient_id,
                  status = 'ASIGNADO',
                  assigned_at = CURRENT_TIMESTAMP;
              `, [targetDeviceId, resolvedPatientId]);
            }

            await db.query(`
              INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
              VALUES ($1, $2, $3, 'UPDATE_PROFILE', 'patient', $4, 'Actualización administrativa de datos de paciente y ubicación');
            `, [callerUserId, callerEmail, callerRole, targetDeviceId || resolvedPatientId]);
          }

          await db.query('COMMIT');
          return response(200, { message: 'Paciente actualizado correctamente.', id: resolvedPatientId });
        } else {
          // ALTA DE NUEVO PACIENTE (Solo Admin)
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

          const insPatient = await db.query(`
            INSERT INTO patients (
              full_name, gender, room_number, floor, bed_number, contact_name, contact_phone, assigned_nurse_id, weight_kg, height_cm
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING id;
          `, [
            patientFullName,
            body.gender || 'Hombre',
            body.roomNumber || body.room_number || 'Hab. 101',
            body.floor || 'Piso 1',
            body.bedNumber || body.bed_number || 'Cama 1',
            body.contactName || body.contact_name || body.emergencyContact || 'Familiar Responsable',
            body.phone || body.contact_phone || '—',
            assignedNurseUuid,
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

          await db.query(`
            INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
            VALUES ($1, $2, $3, 'CREATE_PATIENT', 'patient', $4, $5);
          `, [callerUserId, callerEmail, callerRole, targetDeviceId || newPatientUuid, `Alta de paciente ${patientFullName}`]);

          await db.query('COMMIT');
          return response(201, {
            message: 'Paciente registrado exitosamente.',
            id: newPatientUuid,
            deviceId: targetDeviceId || null,
          });
        }
      }

      // 1.5 BAJA ASISTENCIAL (DELETE /patients/:id)
      if (method === 'DELETE' && paramId) {
        const resolvedId = await resolvePatientUuid(db, paramId);
        if (resolvedId) {
          await db.query("UPDATE bracelets SET patient_id = NULL, status = 'DISPONIBLE' WHERE patient_id = $1;", [resolvedId]);
          await db.query("UPDATE patients SET is_archived = TRUE, is_active = FALSE, archived_at = CURRENT_TIMESTAMP WHERE id = $1;", [resolvedId]);
          return response(200, { message: 'Paciente archivado correctamente.', id: resolvedId });
        }
        return response(404, { message: 'Paciente no encontrado.' });
      }
    }

    // =========================================================================
    // 2. RUTAS DE ALERTAS (/alerts)
    // =========================================================================
    if (rootResource === 'alerts') {
      // 2.1 EMERGENCIA DIRECTA (POST /alerts/emergency)
      if (paramId === 'emergency' && method === 'POST') {
        const result = await processEmergencyEvent(db, body);
        return response(201, result);
      }

      // 2.2 RECONOCIMIENTO DE ALERTA (PUT /alerts/:id/acknowledge)
      if (paramId && subAction === 'acknowledge' && (method === 'PUT' || method === 'POST')) {
        const updRes = await db.query(`
          UPDATE alerts SET
            current_status = 'EN_ATENCION',
            status = 'EN_ATENCION',
            acknowledged = TRUE,
            acknowledged_at = CURRENT_TIMESTAMP
          WHERE id::text = $1 OR folio = $1
          RETURNING *;
        `, [paramId]);

        if (updRes.rows.length === 0) {
          return response(404, { message: 'Alerta no encontrada.' });
        }

        const alertUuid = updRes.rows[0].id;
        if (callerUserId) {
          await db.query(`
            INSERT INTO alert_tracking (alert_id, user_id, status_changed_to, status, action_notes, notes)
            VALUES ($1, $2, 'EN_ATENCION', 'EN_ATENCION', 'Alerta reconocida por personal de guardia', 'Alerta reconocida por personal de guardia');
          `, [alertUuid, callerUserId]);
        }

        return response(200, updRes.rows[0]);
      }

      // 2.3 LISTADO DE ALERTAS (GET /alerts)
      if (method === 'GET') {
        const sql = `
          SELECT
            a.id,
            a.folio,
            a.event_id,
            a.patient_id,
            a.device_id,
            COALESCE(a.alert_type, a.type) AS alert_type,
            COALESCE(a.type, a.alert_type) AS type,
            a.title,
            COALESCE(a.severity, a.criticality) AS severity,
            COALESCE(a.criticality, a.severity) AS criticality,
            a.clinical_value,
            a.shift_type,
            a.message,
            COALESCE(a.status, a.current_status) AS status,
            COALESCE(a.current_status, a.status) AS current_status,
            a.created_at,
            COALESCE(a.acknowledged, a.acknowledged_at IS NOT NULL) AS acknowledged,
            a.acknowledged_at,
            a.resolved_at,
            p.full_name AS patient_name,
            p.room_number,
            p.floor,
            COALESCE(a.assigned_nurse_id, p.assigned_nurse_id) AS assigned_nurse_id,
            u.full_name AS assigned_nurse_name,
            u.full_name AS assigned_to
          FROM alerts a
          LEFT JOIN patients p ON a.patient_id = p.id
          LEFT JOIN users u ON COALESCE(a.assigned_nurse_id, p.assigned_nurse_id) = u.id
          ORDER BY a.created_at DESC
          LIMIT 200;
        `;
        const res = await db.query(sql);
        return response(200, res.rows);
      }

      // 2.4 CREACIÓN DE ALERTA (POST /alerts)
      if (method === 'POST') {
        const cleanDev = (body.deviceId || body.device_id || '').toString().trim();
        let resolvedPatientId = await resolvePatientUuid(db, body.patientId || body.patient_id, body.patientName);
        if (!resolvedPatientId && cleanDev) {
          resolvedPatientId = await resolvePatientUuid(db, cleanDev);
        }

        if (!resolvedPatientId) {
          return response(400, { message: 'No se pudo asociar la alerta a un paciente registrado válido.' });
        }

        const folio = body.folio || generateFolio('ALT');
        const eventId = body.eventId || body.event_id || null;
        const severity = (body.severity || body.criticality || 'MEDIA').toUpperCase();
        const rawShift = (body.shiftType || getCurrentShift()).toString().toLowerCase().trim();
        const tckShift = ['matutino', 'vespertino', 'nocturno'].includes(rawShift) ? rawShift : 'matutino';
        const tckDeviceId = cleanDev || resolvedPatientId.toString();
        const tckNurseId = (body.nurseId || body.assigned_nurse_id) && isUuid(body.nurseId || body.assigned_nurse_id)
          ? (body.nurseId || body.assigned_nurse_id)
          : null;
        const alertType = body.type || body.alertType || 'VITAL_SIGN';

        const insRes = await db.query(`
          INSERT INTO alerts (
            folio, event_id, patient_id, device_id, type, alert_type, title, criticality, severity,
            shift_type, message, current_status, status, assigned_nurse_id
          ) VALUES (
            $1, $2, $3, $4, $5, $5, $6, $7, $7, $8, $9, 'PENDIENTE', 'PENDIENTE', $10
          )
          RETURNING *;
        `, [
          folio,
          eventId,
          resolvedPatientId,
          tckDeviceId,
          alertType,
          body.title || 'Alerta de Signos Vitales',
          severity,
          tckShift,
          body.message || body.description || 'Parámetro fuera de umbral.',
          tckNurseId,
        ]);

        const createdAlert = insRes.rows[0];

        // Sincronizar creación de ticket operativo
        try {
          const patInfo = await db.query('SELECT full_name, room_number, floor FROM patients WHERE id = $1;', [resolvedPatientId]);
          const tckPatientName = patInfo.rows[0]?.full_name || 'Paciente';
          const tckRoomNumber = patInfo.rows[0]?.room_number || 'Sin hab.';
          const tckFloor = body.floor || patInfo.rows[0]?.floor || 'Piso 1';
          const tckNurseName = body.assignedNurseName || body.assignedTo || null;
          const tckUnassigned = !tckNurseId;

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
            createdAlert.id.toString(),
            body.origin || 'SENSOR',
            eventId,
            resolvedPatientId,
            isUuid(resolvedPatientId) ? resolvedPatientId : null,
            tckPatientName,
            tckRoomNumber,
            tckFloor,
            tckDeviceId,
            alertType,
            body.title || alertType || 'Alerta Clínica',
            body.message || body.description || body.title || 'Evento detectado',
            body.clinicalValue || null,
            severity,
            tckShift,
            tckNurseId,
            tckNurseName,
            tckUnassigned,
          ]);
        } catch (tckErr) {
          console.warn('[POST /alerts] Error sincronizando ticket:', tckErr.message);
        }

        return response(201, createdAlert);
      }

      // 2.5 CAMBIO DE ESTADO DE ALERTA (PUT/PATCH /alerts/:id)
      if ((method === 'PUT' || method === 'PATCH') && paramId) {
        const newStatus = (body.status || 'ATENDIDA').toUpperCase();
        const updRes = await db.query(`
          UPDATE alerts SET
            status = $1,
            current_status = $1,
            acknowledged = CASE WHEN $1 IN ('EN_PROCESO', 'ATENDIDA', 'RESUELTA') THEN TRUE ELSE acknowledged END,
            acknowledged_at = CASE WHEN $1 IN ('EN_PROCESO', 'ATENDIDA', 'RESUELTA') THEN COALESCE(acknowledged_at, CURRENT_TIMESTAMP) ELSE acknowledged_at END,
            resolved_at = CASE WHEN $1 IN ('ATENDIDA', 'RESUELTA') THEN CURRENT_TIMESTAMP ELSE resolved_at END
          WHERE id::text = $2 OR folio = $2
          RETURNING *;
        `, [newStatus, paramId]);

        if (updRes.rows.length === 0) {
          return response(404, { message: 'Alerta no encontrada.' });
        }

        const alertUuid = updRes.rows[0].id;
        if (callerUserId) {
          await db.query(`
            INSERT INTO alert_tracking (alert_id, user_id, status_changed_to, status, action_notes, notes)
            VALUES ($1, $2, $3, $3, $4, $4);
          `, [alertUuid, callerUserId, newStatus, body.notes || `Estado actualizado a ${newStatus}`]);
        }

        return response(200, updRes.rows[0]);
      }
    }

    // =========================================================================
    // 3. RUTAS DE TICKETS (/tickets)
    // =========================================================================
    if (rootResource === 'tickets') {
      // 3.1 AGREGAR NOTA CLÍNICA (POST /tickets/:id/notes)
      if (paramId && subAction === 'notes' && method === 'POST') {
        const noteText = body.text || body.noteText || body.note || '';
        const noteType = body.type || body.noteType || 'general';
        const authorName = body.userName || callerEmail;
        const authorRole = body.userRole || callerRole;

        if (!noteText) {
          return response(400, { message: 'El texto de la nota clínica es obligatorio.' });
        }

        // Resolver UUID del ticket
        const tRes = await db.query('SELECT id, folio FROM tickets WHERE id::text = $1 OR folio = $1 LIMIT 1;', [paramId]);
        if (tRes.rows.length === 0) {
          return response(404, { message: 'Ticket no encontrado.' });
        }
        const ticketUuid = tRes.rows[0].id;

        const insNote = await db.query(`
          INSERT INTO ticket_notes (ticket_id, user_id, user_name, user_role, note_text, note_type)
          VALUES ($1, $2, $3, $4, $5, $6)
          RETURNING *;
        `, [ticketUuid, callerUserId, authorName, authorRole, noteText, noteType]);

        await db.query(`
          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role)
          VALUES ($1, 'NOTA_AGREGADA', $2, $3, $4, $5);
        `, [ticketUuid, `Nota asistencial registrada: "${noteText.slice(0, 80)}"`, callerUserId, authorName, authorRole]);

        return response(201, insNote.rows[0]);
      }

      // 3.2 ACTUALIZACIÓN DE ESTADO Y RESOLUCIÓN (PUT /tickets/:id/status o PUT /tickets/:id)
      if (paramId && (subAction === 'status' || !subAction) && (method === 'PUT' || method === 'PATCH')) {
        const newStatus = (body.status || 'completado').toLowerCase();
        const resNotes = body.resolutionNotes || body.resolution_notes || null;

        const tRes = await db.query('SELECT id, folio, alert_id FROM tickets WHERE id::text = $1 OR folio = $1 LIMIT 1;', [paramId]);
        if (tRes.rows.length === 0) {
          return response(404, { message: 'Ticket no encontrado.' });
        }
        const ticketUuid = tRes.rows[0].id;
        const ticketFolio = tRes.rows[0].folio;

        const upd = await db.query(`
          UPDATE tickets SET
            status = $1,
            resolution_notes = COALESCE($2, resolution_notes),
            completed_at = CASE WHEN $1 = 'completado' THEN CURRENT_TIMESTAMP ELSE completed_at END,
            completed_by_user_id = CASE WHEN $1 = 'completado' THEN $3 ELSE completed_by_user_id END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $4
          RETURNING *;
        `, [newStatus, resNotes, callerUserId, ticketUuid]);

        // Sincronizar alerta relacionada
        const alertStatus = newStatus === 'completado' ? 'ATENDIDA' : (newStatus === 'en_progreso' ? 'EN_ATENCION' : 'PENDIENTE');
        await db.query(`
          UPDATE alerts SET
            status = $1,
            current_status = $1,
            acknowledged = CASE WHEN $1 IN ('EN_ATENCION', 'ATENDIDA') THEN TRUE ELSE acknowledged END,
            acknowledged_at = CASE WHEN $1 IN ('EN_ATENCION', 'ATENDIDA') THEN COALESCE(acknowledged_at, CURRENT_TIMESTAMP) ELSE acknowledged_at END,
            resolved_at = CASE WHEN $1 = 'ATENDIDA' THEN CURRENT_TIMESTAMP ELSE resolved_at END
          WHERE folio = $2 OR id::text = $3;
        `, [alertStatus, ticketFolio, tRes.rows[0].alert_id || '']);

        const actAction = newStatus === 'completado' ? 'COMPLETADO' : 'ACTUALIZADO';
        await db.query(`
          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role)
          VALUES ($1, $2, $3, $4, $5, $6);
        `, [
          ticketUuid,
          actAction,
          `Estado de ticket actualizado a "${newStatus}". ${resNotes ? `Resolución: ${resNotes}` : ''}`,
          callerUserId,
          callerEmail,
          callerRole,
        ]);

        return response(200, upd.rows[0]);
      }

      // 3.3 TRANSFERENCIA DE TURNO (POST /tickets/:id/transfer)
      if (paramId && subAction === 'transfer' && method === 'POST') {
        const { toNurseId, toShiftType, reason } = body;
        const tckRes = await db.query('SELECT * FROM tickets WHERE id::text = $1 OR folio = $1 LIMIT 1;', [paramId]);
        if (tckRes.rows.length === 0) {
          return response(404, { message: 'Ticket no encontrado.' });
        }

        const ticket = tckRes.rows[0];
        const ticketUuid = ticket.id;
        const nurseRes = await db.query('SELECT full_name FROM users WHERE id = $1;', [toNurseId]);
        const toNurseName = body.toNurseName || nurseRes.rows[0]?.full_name || 'Enfermero Asignado';

        const updTck = await db.query(`
          UPDATE tickets SET
            assigned_nurse_id = $1,
            assigned_nurse_name = $2,
            shift_type = COALESCE($3, shift_type),
            is_unassigned = FALSE,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $4
          RETURNING *;
        `, [toNurseId, toNurseName, toShiftType ? toShiftType.toLowerCase() : null, ticketUuid]);

        if (callerUserId && ticket.assigned_nurse_id) {
          await db.query(`
            INSERT INTO ticket_transfers (ticket_id, from_nurse_id, to_nurse_id, reason)
            VALUES ($1, $2, $3, $4);
          `, [ticketUuid, ticket.assigned_nurse_id, toNurseId, reason || 'Transferencia de turno']);
        }

        await db.query(`
          INSERT INTO ticket_activity (ticket_id, action, description, user_id, user_name, user_role)
          VALUES ($1, 'TRANSFERENCIA', $2, $3, $4, $5);
        `, [
          ticketUuid,
          `Ticket transferido a ${toNurseName}. Motivo: ${reason || 'N/A'}`,
          callerUserId,
          callerEmail,
          callerRole,
        ]);

        return response(200, updTck.rows[0]);
      }

      // 3.4 LISTADO DE TICKETS (GET /tickets)
      if (method === 'GET') {
        const ticketsRes = await db.query('SELECT * FROM tickets ORDER BY created_at DESC LIMIT 200;');
        const ticketIds = ticketsRes.rows.map((t) => t.id);

        let notesByTicket = {};
        let transfersByTicket = {};
        let activityByTicket = {};

        if (ticketIds.length > 0) {
          const [notesRes, transfersRes, activityRes] = await Promise.all([
            db.query('SELECT * FROM ticket_notes WHERE ticket_id = ANY($1) ORDER BY created_at ASC;', [ticketIds]),
            db.query('SELECT * FROM ticket_transfers WHERE ticket_id = ANY($1) ORDER BY created_at ASC;', [ticketIds]),
            db.query('SELECT * FROM ticket_activity WHERE ticket_id = ANY($1) ORDER BY created_at ASC;', [ticketIds]),
          ]);

          for (const n of notesRes.rows) {
            if (!notesByTicket[n.ticket_id]) notesByTicket[n.ticket_id] = [];
            notesByTicket[n.ticket_id].push(n);
          }
          for (const tr of transfersRes.rows) {
            if (!transfersByTicket[tr.ticket_id]) transfersByTicket[tr.ticket_id] = [];
            transfersByTicket[tr.ticket_id].push(tr);
          }
          for (const a of activityRes.rows) {
            if (!activityByTicket[a.ticket_id]) activityByTicket[a.ticket_id] = [];
            activityByTicket[a.ticket_id].push(a);
          }
        }

        const enriched = ticketsRes.rows.map((t) => ({
          ...t,
          notes: notesByTicket[t.id] || [],
          transfers: transfersByTicket[t.id] || [],
          activity_log: activityByTicket[t.id] || [],
        }));

        return response(200, enriched);
      }
    }

    // =========================================================================
    // 4. RUTAS DE USUARIOS (/users)
    // =========================================================================
    if (rootResource === 'users') {
      // 4.1 ESTADO / SUSPENSIÓN (PUT /users/:id/status)
      if (paramId && subAction === 'status' && (method === 'PUT' || method === 'POST')) {
        if (callerRole !== 'admin') {
          return response(403, { message: 'Solo el administrador puede suspender o reactivar usuarios.' });
        }
        const isActive = body.is_active !== undefined ? Boolean(body.is_active) : (body.isActive !== undefined ? Boolean(body.isActive) : true);
        const reason = body.suspended_reason || body.reason || null;
        const byWho = body.suspended_by || body.suspendedBy || callerEmail;

        const updUser = await db.query(`
          UPDATE users SET
            is_active = $1,
            suspended_at = CASE WHEN $1 = FALSE THEN CURRENT_TIMESTAMP ELSE NULL END,
            suspended_by = CASE WHEN $1 = FALSE THEN $2 ELSE NULL END,
            suspended_reason = CASE WHEN $1 = FALSE THEN $3 ELSE NULL END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id::text = $4 OR email = $4
          RETURNING id, role_id, email, full_name, phone_number, is_active, suspended_at, suspended_by, suspended_reason;
        `, [isActive, byWho, reason, paramId]);

        if (updUser.rows.length === 0) {
          return response(404, { message: 'Usuario no encontrado.' });
        }

        // Sincronizar con Cognito
        if (cognitoClient && (AdminDisableUserCommand || AdminEnableUserCommand)) {
          const userEmail = updUser.rows[0].email;
          try {
            if (!isActive && AdminDisableUserCommand) {
              await cognitoClient.send(new AdminDisableUserCommand({ UserPoolId: USER_POOL_ID, Username: userEmail }));
            } else if (isActive && AdminEnableUserCommand) {
              await cognitoClient.send(new AdminEnableUserCommand({ UserPoolId: USER_POOL_ID, Username: userEmail }));
            }
          } catch (cogErr) {
            console.warn('[Cognito status sync]:', cogErr.message);
          }
        }

        await db.query(`
          INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
          VALUES ($1, $2, $3, $4, 'user', $5, $6);
        `, [
          callerUserId,
          callerEmail,
          callerRole,
          isActive ? 'REACTIVATE_USER' : 'SUSPEND_USER',
          paramId,
          `${isActive ? 'Reactivación' : 'Suspensión'} de usuario por ${callerEmail}: ${reason || 'Sin motivo'}`,
        ]);

        return response(200, updUser.rows[0]);
      }

      // 4.2 RESTABLECIMIENTO DE CONTRASEÑA (POST /users/:id/reset-password)
      if (paramId && subAction === 'reset-password' && method === 'POST') {
        const targetEmail = body.email || paramId;
        const userRes = await db.query('SELECT id, email, full_name FROM users WHERE id::text = $1 OR email = $2 LIMIT 1;', [paramId, targetEmail]);
        if (userRes.rows.length === 0) {
          return response(404, { message: 'Usuario no encontrado.' });
        }
        const userRec = userRes.rows[0];

        if (cognitoClient && AdminResetUserPasswordCommand) {
          try {
            await cognitoClient.send(new AdminResetUserPasswordCommand({
              UserPoolId: USER_POOL_ID,
              Username: userRec.email,
            }));
          } catch (cogErr) {
            console.warn('[Cognito reset password error]:', cogErr.message);
          }
        }

        await db.query(`
          INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
          VALUES ($1, $2, $3, 'RESET_PASSWORD', 'user', $4, $5);
        `, [callerUserId, callerEmail, callerRole, userRec.id, `Solicitud de restablecimiento de contraseña para ${userRec.email}`]);

        return response(200, {
          success: true,
          message: `Instrucciones de restablecimiento enviadas a ${userRec.email}.`,
        });
      }

      // 4.3 LISTADO DE USUARIOS (GET /users)
      if (method === 'GET') {
        const res = await db.query(`
          SELECT id, role_id, email, full_name, phone_number, is_active, created_at, default_shift, suspended_at, suspended_by, suspended_reason
          FROM users
          ORDER BY created_at DESC;
        `);
        return response(200, res.rows);
      }

      // 4.4 ALTA DE USUARIOS (POST /users)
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
            const cRes = await cognitoClient.send(createCmd);
            cognitoSub = cRes.User?.Attributes?.find((a) => a.Name === 'sub')?.Value;

            if (AdminSetUserPasswordCommand) {
              await cognitoClient.send(new AdminSetUserPasswordCommand({
                UserPoolId: USER_POOL_ID,
                Username: email,
                Password: password,
                Permanent: true,
              }));
            }

            if (AdminAddUserToGroupCommand) {
              await cognitoClient.send(new AdminAddUserToGroupCommand({
                UserPoolId: USER_POOL_ID,
                Username: email,
                GroupName: role,
              })).catch(() => {});
            }
          } catch (cErr) {
            console.warn('[Cognito createUser]:', cErr.message);
          }
        }

        const userId = isUuid(cognitoSub) ? cognitoSub : crypto.randomUUID();

        const insUser = await db.query(`
          INSERT INTO users (id, role_id, email, full_name, phone_number, is_active, default_shift)
          VALUES ($1, $2, $3, $4, $5, TRUE, $6)
          ON CONFLICT (email) DO UPDATE SET
            full_name = EXCLUDED.full_name,
            phone_number = EXCLUDED.phone_number,
            role_id = EXCLUDED.role_id,
            is_active = TRUE,
            default_shift = COALESCE(EXCLUDED.default_shift, users.default_shift),
            updated_at = CURRENT_TIMESTAMP
          RETURNING id, role_id, email, full_name, phone_number, is_active, default_shift;
        `, [userId, role, email, fullName, phone, defaultShift]);

        await db.query(`
          INSERT INTO audit_log (user_id, user_email, user_role, action, entity_type, entity_id, details)
          VALUES ($1, $2, $3, 'CREATE_USER', 'user', $4, $5);
        `, [callerUserId, callerEmail, callerRole, userId, `Alta de usuario clínico: ${fullName} (${role})`]);

        return response(201, insUser.rows[0]);
      }

      // 4.5 ACTUALIZACIÓN GENERAL DE USUARIO (PUT/PATCH /users/:id)
      if ((method === 'PUT' || method === 'PATCH') && paramId) {
        if (callerRole !== 'admin') {
          return response(403, { message: 'Solo el administrador puede modificar datos de usuario.' });
        }

        const { isActive, fullName, phone, phoneNumber, defaultShift, suspendedReason } = body;
        const updUser = await db.query(`
          UPDATE users SET
            is_active = COALESCE($1, is_active),
            full_name = COALESCE($2, full_name),
            phone_number = COALESCE($3, phone_number),
            default_shift = COALESCE($4, default_shift),
            suspended_at = CASE WHEN $1 = FALSE THEN CURRENT_TIMESTAMP WHEN $1 = TRUE THEN NULL ELSE suspended_at END,
            suspended_by = CASE WHEN $1 = FALSE THEN $5 WHEN $1 = TRUE THEN NULL ELSE suspended_by END,
            suspended_reason = CASE WHEN $1 = FALSE THEN $6 WHEN $1 = TRUE THEN NULL ELSE suspended_reason END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id::text = $7 OR email = $7
          RETURNING id, role_id, email, full_name, phone_number, is_active, default_shift;
        `, [
          isActive !== undefined ? Boolean(isActive) : null,
          fullName || null,
          phoneNumber || phone || null,
          defaultShift || null,
          callerEmail,
          suspendedReason || null,
          paramId,
        ]);

        if (updUser.rows.length === 0) {
          return response(404, { message: 'Usuario no encontrado.' });
        }

        return response(200, updUser.rows[0]);
      }

      // 4.6 BAJA ASISTENCIAL (DELETE /users/:id)
      if (method === 'DELETE' && paramId) {
        if (callerRole !== 'admin') {
          return response(403, { message: 'Solo el administrador puede dar de baja usuarios.' });
        }

        await db.query(`
          UPDATE users SET
            is_active = FALSE,
            suspended_at = CURRENT_TIMESTAMP,
            suspended_by = $1,
            suspended_reason = 'Baja asistencial administrativa',
            updated_at = CURRENT_TIMESTAMP
          WHERE id::text = $2 OR email = $2;
        `, [callerEmail, paramId]);

        return response(200, { message: 'Usuario suspendido asistencialmente.', id: paramId });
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
            cm.battery_level,
            cm.measured_at,
            cm.recorded_at,
            COALESCE(cm.measured_at, cm.recorded_at) AS timestamp,
            p.full_name AS patient_name,
            p.full_name AS "patientName"
          FROM clinical_measurements cm
          LEFT JOIN patients p ON cm.patient_id = p.id
          WHERE 1=1
        `;
        const params = [];

        if (devId) {
          params.push(devId);
          sql += ` AND cm.device_id = $${params.length}`;
        } else if (patId && isUuid(patId)) {
          params.push(patId);
          sql += ` AND cm.patient_id = $${params.length}`;
        }

        if (range === 'hoy') {
          sql += " AND COALESCE(cm.measured_at, cm.recorded_at) >= CURRENT_DATE";
        } else if (range === 'semana') {
          sql += " AND COALESCE(cm.measured_at, cm.recorded_at) >= CURRENT_DATE - INTERVAL '7 days'";
        } else if (range === 'mes') {
          sql += " AND COALESCE(cm.measured_at, cm.recorded_at) >= CURRENT_DATE - INTERVAL '30 days'";
        }

        sql += ` ORDER BY COALESCE(cm.measured_at, cm.recorded_at) DESC LIMIT ${limit};`;

        const res = await db.query(sql, params);
        return response(200, res.rows);
      }

      if (method === 'POST') {
        let resolvedPatientId = await resolvePatientUuid(db, body.patientId || body.patient_id, body.patientName);
        if (!resolvedPatientId && body.deviceId) {
          resolvedPatientId = await resolvePatientUuid(db, body.deviceId);
        }

        if (!resolvedPatientId || !isUuid(resolvedPatientId)) {
          return response(400, { message: 'patientId o deviceId válido es obligatorio.' });
        }

        const parsedHr = (body.heartRate !== undefined && body.heartRate !== null && body.heartRate !== '')
          ? Number(body.heartRate)
          : null;
        const parsedTemp = (body.temperature !== undefined && body.temperature !== null && body.temperature !== '')
          ? Number(body.temperature)
          : null;
        const measuredTime = body.timestamp ? new Date(body.timestamp) : new Date();

        const values = [
          resolvedPatientId,
          body.deviceId || null,
          parsedHr,
          parsedTemp,
          Boolean(body.isSimulated),
          measuredTime,
        ];

        const insRes = await db.query(`
          INSERT INTO clinical_measurements (patient_id, device_id, heart_rate, temperature, is_simulated, measured_at, recorded_at)
          VALUES ($1, $2, $3, $4, $5, $6, $6)
          RETURNING *;
        `, values);

        return response(201, insRes.rows[0]);
      }
    }

    // =========================================================================
    // 6. RUTAS DE HORARIOS INSTITUCIONALES (/facility-shifts)
    // =========================================================================
    if (rootResource === 'facility-shifts') {
      if (method === 'GET') {
        const res = await db.query('SELECT * FROM facility_shift_config ORDER BY start_time ASC;');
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
      // 7.1 BAJA DE TURNO (DELETE /nurse-shifts/:id)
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

      // 7.2 LISTADO DE TURNOS (GET /nurse-shifts)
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
          LEFT JOIN users u ON nsa.nurse_id = u.id
          WHERE nsa.active = TRUE
        `;
        const params = [];
        if (nurseFilter && isUuid(nurseFilter)) {
          params.push(nurseFilter);
          sql += ` AND nsa.nurse_id = $${params.length}`;
        }
        if (weekFilter) {
          params.push(weekFilter);
          sql += ` AND nsa.week_start_date = $${params.length}`;
        }
        sql += ' ORDER BY nsa.week_start_date DESC;';

        const res = await db.query(sql, params);
        return response(200, res.rows);
      }

      // 7.3 REGISTRO O ACTUALIZACIÓN DE TURNO (POST /nurse-shifts)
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
      // 8.1 RETIRO DE ASIGNACIÓN (PUT /patient-shift-assignments/:id/withdraw)
      if (paramId && subAction === 'withdraw' && (method === 'PUT' || method === 'POST')) {
        const reason = body.reason || body.withdrawnReason || 'Retiro administrativo de asignación';

        const upd = await db.query(`
          UPDATE patient_shift_assignments SET
            active = FALSE,
            withdrawn_at = CURRENT_TIMESTAMP,
            withdrawn_reason = $1,
            updated_at = CURRENT_TIMESTAMP
          WHERE id::text = $2 OR patient_id = $2
          RETURNING *;
        `, [reason, paramId]);

        return response(200, { success: true, message: 'Asignación retirada exitosamente.', data: upd.rows[0] });
      }

      // 8.2 LISTADO DE ASIGNACIONES (GET /patient-shift-assignments)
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
          LEFT JOIN users u ON psa.nurse_id = u.id
          WHERE psa.active = TRUE
        `;
        const params = [];
        if (nurseFilter && isUuid(nurseFilter)) {
          params.push(nurseFilter);
          sql += ` AND psa.nurse_id = $${params.length}`;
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

        const res = await db.query(sql, params);
        return response(200, res.rows);
      }

      // 8.3 ALTA DE ASIGNACIÓN (POST /patient-shift-assignments)
      if (method === 'POST') {
        const patientDeviceId = (body.patientDeviceId || body.patientId || body.patient_id || '').toString().trim();
        const { patientName, roomNumber, floor, nurseId, shiftType, weekStartDate } = body;

        let resolvedPatientUuid = isUuid(patientDeviceId) ? patientDeviceId : null;
        if (!resolvedPatientUuid && patientDeviceId) {
          resolvedPatientUuid = await resolvePatientUuid(db, patientDeviceId);
        }

        // Desactivar asignación previa activa para el mismo paciente, turno y semana
        await db.query(`
          UPDATE patient_shift_assignments SET
            active = FALSE,
            withdrawn_at = CURRENT_TIMESTAMP,
            withdrawn_reason = 'Reasignación de turno por la administración',
            updated_at = CURRENT_TIMESTAMP
          WHERE (patient_id = $1 OR patient_uuid = $2)
            AND shift_type = $3
            AND week_start_date = $4
            AND active = TRUE;
        `, [patientDeviceId, resolvedPatientUuid, (shiftType || 'matutino').toLowerCase(), weekStartDate || new Date().toISOString().slice(0, 10)]);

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
          nurseId,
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
        `);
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
    // =========================================================================
    if (rootResource === 'dashboard' && paramId === 'metrics' && method === 'GET') {
      const [patientsCount, activeAlertsCount, openTicketsCount, braceletsCount] = await Promise.all([
        db.query('SELECT COUNT(*)::int AS total FROM patients WHERE COALESCE(is_archived, FALSE) = FALSE;'),
        db.query("SELECT COUNT(*)::int AS total FROM alerts WHERE status = 'PENDIENTE' OR current_status = 'PENDIENTE';"),
        db.query("SELECT COUNT(*)::int AS total FROM tickets WHERE status != 'completado' AND status != 'cerrado';"),
        db.query("SELECT COUNT(*)::int AS total FROM bracelets WHERE status = 'ASIGNADO';"),
      ]);

      return response(200, {
        activePatients: patientsCount.rows[0].total,
        pendingAlerts: activeAlertsCount.rows[0].total,
        openTickets: openTicketsCount.rows[0].total,
        assignedBracelets: braceletsCount.rows[0].total,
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

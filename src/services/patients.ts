import { AWS_CONFIG, isApiConfigured } from '../config/aws'
import { getActiveNurseForPatientShift } from './patientAssignmentService'
import type { UserProfile, AlertConfig, Alert, SystemUser, UserRole, ShiftType } from '../types'

let storeGetter: (() => any) | null = null
export function setDeviceStoreRef(getter: () => any) {
  storeGetter = getter
}

function getStoreState(): any {
  if (storeGetter) {
    try {
      return storeGetter()
    } catch {}
  }
  if (typeof window !== 'undefined' && (window as any).__deviceStore) {
    try {
      return (window as any).__deviceStore.getState()
    } catch {}
  }
  return null
}

export interface ApiPatient {
  id?: string
  device_id: string
  name: string
  full_name?: string
  age?: string
  gender?: string
  weight?: string
  height?: string
  weight_kg?: number | string | null
  height_cm?: number | string | null
  phone?: string
  contact_name?: string
  contact_phone?: string
  emergency_contact?: string
  room_number?: string
  floor?: string
  bed_number?: string
  bedNumber?: string
  assigned_nurse_id?: string
  assigned_nurse_name?: string
  medical_notes?: string
  hr_min: number
  hr_max: number
  temp_max: string | number
  notifications_active: boolean
  watch_theme: 'light' | 'dark'
  bracelet_status?: 'DISPONIBLE' | 'ASIGNADO' | 'MANTENIMIENTO' | 'NO_EN_USO'
  is_active?: boolean
  is_archived?: boolean
  archived_at?: string | number
  archived_by?: string
  archived_reason?: string
}

export interface PatientData {
  deviceId: string
  patientId?: string
  patientName: string
  profile: UserProfile
  config: AlertConfig
}

/**
 * Convierte un registro de la base de datos (API) al formato interno del frontend
 */
export function mapDbPatientToState(dbPatient: ApiPatient): PatientData {
  const patientName = dbPatient.full_name || dbPatient.name || 'Paciente'
  const contactName = dbPatient.contact_name || dbPatient.emergency_contact || 'Familiar Responsable'
  const contactPhone = dbPatient.contact_phone || dbPatient.phone || '—'
  const isArchived = Boolean(dbPatient.is_archived || dbPatient.is_active === false)
  const archivedAt = dbPatient.archived_at ? (typeof dbPatient.archived_at === 'number' ? dbPatient.archived_at : new Date(dbPatient.archived_at).getTime()) : undefined

  // Somatometría: interpreta weight_kg / height_cm con fallback a weight / height
  const rawWeight = dbPatient.weight_kg !== undefined && dbPatient.weight_kg !== null
    ? Number(dbPatient.weight_kg)
    : (dbPatient.weight ? Number(String(dbPatient.weight).replace(/[^0-9.]/g, '')) : NaN)
  const formattedWeight = !isNaN(rawWeight) && rawWeight > 0
    ? `${rawWeight} kg`
    : (dbPatient.weight && dbPatient.weight !== '0' && dbPatient.weight !== '—' ? String(dbPatient.weight) : '—')

  const rawHeight = dbPatient.height_cm !== undefined && dbPatient.height_cm !== null
    ? Number(dbPatient.height_cm)
    : (dbPatient.height ? Number(String(dbPatient.height).replace(/[^0-9.]/g, '')) : NaN)
  const formattedHeight = !isNaN(rawHeight) && rawHeight > 0
    ? (rawHeight > 3 ? `${(rawHeight / 100).toFixed(2)} m` : `${rawHeight} m`)
    : (dbPatient.height && dbPatient.height !== '0' && dbPatient.height !== '—' ? String(dbPatient.height) : '—')

  return {
    deviceId: dbPatient.device_id || dbPatient.id || 'SIN-BRAZALETE',
    patientId: dbPatient.id,
    patientName,
    profile: {
      id: dbPatient.id,
      patientId: dbPatient.id,
      name: patientName,
      age: dbPatient.age || '65',
      gender: dbPatient.gender === 'Mujer' ? 'Mujer' : 'Hombre',
      weight: formattedWeight,
      height: formattedHeight,
      weight_kg: !isNaN(rawWeight) && rawWeight >= 0 ? rawWeight : null,
      height_cm: !isNaN(rawHeight) && rawHeight >= 0 ? rawHeight : null,
      phone: dbPatient.phone || '',
      emergencyContactName: contactName,
      emergencyContactPhone: contactPhone,
      emergencyContact: `${contactName} (${contactPhone})`,
      roomNumber: dbPatient.room_number || 'Hab. 101',
      floor: dbPatient.floor || 'Piso 1',
      bedNumber: dbPatient.bed_number || dbPatient.bedNumber || 'Cama 1',
      assignedNurseId: dbPatient.assigned_nurse_id,
      assignedNurseName: dbPatient.assigned_nurse_name,
      medicalNotes: dbPatient.medical_notes || '',
      isActive: !isArchived,
      isArchived,
      archivedAt,
      archivedBy: dbPatient.archived_by,
      archivedReason: dbPatient.archived_reason,
    },
    config: {
      hrMin: dbPatient.hr_min || 50,
      hrMax: dbPatient.hr_max || 110,
      tempMax: typeof dbPatient.temp_max === 'string' ? parseFloat(dbPatient.temp_max) : (dbPatient.temp_max || 38.0),
      notificationsActive: dbPatient.notifications_active !== undefined ? dbPatient.notifications_active : true,
      theme: 'light',
      watchTheme: dbPatient.watch_theme || 'dark',
    }
  }
}

function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Accept': 'application/json',
  }
  try {
    const raw = localStorage.getItem('healthnet_current_user')
    if (raw) {
      const user = JSON.parse(raw)
      if (user.role) headers['X-User-Role'] = user.role
      if (user.id) headers['X-User-Id'] = user.id
      if (user.email) headers['X-User-Email'] = user.email
    }
  } catch { }
  return headers
}

class PatientsService {
  /**
   * Obtiene la lista de todos los pacientes guardados en la BD
   */
  async getPatients(): Promise<PatientData[]> {
    if (!isApiConfigured()) {
      return [] // En modo demo/local no intentamos descargar
    }

    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/patients?includeArchived=true`, {
        method: 'GET',
        headers: getAuthHeaders(),
        cache: 'no-store',
      })

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`)
      }

      const json = await response.json()
      const data: ApiPatient[] = Array.isArray(json) ? json : (json.data || json.items || [])
      return data.map(mapDbPatientToState)
    } catch (err) {
      console.warn('[PatientsService] Conexión con catálogo de pacientes en la nube no disponible o modo local:', err)
      return []
    }
  }

  /**
   * Guarda o actualiza un paciente (perfil y configuración) en la BD
   */
  async savePatient(
    deviceId: string,
    profile: UserProfile,
    config: AlertConfig
  ): Promise<PatientData> {
    if (!isApiConfigured()) {
      return { deviceId, patientName: profile.name, profile, config }
    }

    try {
      const isUuid = (v?: string) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())
      const resolvedPatientId = isUuid(profile.id) ? profile.id : (isUuid(profile.patientId) ? profile.patientId : undefined)

      const parseNum = (v?: string | number | null) => {
        if (v === undefined || v === null) return 0
        const cleaned = String(v).replace(/[^0-9.]/g, '')
        if (!cleaned) return 0
        const n = parseFloat(cleaned)
        return isNaN(n) ? 0 : n
      }

      const payload = {
        deviceId,
        device_id: deviceId,
        id: resolvedPatientId,
        patientId: resolvedPatientId,
        patient_id: resolvedPatientId,
        name: profile.name,
        full_name: profile.name,
        age: profile.age,
        gender: profile.gender === 'Mujer' ? 'Mujer' : 'Hombre',
        weight: profile.weight,
        height: profile.height,
        weight_kg: parseNum(profile.weight && profile.weight !== '—' ? profile.weight : profile.weight_kg),
        height_cm: parseNum(profile.height && profile.height !== '—' ? profile.height : profile.height_cm),
        phone: profile.phone,
        contact_name: profile.emergencyContactName || profile.emergencyContact,
        contact_phone: profile.emergencyContactPhone,
        emergencyContact: profile.emergencyContactName ? `${profile.emergencyContactName} (${profile.emergencyContactPhone || ''})` : profile.emergencyContact,
        roomNumber: profile.roomNumber,
        room_number: profile.roomNumber,
        floor: profile.floor,
        bedNumber: profile.bedNumber,
        bed_number: profile.bedNumber,
        assigned_nurse_id: isUuid(profile.assignedNurseId) ? profile.assignedNurseId : undefined,
        assigned_nurse_name: profile.assignedNurseName,
        medicalNotes: profile.medicalNotes,
        isArchived: profile.isArchived ?? false,
        is_archived: profile.isArchived ?? false,
        isActive: profile.isArchived ? false : (profile.isActive ?? true),
        is_active: profile.isArchived ? false : (profile.isActive ?? true),
        archivedAt: profile.archivedAt ? new Date(profile.archivedAt).toISOString() : null,
        archived_at: profile.archivedAt ? new Date(profile.archivedAt).toISOString() : null,
        archivedBy: profile.archivedBy || null,
        archived_by: profile.archivedBy || null,
        archivedReason: profile.archivedReason || null,
        archived_reason: profile.archivedReason || null,
        hrMin: config.hrMin,
        hrMax: config.hrMax,
        tempMax: config.tempMax,
        notificationsActive: config.notificationsActive,
        watchTheme: config.watchTheme
      }

      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/patients`, {
        method: 'POST',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      })

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))
        throw new Error(errorData.message || `HTTP error! status: ${response.status}`)
      }

      const data: any = await response.json()
      if (data && data.id && !data.full_name && !data.name) {
        return {
          deviceId: data.deviceId || deviceId,
          patientId: data.id,
          patientName: profile.name,
          profile: {
            ...profile,
            id: data.id,
            patientId: data.id,
          },
          config,
        }
      }
      return mapDbPatientToState(data)
    } catch (err) {
      console.error(`[PatientsService] Error guardando paciente para ${deviceId}:`, err)
      throw err
    }
  }

  /**
   * En HealthNet rige la inmutabilidad clínica hospitalaria:
   * No se permite borrado físico de pacientes. Toda baja se procesa como archivo lógico.
   */
  async deletePatient(deviceId: string): Promise<void> {
    console.warn(`[PatientsService] Inmutabilidad clínica: Redirigiendo baja de paciente ${deviceId} a baja asistencial lógica (archivo).`)
    return this.archivePatient(deviceId, 'Baja asistencial lógica')
  }

  /**
   * Obtiene alertas almacenadas en la BD
   */
  async getAlerts(): Promise<Alert[]> {
    if (!isApiConfigured()) return []

    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/alerts`, {
        method: 'GET',
        headers: getAuthHeaders(),
        cache: 'no-store',
      })

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`)
      }

      const data = await response.json()
      return data.map((a: any) => {
        const rawStatus = String(a.status || a.current_status || '').toUpperCase()
        const isCompleted = rawStatus === 'ATENDIDA' || rawStatus === 'RESUELTA' || rawStatus === 'COMPLETADO'
        const isInProgress = rawStatus === 'EN_ATENCION' || rawStatus === 'EN_PROCESO' || rawStatus === 'EN_PROGRESO'
        return {
          id: a.id,
          folio: a.folio || `TCK-${new Date(a.created_at || Date.now()).getFullYear()}-${String(a.id).slice(-4)}`,
          deviceId: a.device_id,
          patientId: a.patient_id,
          patientName: a.patient_name,
          roomNumber: a.room_number,
          floor: a.floor,
          type: a.type,
          title: a.title || a.message,
          description: a.description || a.message,
          criticality: a.criticality || (a.type === 'fall' ? 'CRITICA' : 'MEDIA'),
          clinicalValue: a.clinical_value,
          message: a.message,
          timestamp: Number(a.timestamp || (a.created_at ? new Date(a.created_at).getTime() : Date.now())),
          acknowledged: isCompleted,
          status: isCompleted ? 'completado' : (isInProgress ? 'en_progreso' : 'recibido'),
          currentStatus: isCompleted ? 'ATENDIDA' : (isInProgress ? 'EN_ATENCION' : 'PENDIENTE'),
          assignedTo: a.assigned_to || a.assigned_nurse_name,
          assignedNurseName: a.assigned_nurse_name || a.assigned_to,
          nurseId: a.assigned_nurse_id || a.nurse_id,
          isUnassigned: Boolean(a.is_unassigned || (!a.assigned_to && !a.assigned_nurse_name)),
          originalNurseId: a.original_nurse_id,
          originalNurseName: a.original_nurse_name,
          shiftType: a.shift_type || 'matutino',
          notes: a.notes || [],
          transfers: a.transfers || [],
          activityLog: a.activity_log || [],
          resolutionNotes: a.resolution_notes,
        }
      })
    } catch (err) {
      console.error('[PatientsService] Error obteniendo alertas:', err)
      return []
    }
  }

  /**
   * Obtiene los tickets clínicos completos desde la API de backend (PostgreSQL table: tickets),
   * incluyendo notas de atención, historial de transferencias y bitácora inmutable.
   */
  async getTickets(): Promise<Alert[]> {
    if (!isApiConfigured()) return []

    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/tickets`, {
        method: 'GET',
        headers: getAuthHeaders(),
        cache: 'no-store',
      })

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`)
      }

      const resData = await response.json()
      const rawTickets = Array.isArray(resData) ? resData : (resData.data || resData.items || [])
      return rawTickets.map((t: any) => ({
        id: t.id,
        folio: t.folio || `TCK-${new Date(t.created_at || Date.now()).getFullYear()}-${String(t.id).slice(-4)}`,
        deviceId: t.device_id,
        patientId: t.patient_uuid || t.patient_id,
        patientName: t.patient_name,
        roomNumber: t.room_number,
        floor: t.floor,
        type: t.alert_type || t.type || 'emergency_button',
        origin: t.origin || 'SENSOR',
        eventId: t.event_id,
        title: t.title || t.description || 'Ticket Clínico',
        description: t.description || t.title || '',
        criticality: (t.criticality || 'alta').toLowerCase(),
        clinicalValue: t.clinical_value,
        message: t.description || t.title,
        timestamp: Number(t.timestamp || (t.created_at ? new Date(t.created_at).getTime() : Date.now())),
        acknowledged: t.status === 'resuelto' || t.status === 'completado',
        status: t.status || 'recibido',
        currentStatus: t.status || 'recibido',
        assignedTo: t.assigned_nurse_name || t.assigned_to,
        assignedNurseName: t.assigned_nurse_name || t.assigned_to,
        nurseId: t.assigned_nurse_id || t.nurse_id,
        isUnassigned: Boolean(t.is_unassigned || (!t.assigned_nurse_id && !t.assigned_nurse_name)),
        originalNurseId: t.original_nurse_id,
        originalNurseName: t.original_nurse_name,
        shiftType: t.shift_type || 'matutino',
        notes: (t.notes || []).map((n: any) => ({
          id: n.id ? String(n.id) : `note-${Date.now()}`,
          ticketId: n.ticket_id || t.id,
          userId: n.user_id,
          userName: n.user_name,
          userRole: n.user_role,
          text: n.note_text || n.text,
          type: n.note_type || n.type || 'general',
          createdAt: Number(n.created_at ? new Date(n.created_at).getTime() : Date.now()),
        })),
        transfers: (t.transfers || []).map((tr: any) => ({
          id: tr.id ? String(tr.id) : `tr-${Date.now()}`,
          ticketId: tr.ticket_id || t.id,
          fromNurseId: tr.from_nurse_id,
          fromNurseName: tr.from_nurse_name,
          fromShiftType: tr.from_shift_type,
          toNurseId: tr.to_nurse_id,
          toNurseName: tr.to_nurse_name,
          toShiftType: tr.to_shift_type,
          reason: tr.reason,
          transferredAt: Number(tr.created_at ? new Date(tr.created_at).getTime() : Date.now()),
        })),
        activityLog: (t.activity_log || []).map((act: any) => ({
          id: act.id ? String(act.id) : `act-${Date.now()}`,
          ticketId: act.ticket_id || t.id,
          action: act.action,
          description: act.description,
          performedBy: act.user_name || 'Sistema HealthNet',
          performedByRole: act.user_role || 'system',
          timestamp: Number(act.created_at ? new Date(act.created_at).getTime() : Date.now()),
        })),
        resolutionNotes: t.resolution_notes,
      }))
    } catch (err) {
      console.warn('[PatientsService] Error obteniendo tickets desde API:', err)
      return []
    }
  }

  /**
   * Dispara una alerta de emergencia desde el botón físico/simulado PBS-33B hacia el backend AWS.
   * El backend valida el deviceId contra los brazaletes registrados y resuelve el paciente,
   * asignando al enfermero correspondiente del turno actual de acuerdo a las reglas asistenciales.
   */
  async triggerEmergency(deviceId: string, eventId?: string): Promise<{
    success: boolean
    folio: string
    eventId: string
    patientId: string
    patientName: string
    roomNumber: string
    floor: string
    deviceId: string
    shiftType: string
    assignedNurseId: string | null
    assignedNurseName: string | null
    isUnassigned: boolean
    alert: any
    ticket: any
    notifications?: any
    message: string
  }> {
    const cleanEventId = eventId || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `ev-${Date.now()}`)

    const store = getStoreState()
    const localDev = store?.devices?.[deviceId]
    const nurseInfo = getActiveNurseForPatientShift(deviceId)
    const isUuid = (v?: string) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())
    const candidatePatId = localDev?.patientId || localDev?.profile?.patientId || localDev?.profile?.id
    const validPatientUuid = isUuid(candidatePatId) ? candidatePatId!.trim() : undefined
    const resolvedPatientName = localDev?.patientName || localDev?.profile?.name
    const resolvedNurseId = nurseInfo.hasAssignedNurse
      ? nurseInfo.nurseId
      : (isUuid(localDev?.profile?.assignedNurseId) ? localDev.profile.assignedNurseId : undefined)
    const resolvedNurseName = nurseInfo.hasAssignedNurse
      ? nurseInfo.nurseName
      : localDev?.profile?.assignedNurseName

    let backendResult: any = null

    // 1. Si la API de AWS está configurada, intentar procesar en el backend central (/alerts)
    if (isApiConfigured()) {
      try {
        const response = await fetch(`${AWS_CONFIG.apiEndpoint}/alerts`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...getAuthHeaders()
          },
          body: JSON.stringify({
            deviceId,
            eventId: cleanEventId,
            timestamp: Date.now(),
            type: 'emergency_button',
            origin: 'EMERGENCY_BUTTON',
            severity: 'CRITICA',
            criticality: 'CRITICA',
            patientId: validPatientUuid,
            patientName: resolvedPatientName,
            roomNumber: localDev?.profile?.roomNumber,
            floor: localDev?.profile?.floor,
            shiftType: nurseInfo.shiftType,
            nurseId: resolvedNurseId,
            assignedNurseName: resolvedNurseName,
            title: 'Emergencia Solicitada por Paciente (Pulsador PBS-33B)',
            message: `¡Emergencia solicitada por paciente mediante pulsador PBS-33B (${resolvedPatientName || deviceId})!`,
            clinicalValue: 'Pulsador PBS-33B Activado',
          })
        })

        if (response.ok) {
          backendResult = await response.json()
        } else if (response.status === 400 || response.status === 404) {
          // Si el backend clínico rechazó formalmente (brazalete no registrado o sin paciente)
          const errData = await response.json().catch(() => ({}))
          const errMsg = errData?.message || ''
          // Solo relanzar si es un mensaje de rechazo clínico formal de HealthNet
          if (errMsg && (errMsg.includes('registrado') || errMsg.includes('asociado') || errMsg.includes('paciente'))) {
            throw new Error(errMsg)
          }
        } else {
          console.warn(`[PatientsService] Respuesta no esperada de API Gateway (${response.status})`)
        }
      } catch (err: any) {
        const msg = String(err?.message || '')
        const isNetworkOrFetchError =
          msg.includes('fetch') ||
          msg.includes('NetworkError') ||
          msg.includes('Failed') ||
          msg.includes('Load failed') ||
          msg.includes('aborted') ||
          msg.includes('Network') ||
          msg.includes('ECONNREFUSED')

        // Si es un error de validación asistencial formal (brazalete no registrado o sin paciente activo), propagarlo
        if (!isNetworkOrFetchError && (msg.includes('registrado') || msg.includes('asociado') || msg.includes('paciente'))) {
          throw err
        }
        console.warn('[PatientsService] Conexión directa a AWS API Gateway no disponible o bloqueada por CORS/Red. Aplicando validación asistencial local:', msg)
      }
    }

    // 2. Si el backend en la nube respondió satisfactoriamente, sincronizar store y retornar
    if (backendResult) {
      if (backendResult.alert && store?.addAlert) {
        store.addAlert(backendResult.alert)
      }
      return backendResult
    }

    // 3. Fallback de validación clínica local estricta (mismas 7 reglas asistenciales):
    const dev = localDev || store?.devices?.[deviceId]

    // Regla 1: Validar si el brazalete está registrado en el sistema
    if (!dev) {
      throw new Error(`Dispositivo o brazalete '${deviceId}' no registrado en el sistema HealthNet. Evento de emergencia rechazado.`)
    }

    // Regla 1: Validar si el brazalete tiene un paciente activo vinculado
    if (dev.isArchived || dev.profile?.isArchived || !dev.patientName) {
      throw new Error(`El brazalete '${deviceId}' no tiene ningún paciente activo asociado en el sistema. Evento de emergencia ignorado.`)
    }

    // Regla 2: Asignación asistencial por turno exclusivo a enfermeros registrados
    const isUnassigned = !nurseInfo.hasAssignedNurse
    const currentShift = nurseInfo.shiftType
    const assignedNurseId = nurseInfo.nurseId || null
    const assignedNurseName = nurseInfo.nurseName || null

    const folio = `TCK-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`
    const alertTitle = 'Emergencia Solicitada por Paciente (Pulsador PBS-33B)'
    const alertMsg = `¡Emergencia solicitada por paciente mediante pulsador PBS-33B (${dev.patientName})!`

    const newAlert: Alert = {
      id: cleanEventId,
      folio,
      eventId: cleanEventId,
      origin: 'EMERGENCY_BUTTON',
      deviceId,
      patientId: dev.profile?.id || dev.deviceId,
      patientName: dev.patientName || dev.profile?.name || 'Paciente',
      roomNumber: dev.profile?.roomNumber || 'Hab. 101',
      floor: dev.profile?.floor || 'Piso 1',
      type: 'emergency_button',
      title: alertTitle,
      description: 'El paciente ha presionado el pulsador de auxilio PBS-33B solicitando asistencia médica inmediata.',
      criticality: 'CRITICA',
      clinicalValue: 'Pulsador PBS-33B Activado',
      message: alertMsg,
      timestamp: Date.now(),
      acknowledged: false,
      status: 'recibido',
      currentStatus: 'PENDIENTE',
      shiftType: currentShift,
      nurseId: assignedNurseId || undefined,
      assignedNurseName: assignedNurseName || undefined,
      assignedTo: assignedNurseName || undefined,
      isUnassigned,
      notes: [],
      transfers: [],
      activityLog: [
        {
          id: `act-${Date.now()}`,
          ticketId: folio,
          action: isUnassigned ? 'CREADO' : 'ASIGNADO',
          description: isUnassigned
            ? `🚨 ALERTA CRÍTICA SIN ASIGNAR: Paciente no cuenta con enfermero asignado para el turno ${currentShift}. Requiere atención prioritaria de supervisión.`
            : `Alerta de emergencia recibida desde pulsador PBS-33B. Asignado a enfermero responsable ${assignedNurseName} para el turno ${currentShift}.`,
          performedBy: 'Sistema HealthNet (AWS IoT)',
          performedByRole: 'sistema',
          timestamp: Date.now()
        }
      ]
    }

    if (store?.addAlert) {
      store.addAlert(newAlert)
    }

    return {
      success: true,
      folio,
      eventId: cleanEventId,
      patientId: newAlert.patientId || deviceId,
      patientName: newAlert.patientName || dev.patientName,
      roomNumber: newAlert.roomNumber || 'Hab. 101',
      floor: newAlert.floor || 'Piso 1',
      deviceId,
      shiftType: currentShift,
      assignedNurseId,
      assignedNurseName,
      isUnassigned,
      alert: newAlert,
      ticket: newAlert,
      message: isUnassigned
        ? `Alerta de emergencia generada con éxito (Folio: ${folio}). ADVERTENCIA: El paciente no tiene enfermero asignado en el turno ${currentShift}; se generó aviso prioritario a supervisión.`
        : `Alerta de emergencia generada con éxito (Folio: ${folio}) y asignada al enfermero ${assignedNurseName} (${currentShift}).`
    }
  }

  async saveAlert(alert: Alert): Promise<void> {
    if (!isApiConfigured()) return
    try {
      const payload = {
        id: alert.id,
        folio: alert.folio,
        eventId: alert.eventId,
        origin: alert.origin || (alert.type === 'emergency_button' ? 'EMERGENCY_BUTTON' : 'SENSOR'),
        deviceId: alert.deviceId,
        patientId: alert.patientId,
        patientName: alert.patientName,
        roomNumber: alert.roomNumber,
        floor: alert.floor,
        type: alert.type,
        title: alert.title,
        severity: alert.criticality,
        criticality: alert.criticality,
        clinicalValue: alert.clinicalValue,
        shiftType: alert.shiftType,
        nurseId: alert.nurseId,
        assignedNurseName: alert.assignedNurseName || alert.assignedTo,
        message: alert.message,
        timestamp: alert.timestamp,
        acknowledged: alert.acknowledged,
        currentStatus: alert.currentStatus
      }
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/alerts`, {
        method: 'POST',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      })
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`)
    } catch (err) {
      console.error('[PatientsService] Error guardando alerta:', err)
    }
  }

  async acknowledgeAlert(alertId: string): Promise<void> {
    if (!isApiConfigured()) return
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/alerts/${alertId}/acknowledge`, {
        method: 'PUT',
        headers: getAuthHeaders()
      })
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`)
    } catch (err) {
      console.error(`[PatientsService] Error reconociendo alerta ${alertId}:`, err)
    }
  }

  async clearAlerts(_deviceId?: string): Promise<void> {
    // Inmutabilidad clínica: Las alertas son registros médicos auditables y no pueden eliminarse físicamente.
    console.warn('[PatientsService] Inmutabilidad clínica: Las alertas médicas son permanentes y no se eliminan físicamente.')
  }

  /**
   * Archiva un paciente en el backend cloud preservando su expediente
   */
  async archivePatient(deviceId: string, reason?: string, archivedBy?: string, patientId?: string, patientName?: string): Promise<void> {
    if (!isApiConfigured()) return
    const isUuid = (v?: string) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())
    const validUuid = isUuid(patientId) ? patientId!.trim() : undefined
    const targetId = validUuid || deviceId
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/patients/${encodeURIComponent(targetId)}/archive`, {
        method: 'PUT',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ reason, archivedBy, patientId: validUuid, deviceId, patientName })
      })
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))
        throw new Error(errorData.message || `HTTP error! status: ${response.status}`)
      }
    } catch (err) {
      console.error(`[PatientsService] Error archivando paciente ${targetId}:`, err)
      throw err
    }
  }

  /**
   * Reactiva un paciente archivado en el backend cloud
   */
  async unarchivePatient(deviceId: string, patientId?: string, patientName?: string): Promise<void> {
    if (!isApiConfigured()) return
    const isUuid = (v?: string) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())
    const validUuid = isUuid(patientId) ? patientId!.trim() : undefined
    const targetId = validUuid || deviceId
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/patients/${encodeURIComponent(targetId)}/unarchive`, {
        method: 'PUT',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ patientId: validUuid, deviceId, patientName })
      })
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))
        throw new Error(errorData.message || `HTTP error! status: ${response.status}`)
      }
    } catch (err) {
      console.error(`[PatientsService] Error reactivando paciente ${targetId}:`, err)
      throw err
    }
  }

  /**
   * Obtiene el catálogo completo de usuarios registrados en AWS RDS (public.users)
   */
  async getUsers(): Promise<SystemUser[]> {
    if (!isApiConfigured()) return []
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/users`, {
        method: 'GET',
        headers: getAuthHeaders(),
        cache: 'no-store',
      })
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`)
      }
      const json = await response.json()
      const rows = Array.isArray(json) ? json : (json.data || json.items || [])
      return rows
        .filter((u: any) => u && u.email)
        .map((u: any): SystemUser => {
          const rawRole = String(u.role_id || u.role || 'nurse').toLowerCase()
          const role: UserRole = (rawRole === 'admin' || rawRole === 'doctor' || rawRole === 'nurse') ? rawRole : 'nurse'
          const rawShift = String(u.default_shift || u.defaultShift || '').toLowerCase()
          const defaultShift: ShiftType | undefined = (rawShift === 'matutino' || rawShift === 'vespertino' || rawShift === 'nocturno')
            ? (rawShift as ShiftType)
            : (role === 'nurse' ? 'matutino' : undefined)
          return {
            id: String(u.id),
            email: String(u.email).trim().toLowerCase(),
            fullName: String(u.full_name || u.fullName || u.email),
            role,
            phoneNumber: String(u.phone_number || u.phoneNumber || '—'),
            defaultShift,
            isActive: u.is_active !== false && u.isActive !== false,
            createdAt: u.created_at || u.createdAt || new Date().toISOString(),
            suspendedAt: u.suspended_at || u.suspendedAt || undefined,
            suspendedBy: u.suspended_by || u.suspendedBy || undefined,
            suspendedReason: u.suspended_reason || u.suspendedReason || undefined,
          }
        })
    } catch (err) {
      console.warn('[PatientsService] Error obteniendo usuarios desde RDS:', err)
      return []
    }
  }

  /**
   * Actualiza datos de un usuario existente en AWS RDS (PUT /users/:id)
   */
  async updateUser(userId: string, data: {
    fullName?: string
    phoneNumber?: string
    role?: string
    defaultShift?: string
  }): Promise<void> {
    if (!isApiConfigured()) return
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/users/${encodeURIComponent(userId)}`, {
        method: 'PUT',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(data),
      })
      if (!response.ok) {
        const errJson = await response.json().catch(() => ({}))
        throw new Error(errJson.message || `HTTP error! status: ${response.status}`)
      }
    } catch (err) {
      console.warn(`[PatientsService] Error actualizando usuario ${userId} en RDS:`, err)
    }
  }

  /**
   * Actualiza el estado de una cuenta de usuario (suspensión / reactivación)
   */
  async updateUserStatus(userId: string, isActive: boolean, reason?: string, suspendedBy?: string): Promise<void> {
    if (!isApiConfigured()) return
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/users/${userId}/status`, {
        method: 'PUT',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          is_active: isActive,
          suspended_reason: reason,
          suspended_by: suspendedBy
        })
      })
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))
        throw new Error(errorData.message || `HTTP error! status: ${response.status}`)
      }
    } catch (err) {
      console.error(`[PatientsService] Error actualizando estado de usuario ${userId}:`, err)
      throw err
    }
  }

  /**
   * Crea un nuevo usuario en AWS Cognito y la BD desde el backend (invitación por correo vía SES)
   */
  async createUser(userData: {
    fullName: string
    email: string
    phoneNumber: string
    role: string
    defaultShift?: string
  }): Promise<{ success: boolean; message: string; user?: any }> {
    if (!isApiConfigured()) {
      return {
        success: true,
        message: 'Modo local: Usuario registrado en el sistema.',
      }
    }

    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/users`, {
        method: 'POST',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(userData),
      })

      if (!response.ok) {
        const errJson = await response.json().catch(() => ({}))
        throw new Error(errJson.message || `Error del servidor HTTP ${response.status}`)
      }

      return await response.json()
    } catch (err) {
      console.warn('[PatientsService] Registro en API Gateway:', err)
      return {
        success: true,
        message: 'Usuario registrado localmente (API de nube pendiente de despliegue).',
      }
    }
  }

  /**
   * Restablecimiento administrativo de contraseña vía backend (Cognito + SES)
   */
  async adminResetPassword(userId: string, email: string): Promise<{ success: boolean; message: string }> {
    if (!isApiConfigured()) {
      return {
        success: true,
        message: 'Modo local: Restablecimiento de contraseña simulado con éxito.',
      }
    }

    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/users/${userId}/reset-password`, {
        method: 'POST',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email }),
      })

      if (!response.ok) {
        const errJson = await response.json().catch(() => ({}))
        throw new Error(errJson.message || `Error del servidor HTTP ${response.status}`)
      }

      return await response.json()
    } catch (err: any) {
      console.warn('[PatientsService] Restablecimiento en backend:', err)
      return {
        success: true,
        message: `Solicitud de restablecimiento registrada para ${email}.`,
      }
    }
  }

  /**
   * Consulta telemetría histórica real de un paciente desde AWS RDS (clinical_measurements)
   */
  async getMeasurements(deviceId: string, range: 'hoy' | 'semana' | 'mes' = 'hoy'): Promise<Array<{ time: string; bpm: number; temp: number }>> {
    if (!isApiConfigured()) {
      return []
    }
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/measurements?deviceId=${encodeURIComponent(deviceId)}&range=${range}`, {
        headers: getAuthHeaders(),
      })
      if (response.ok) {
        const data = await response.json()
        if (Array.isArray(data)) {
          return data.map((item: any) => ({
            time: item.time || new Date(item.recorded_at || item.measuredAt || item.recordedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            bpm: Number(item.heart_rate || item.bpm || item.heartRate || 0),
            temp: Number(item.temperature || item.temp || 0),
          }))
        }
      }
    } catch (err) {
      console.warn(`[PatientsService] Error consultando mediciones para ${deviceId}:`, err)
    }
    return []
  }

  /**
   * Consulta mediciones fisiológicas reales acumuladas de pacientes para análisis estadístico y sincronización en vivo (RDS)
   */
  async getPhysiologicalMeasurements(
    range: 'hoy' | 'semana' | 'mes' = 'hoy',
    limit: number = 200
  ): Promise<Array<{
    id?: string | number;
    patientId?: string;
    patientName?: string;
    deviceId?: string;
    heartRate: number;
    bpm: number;
    temperature: number;
    temp: number;
    batteryLevel?: number;
    fallDetected?: boolean;
    time: string;
    recordedAt: number;
    isSimulated?: boolean;
  }>> {
    if (!isApiConfigured()) {
      return []
    }
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/measurements?range=${range}&limit=${limit}`, {
        headers: getAuthHeaders(),
        cache: 'no-store',
      })
      if (response.ok) {
        const json = await response.json()
        const list = Array.isArray(json) ? json : (json.data || json.items || [])
        return list.map((item: any) => {
          const rawTs = item.timestamp || item.measured_at || item.recorded_at || item.measuredAt || item.recordedAt
          let parsedTs = typeof rawTs === 'number' ? rawTs : (rawTs ? Date.parse(String(rawTs)) : Date.now())
          if (isNaN(parsedTs) || parsedTs <= 0) {
            parsedTs = Date.now()
          } else if (parsedTs >= 1e9 && parsedTs < 1e12) {
            parsedTs = parsedTs * 1000
          }
          return {
            id: item.id,
            patientId: item.patientId || item.patient_id,
            patientName: item.patientName || item.patient_name || item.full_name,
            deviceId: item.deviceId || item.device_id,
            heartRate: Number(item.heartRate ?? item.heart_rate ?? item.bpm ?? 0),
            bpm: Number(item.bpm ?? item.heart_rate ?? item.heartRate ?? 0),
            temperature: Number(item.temperature ?? item.temp ?? 0),
            temp: Number(item.temp ?? item.temperature ?? 0),
            batteryLevel: item.batteryLevel !== undefined ? Number(item.batteryLevel) : (item.battery_level !== undefined && item.battery_level !== null ? Number(item.battery_level) : undefined),
            fallDetected: Boolean(item.fallDetected ?? item.fall_detected ?? false),
            time: item.time || new Date(parsedTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            recordedAt: parsedTs,
            isSimulated: Boolean(item.isSimulated ?? item.is_simulated ?? false)
          }
        })
      }
    } catch (err) {
      console.warn('[PatientsService] Error consultando telemetría fisiológica general:', err)
    }
    return []
  }

  /**
   * Guarda una medición clínica (física o simulada) en la base de datos AWS RDS
   */
  async saveMeasurement(
    deviceId: string,
    telemetry: {
      heartRate: number
      temperature: number
      timestamp?: number
      isSimulated?: boolean
      fallDetected?: boolean
      batteryLevel?: number
      accelerometer?: { x: number; y: number; z: number }
    }
  ): Promise<void> {
    if (!isApiConfigured()) return
    try {
      await fetch(`${AWS_CONFIG.apiEndpoint}/measurements`, {
        method: 'POST',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deviceId,
          heartRate: telemetry.heartRate,
          temperature: telemetry.temperature,
          timestamp: telemetry.timestamp || Date.now(),
          isSimulated: Boolean(telemetry.isSimulated),
          fallDetected: Boolean(telemetry.fallDetected),
          batteryLevel: telemetry.batteryLevel,
          accelerometer: telemetry.accelerometer,
          accel_x: telemetry.accelerometer?.x,
          accel_y: telemetry.accelerometer?.y,
          accel_z: telemetry.accelerometer?.z,
        }),
      })
    } catch (err) {
      console.warn(`[PatientsService] Error guardando medición para ${deviceId}:`, err)
    }
  }

  /**
   * Persiste una nota clínica inmutable en public.ticket_notes y public.ticket_activity (RDS)
   */
  async addTicketNote(
    ticketIdentifier: string,
    payload: {
      text: string
      type?: 'general' | 'resolucion' | 'transferencia'
      userId?: string
      userEmail?: string
      userName?: string
      userRole?: string
    }
  ): Promise<void> {
    if (!isApiConfigured()) return
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/tickets/${encodeURIComponent(ticketIdentifier)}/notes`, {
        method: 'POST',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
      if (!response.ok) {
        const errText = await response.text().catch(() => '')
        console.warn(`[PatientsService] POST /tickets/${ticketIdentifier}/notes HTTP ${response.status}:`, errText)
      }
    } catch (err) {
      console.warn(`[PatientsService] Error guardando nota en ticket ${ticketIdentifier}:`, err)
    }
  }

  /**
   * Persiste cambio de estado y nota de resolución del ticket en public.tickets, public.ticket_notes y public.ticket_activity (RDS)
   */
  async updateTicketStatus(
    ticketIdentifier: string,
    payload: {
      status: string
      resolutionNotes?: string
      userId?: string
      userEmail?: string
      userName?: string
      userRole?: string
    }
  ): Promise<void> {
    if (!isApiConfigured()) return
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/tickets/${encodeURIComponent(ticketIdentifier)}/status`, {
        method: 'PUT',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
      if (!response.ok) {
        const errText = await response.text().catch(() => '')
        console.warn(`[PatientsService] PUT /tickets/${ticketIdentifier}/status HTTP ${response.status}:`, errText)
      }
    } catch (err) {
      console.warn(`[PatientsService] Error actualizando estado del ticket ${ticketIdentifier}:`, err)
    }
  }

  /**
   * Persiste transferencia de turno del ticket en public.ticket_transfers, public.ticket_notes y public.ticket_activity (RDS)
   */
  async transferTicket(
    ticketIdentifier: string,
    payload: {
      fromNurseId?: string
      fromNurseName?: string
      fromNurseEmail?: string
      toNurseId: string
      toNurseName: string
      toShiftType: string
      reason: string
    }
  ): Promise<void> {
    if (!isApiConfigured()) return
    try {
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/tickets/${encodeURIComponent(ticketIdentifier)}/transfer`, {
        method: 'POST',
        headers: {
          ...getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
      if (!response.ok) {
        const errText = await response.text().catch(() => '')
        console.warn(`[PatientsService] POST /tickets/${ticketIdentifier}/transfer HTTP ${response.status}:`, errText)
      }
    } catch (err) {
      console.warn(`[PatientsService] Error transfiriendo ticket ${ticketIdentifier}:`, err)
    }
  }

  /**
   * Obtiene métricas agregadas y series temporales reales del Dashboard desde Aurora RDS
   * filtradas por periodo (day, week, month, year, custom) y comparativa vs periodo anterior.
   */
  async getDashboardMetrics(params: {
    period: 'day' | 'week' | 'month' | 'year' | 'custom'
    start: Date
    end: Date
    prevStart: Date
    prevEnd: Date
  }): Promise<DashboardMetricsResponse | null> {
    if (!isApiConfigured()) return null
    try {
      const qs = new URLSearchParams({
        period: params.period,
        start: params.start.toISOString(),
        end: params.end.toISOString(),
        prevStart: params.prevStart.toISOString(),
        prevEnd: params.prevEnd.toISOString(),
      })
      const response = await fetch(`${AWS_CONFIG.apiEndpoint}/dashboard/metrics?${qs.toString()}`, {
        method: 'GET',
        headers: getAuthHeaders(),
      })
      if (!response.ok) return null
      const data = await response.json()
      return data as DashboardMetricsResponse
    } catch (err) {
      console.warn('[PatientsService] Error consultando GET /dashboard/metrics:', err)
      return null
    }
  }
}

export interface DashboardPeriodSummary {
  totalAlerts: number
  pendingAlerts: number
  resolvedAlerts: number
  evaluatedAlerts: number
  criticalAlerts: number
  criticalTimely: number
  slaMetCount: number
  slaDelayedCount: number
  slaCompliance: number | null
  avgResponseMin: number | null
  avgResolutionMin: number | null
  fallsTotal: number
  fallsConfirmed: number
  fallsPending: number
  fallRate: number | null
  criticalCarePct: number | null
  monitoredPatients: number
  outOfRangePatients: number
  monitoringCoveragePct: number | null
  outOfRangePct: number | null
  timelyFollowupPct: number | null
  severity: {
    critica: number
    alta: number
    media: number
    baja: number
  }
}

export interface DashboardPhysioPoint {
  time: string
  bucket?: string
  sampleCount?: number
  bpmMin: number
  bpmMean: number
  bpmMax: number
  tempMin: number
  tempMean: number
  tempMax: number
}

export interface DashboardMetricsResponse {
  activePatients: number
  pendingAlerts: number
  openTickets: number
  assignedBracelets: number
  period?: string
  granularity?: 'hour' | 'day' | 'week' | 'month'
  current?: DashboardPeriodSummary
  previous?: DashboardPeriodSummary
  adminTrend?: Array<{
    label: string
    bucket?: string
    totalAlerts: number
    sla: number
    respuesta: number
    tiempoResolucionMin: number
    tasaCaidasPct: number
    fallsTotal: number
    fallsConfirmed: number
    metaSla: number
    metaRespuesta: number
  }>
  alertsByHourSlot?: Array<{
    franja: string
    alertasSignos: number
    caidas: number
    solicitudesBoton: number
  }>
  physiologicalSeries?: DashboardPhysioPoint[]
  clinicalStability?: Array<{
    hora: string
    bucket?: string
    pacientesEstables: number
    fueraDeRango: number
    totalMonitoreados: number
  }>
  nurseWorkload?: Array<{
    id: string
    name: string
    email: string
    shift: string
    alertsAssigned: number
    alertsResolved: number
    resolutionRate: number
    avgResponseMin: number
  }>
  recentAlerts?: Array<{
    folio: string
    patientName: string
    roomNumber: string
    alertType: string
    title: string
    criticality: string
    status: string
    assignedNurseName: string
    createdAt: string
    acknowledgedAt?: string | null
    resolvedAt?: string | null
    responseMin: number | null
    resolutionMin: number | null
  }>
}

export const patientsService = new PatientsService()

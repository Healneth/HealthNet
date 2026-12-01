/**
 * iotService — conecta el dashboard a AWS IoT Core via MQTT/WebSocket
 * y despacha la telemetría al deviceStore.
 *
 * La URL de WebSocket para IoT Core se firma con SigV4 usando las
 * credenciales temporales de Cognito Identity Pool.
 *
 * Incluye:
 * - Resuscripción garantizada tras cualquier reconexión (clean: true)
 * - Renovación automática de URL firmada SigV4 y credenciales de Cognito
 * - Normalización tolerante de payloads del ESP32 (camelCase / snake_case / tópico)
 */
import mqtt from 'mqtt'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MqttClient = any
import { AWS_CONFIG, isAwsConfigured } from '../config/aws'
import { useDeviceStore } from '../store/deviceStore'
import type { DeviceTelemetry } from '../types'

export interface AwsTempCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}

// ── SigV4 helper (browser) ────────────────────────────────────────────
async function sha256(message: string): Promise<ArrayBuffer> {
  const enc = new TextEncoder()
  return crypto.subtle.digest('SHA-256', enc.encode(message))
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

async function hmac(key: ArrayBuffer | string, message: string): Promise<ArrayBuffer> {
  const enc = new TextEncoder()
  const k = typeof key === 'string'
    ? await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    : await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return crypto.subtle.sign('HMAC', k, enc.encode(message))
}

async function buildIotWsUrl(credentials: AwsTempCredentials): Promise<string> {
  const { accessKeyId, secretAccessKey, sessionToken } = credentials
  const endpoint = AWS_CONFIG.iot.endpoint
  const region   = AWS_CONFIG.region
  const now      = new Date()
  const date     = now.toISOString().slice(0, 10).replace(/-/g, '')
  const time     = now.toISOString().slice(11, 19).replace(/:/g, '')
  const datetime = `${date}T${time}Z`

  const scope      = `${date}/${region}/iotdevicegateway/aws4_request`
  const algorithm  = 'AWS4-HMAC-SHA256'
  const queryBase  = `X-Amz-Algorithm=${algorithm}&X-Amz-Credential=${encodeURIComponent(`${accessKeyId}/${scope}`)}&X-Amz-Date=${datetime}&X-Amz-SignedHeaders=host`
  const canonRequest = ['GET', '/mqtt', queryBase, `host:${endpoint}\n`, 'host', await toHex(await sha256(''))].join('\n')
  const strToSign    = [algorithm, datetime, scope, await toHex(await sha256(canonRequest))].join('\n')

  const signingKey = await hmac(
    await hmac(await hmac(await hmac(`AWS4${secretAccessKey}`, date), region), 'iotdevicegateway'),
    'aws4_request'
  )
  const signature = await toHex(await hmac(signingKey, strToSign))

  let url = `wss://${endpoint}/mqtt?${queryBase}&X-Amz-Signature=${signature}`
  if (sessionToken) url += `&X-Amz-Security-Token=${encodeURIComponent(sessionToken)}`
  return url
}

function normalizeIncomingTelemetry(topic: string, raw: Record<string, any>): DeviceTelemetry | null {
  // Extraer deviceId desde el payload o, como respaldo, desde el tópico healthnet/devices/{deviceId}/...
  const topicParts = topic.split('/')
  const topicDeviceId = topicParts.length >= 3 ? topicParts[2] : ''
  const deviceId = String(raw.deviceId || raw.device_id || topicDeviceId || '').trim()
  if (!deviceId) return null

  const rawHr = raw.heartRate ?? raw.heart_rate ?? raw.bpm ?? 0
  const rawTemp = raw.temperature ?? raw.temp ?? 0
  const rawBattery = raw.batteryLevel ?? raw.battery_level ?? raw.battery ?? 100
  const rawFall = Boolean(raw.fallDetected ?? raw.fall_detected ?? false)

  // Normalizar timestamp (si el ESP32 no tiene NTP, llega 0 o un valor < año 2020)
  let ts = Number(raw.timestamp ?? raw.measured_at ?? raw.recorded_at ?? Date.now())
  if (isNaN(ts) || ts <= 0) {
    ts = Date.now()
  } else if (ts >= 1e9 && ts < 1e12) {
    ts = ts * 1000
  } else if (ts < 1577836800000 || ts > Date.now() + 86400000) {
    ts = Date.now()
  }

  const data: DeviceTelemetry = {
    ...raw,
    deviceId,
    timestamp: ts,
    heartRate: Number.isFinite(Number(rawHr)) ? Number(rawHr) : 0,
    temperature: Number.isFinite(Number(rawTemp)) ? Number(rawTemp) : 0,
    fallDetected: rawFall,
    batteryLevel: Number.isFinite(Number(rawBattery)) ? Number(rawBattery) : 100,
    isSimulated: Boolean(raw.isSimulated ?? raw.is_simulated ?? false),
  }

  if (topic.endsWith('/emergency') || data.eventType === 'EMERGENCY_BUTTON') {
    data.emergencyButtonPressed = true
    if (!data.emergencyButton) {
      data.emergencyButton = {
        pressed: true,
        eventId: data.eventId,
      }
    }
  }

  return data
}

// ── IoT Service class ─────────────────────────────────────────────────
class IotService {
  private client: MqttClient | null = null
  private isConnecting = false
  private shouldStayConnected = false
  private credentialsProvider: (() => Promise<AwsTempCredentials | undefined>) | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private refreshTimer: ReturnType<typeof setInterval> | null = null

  async connect(
    credentials?: AwsTempCredentials,
    credentialsProvider?: () => Promise<AwsTempCredentials | undefined>
  ): Promise<void> {
    if (credentialsProvider) {
      this.credentialsProvider = credentialsProvider
    }
    if (this.client?.connected || this.isConnecting) return

    if (!isAwsConfigured()) {
      console.warn('[IoT] Modo demo — sin conexión real a AWS IoT Core (Falta configuración en .env)')
      return
    }

    const activeCreds = credentials || (this.credentialsProvider ? await this.credentialsProvider() : undefined)
    if (!activeCreds) {
      console.warn('[IoT] No se recibieron credenciales temporales de Cognito')
      return
    }

    this.shouldStayConnected = true
    this.isConnecting = true

    try {
      // Cerrar cliente previo si existía sin disparar bucle de reconexión
      if (this.client) {
        try {
          this.client.removeAllListeners()
          this.client.end(true)
        } catch {}
        this.client = null
      }

      const url = await buildIotWsUrl(activeCreds)
      const client = mqtt.connect(url, {
        clientId: `healthnet-dashboard-${Math.random().toString(36).slice(2, 9)}`,
        protocolId: 'MQTT',
        protocolVersion: 4,
        clean: true,
        keepalive: 45,
        // Deshabilitamos reconnectPeriod interno porque reutiliza una URL SigV4 expirada;
        // en su lugar reconectamos nosotros generando una URL SigV4 fresca.
        reconnectPeriod: 0,
      })

      this.client = client

      client.on('connect', () => {
        this.isConnecting = false
        console.log('[IoT] Conectado a AWS IoT Core')
        this.subscribe()
      })

      client.on('message', (topic: string, payload: Buffer) => {
        try {
          const parsed = JSON.parse(payload.toString())
          const data = normalizeIncomingTelemetry(topic, parsed)
          if (data) {
            useDeviceStore.getState().upsertTelemetry(data)
          }
        } catch (e) {
          console.error('[IoT] Error parseando mensaje:', e)
        }
      })

      client.on('error', (err: Error) => {
        this.isConnecting = false
        console.error('[IoT] Error:', err.message)
      })

      client.on('close', () => {
        this.isConnecting = false
        if (this.shouldStayConnected) {
          this.scheduleFreshReconnect(4000)
        }
      })

      client.on('offline', () => {
        this.isConnecting = false
        if (this.shouldStayConnected) {
          this.scheduleFreshReconnect(4000)
        }
      })

      // Renovación preventiva de sesión WebSocket SigV4 cada 40 min antes de que expiren las credenciales STS
      if (!this.refreshTimer) {
        this.refreshTimer = setInterval(() => {
          if (this.shouldStayConnected && this.credentialsProvider) {
            console.log('[IoT] Renovando conexión WebSocket SigV4 preventiva...')
            this.forceReconnectFresh()
          }
        }, 40 * 60 * 1000)
      }
    } catch (err) {
      this.isConnecting = false
      console.error('[IoT] Error iniciando conexión:', err)
      if (this.shouldStayConnected) {
        this.scheduleFreshReconnect(6000)
      }
    }
  }

  private scheduleFreshReconnect(delayMs: number) {
    if (!this.shouldStayConnected || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (!this.shouldStayConnected || this.client?.connected) return
      await this.forceReconnectFresh()
    }, delayMs)
  }

  private async forceReconnectFresh() {
    if (!this.shouldStayConnected || this.isConnecting) return
    try {
      if (this.client) {
        try {
          this.client.removeAllListeners()
          this.client.end(true)
        } catch {}
        this.client = null
      }
      const freshCreds = this.credentialsProvider ? await this.credentialsProvider() : undefined
      if (freshCreds && this.shouldStayConnected) {
        await this.connect(freshCreds)
      }
    } catch (err) {
      console.warn('[IoT] Reintento de reconexión fallido:', err)
      if (this.shouldStayConnected) {
        this.scheduleFreshReconnect(8000)
      }
    }
  }

  private subscribe() {
    if (!this.client) return
    const telemetryTopic = `${AWS_CONFIG.iot.topicPrefix}/+/telemetry`
    const emergencyTopic = `${AWS_CONFIG.iot.topicPrefix}/+/emergency`

    this.client.subscribe([telemetryTopic, emergencyTopic], { qos: 0 }, (err: Error | null) => {
      if (err) {
        console.error('[IoT] Error al suscribirse a tópicos:', err.message)
      } else {
        console.log(`[IoT] Suscrito a ${telemetryTopic} y ${emergencyTopic}`)
      }
    })
  }

  isConnected(): boolean {
    return Boolean(this.client?.connected)
  }

  /** Publica telemetría periódica (usado por el simulador) */
  async publish(deviceId: string, data: DeviceTelemetry): Promise<void> {
    const topic = `${AWS_CONFIG.iot.topicPrefix}/${deviceId}/telemetry`
    if (this.client?.connected) {
      this.client.publish(topic, JSON.stringify(data))
    }
    // En modo demo también actualizamos el store directamente
    useDeviceStore.getState().upsertTelemetry(data)
  }

  /** Publica evento inmediato de emergencia por pulsador PBS-33B (Regla 1: Identificación exclusiva por deviceId) */
  async publishEmergency(deviceId: string, emergencyData: Partial<DeviceTelemetry>): Promise<void> {
    const topic = `${AWS_CONFIG.iot.topicPrefix}/${deviceId}/emergency`
    const eventId = emergencyData.eventId || emergencyData.emergencyButton?.eventId || `ev-${Date.now()}`
    const fullData: DeviceTelemetry = {
      deviceId,
      timestamp: emergencyData.timestamp || Date.now(),
      heartRate: emergencyData.heartRate ?? 75,
      temperature: emergencyData.temperature ?? 36.6,
      fallDetected: false,
      emergencyButtonPressed: true,
      emergencyButton: {
        pressed: true,
        eventId
      },
      eventId,
      eventType: 'EMERGENCY_BUTTON',
      batteryLevel: emergencyData.batteryLevel ?? 100,
      ...emergencyData
    }

    if (this.client?.connected) {
      this.client.publish(topic, JSON.stringify(fullData), { qos: 1 })
    }
    useDeviceStore.getState().upsertTelemetry(fullData)
  }

  disconnect() {
    this.shouldStayConnected = false
    this.isConnecting = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
    if (this.client) {
      try {
        this.client.removeAllListeners()
        this.client.end(true)
      } catch {}
      this.client = null
    }
  }
}

export const iotService = new IotService()

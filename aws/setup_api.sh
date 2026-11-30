#!/bin/bash
# ══════════════════════════════════════════════════════════════════════════
# HEALTH NET — Configuración Completa de API Gateway en us-west-1
# Crea y configura TODOS los recursos clínicos, telemetría y proxy codicioso
# con soporte de CORS Mock OPTIONS y Proxy Integration hacia la Lambda:
# - /{proxy+} (Greedy proxy para captura universal)
# - /patients, /patients/{deviceId}, /patients/{deviceId}/archive, /unarchive
# - /alerts, /alerts/{alertId}, /alerts/{alertId}/acknowledge, /alerts/emergency
# - /tickets, /tickets/{ticketId}, /tickets/{ticketId}/status, /notes, /transfer
# - /measurements
# - /audit-logs
# - /facility-shifts, /nurse-shifts, /patient-shift-assignments
# - /dashboard/metrics
# - Gateway Responses DEFAULT_4XX y DEFAULT_5XX con CORS
# ══════════════════════════════════════════════════════════════════════════

set -e

REGION="us-west-1"
ACCOUNT_ID="743337585043"
LAMBDA_NAME="healthnet-patients-api"
LAMBDA_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_NAME}"
API_ID="${1:-hv0xc9paj2}"

echo "=============================================================="
echo "Configurando API Gateway ${API_ID} en ${REGION}..."
echo "=============================================================="

# 1. Obtener ID del recurso Raíz (/)
ROOT_ID=$(aws apigateway get-resources --rest-api-id ${API_ID} --region ${REGION} --query 'items[?path==`/`].id' --output text)
echo "Recurso Raíz ID: ${ROOT_ID}"

enable_cors() {
    local res_id=$1
    aws apigateway put-method --rest-api-id ${API_ID} --resource-id ${res_id} --http-method OPTIONS --authorization-type "NONE" --region ${REGION} 2>/dev/null || true
    aws apigateway put-method-response --rest-api-id ${API_ID} --resource-id ${res_id} --http-method OPTIONS --status-code 200 \
        --response-parameters "method.response.header.Access-Control-Allow-Origin=false,method.response.header.Access-Control-Allow-Headers=false,method.response.header.Access-Control-Allow-Methods=false" --region ${REGION} 2>/dev/null || true
    aws apigateway put-integration --rest-api-id ${API_ID} --resource-id ${res_id} --http-method OPTIONS --type MOCK \
        --request-templates '{"application/json":"{\"statusCode\": 200}"}' --region ${REGION} 2>/dev/null || true
    aws apigateway put-integration-response --rest-api-id ${API_ID} --resource-id ${res_id} --http-method OPTIONS --status-code 200 \
        --response-parameters "{\"method.response.header.Access-Control-Allow-Origin\":\"'*'\",\"method.response.header.Access-Control-Allow-Headers\":\"'Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token,X-User-Role,X-User-Id,X-User-Email,x-user-role,x-user-id,x-user-email,Accept,Origin,X-Requested-With'\",\"method.response.header.Access-Control-Allow-Methods\":\"'OPTIONS,GET,POST,PUT,PATCH,DELETE'\"}" --region ${REGION} 2>/dev/null || true
}

setup_proxy_resource() {
    local parent_id=$1
    local path_part=$2
    local full_path=$3

    local res_id=$(aws apigateway get-resources --rest-api-id ${API_ID} --region ${REGION} --query "items[?path==\`${full_path}\`].id" --output text)
    if [ -z "${res_id}" ] || [ "${res_id}" == "None" ]; then
        echo "Creando recurso ${full_path}..."
        res_id=$(aws apigateway create-resource --rest-api-id ${API_ID} --parent-id ${parent_id} --path-part "${path_part}" --region ${REGION} --query 'id' --output text)
    fi

    echo "Configurando integración ANY en ${full_path} (ID: ${res_id})..."
    aws apigateway put-method --rest-api-id ${API_ID} --resource-id ${res_id} --http-method ANY --authorization-type "NONE" --region ${REGION} 2>/dev/null || true
    aws apigateway put-integration --rest-api-id ${API_ID} --resource-id ${res_id} --http-method ANY --type AWS_PROXY --integration-http-method POST --uri "arn:aws:apigateway:${REGION}:lambda:path/2015-03-31/functions/${LAMBDA_ARN}/invocations" --region ${REGION}

    enable_cors ${res_id}
    echo "${res_id}"
}

# Habilitar CORS en Raíz (/)
enable_cors ${ROOT_ID}

# 2. Recurso Proxy Codicioso /{proxy+} (Atiende cualquier ruta no explícita)
PROXY_ID=$(setup_proxy_resource ${ROOT_ID} "{proxy+}" "/{proxy+}")

# 3. Recursos de Pacientes
PATIENTS_ID=$(setup_proxy_resource ${ROOT_ID} "patients" "/patients")
DEVICE_ID=$(setup_proxy_resource ${PATIENTS_ID} "{deviceId}" "/patients/{deviceId}")
ARCHIVE_ID=$(setup_proxy_resource ${DEVICE_ID} "archive" "/patients/{deviceId}/archive")
UNARCHIVE_ID=$(setup_proxy_resource ${DEVICE_ID} "unarchive" "/patients/{deviceId}/unarchive")

# 4. Recursos de Usuarios
USERS_ID=$(setup_proxy_resource ${ROOT_ID} "users" "/users")
USER_ITEM_ID=$(setup_proxy_resource ${USERS_ID} "{id}" "/users/{id}")
USER_STATUS_ID=$(setup_proxy_resource ${USER_ITEM_ID} "status" "/users/{id}/status")
USER_RESET_ID=$(setup_proxy_resource ${USER_ITEM_ID} "reset-password" "/users/{id}/reset-password")

# 5. Recursos de Alertas
ALERTS_ID=$(setup_proxy_resource ${ROOT_ID} "alerts" "/alerts")
ALERT_EMG_ID=$(setup_proxy_resource ${ALERTS_ID} "emergency" "/alerts/emergency")
ALERT_ITEM_ID=$(setup_proxy_resource ${ALERTS_ID} "{alertId}" "/alerts/{alertId}")
ACK_ID=$(setup_proxy_resource ${ALERT_ITEM_ID} "acknowledge" "/alerts/{alertId}/acknowledge")

# 6. Recursos de Tickets
TICKETS_ID=$(setup_proxy_resource ${ROOT_ID} "tickets" "/tickets")
TICKET_ITEM_ID=$(setup_proxy_resource ${TICKETS_ID} "{ticketId}" "/tickets/{ticketId}")
TICKET_NOTES_ID=$(setup_proxy_resource ${TICKET_ITEM_ID} "notes" "/tickets/{ticketId}/notes")
TICKET_STATUS_ID=$(setup_proxy_resource ${TICKET_ITEM_ID} "status" "/tickets/{ticketId}/status")
TICKET_TRANSFER_ID=$(setup_proxy_resource ${TICKET_ITEM_ID} "transfer" "/tickets/{ticketId}/transfer")

# 7. Telemetría y Mediciones
MEASUREMENTS_ID=$(setup_proxy_resource ${ROOT_ID} "measurements" "/measurements")

# 8. Auditoría
AUDIT_ID=$(setup_proxy_resource ${ROOT_ID} "audit-logs" "/audit-logs")

# 9. Horarios y Turnos
F_SHIFTS_ID=$(setup_proxy_resource ${ROOT_ID} "facility-shifts" "/facility-shifts")
N_SHIFTS_ID=$(setup_proxy_resource ${ROOT_ID} "nurse-shifts" "/nurse-shifts")
N_SHIFT_ITEM_ID=$(setup_proxy_resource ${N_SHIFTS_ID} "{id}" "/nurse-shifts/{id}")
PSA_ID=$(setup_proxy_resource ${ROOT_ID} "patient-shift-assignments" "/patient-shift-assignments")
PSA_ITEM_ID=$(setup_proxy_resource ${PSA_ID} "{id}" "/patient-shift-assignments/{id}")
PSA_WITHDRAW_ID=$(setup_proxy_resource ${PSA_ITEM_ID} "withdraw" "/patient-shift-assignments/{id}/withdraw")

# 10. Tablero y Métricas
DASHBOARD_ID=$(setup_proxy_resource ${ROOT_ID} "dashboard" "/dashboard")
DASHBOARD_METRICS_ID=$(setup_proxy_resource ${DASHBOARD_ID} "metrics" "/dashboard/metrics")

# 11. Permisos de Lambda
echo "Actualizando permisos de invocación para la función Lambda..."
aws lambda add-permission --function-name ${LAMBDA_NAME} --statement-id apigateway-invoke-permission-all --action lambda:InvokeFunction --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:${REGION}:${ACCOUNT_ID}:${API_ID}/*/*/*" 2>/dev/null || true

# 12. Gateway Responses con CORS
echo "Configurando Gateway Responses con CORS..."
CORS_ORIGIN="'*'"
CORS_HEADERS="'Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token,X-User-Role,X-User-Id,X-User-Email,x-user-role,x-user-id,x-user-email,Accept,Origin,X-Requested-With'"
CORS_METHODS="'OPTIONS,GET,POST,PUT,PATCH,DELETE'"

aws apigateway put-gateway-response \
  --rest-api-id "${API_ID}" \
  --response-type DEFAULT_4XX \
  --status-code 400 \
  --response-parameters "{\"gatewayresponse.header.Access-Control-Allow-Origin\":\"${CORS_ORIGIN}\",\"gatewayresponse.header.Access-Control-Allow-Headers\":\"${CORS_HEADERS}\",\"gatewayresponse.header.Access-Control-Allow-Methods\":\"${CORS_METHODS}\"}" \
  --region "${REGION}" 2>/dev/null || true

aws apigateway put-gateway-response \
  --rest-api-id "${API_ID}" \
  --response-type DEFAULT_5XX \
  --status-code 500 \
  --response-parameters "{\"gatewayresponse.header.Access-Control-Allow-Origin\":\"${CORS_ORIGIN}\",\"gatewayresponse.header.Access-Control-Allow-Headers\":\"${CORS_HEADERS}\",\"gatewayresponse.header.Access-Control-Allow-Methods\":\"${CORS_METHODS}\"}" \
  --region "${REGION}" 2>/dev/null || true

# 13. Despliegue en 'prod'
echo "Desplegando en el stage 'prod'..."
aws apigateway create-deployment --rest-api-id ${API_ID} --stage-name prod --region ${REGION}

echo "=============================================================="
echo "¡API Gateway configurada con CORS completo y desplegada en prod!"
echo "Invoke URL: https://${API_ID}.execute-api.${REGION}.amazonaws.com/prod"
echo "=============================================================="

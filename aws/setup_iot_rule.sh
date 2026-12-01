#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────
# HEALTH NET — Creación de Topic Rules en AWS IoT Core
# 1. HealthNetEmergencyButtonRule:
#    Enruta healthnet/devices/+/emergency -> Lambda healthnet-patients-api
# 2. HealthNetTelemetryRule:
#    Enruta healthnet/devices/+/telemetry -> Lambda healthnet-patients-api
#    (Persistencia directa 24/7 en clinical_measurements de RDS)
# ──────────────────────────────────────────────────────────────────────
set -e

REGION="${1:-us-west-1}"
LAMBDA_FUNCTION="healthnet-patients-api"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text 2>/dev/null || echo "743337585043")
LAMBDA_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_FUNCTION}"

EMERGENCY_RULE="HealthNetEmergencyButtonRule"
TELEMETRY_RULE="HealthNetTelemetryRule"

echo "=============================================================="
echo "Configurando AWS IoT Core Topic Rules en ${REGION}"
echo "Destino Lambda: ${LAMBDA_ARN}"
echo "=============================================================="

create_or_replace_rule() {
    local rule_name=$1
    local sql_query=$2
    local desc=$3
    local stmt_id=$4

    echo ""
    echo "-> Configurando permiso Lambda para ${rule_name}..."
    aws lambda add-permission \
        --function-name "${LAMBDA_FUNCTION}" \
        --statement-id "${stmt_id}" \
        --action "lambda:InvokeFunction" \
        --principal "iot.amazonaws.com" \
        --source-arn "arn:aws:iot:${REGION}:${ACCOUNT_ID}:rule/${rule_name}" \
        --region "${REGION}" 2>/dev/null || echo "Permiso ya existente en Lambda."

    local payload="{
        \"sql\": \"${sql_query}\",
        \"description\": \"${desc}\",
        \"actions\": [
            {
                \"lambda\": {
                    \"functionArn\": \"${LAMBDA_ARN}\"
                }
            }
        ],
        \"ruleDisabled\": false,
        \"awsIotSqlVersion\": \"2016-03-23\"
    }"

    echo "-> Creando o actualizando regla ${rule_name}..."
    aws iot create-topic-rule \
        --rule-name "${rule_name}" \
        --topic-rule-payload "${payload}" \
        --region "${REGION}" 2>/dev/null || \
    aws iot replace-topic-rule \
        --rule-name "${rule_name}" \
        --topic-rule-payload "${payload}" \
        --region "${REGION}"

    echo "✓ Regla ${rule_name} activa."
}

# 1. Regla de botón físico de emergencia PBS-33B
create_or_replace_rule \
    "${EMERGENCY_RULE}" \
    "SELECT *, topic() AS topic, topic(3) AS topicDeviceId FROM 'healthnet/devices/+/emergency'" \
    "Enrutamiento inmediato de pulsaciones de auxilio PBS-33B hacia HealthNet Lambda" \
    "iot-emergency-rule-invoke-permission"

# 2. Regla de telemetría biométrica periódica (guardado directo en RDS clinical_measurements)
create_or_replace_rule \
    "${TELEMETRY_RULE}" \
    "SELECT *, topic() AS topic, topic(3) AS topicDeviceId FROM 'healthnet/devices/+/telemetry'" \
    "Persistencia directa de signos vitales desde brazaletes ESP32 hacia PostgreSQL RDS" \
    "iot-telemetry-rule-invoke-permission"

echo ""
echo "=============================================================="
echo "¡Ambas reglas de AWS IoT Core configuradas y activas!"
echo "  1) healthnet/devices/+/emergency -> ${LAMBDA_FUNCTION}"
echo "  2) healthnet/devices/+/telemetry -> ${LAMBDA_FUNCTION}"
echo "=============================================================="

#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────
# HEALTH NET — Creación de Topic Rule en AWS IoT Core para Pulsador PBS-33B
# Enruta automáticamente los mensajes de emergencia de healthnet/devices/+/emergency
# hacia la función Lambda healthnet-patients-api en us-west-1.
# ──────────────────────────────────────────────────────────────────────
set -e

REGION="${1:-us-west-1}"
RULE_NAME="HealthNetEmergencyButtonRule"
LAMBDA_FUNCTION="healthnet-patients-api"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text 2>/dev/null || echo "743337585043")
LAMBDA_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${LAMBDA_FUNCTION}"

echo "=============================================================="
echo "Configurando AWS IoT Core Topic Rule: ${RULE_NAME} en ${REGION}"
echo "Destino Lambda: ${LAMBDA_ARN}"
echo "=============================================================="

# 1. Otorgar permisos a AWS IoT para invocar la función Lambda
echo "1. Configurando permisos de invocación en Lambda..."
aws lambda add-permission \
    --function-name "${LAMBDA_FUNCTION}" \
    --statement-id "iot-emergency-rule-invoke-permission" \
    --action "lambda:InvokeFunction" \
    --principal "iot.amazonaws.com" \
    --source-arn "arn:aws:iot:${REGION}:${ACCOUNT_ID}:rule/${RULE_NAME}" \
    --region "${REGION}" 2>/dev/null || echo "Permiso de invocación ya existente en Lambda."

# 2. Crear o reemplazar la Topic Rule en AWS IoT Core
echo "2. Creando regla de enrutamiento MQTT en AWS IoT Core..."
aws iot create-topic-rule \
    --rule-name "${RULE_NAME}" \
    --topic-rule-payload "{
        \"sql\": \"SELECT * FROM 'healthnet/devices/+/emergency'\",
        \"description\": \"Enrutamiento inmediato de pulsaciones de auxilio del botón físico PBS-33B hacia HealthNet Lambda\",
        \"actions\": [
            {
                \"lambda\": {
                    \"functionArn\": \"${LAMBDA_ARN}\"
                }
            }
        ],
        \"ruleDisabled\": false,
        \"awsIotSqlVersion\": \"2016-03-23\"
    }" \
    --region "${REGION}"

echo "=============================================================="
echo "¡Regla AWS IoT Core creada y activa exitosamente!"
echo "Tópico enrutado: healthnet/devices/+/emergency -> ${LAMBDA_FUNCTION}"
echo "=============================================================="

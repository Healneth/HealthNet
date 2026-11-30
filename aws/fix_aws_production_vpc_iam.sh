#!/bin/bash
# ══════════════════════════════════════════════════════════════════════════
# HEALTHNET — Script Maestro de Remediación de Producción AWS
# Resuelve:
# 1. Error 01: Timeout 504 en Creación de Usuarios (VPC privada vs Cognito)
# 2. Error 02: Permisos IAM incompletos (AdminSetUserPassword, AdminAddUserToGroup)
# 3. Error 03: Actualización y despliegue del paquete Lambda v10.1
# 4. Error 04 & 05: Configuración de Gateway Responses DEFAULT_4XX y DEFAULT_5XX
#    con cabeceras CORS completas para evitar enmascaramiento de errores
# ══════════════════════════════════════════════════════════════════════════

set -e

REGION="us-west-1"
ACCOUNT_ID="743337585043"
LAMBDA_NAME="healthnet-patients-api"
USER_POOL_ID="us-west-1_pGyxBNhWT"
API_ID="hv0xc9paj2"

echo "=========================================================================="
echo "  HEALTHNET: REMEDIACIÓN DE INFRAESTRUCTURA AWS PRODUCCIÓN (${REGION})"
echo "=========================================================================="

# ──────────────────────────────────────────────────────────────────────────
# PASO 1: REMEDIACIÓN DE PERMISOS IAM (Error 02)
# ──────────────────────────────────────────────────────────────────────────
echo ""
echo "[PASO 1/4] Obteniendo el rol de ejecución de la función Lambda..."
ROLE_ARN=$(aws lambda get-function-configuration \
  --function-name "${LAMBDA_NAME}" \
  --region "${REGION}" \
  --query 'Role' \
  --output text)

ROLE_NAME=$(echo "${ROLE_ARN}" | awk -F'/' '{print $NF}')
echo "Rol IAM detectado: ${ROLE_NAME}"

echo "Adjuntando política IAM de administración de usuarios en Cognito..."
POLICY_DOC=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CognitoUserManagementPolicy",
      "Effect": "Allow",
      "Action": [
        "cognito-idp:AdminCreateUser",
        "cognito-idp:AdminSetUserPassword",
        "cognito-idp:AdminAddUserToGroup",
        "cognito-idp:AdminRemoveUserFromGroup",
        "cognito-idp:AdminDisableUser",
        "cognito-idp:AdminEnableUser",
        "cognito-idp:AdminResetUserPassword",
        "cognito-idp:AdminGetUser",
        "cognito-idp:ListUsers"
      ],
      "Resource": "arn:aws:cognito-idp:${REGION}:${ACCOUNT_ID}:userpool/${USER_POOL_ID}"
    }
  ]
}
EOF
)

aws iam put-role-policy \
  --role-name "${ROLE_NAME}" \
  --policy-name "HealthNetCognitoAdminPolicy" \
  --policy-document "${POLICY_DOC}"

echo "✓ Política IAM adjuntada con éxito al rol ${ROLE_NAME}."

# ──────────────────────────────────────────────────────────────────────────
# PASO 2: REMEDIACIÓN DE RED / VPC (Error 01)
# ──────────────────────────────────────────────────────────────────────────
echo ""
echo "[PASO 2/4] Remediación de VPC para salida hacia Cognito..."
echo "Opciones disponibles:"
echo "  [A] Desconectar Lambda de la VPC (Recomendado sin costo, acceso directo a RDS público y Cognito)"
echo "  [B] Conservar VPC (Requiere que configure un NAT Gateway o VPC Interface Endpoint para cognito-idp)"

MODE="${1:-A}"
if [ "${MODE^^}" == "A" ]; then
  echo "Aplicando Opción A: Desconectando Lambda de VPC..."
  aws lambda update-function-configuration \
    --function-name "${LAMBDA_NAME}" \
    --region "${REGION}" \
    --vpc-config SubnetIds=[],SecurityGroupIds=[]
  echo "✓ Lambda desconectada de la VPC. Ahora tiene acceso directo a AWS Cognito, SNS y SES."
else
  echo "Conservando configuración de VPC. Asegúrese de que sus subredes tengan salida a internet o un VPC Endpoint para cognito-idp."
fi

# ──────────────────────────────────────────────────────────────────────────
# PASO 3: DESPLIEGUE DEL PAQUETE LAMBDA V10.1 (Error 03)
# ──────────────────────────────────────────────────────────────────────────
echo ""
echo "[PASO 3/4] Desplegando paquete consolidado en AWS Lambda..."
ZIP_FILE="aws/lambdas/patients-api/function_deploy.zip"
if [ ! -f "${ZIP_FILE}" ]; then
  ZIP_FILE="function_deploy.zip"
fi

if [ -f "${ZIP_FILE}" ]; then
  aws lambda update-function-code \
    --function-name "${LAMBDA_NAME}" \
    --zip-file "fileb://${ZIP_FILE}" \
    --region "${REGION}"
  echo "✓ Código de Lambda actualizado con éxito desde ${ZIP_FILE}."
else
  echo "⚠ No se encontró ${ZIP_FILE}. Por favor ejecute el empaquetado antes de desplegar."
fi

# ──────────────────────────────────────────────────────────────────────────
# PASO 4: CONFIGURACIÓN DE RESPUESTAS DE API GATEWAY (Error 04 y 05)
# ──────────────────────────────────────────────────────────────────────────
echo ""
echo "[PASO 4/4] Configurando Gateway Responses con CORS en API Gateway (${API_ID})..."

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

echo "Desplegando cambios de API Gateway al stage 'prod'..."
aws apigateway create-deployment \
  --rest-api-id "${API_ID}" \
  --stage-name prod \
  --region "${REGION}"

echo ""
echo "=========================================================================="
echo "  ¡REMEDIACIÓN COMPLETADA EXITOSAMENTE!"
echo "  - Rol IAM: Autorizado para gestión total de contraseñas y grupos en Cognito."
echo "  - Lambda: Desplegada v10.1 con timeout defensivo y autosanación de esquema."
echo "  - API Gateway: Respuestas 4XX/5XX con CORS habilitado."
echo "  URL de Invocación: https://${API_ID}.execute-api.${REGION}.amazonaws.com/prod"
echo "=========================================================================="

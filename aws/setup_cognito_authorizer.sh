#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────
# HEALTH NET — Configuración de Cognito Authorizer en API Gateway
# Protege los endpoints de la API exigiendo un token JWT Bearer firmado
# por el User Pool de AWS Cognito en us-west-1.
# ──────────────────────────────────────────────────────────────────────
set -e

REGION="us-west-1"
API_ID="${1:-hv0xc9paj2}"
USER_POOL_ID="${2:-us-west-1_pGyxBNhWT}"
AUTHORIZER_NAME="HealthNetCognitoAuthorizer"

echo "=============================================================="
echo "Configurando Cognito Authorizer para API Gateway: ${API_ID}"
echo "User Pool: ${USER_POOL_ID} en ${REGION}"
echo "=============================================================="

USER_POOL_ARN="arn:aws:cognito-idp:${REGION}:743337585043:userpool/${USER_POOL_ID}"

# 1. Crear el Authorizer en API Gateway
AUTHORIZER_ID=$(aws apigateway get-authorizers --rest-api-id "${API_ID}" --region "${REGION}" --query "items[?name=='${AUTHORIZER_NAME}'].id" --output text 2>/dev/null || echo "")

if [ -z "${AUTHORIZER_ID}" ] || [ "${AUTHORIZER_ID}" == "None" ]; then
    echo "1. Creando nuevo Authorizer ${AUTHORIZER_NAME}..."
    AUTHORIZER_ID=$(aws apigateway create-authorizer \
        --rest-api-id "${API_ID}" \
        --name "${AUTHORIZER_NAME}" \
        --type COGNITO_USER_POOLS \
        --provider-arns "${USER_POOL_ARN}" \
        --identity-source "method.request.header.Authorization" \
        --region "${REGION}" \
        --query 'id' --output text)
    echo "Authorizer creado con ID: ${AUTHORIZER_ID}"
else
    echo "Authorizer ya existente con ID: ${AUTHORIZER_ID}"
fi

echo "=============================================================="
echo "Cognito Authorizer configurado exitosamente: ${AUTHORIZER_ID}"
echo "Para desplegar a producción ejecuta: ./aws/setup_api.sh ${API_ID}"
echo "=============================================================="

#!/bin/bash
# ══════════════════════════════════════════════════════════════════════════
# HEALTH NET — Registro de Usuarios Semilla en AWS Cognito
# Registra enfermero@healthnet.com, doctor@healthnet.com y admin@healthnet.com
# con contraseña 'HealthNet2024!' y estado CONFIRMED.
# ══════════════════════════════════════════════════════════════════════════

set -e

REGION="us-west-1"
USER_POOL_ID="${1:-us-west-1_pGyxBNhWT}"
DEFAULT_PASSWORD="HealthNet2024!"

echo "=============================================================="
echo "Registrando usuarios semilla en Cognito (${USER_POOL_ID})..."
echo "=============================================================="

seed_user() {
    local email=$1
    local name=$2
    local role=$3

    echo "Creando usuario: ${email} (${role})..."
    aws cognito-idp admin-create-user \
        --user-pool-id "${USER_POOL_ID}" \
        --username "${email}" \
        --user-attributes \
            Name=email,Value="${email}" \
            Name=email_verified,Value="true" \
            Name=name,Value="${name}" \
            Name=custom:role,Value="${role}" \
        --message-action SUPPRESS \
        --region "${REGION}" 2>/dev/null || echo "Usuario ${email} ya existe o requiere actualización de contraseña."

    echo "Estableciendo contraseña permanente para: ${email}..."
    aws cognito-idp admin-set-user-password \
        --user-pool-id "${USER_POOL_ID}" \
        --username "${email}" \
        --password "${DEFAULT_PASSWORD}" \
        --permanent \
        --region "${REGION}"

    echo "✓ Usuario ${email} listo con contraseña: ${DEFAULT_PASSWORD}"
}

seed_user "enfermero@healthnet.com" "Enf. Carlos Domínguez" "nurse"
seed_user "doctor@healthnet.com" "Dr. Roberto Sánchez" "doctor"
seed_user "admin@healthnet.com" "Lic. Laura Martínez" "admin"
seed_user "ana.ruiz@healthnet.com" "Lic. Ana Ruiz Morales" "nurse"
seed_user "elena.soto@healthnet.com" "Lic. Elena Soto Vargas" "nurse"

echo "=============================================================="
echo "¡Todos los usuarios semilla han sido registrados en Cognito!"
echo "Contraseña asignada: ${DEFAULT_PASSWORD}"
echo "=============================================================="

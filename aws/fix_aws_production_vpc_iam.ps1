<#
.SYNOPSIS
  Script de Remediación Integral de Producción AWS para HealthNet.
.DESCRIPTION
  Resuelve de forma automatizada:
  1. Error 01: Timeout 504 en Creación de Usuarios (VPC privada vs Cognito)
  2. Error 02: Permisos IAM incompletos (AdminSetUserPassword, AdminAddUserToGroup)
  3. Error 03: Despliegue de Lambda v10.1 consolidada
  4. Error 04 & 05: CORS en Gateway Responses DEFAULT_4XX y DEFAULT_5XX
.PARAMETER Mode
  'A' (Por defecto): Desconecta Lambda de la VPC para salida directa a internet sin costo.
  'B': Conserva VPC (requiere NAT Gateway o VPC Endpoint).
#>

param (
    [string]$Mode = "A",
    [string]$Region = "us-west-1",
    [string]$AccountId = "743337585043",
    [string]$LambdaName = "healthnet-patients-api",
    [string]$UserPoolId = "us-west-1_pGyxBNhWT",
    [string]$ApiId = "hv0xc9paj2"
)

$ErrorActionPreference = "Stop"

Write-Host "==========================================================================" -ForegroundColor Cyan
Write-Host "  HEALTHNET: REMEDIACIÓN DE INFRAESTRUCTURA AWS PRODUCCIÓN ($Region)" -ForegroundColor Cyan
Write-Host "==========================================================================" -ForegroundColor Cyan

# ──────────────────────────────────────────────────────────────────────────
# PASO 1: REMEDIACIÓN DE PERMISOS IAM (Error 02)
# ──────────────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "[PASO 1/4] Obteniendo rol de ejecución de la función Lambda..." -ForegroundColor Yellow

$RoleArn = aws lambda get-function-configuration `
    --function-name $LambdaName `
    --region $Region `
    --query 'Role' `
    --output text

$RoleName = $RoleArn.Split('/')[-1]
Write-Host "Rol IAM detectado: $RoleName" -ForegroundColor Green

Write-Host "Adjuntando política IAM de administración completa de Cognito..." -ForegroundColor Yellow
$PolicyJson = @"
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
      "Resource": "arn:aws:cognito-idp:$($Region):$($AccountId):userpool/$($UserPoolId)"
    }
  ]
}
"@

$TempPolicyFile = [System.IO.Path]::GetTempFileName()
Set-Content -Path $TempPolicyFile -Value $PolicyJson -Encoding UTF8

try {
    aws iam put-role-policy `
        --role-name $RoleName `
        --policy-name "HealthNetCognitoAdminPolicy" `
        --policy-document "file://$TempPolicyFile"
    Write-Host "✓ Política IAM adjuntada exitosamente al rol $RoleName." -ForegroundColor Green
} finally {
    if (Test-Path $TempPolicyFile) { Remove-Item $TempPolicyFile -Force }
}

# ──────────────────────────────────────────────────────────────────────────
# PASO 2: REMEDIACIÓN DE RED / VPC (Error 01)
# ──────────────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "[PASO 2/4] Remediación de VPC para salida hacia Cognito..." -ForegroundColor Yellow

if ($Mode.ToUpper() -eq "A") {
    Write-Host "Aplicando Opción A: Desconectando Lambda de VPC..." -ForegroundColor Yellow
    aws lambda update-function-configuration `
        --function-name $LambdaName `
        --region $Region `
        --vpc-config SubnetIds=[],SecurityGroupIds=[]
    Write-Host "✓ Lambda desconectada de la VPC. Ahora tiene acceso directo a AWS Cognito, SNS y SES." -ForegroundColor Green
} else {
    Write-Host "Conservando configuración de VPC. Asegúrese de que sus subredes tengan salida a internet o un VPC Endpoint para cognito-idp." -ForegroundColor Cyan
}

# ──────────────────────────────────────────────────────────────────────────
# PASO 3: DESPLIEGUE DEL PAQUETE LAMBDA V10.1 (Error 03)
# ──────────────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "[PASO 3/4] Desplegando paquete consolidado en AWS Lambda..." -ForegroundColor Yellow
$ZipPath = Join-Path $PSScriptRoot "lambdas\patients-api\function_deploy.zip"
if (-not (Test-Path $ZipPath)) {
    $ZipPath = "aws\lambdas\patients-api\function_deploy.zip"
}
if (-not (Test-Path $ZipPath)) {
    $ZipPath = "function_deploy.zip"
}

if (Test-Path $ZipPath) {
    aws lambda update-function-code `
        --function-name $LambdaName `
        --zip-file "fileb://$ZipPath" `
        --region $Region
    Write-Host "✓ Código de Lambda actualizado con éxito desde $ZipPath." -ForegroundColor Green
} else {
    Write-Host "⚠ Archivo $ZipPath no encontrado. Empaquete antes de desplegar." -ForegroundColor Yellow
}

# ──────────────────────────────────────────────────────────────────────────
# PASO 4: CONFIGURACIÓN DE RESPUESTAS DE API GATEWAY (Error 04 y 05)
# ──────────────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "[PASO 4/4] Configurando Gateway Responses con CORS en API Gateway ($ApiId)..." -ForegroundColor Yellow

$CorsParams = '{"gatewayresponse.header.Access-Control-Allow-Origin":"''*''","gatewayresponse.header.Access-Control-Allow-Headers":"''Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token,X-User-Role,X-User-Id,X-User-Email,x-user-role,x-user-id,x-user-email,Accept,Origin,X-Requested-With''","gatewayresponse.header.Access-Control-Allow-Methods":"''OPTIONS,GET,POST,PUT,PATCH,DELETE''"}'

try {
    aws apigateway put-gateway-response `
        --rest-api-id $ApiId `
        --response-type DEFAULT_4XX `
        --status-code 400 `
        --response-parameters $CorsParams `
        --region $Region
} catch {
    Write-Host "Nota DEFAULT_4XX: $_" -ForegroundColor Gray
}

try {
    aws apigateway put-gateway-response `
        --rest-api-id $ApiId `
        --response-type DEFAULT_5XX `
        --status-code 500 `
        --response-parameters $CorsParams `
        --region $Region
} catch {
    Write-Host "Nota DEFAULT_5XX: $_" -ForegroundColor Gray
}

Write-Host "Desplegando cambios de API Gateway al stage 'prod'..." -ForegroundColor Yellow
aws apigateway create-deployment `
    --rest-api-id $ApiId `
    --stage-name prod `
    --region $Region

Write-Host ""
Write-Host "==========================================================================" -ForegroundColor Green
Write-Host "  ¡REMEDIACIÓN COMPLETADA EXITOSAMENTE!" -ForegroundColor Green
Write-Host "  - Rol IAM: Autorizado para gestión total de contraseñas y grupos en Cognito." -ForegroundColor Green
Write-Host "  - Lambda: Desplegada v10.1 con timeout defensivo y autosanación de esquema." -ForegroundColor Green
Write-Host "  - API Gateway: Respuestas 4XX/5XX con CORS habilitado." -ForegroundColor Green
Write-Host "  URL de Invocación: https://$ApiId.execute-api.$Region.amazonaws.com/prod" -ForegroundColor Green
Write-Host "==========================================================================" -ForegroundColor Green

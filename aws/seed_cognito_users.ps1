<#
.SYNOPSIS
  Registra usuarios semilla en AWS Cognito para HealthNet.
#>

param (
    [string]$Region = "us-west-1",
    [string]$UserPoolId = "us-west-1_pGyxBNhWT",
    [string]$DefaultPassword = "HealthNet2024!"
)

$ErrorActionPreference = "Continue"

Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "Registrando usuarios semilla en Cognito ($UserPoolId)..." -ForegroundColor Cyan
Write-Host "==============================================================" -ForegroundColor Cyan

function Seed-User {
    param ($Email, $Name, $Role)
    Write-Host "Creando usuario: $Email ($Role)..." -ForegroundColor Yellow
    aws cognito-idp admin-create-user `
        --user-pool-id $UserPoolId `
        --username $Email `
        --user-attributes `
            Name=email,Value=$Email `
            Name=email_verified,Value="true" `
            Name=name,Value=$Name `
            Name=custom:role,Value=$Role `
        --message-action SUPPRESS `
        --region $Region 2>$null

    Write-Host "Estableciendo contraseña permanente..." -ForegroundColor Yellow
    aws cognito-idp admin-set-user-password `
        --user-pool-id $UserPoolId `
        --username $Email `
        --password $DefaultPassword `
        --permanent `
        --region $Region

    Write-Host "✓ Usuario $Email listo con password: $DefaultPassword" -ForegroundColor Green
}

Seed-User "enfermero@healthnet.com" "Enf. Carlos Domínguez" "nurse"
Seed-User "doctor@healthnet.com" "Dr. Roberto Sánchez" "doctor"
Seed-User "admin@healthnet.com" "Lic. Laura Martínez" "admin"
Seed-User "ana.ruiz@healthnet.com" "Lic. Ana Ruiz Morales" "nurse"
Seed-User "elena.soto@healthnet.com" "Lic. Elena Soto Vargas" "nurse"

Write-Host "==============================================================" -ForegroundColor Green
Write-Host "¡Todos los usuarios semilla han sido registrados en Cognito!" -ForegroundColor Green
Write-Host "Contraseña asignada: $DefaultPassword" -ForegroundColor Green
Write-Host "==============================================================" -ForegroundColor Green

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

Write-Host "=== TLMail Tracking - preparation du serveur local ===" -ForegroundColor Cyan
$node = Get-Command node -ErrorAction SilentlyContinue
$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $node -or -not $npm) {
  throw "Node.js et npm sont requis. Installez Node.js 22 LTS (https://nodejs.org/), puis relancez ce script."
}
$versionText = (& node --version).Trim()
if ($versionText -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) {
  throw "Node.js 22 ou plus est requis. Version detectee : $versionText"
}

if (-not (Test-Path ".env")) {
  Copy-Item ".env.example" ".env"
  Write-Host "Fichier .env cree a partir de .env.example."
}
New-Item -ItemType Directory -Force -Path "data" | Out-Null

Write-Host "Installation des dependances..." -ForegroundColor Yellow
npm install --no-package-lock
if ($LASTEXITCODE -ne 0) { throw "Echec de npm install (code $LASTEXITCODE)." }

Write-Host "Verification TypeScript..." -ForegroundColor Yellow
npm run lint
if ($LASTEXITCODE -ne 0) { throw "La verification TypeScript a echoue (code $LASTEXITCODE)." }

Write-Host "Compilation du frontend..." -ForegroundColor Yellow
npm run build
if ($LASTEXITCODE -ne 0) { throw "La compilation a echoue (code $LASTEXITCODE)." }

Write-Host ""
Write-Host "Preparation terminee. La base sera creee automatiquement dans data\tlmail-tracking.sqlite au premier demarrage." -ForegroundColor Green
Write-Host "Lancez ensuite : .\scripts\start-local.bat"

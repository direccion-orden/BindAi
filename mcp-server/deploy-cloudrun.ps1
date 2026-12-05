param(
  [string]$ProjectId = "bind-ai-6f1fc",
  [string]$Region = "us-central1",
  [string]$ServiceName = "eodc-intelligence-mcp",
  [string]$ServiceAccountName = "eodc-mcp-readonly",
  [string]$SecretName = "eodc-mcp-oauth-secret",
  [string]$RepoName = "eodc-mcp"
)

$ErrorActionPreference = "Stop"

Write-Host "==> Verificando sesion activa en gcloud..." -ForegroundColor Cyan
$null = gcloud auth print-access-token 2>$null
if ($LASTEXITCODE -ne 0) {
  throw "Tu sesion de gcloud expiro. Ejecuta primero 'gcloud auth login' y vuelve a correr este script."
}

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $RepoRoot

# Leer configuracion publica de Firebase Web desde .env.production
$EnvFile = Join-Path $RepoRoot ".env.production"
if (-not (Test-Path $EnvFile)) {
  throw "No se encontro .env.production en la raiz del repositorio."
}
$FirebaseWebApiKey = ""
$FirebaseWebAuthDomain = ""
$FirebaseWebProjectId = $ProjectId
Get-Content $EnvFile | ForEach-Object {
  if ($_ -match "^NEXT_PUBLIC_FIREBASE_API_KEY=(.+)$") { $FirebaseWebApiKey = $Matches[1].Trim() }
  if ($_ -match "^NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=(.+)$") { $FirebaseWebAuthDomain = $Matches[1].Trim() }
  if ($_ -match "^NEXT_PUBLIC_FIREBASE_PROJECT_ID=(.+)$") { $FirebaseWebProjectId = $Matches[1].Trim() }
}
if (-not $FirebaseWebApiKey -or -not $FirebaseWebAuthDomain) {
  throw "Faltan variables NEXT_PUBLIC_FIREBASE_API_KEY o NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN en .env.production."
}

Write-Host "==> Habilitando APIs necesarias en $ProjectId..." -ForegroundColor Cyan
gcloud services enable `
  run.googleapis.com `
  cloudbuild.googleapis.com `
  artifactregistry.googleapis.com `
  secretmanager.googleapis.com `
  --project=$ProjectId

Write-Host "==> Verificando Artifact Registry ($RepoName en $Region)..." -ForegroundColor Cyan
$repoExists = gcloud artifacts repositories describe $RepoName --location=$Region --project=$ProjectId 2>$null
if ($LASTEXITCODE -ne 0) {
  gcloud artifacts repositories create $RepoName `
    --repository-format=docker `
    --location=$Region `
    --description="EODC Intelligence MCP Server images" `
    --project=$ProjectId
}

$SaEmail = "${ServiceAccountName}@${ProjectId}.iam.gserviceaccount.com"
Write-Host "==> Verificando Service Account solo lectura ($SaEmail)..." -ForegroundColor Cyan
$saExists = gcloud iam service-accounts describe $SaEmail --project=$ProjectId 2>$null
if ($LASTEXITCODE -ne 0) {
  gcloud iam service-accounts create $ServiceAccountName `
    --display-name="EODC Intelligence MCP (Firestore & Auth Read-Only)" `
    --project=$ProjectId
}

Write-Host "==> Asignando roles de solo lectura (datastore.viewer + firebaseauth.viewer)..." -ForegroundColor Cyan
gcloud projects add-iam-policy-binding $ProjectId `
  --member="serviceAccount:$SaEmail" `
  --role="roles/datastore.viewer" `
  --condition=None | Out-Null

gcloud projects add-iam-policy-binding $ProjectId `
  --member="serviceAccount:$SaEmail" `
  --role="roles/firebaseauth.viewer" `
  --condition=None | Out-Null

Write-Host "==> Verificando secreto OAuth ($SecretName) en Secret Manager..." -ForegroundColor Cyan
$secretExists = gcloud secrets describe $SecretName --project=$ProjectId 2>$null
if ($LASTEXITCODE -ne 0) {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $hexSecret = [System.BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant()
  $tempSecretFile = [System.IO.Path]::GetTempFileName()
  try {
    [System.IO.File]::WriteAllText($tempSecretFile, $hexSecret, [System.Text.Encoding]::ASCII)
    gcloud secrets create $SecretName --data-file=$tempSecretFile --project=$ProjectId
  } finally {
    Remove-Item $tempSecretFile -Force -ErrorAction SilentlyContinue
  }
}

gcloud secrets add-iam-policy-binding $SecretName `
  --member="serviceAccount:$SaEmail" `
  --role="roles/secretmanager.secretAccessor" `
  --project=$ProjectId | Out-Null

$ImageUri = "${Region}-docker.pkg.dev/${ProjectId}/${RepoName}/${ServiceName}:latest"
Write-Host "==> Construyendo imagen con Cloud Build ($ImageUri)..." -ForegroundColor Cyan
gcloud builds submit `
  --project=$ProjectId `
  --config="mcp-server/cloudbuild.yaml" `
  --substitutions="_IMAGE_URI=$ImageUri" `
  .

Write-Host "==> Desplegando en Cloud Run ($ServiceName)..." -ForegroundColor Cyan
gcloud run deploy $ServiceName `
  --project=$ProjectId `
  --region=$Region `
  --image=$ImageUri `
  --service-account=$SaEmail `
  --allow-unauthenticated `
  --memory="512Mi" `
  --cpu="1" `
  --min-instances="0" `
  --max-instances="5" `
  --set-secrets="OAUTH_SIGNING_SECRET=${SecretName}:latest" `
  --set-env-vars="NODE_ENV=production,ALLOWED_EMAIL_DOMAIN=ordendelascosas.com,FIREBASE_PROJECT_ID=$ProjectId,FIREBASE_WEB_PROJECT_ID=$FirebaseWebProjectId,FIREBASE_WEB_API_KEY=$FirebaseWebApiKey,FIREBASE_WEB_AUTH_DOMAIN=$FirebaseWebAuthDomain"

$ServiceUrl = (gcloud run services describe $ServiceName --project=$ProjectId --region=$Region --format="value(status.url)").Trim()
if (-not $ServiceUrl) {
  throw "No se pudo obtener la URL de Cloud Run."
}

Write-Host "==> Actualizando MCP_BASE_URL=$ServiceUrl..." -ForegroundColor Cyan
gcloud run services update $ServiceName `
  --project=$ProjectId `
  --region=$Region `
  --update-env-vars="MCP_BASE_URL=$ServiceUrl"

Write-Host "==> Validando endpoints en vivo ($ServiceUrl)..." -ForegroundColor Cyan
$health = Invoke-RestMethod -Uri "$ServiceUrl/healthz" -Method Get
$prm = Invoke-RestMethod -Uri "$ServiceUrl/.well-known/oauth-protected-resource" -Method Get
$asMeta = Invoke-RestMethod -Uri "$ServiceUrl/.well-known/oauth-authorization-server" -Method Get

Write-Host "Health: $($health.status) | ReadOnly: $($health.readOnly)" -ForegroundColor Green
Write-Host "Resource: $($prm.resource)" -ForegroundColor Green
Write-Host "Auth Endpoint: $($asMeta.authorization_endpoint)" -ForegroundColor Green
Write-Host ""
Write-Host "Despliegue completado. URL MCP para ChatGPT: $ServiceUrl/mcp" -ForegroundColor Yellow
Write-Host "Recuerda verificar que '$(([Uri]$ServiceUrl).Host)' este en Firebase Authentication > Settings > Authorized domains." -ForegroundColor Yellow

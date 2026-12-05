# EODC Intelligence MCP Server (`EODC ERP` — Sprint 1 Solo Lectura)

Servidor MCP independiente (**Streamable HTTP + OAuth 2.1 PKCE**) que expone 10 herramientas ejecutivas de solo lectura sobre Cloud Firestore (`companies/{companyId}/...`), reutilizando el núcleo financiero compartido en [`src/lib/intelligence/`](../src/lib/intelligence/index.ts).

## Herramientas MCP Disponibles (10)

### Módulo A — Ventas (Con IVA principal + `subtotalSinIva`, fecha `date || emissionDate || createdAt`)
1. `get_sales_summary`
2. `get_sales_breakdown`
3. `list_sales_documents`

### Módulo B — Salud Financiera (P&L Sin IVA, Flujo Histórico Real en MXN, Egresos)
4. `get_pnl_statement`
5. `get_real_cash_flow` (`payments` vs `outflows` + saldos en `bankAccounts`)
6. `list_expenses_and_costs`

### Módulo C — Cuentas por Cobrar (CxC)
7. `get_accounts_receivable_summary`
8. `get_client_receivable_detail`

### Módulo D — Cuentas por Pagar (CxP)
9. `get_accounts_payable_summary`
10. `get_provider_payable_detail`

---

## Desarrollo y Pruebas Locales

1. Copia `.env.example` a `.env` dentro de `mcp-server/` y configura las variables Firebase / `OAUTH_SIGNING_SECRET`.
2. Ejecuta pruebas unitarias y de integración (no requieren Firestore en vivo):
   ```bash
   cd mcp-server
   npm test
   npm run typecheck
   npm run build
   ```
3. Inicia el servidor localmente:
   ```bash
   npm run dev
   ```
4. Prueba con **MCP Inspector**:
   ```bash
   npx @modelcontextprotocol/inspector
   ```
   Conéctate a `http://localhost:8080/mcp` (transporte **Streamable HTTP**).

---

## Despliegue en Google Cloud Run (Fase 3)

> **Importante**: Ejecutar estos comandos únicamente cuando Dirección autorice el despliegue a producción.

### 1. Crear Service Account de Solo Lectura (`roles/datastore.viewer` + `roles/firebaseauth.viewer`)
```bash
PROJECT_ID="bind-ai-6f1fc"
SA_NAME="eodc-mcp-readonly"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud iam service-accounts create "$SA_NAME" \
  --project="$PROJECT_ID" \
  --display-name="EODC Intelligence MCP (Firestore & Auth Read-Only)"

# Solo lectura en Cloud Firestore y lectura de usuarios Firebase Auth (imposible ejecutar escrituras)
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/datastore.viewer"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/firebaseauth.viewer"
```

### 2. Guardar secreto de firma OAuth en Secret Manager
```bash
openssl rand -hex 32 | gcloud secrets create eodc-mcp-oauth-secret \
  --project="$PROJECT_ID" \
  --data-file=-

gcloud secrets add-iam-policy-binding eodc-mcp-oauth-secret \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor"
```

### 3. Construir y desplegar en Cloud Run (`us-central1`)
Desde la raíz del repositorio (o ejecutando `./mcp-server/deploy-cloudrun.ps1`):
```bash
gcloud builds submit \
  --project="$PROJECT_ID" \
  --config="mcp-server/cloudbuild.yaml" \
  --substitutions="_IMAGE_URI=us-central1-docker.pkg.dev/${PROJECT_ID}/eodc-mcp/eodc-intelligence-mcp:latest" \
  .

gcloud run deploy eodc-intelligence-mcp \
  --project="$PROJECT_ID" \
  --region="us-central1" \
  --image="us-central1-docker.pkg.dev/${PROJECT_ID}/eodc-mcp/eodc-intelligence-mcp:latest" \
  --service-account="$SA_EMAIL" \
  --allow-unauthenticated \
  --memory="512Mi" \
  --cpu="1" \
  --min-instances="0" \
  --max-instances="5" \
  --set-secrets="OAUTH_SIGNING_SECRET=eodc-mcp-oauth-secret:latest" \
  --set-env-vars="NODE_ENV=production,ALLOWED_EMAIL_DOMAIN=ordendelascosas.com,FIREBASE_PROJECT_ID=${PROJECT_ID},FIREBASE_WEB_PROJECT_ID=${PROJECT_ID},FIREBASE_WEB_API_KEY=<NEXT_PUBLIC_FIREBASE_API_KEY>,FIREBASE_WEB_AUTH_DOMAIN=<NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN>,MCP_BASE_URL=https://<CLOUD_RUN_URL>"
```
*(Nota: Una vez obtenida la URL definitiva `https://...run.app` o dominio personalizado `mcp.ordendelascosas.com`, actualizar `MCP_BASE_URL` y agregar el dominio autorizado en Firebase Authentication -> Settings -> Authorized domains).*

### 4. Conectar en ChatGPT
1. En ChatGPT -> **Settings -> Apps & Connectors -> Create Connector**.
2. Nombre: **EODC ERP**.
3. URL del servidor MCP: `https://<CLOUD_RUN_URL>/mcp`.
4. Autenticación: **OAuth** (ChatGPT descubrirá automáticamente `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server` y `/oauth/register`).
5. Iniciar sesión con una cuenta corporativa `@ordendelascosas.com` registrada en `users/{uid}`.

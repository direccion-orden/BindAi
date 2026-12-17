export interface ServerConfig {
  port: number;
  baseUrl: string;
  oauthSigningSecret: string;
  allowedEmailDomain: string;
  allowedCompanyIds: string[];
  enableSalesOrderWrite: boolean;
  salesOrderWriteAllowedEmails: string[];
  salesOrderWriteAllowedRoles: string[];
  enablePaymentEvidenceWrite: boolean;
  paymentEvidenceWriteAllowedEmails: string[];
  enableBankReconciliationWrite: boolean;
  bankReconciliationWriteAllowedEmails: string[];
  bankReconciliationWriteAllowedRoles: string[];
  firebaseProjectId?: string;
  firebaseStorageBucket: string;
  firebaseClientEmail?: string;
  firebasePrivateKey?: string;
  firebaseWeb: {
    apiKey: string;
    authDomain: string;
    projectId: string;
  };
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  authCodeTtlSeconds: number;
}

function cleanEnv(val?: string): string {
  return (val || "").replace(/^["']|["']$/g, "").trim();
}

export function loadConfig(): ServerConfig {
  const port = Number(process.env.PORT || 8080);
  const rawBaseUrl = cleanEnv(process.env.MCP_BASE_URL) || `http://localhost:${port}`;
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");

  const oauthSigningSecret = cleanEnv(process.env.OAUTH_SIGNING_SECRET);
  if (!oauthSigningSecret || oauthSigningSecret.length < 32) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "OAUTH_SIGNING_SECRET must be configured with at least 32 characters in production."
      );
    }
  }

  const allowedCompanyIds = cleanEnv(process.env.ALLOWED_COMPANY_IDS)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const rawWriteToggle = cleanEnv(process.env.MCP_ENABLE_SALES_ORDER_WRITE).toLowerCase();
  const enableSalesOrderWrite = rawWriteToggle !== "false" && rawWriteToggle !== "0";

  const salesOrderWriteAllowedEmails = cleanEnv(process.env.MCP_ORDER_WRITE_ALLOWED_EMAILS)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const salesOrderWriteAllowedRoles = cleanEnv(process.env.MCP_ORDER_WRITE_ALLOWED_ROLES)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const rawEvidenceToggle = cleanEnv(process.env.MCP_ENABLE_PAYMENT_EVIDENCE_WRITE).toLowerCase();
  const enablePaymentEvidenceWrite = rawEvidenceToggle !== "false" && rawEvidenceToggle !== "0";

  const paymentEvidenceWriteAllowedEmails = cleanEnv(
    process.env.MCP_EVIDENCE_WRITE_ALLOWED_EMAILS
  )
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const rawReconcileToggle = cleanEnv(process.env.MCP_ENABLE_BANK_RECONCILIATION_WRITE).toLowerCase();
  const enableBankReconciliationWrite =
    rawReconcileToggle !== "false" && rawReconcileToggle !== "0";

  const bankReconciliationWriteAllowedEmails = cleanEnv(
    process.env.MCP_RECONCILIATION_WRITE_ALLOWED_EMAILS
  )
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const bankReconciliationWriteAllowedRoles = cleanEnv(
    process.env.MCP_RECONCILIATION_WRITE_ALLOWED_ROLES
  )
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const firebaseProjectId = cleanEnv(process.env.FIREBASE_PROJECT_ID) || undefined;
  const firebaseWebProjectId =
    cleanEnv(process.env.FIREBASE_WEB_PROJECT_ID) || firebaseProjectId || "";
  const firebaseStorageBucket =
    cleanEnv(process.env.FIREBASE_STORAGE_BUCKET) ||
    (firebaseWebProjectId ? `${firebaseWebProjectId}.firebasestorage.app` : "");

  return {
    port,
    baseUrl,
    oauthSigningSecret:
      oauthSigningSecret || "dev-only-eodc-intelligence-secret-change-in-production-0001",
    allowedEmailDomain: (cleanEnv(process.env.ALLOWED_EMAIL_DOMAIN) || "ordendelascosas.com").toLowerCase(),
    allowedCompanyIds,
    enableSalesOrderWrite,
    salesOrderWriteAllowedEmails,
    salesOrderWriteAllowedRoles,
    enablePaymentEvidenceWrite,
    paymentEvidenceWriteAllowedEmails,
    enableBankReconciliationWrite,
    bankReconciliationWriteAllowedEmails,
    bankReconciliationWriteAllowedRoles,
    firebaseProjectId,
    firebaseStorageBucket,
    firebaseClientEmail: cleanEnv(process.env.FIREBASE_CLIENT_EMAIL) || undefined,
    firebasePrivateKey: process.env.FIREBASE_PRIVATE_KEY
      ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n").replace(/^["']|["']$/g, "")
      : undefined,
    firebaseWeb: {
      apiKey: cleanEnv(process.env.FIREBASE_WEB_API_KEY),
      authDomain:
        cleanEnv(process.env.FIREBASE_WEB_AUTH_DOMAIN) ||
        (firebaseWebProjectId ? `${firebaseWebProjectId}.firebaseapp.com` : ""),
      projectId: firebaseWebProjectId,
    },
    accessTokenTtlSeconds: 3600, // 1 hour
    refreshTokenTtlSeconds: 60 * 60 * 24 * 30, // 30 days
    authCodeTtlSeconds: 300, // 5 minutes
  };
}

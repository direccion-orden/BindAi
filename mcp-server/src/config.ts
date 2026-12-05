export interface ServerConfig {
  port: number;
  baseUrl: string;
  oauthSigningSecret: string;
  allowedEmailDomain: string;
  allowedCompanyIds: string[];
  firebaseProjectId?: string;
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

  const firebaseProjectId = cleanEnv(process.env.FIREBASE_PROJECT_ID) || undefined;
  const firebaseWebProjectId =
    cleanEnv(process.env.FIREBASE_WEB_PROJECT_ID) || firebaseProjectId || "";

  return {
    port,
    baseUrl,
    oauthSigningSecret:
      oauthSigningSecret || "dev-only-eodc-intelligence-secret-change-in-production-0001",
    allowedEmailDomain: (cleanEnv(process.env.ALLOWED_EMAIL_DOMAIN) || "ordendelascosas.com").toLowerCase(),
    allowedCompanyIds,
    firebaseProjectId,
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

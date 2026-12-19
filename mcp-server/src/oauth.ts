import crypto from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { NextFunction, Request, Response } from "express";
import { Router } from "express";
import { SignJWT, jwtVerify } from "jose";
import type { ServerConfig } from "./config.js";
import type { AuthorizedUserProfile, UserAuthorizer } from "./firebase.js";
import { logEvent } from "./logger.js";
import { createRateLimiter } from "./rateLimit.js";

const SUPPORTED_SCOPES = [
  "mcp:tools",
  "erp:read",
  "erp:orders:write",
  "erp:evidences:write",
  "erp:reconciliation:write",
] as const;

interface RegisteredClientClaims {
  typ: "dcr_client";
  client_name: string;
  redirect_uris: string[];
  scopes_version?: number;
}

interface AuthCodeClaims {
  typ: "auth_code";
  jti: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  scope: string;
  sub: string;
  email: string;
  companyId: string;
}

interface RefreshTokenClaims {
  typ: "refresh";
  jti: string;
  client_id: string;
  scope: string;
  sub: string;
  email: string;
  companyId: string;
}

interface AccessTokenClaims {
  typ: "access";
  client_id: string;
  scope: string;
  sub: string;
  email: string;
  companyId: string;
}

function getSigningKey(secret: string): Uint8Array {
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}

function isValidRedirectUri(uriStr: string): boolean {
  try {
    const u = new URL(uriStr);
    if (u.protocol === "https:") return true;
    if (
      u.protocol === "http:" &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function verifyPkceS256(codeVerifier: string, expectedChallenge: string): boolean {
  if (!codeVerifier || codeVerifier.length < 43 || codeVerifier.length > 128) {
    return false;
  }
  const digest = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  const a = Buffer.from(digest);
  const b = Buffer.from(expectedChallenge);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractClientIdFromRequest(req: Request, body: Record<string, unknown>): string {
  const bodyClientId = typeof body.client_id === "string" ? body.client_id.trim() : "";
  if (bodyClientId) return bodyClientId;

  const authHeader = req.headers.authorization || "";
  const basicMatch = /^Basic\s+(.+)$/i.exec(authHeader.trim());
  if (!basicMatch) return "";

  try {
    const decoded = Buffer.from(basicMatch[1].trim(), "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    const rawUser = colonIdx >= 0 ? decoded.slice(0, colonIdx) : decoded;
    return decodeURIComponent(rawUser.replace(/\+/g, "%20")).trim();
  } catch {
    return "";
  }
}

function resolveSameOriginAuthDomain(config: ServerConfig): string {
  if (config.baseUrl.startsWith("https://")) {
    try {
      return new URL(config.baseUrl).host;
    } catch {
      return config.firebaseWeb.authDomain;
    }
  }
  return config.firebaseWeb.authDomain;
}

export interface AuthenticatedMcpRequest extends Request {
  auth?: AuthInfo;
}

export function createOAuthRouter(config: ServerConfig, authorizer: UserAuthorizer): Router {
  const router = Router();
  const key = getSigningKey(config.oauthSigningSecret);

  // Short-lived replay guard for one-time authorization codes & rotated refresh tokens
  const usedJtis = new Map<string, number>();
  const markJtiUsed = (jti: string, ttlSeconds: number): boolean => {
    const now = Date.now();
    if (usedJtis.size > 5000) {
      for (const [k, exp] of usedJtis.entries()) {
        if (exp <= now) usedJtis.delete(k);
      }
    }
    if (usedJtis.has(jti)) return false;
    usedJtis.set(jti, now + ttlSeconds * 1000);
    return true;
  };

  const oauthLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
  });

  // 1. RFC 9728 Protected Resource Metadata
  const sendProtectedResourceMetadata = (_req: Request, res: Response) => {
    res.json({
      resource: `${config.baseUrl}/mcp`,
      authorization_servers: [config.baseUrl],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ["header"],
      resource_name:
        config.enableSalesOrderWrite ||
        config.enablePaymentEvidenceWrite ||
        config.enableBankReconciliationWrite
          ? "EODC Intelligence (EODC ERP - Lectura, Pedidos, Evidencias y Conciliación)"
          : "EODC Intelligence (EODC ERP - Solo Lectura)",
    });
  };
  router.get("/.well-known/oauth-protected-resource", sendProtectedResourceMetadata);
  router.get("/.well-known/oauth-protected-resource/mcp", sendProtectedResourceMetadata);

  // 2. RFC 8414 Authorization Server Metadata
  const sendAuthServerMetadata = (_req: Request, res: Response) => {
    res.json({
      issuer: config.baseUrl,
      authorization_endpoint: `${config.baseUrl}/oauth/authorize`,
      token_endpoint: `${config.baseUrl}/oauth/token`,
      registration_endpoint: `${config.baseUrl}/oauth/register`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: SUPPORTED_SCOPES,
    });
  };
  router.get("/.well-known/oauth-authorization-server", sendAuthServerMetadata);
  router.get("/.well-known/openid-configuration", sendAuthServerMetadata);

  // 3. RFC 7591 Dynamic Client Registration (stateless signed client_id for Cloud Run multi-instance safety)
  router.post("/oauth/register", oauthLimiter, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const rawRedirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      const redirectUris = rawRedirectUris
        .map((u) => (typeof u === "string" ? u.trim() : ""))
        .filter((u) => u && isValidRedirectUri(u));

      if (redirectUris.length === 0) {
        res.status(400).json({
          error: "invalid_redirect_uri",
          error_description: "At least one valid https (or localhost http) redirect_uri is required.",
        });
        return;
      }

      const clientName =
        typeof body.client_name === "string" && body.client_name.trim()
          ? body.client_name.trim().slice(0, 120)
          : "ChatGPT MCP Client";

      const clientId = await new SignJWT({
        typ: "dcr_client",
        client_name: clientName,
        redirect_uris: redirectUris,
        scopes_version: 4,
      } satisfies RegisteredClientClaims)
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(config.baseUrl)
        .setIssuedAt()
        .setExpirationTime("365d")
        .sign(key);

      logEvent("INFO", "oauth_client_registered", {
        clientName,
        redirectUrisCount: redirectUris.length,
        requestedAuthMethod: typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none",
      });

      res.status(201).json({
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SUPPORTED_SCOPES.join(" "),
      });
    } catch (err) {
      logEvent("ERROR", "oauth_register_error", {
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(400).json({ error: "invalid_client_metadata" });
    }
  });

  const validateClientAndAuthorizeRequest = async (params: {
    clientId: string;
    redirectUri: string;
    responseType: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: string;
  }) => {
    if (params.responseType !== "code") {
      throw new Error("response_type debe ser 'code'.");
    }
    if (!params.clientId) {
      throw new Error("client_id es requerido.");
    }
    if (!params.redirectUri || !isValidRedirectUri(params.redirectUri)) {
      throw new Error("redirect_uri inválido.");
    }
    if (!params.codeChallenge || params.codeChallengeMethod !== "S256") {
      throw new Error("PKCE S256 (code_challenge y code_challenge_method=S256) es obligatorio.");
    }

    const { payload } = await jwtVerify(params.clientId, key, {
      issuer: config.baseUrl,
    });
    if (payload.typ !== "dcr_client" || !Array.isArray(payload.redirect_uris)) {
      throw new Error("client_id inválido o expirado.");
    }
    const allowedUris = payload.redirect_uris as string[];
    if (!allowedUris.includes(params.redirectUri)) {
      throw new Error("redirect_uri no coincide con el cliente registrado.");
    }

    const requestedScopes = (params.scope || SUPPORTED_SCOPES.join(" "))
      .split(/\s+/)
      .filter((s) => (SUPPORTED_SCOPES as readonly string[]).includes(s));

    // Legacy DCR clients (registered before newer write scopes existed) keep sending
    // cached scopes on reauthorization; upgrade them for enabled write modules.
    const clientScopesVersion = Number(payload.scopes_version) || 1;
    const upgradedScopes = [...requestedScopes];
    if (clientScopesVersion < 4 && upgradedScopes.includes("mcp:tools")) {
      if (config.enableSalesOrderWrite && !upgradedScopes.includes("erp:orders:write")) {
        upgradedScopes.push("erp:orders:write");
      }
      if (
        config.enablePaymentEvidenceWrite &&
        !upgradedScopes.includes("erp:evidences:write")
      ) {
        upgradedScopes.push("erp:evidences:write");
      }
      if (
        config.enableBankReconciliationWrite &&
        !upgradedScopes.includes("erp:reconciliation:write")
      ) {
        upgradedScopes.push("erp:reconciliation:write");
      }
    }

    const effectiveScope =
      upgradedScopes.length > 0 ? upgradedScopes.join(" ") : SUPPORTED_SCOPES.join(" ");

    return {
      clientName: String(payload.client_name || "MCP Client"),
      effectiveScope,
    };
  };

  // 4. GET /oauth/authorize -> Render Google/Firebase Sign-In Consent Page
  router.get("/oauth/authorize", oauthLimiter, async (req: Request, res: Response) => {
    const clientId = String(req.query.client_id || "");
    const redirectUri = String(req.query.redirect_uri || "");
    const responseType = String(req.query.response_type || "");
    const state = String(req.query.state || "");
    const codeChallenge = String(req.query.code_challenge || "");
    const codeChallengeMethod = String(req.query.code_challenge_method || "");
    const scope = String(req.query.scope || SUPPORTED_SCOPES.join(" "));

    try {
      const { clientName, effectiveScope } = await validateClientAndAuthorizeRequest({
        clientId,
        redirectUri,
        responseType,
        codeChallenge,
        codeChallengeMethod,
        scope,
      });

      const oauthPayloadJson = JSON.stringify({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: responseType,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: codeChallengeMethod,
        scope: effectiveScope,
      });

      const firebaseConfigJson = JSON.stringify({
        ...config.firebaseWeb,
        authDomain: resolveSameOriginAuthDomain(config),
      });

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>EODC Intelligence — Autorización ERP</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f4f2ef; color: #262321; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { background: #fff; border: 1px solid #e2ddd7; border-radius: 16px; padding: 32px; max-width: 440px; width: 100%; box-shadow: 0 12px 32px rgba(0,0,0,0.06); }
    .badge { display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: #047857; background: #ecfdf5; border: 1px solid #a7f3d0; padding: 4px 10px; border-radius: 999px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #57534e; line-height: 1.5; margin: 0 0 20px; }
    .box { background: #faf9f7; border: 1px solid #e7e5e4; border-radius: 10px; padding: 14px; margin-bottom: 20px; font-size: 13px; }
    .box strong { color: #1c1917; }
    button { width: 100%; padding: 12px 16px; border: 0; border-radius: 10px; background: #1c1917; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 10px; }
    button.secondary { margin-top: 10px; background: #f5f5f4; color: #1c1917; border: 1px solid #d6d3d1; font-size: 13px; }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .err { display: none; margin-top: 14px; padding: 10px 12px; border-radius: 8px; background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; font-size: 13px; }
    .note { margin-top: 16px; font-size: 12px; color: #78716c; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">Lectura + Pedidos, Evidencias y Conciliación • OAuth 2.1 PKCE</span>
    <h1>Conectar EODC ERP con ${escapeHtml(clientName)}</h1>
    <p>Inicia sesión con tu cuenta corporativa de Google para autorizar consultas financieras (Ventas, P&amp;L, Flujo, CxC, CxP y Bancos), creación/edición de pedidos, evidencias de pago y conciliación bancaria.</p>
    <div class="box">
      <div><strong>Dominio autorizado:</strong> @${escapeHtml(config.allowedEmailDomain)}</div>
      <div><strong>Alcance:</strong> ${escapeHtml(effectiveScope)} (lectura global; escritura acotada a pedidos, evidencias y conciliación bancaria)</div>
    </div>
    <button id="loginBtn" type="button">Iniciar sesión con Google (@${escapeHtml(config.allowedEmailDomain)})</button>
    <button id="copyBtn" type="button" class="secondary" style="display:none;">Copiar enlace para abrir en Safari / Chrome</button>
    <div id="errorBox" class="err"></div>
    <div class="note">EODC Intelligence MCP Server</div>
  </div>
  <script type="module">
    import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
    import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, setPersistence, browserLocalPersistence } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";

    const firebaseConfig = ${firebaseConfigJson};
    const oauthParams = ${oauthPayloadJson};
    const STORAGE_KEY = "eodc_mcp_oauth_params";
    const PENDING_KEY = "eodc_mcp_oauth_redirect_pending";
    const btn = document.getElementById("loginBtn");
    const copyBtn = document.getElementById("copyBtn");
    const errBox = document.getElementById("errorBox");
    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent || "");

    const saveParamsForRedirect = () => {
      try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(oauthParams)); } catch {}
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ params: oauthParams, ts: Date.now() })); } catch {}
      try { sessionStorage.setItem(PENDING_KEY, "1"); } catch {}
      try { localStorage.setItem(PENDING_KEY, String(Date.now())); } catch {}
    };

    const readSavedParams = () => {
      try {
        const s = sessionStorage.getItem(STORAGE_KEY);
        if (s) return JSON.parse(s);
      } catch {}
      try {
        const l = localStorage.getItem(STORAGE_KEY);
        if (l) {
          const parsed = JSON.parse(l);
          if (parsed && parsed.params && Date.now() - Number(parsed.ts || 0) < 10 * 60 * 1000) {
            return parsed.params;
          }
        }
      } catch {}
      return oauthParams;
    };

    const clearSavedRedirectState = () => {
      try { sessionStorage.removeItem(STORAGE_KEY); } catch {}
      try { sessionStorage.removeItem(PENDING_KEY); } catch {}
      try { localStorage.removeItem(STORAGE_KEY); } catch {}
      try { localStorage.removeItem(PENDING_KEY); } catch {}
    };

    const wasRedirectPending = () => {
      try { if (sessionStorage.getItem(PENDING_KEY)) return true; } catch {}
      try {
        const ts = Number(localStorage.getItem(PENDING_KEY) || "0");
        if (ts && Date.now() - ts < 5 * 60 * 1000) return true;
      } catch {}
      return false;
    };

    const showError = (msg, showCopyFallback = false) => {
      errBox.textContent = msg;
      errBox.style.display = "block";
      if (showCopyFallback) copyBtn.style.display = "flex";
      btn.disabled = false;
      btn.textContent = "Iniciar sesión con Google (@${escapeHtml(config.allowedEmailDomain)})";
    };

    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(window.location.href);
        copyBtn.textContent = "Enlace copiado — pégalo en Safari / Chrome";
      } catch {
        prompt("Copia este enlace y ábrelo en Safari / Chrome:", window.location.href);
      }
    });

    if (isIOS) {
      copyBtn.style.display = "flex";
    }

    const completeOAuthWithUser = async (user, paramsToUse) => {
      btn.disabled = true;
      btn.textContent = "Verificando acceso...";
      const idToken = await user.getIdToken(true);
      const resp = await fetch("/oauth/authorize/callback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...paramsToUse, id_token: idToken }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.redirect_to) {
        throw new Error(data.error_description || data.error || "No autorizado");
      }
      clearSavedRedirectState();
      window.location.href = data.redirect_to;
    };

    if (!firebaseConfig.apiKey || !firebaseConfig.projectId) {
      showError("Configuración web de Firebase incompleta en el servidor MCP.");
      btn.disabled = true;
    } else {
      const app = initializeApp(firebaseConfig);
      const auth = getAuth(app);
      setPersistence(auth, browserLocalPersistence).catch(() => {});
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ hd: "${escapeHtml(config.allowedEmailDomain)}", prompt: "select_account" });

      const pendingRedirect = wasRedirectPending();
      getRedirectResult(auth)
        .then(async (redirectResult) => {
          const resolvedUser = (redirectResult && redirectResult.user) || (pendingRedirect ? auth.currentUser : null);
          if (resolvedUser) {
            const paramsToUse = readSavedParams();
            await completeOAuthWithUser(resolvedUser, paramsToUse);
          } else if (pendingRedirect) {
            clearSavedRedirectState();
            showError(
              "Tu navegador embebido no conservó la sesión al volver de Google. Toca 'Copiar enlace' y ábrelo directamente en Safari.",
              true
            );
          }
        })
        .catch((e) => {
          clearSavedRedirectState();
          showError(e && e.message ? e.message : "Error al completar inicio de sesión", true);
        });

      btn.addEventListener("click", async () => {
        errBox.style.display = "none";
        btn.disabled = true;
        btn.textContent = "Verificando acceso...";
        if (isIOS) {
          try {
            saveParamsForRedirect();
            await signInWithRedirect(auth, provider);
            return;
          } catch (e) {
            clearSavedRedirectState();
            showError(e && e.message ? e.message : "Error al redirigir a Google", true);
            return;
          }
        }
        try {
          const result = await signInWithPopup(auth, provider);
          await completeOAuthWithUser(result.user, oauthParams);
        } catch (e) {
          const code = e && e.code ? String(e.code) : "";
          if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
            saveParamsForRedirect();
            await signInWithRedirect(auth, provider);
            return;
          }
          showError(e && e.message ? e.message : "Error al iniciar sesión", isIOS);
        }
      });
    }
  </script>
</body>
</html>`);
    } catch (err) {
      res.status(400).json({
        error: "invalid_request",
        error_description: err instanceof Error ? err.message : "Invalid authorization request",
      });
    }
  });

  // 5. POST /oauth/authorize/callback -> Verify Firebase ID token & issue short-lived PKCE auth code
  router.post("/oauth/authorize/callback", oauthLimiter, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const idToken = String(body.id_token || "").trim();
      if (!idToken) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "Firebase id_token is required.",
        });
        return;
      }

      const clientId = String(body.client_id || "");
      const redirectUri = String(body.redirect_uri || "");
      const responseType = String(body.response_type || "code");
      const state = String(body.state || "");
      const codeChallenge = String(body.code_challenge || "");
      const codeChallengeMethod = String(body.code_challenge_method || "");
      const scope = String(body.scope || SUPPORTED_SCOPES.join(" "));

      const { effectiveScope } = await validateClientAndAuthorizeRequest({
        clientId,
        redirectUri,
        responseType,
        codeChallenge,
        codeChallengeMethod,
        scope,
      });

      const user: AuthorizedUserProfile = await authorizer.verifyFirebaseIdToken(idToken);
      const jti = crypto.randomUUID();
      const code = await new SignJWT({
        typ: "auth_code",
        jti,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: effectiveScope,
        sub: user.uid,
        email: user.email,
        companyId: user.companyId,
      } satisfies AuthCodeClaims)
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(config.baseUrl)
        .setIssuedAt()
        .setExpirationTime(`${config.authCodeTtlSeconds}s`)
        .sign(key);

      const redirectTarget = new URL(redirectUri);
      redirectTarget.searchParams.set("code", code);
      if (state) redirectTarget.searchParams.set("state", state);

      logEvent("INFO", "oauth_code_issued", {
        uid: user.uid,
        companyId: user.companyId,
        scope: effectiveScope,
      });

      res.json({ redirect_to: redirectTarget.toString() });
    } catch (err) {
      logEvent("WARNING", "oauth_authorize_denied", {
        reason: err instanceof Error ? err.message : String(err),
      });
      res.status(403).json({
        error: "access_denied",
        error_description: err instanceof Error ? err.message : "Acceso denegado",
      });
    }
  });

  // Helper to mint access + rotating refresh token pair
  const issueTokenPair = async (params: {
    uid: string;
    email: string;
    companyId: string;
    clientId: string;
    scope: string;
  }) => {
    const accessToken = await new SignJWT({
      typ: "access",
      client_id: params.clientId,
      scope: params.scope,
      sub: params.uid,
      email: params.email,
      companyId: params.companyId,
    } satisfies AccessTokenClaims)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(config.baseUrl)
      .setAudience(`${config.baseUrl}/mcp`)
      .setIssuedAt()
      .setExpirationTime(`${config.accessTokenTtlSeconds}s`)
      .sign(key);

    const refreshToken = await new SignJWT({
      typ: "refresh",
      jti: crypto.randomUUID(),
      client_id: params.clientId,
      scope: params.scope,
      sub: params.uid,
      email: params.email,
      companyId: params.companyId,
    } satisfies RefreshTokenClaims)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(config.baseUrl)
      .setIssuedAt()
      .setExpirationTime(`${config.refreshTokenTtlSeconds}s`)
      .sign(key);

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: config.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: params.scope,
    };
  };

  // 6. POST /oauth/token -> authorization_code (PKCE) & rotating refresh_token
  router.post("/oauth/token", oauthLimiter, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");

    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const grantType = String(body.grant_type || "");

      if (grantType === "authorization_code") {
        const code = String(body.code || "");
        const clientId = extractClientIdFromRequest(req, body);
        const redirectUri = String(body.redirect_uri || "");
        const codeVerifier = String(body.code_verifier || "");

        if (!code || !clientId || !redirectUri || !codeVerifier) {
          logEvent("WARNING", "oauth_token_error", {
            grantType,
            reason: "missing_required_fields",
            hasCode: Boolean(code),
            hasClientId: Boolean(clientId),
            hasRedirectUri: Boolean(redirectUri),
            hasCodeVerifier: Boolean(codeVerifier),
          });
          res.status(400).json({
            error: "invalid_request",
            error_description: "code, client_id, redirect_uri, and code_verifier are required.",
          });
          return;
        }

        const { payload } = await jwtVerify(code, key, { issuer: config.baseUrl });
        if (payload.typ !== "auth_code") {
          logEvent("WARNING", "oauth_token_error", { grantType, reason: "invalid_code_type" });
          res.status(400).json({ error: "invalid_grant", error_description: "Invalid code type." });
          return;
        }
        const claims = payload as unknown as AuthCodeClaims;

        if (!markJtiUsed(claims.jti, config.authCodeTtlSeconds)) {
          logEvent("WARNING", "oauth_token_error", { grantType, reason: "code_already_used" });
          res.status(400).json({ error: "invalid_grant", error_description: "Code already used." });
          return;
        }
        if (claims.client_id !== clientId || claims.redirect_uri !== redirectUri) {
          logEvent("WARNING", "oauth_token_error", {
            grantType,
            reason: claims.client_id !== clientId ? "client_id_mismatch" : "redirect_uri_mismatch",
          });
          res.status(400).json({
            error: "invalid_grant",
            error_description: "client_id or redirect_uri mismatch.",
          });
          return;
        }
        if (!verifyPkceS256(codeVerifier, claims.code_challenge)) {
          logEvent("WARNING", "oauth_token_error", { grantType, reason: "pkce_verification_failed" });
          res.status(400).json({
            error: "invalid_grant",
            error_description: "PKCE code_verifier verification failed.",
          });
          return;
        }

        const tokens = await issueTokenPair({
          uid: claims.sub,
          email: claims.email,
          companyId: claims.companyId,
          clientId: claims.client_id,
          scope: claims.scope,
        });

        logEvent("INFO", "oauth_token_issued", {
          grantType: "authorization_code",
          uid: claims.sub,
          companyId: claims.companyId,
        });

        res.json(tokens);
        return;
      }

      if (grantType === "refresh_token") {
        const refreshToken = String(body.refresh_token || "");
        const reqClientId = extractClientIdFromRequest(req, body);
        if (!refreshToken) {
          logEvent("WARNING", "oauth_token_error", { grantType, reason: "missing_refresh_token" });
          res.status(400).json({
            error: "invalid_request",
            error_description: "refresh_token is required.",
          });
          return;
        }

        const { payload } = await jwtVerify(refreshToken, key, { issuer: config.baseUrl });
        if (payload.typ !== "refresh") {
          logEvent("WARNING", "oauth_token_error", { grantType, reason: "invalid_refresh_type" });
          res.status(400).json({ error: "invalid_grant", error_description: "Invalid token type." });
          return;
        }
        const claims = payload as unknown as RefreshTokenClaims;
        if (reqClientId && reqClientId !== claims.client_id) {
          logEvent("WARNING", "oauth_token_error", { grantType, reason: "refresh_client_id_mismatch" });
          res.status(400).json({ error: "invalid_grant", error_description: "client_id mismatch." });
          return;
        }
        if (!markJtiUsed(claims.jti, config.refreshTokenTtlSeconds)) {
          res.status(400).json({
            error: "invalid_grant",
            error_description: "Refresh token has already been rotated.",
          });
          return;
        }

        // Re-verify user status & companyId in Firebase Auth + Firestore on refresh
        const freshUser = await authorizer.revalidateUid(claims.sub);

        const tokens = await issueTokenPair({
          uid: freshUser.uid,
          email: freshUser.email,
          companyId: freshUser.companyId,
          clientId: claims.client_id,
          scope: claims.scope,
        });

        logEvent("INFO", "oauth_token_refreshed", {
          uid: freshUser.uid,
          companyId: freshUser.companyId,
        });

        res.json(tokens);
        return;
      }

      res.status(400).json({
        error: "unsupported_grant_type",
        error_description: "Only authorization_code and refresh_token are supported.",
      });
    } catch (err) {
      logEvent("WARNING", "oauth_token_error", {
        reason: err instanceof Error ? err.message : String(err),
      });
      res.status(400).json({
        error: "invalid_grant",
        error_description: err instanceof Error ? err.message : "Token request failed.",
      });
    }
  });

  return router;
}

export function createBearerAuthMiddleware(config: ServerConfig) {
  const key = getSigningKey(config.oauthSigningSecret);

  return async (req: AuthenticatedMcpRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization || "";
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());

    const sendUnauthorized = (reason: string) => {
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${config.baseUrl}/.well-known/oauth-protected-resource", error="invalid_token", error_description="${reason.replace(/"/g, "'")}"`
      );
      res.status(401).json({
        error: "unauthorized",
        error_description: reason,
      });
    };

    if (!match) {
      sendUnauthorized("Missing Bearer token.");
      return;
    }

    try {
      const token = match[1].trim();
      const { payload } = await jwtVerify(token, key, {
        issuer: config.baseUrl,
        audience: `${config.baseUrl}/mcp`,
      });

      if (payload.typ !== "access") {
        sendUnauthorized("Invalid token type.");
        return;
      }

      const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
      const companyId = typeof payload.companyId === "string" ? payload.companyId : "";
      const uid = typeof payload.sub === "string" ? payload.sub : "";

      if (!uid || !companyId || !email.endsWith(`@${config.allowedEmailDomain}`)) {
        sendUnauthorized("User domain or tenant authorization invalid.");
        return;
      }
      if (config.allowedCompanyIds.length > 0 && !config.allowedCompanyIds.includes(companyId)) {
        sendUnauthorized("Company not authorized.");
        return;
      }

      req.auth = {
        token,
        clientId: String(payload.client_id || ""),
        scopes: String(payload.scope || "")
          .split(/\s+/)
          .filter(Boolean),
        expiresAt: typeof payload.exp === "number" ? payload.exp : undefined,
        extra: {
          uid,
          email,
          companyId,
        },
      };
      next();
    } catch (err) {
      sendUnauthorized(err instanceof Error ? err.message : "Invalid or expired Bearer token.");
    }
  };
}

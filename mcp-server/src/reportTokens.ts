import crypto from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type { AccountsReceivableReportOptions } from "../../src/lib/intelligence/index.js";
import type { ServerConfig } from "./config.js";

export interface CxCReportTokenPayload {
  uid: string;
  companyId: string;
  filters: AccountsReceivableReportOptions;
}

const REPORT_DOWNLOAD_TTL_SECONDS = 1800; // 30 minutes

function getSigningKey(secret: string): Uint8Array {
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}

export async function createCxCPdfDownloadToken(
  config: ServerConfig,
  params: CxCReportTokenPayload
): Promise<{ token: string; downloadUrl: string; expiresAt: string }> {
  const key = getSigningKey(config.oauthSigningSecret);
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + REPORT_DOWNLOAD_TTL_SECONDS;

  const token = await new SignJWT({
    typ: "cxc_report_download",
    sub: params.uid,
    companyId: params.companyId,
    filters: params.filters,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(config.baseUrl)
    .setAudience(`${config.baseUrl}/reports/cxc-pdf`)
    .setIssuedAt(nowSec)
    .setExpirationTime(expSec)
    .sign(key);

  const downloadUrl = `${config.baseUrl}/reports/cxc-pdf?token=${encodeURIComponent(token)}`;
  return {
    token,
    downloadUrl,
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}

export async function verifyCxCPdfDownloadToken(
  config: ServerConfig,
  token: string
): Promise<CxCReportTokenPayload> {
  const key = getSigningKey(config.oauthSigningSecret);
  const { payload } = await jwtVerify(token, key, {
    issuer: config.baseUrl,
    audience: `${config.baseUrl}/reports/cxc-pdf`,
  });

  if (payload.typ !== "cxc_report_download") {
    throw new Error("Tipo de token de reporte inválido.");
  }

  const uid = typeof payload.sub === "string" ? payload.sub : "";
  const companyId = typeof payload.companyId === "string" ? payload.companyId : "";
  if (!uid || !companyId) {
    throw new Error("Token de descarga incompleto.");
  }

  const rawFilters =
    payload.filters && typeof payload.filters === "object"
      ? (payload.filters as AccountsReceivableReportOptions)
      : {};

  return {
    uid,
    companyId,
    filters: rawFilters,
  };
}

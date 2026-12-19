import crypto from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type {
  AccountsReceivableReportOptions,
  SalesPdfDocumentType,
} from "../../src/lib/intelligence/index.js";
import type { ServerConfig } from "./config.js";

export interface CxCReportTokenPayload {
  uid: string;
  companyId: string;
  filters: AccountsReceivableReportOptions;
}

export interface SalesDocPdfTokenPayload {
  uid: string;
  companyId: string;
  documentType: SalesPdfDocumentType;
  documentId: string;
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

export async function createSalesDocPdfDownloadToken(
  config: ServerConfig,
  params: SalesDocPdfTokenPayload
): Promise<{ token: string; downloadUrl: string; expiresAt: string }> {
  const key = getSigningKey(config.oauthSigningSecret);
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + REPORT_DOWNLOAD_TTL_SECONDS;

  const token = await new SignJWT({
    typ: "sales_doc_pdf_download",
    sub: params.uid,
    companyId: params.companyId,
    documentType: params.documentType,
    documentId: params.documentId,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(config.baseUrl)
    .setAudience(`${config.baseUrl}/reports/document-pdf`)
    .setIssuedAt(nowSec)
    .setExpirationTime(expSec)
    .sign(key);

  const downloadUrl = `${config.baseUrl}/reports/document-pdf?token=${encodeURIComponent(token)}`;
  return {
    token,
    downloadUrl,
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}

export async function verifySalesDocPdfDownloadToken(
  config: ServerConfig,
  token: string
): Promise<SalesDocPdfTokenPayload> {
  const key = getSigningKey(config.oauthSigningSecret);
  const { payload } = await jwtVerify(token, key, {
    issuer: config.baseUrl,
    audience: `${config.baseUrl}/reports/document-pdf`,
  });

  if (payload.typ !== "sales_doc_pdf_download") {
    throw new Error("Tipo de token de documento PDF inválido.");
  }

  const uid = typeof payload.sub === "string" ? payload.sub : "";
  const companyId = typeof payload.companyId === "string" ? payload.companyId : "";
  const documentType = payload.documentType;
  const documentId = typeof payload.documentId === "string" ? payload.documentId : "";

  if (!uid || !companyId || !documentId || (documentType !== "pedido" && documentType !== "remision")) {
    throw new Error("Token de descarga de documento incompleto o inválido.");
  }

  return {
    uid,
    companyId,
    documentType,
    documentId,
  };
}

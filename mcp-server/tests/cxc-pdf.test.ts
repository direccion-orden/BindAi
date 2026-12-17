import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Firestore } from "firebase-admin/firestore";
import { createApp } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import type { UserAuthorizer } from "../src/firebase.js";

const COMPANY_ID = "0cb93750-138e-4b7d-832e-3a37b95c5093";

function createCxCMockFirestore(): Firestore {
  const sampleDate = "2026-12-01";
  const subcollections: Record<string, Record<string, Record<string, unknown>>> = {
    clients: {
      "cli-1": { legalName: "Empresa Demo SA", rfc: "EDM010101AAA" },
      "cli-2": { legalName: "Comercializadora Sur", rfc: "CSU020202BBB" },
    },
    locations: {
      "loc-1": { name: "Proyectos Monterrey" },
      "loc-2": { name: "CDMX" },
    },
    facturas: {
      "fac-1": {
        invoiceNumber: "500",
        emissionDate: sampleDate,
        locationId: "loc-1",
        clientId: "cli-1",
        status: "timbrada",
        totalAmount: 5800,
      },
    },
    remisiones: {
      "rem-1": {
        remissionNumber: "REM-100",
        date: sampleDate,
        locationId: "loc-2",
        clientId: "cli-2",
        status: "activo",
        totalAmount: 11600,
      },
    },
    pedidos: {
      "ped-1": {
        orderNumber: "PED-00010",
        createdAt: sampleDate,
        locationId: "loc-1",
        clientId: "cli-1",
        status: "por_surtir",
        totalAmount: 3480,
      },
    },
    payments: {
      "pay-1": {
        date: sampleDate,
        amount: 1600,
        documentType: "remision",
        documentId: "rem-1",
        documentNumber: "REM-100",
        status: "activo",
      },
    },
    anticipos: {
      "ant-1": {
        folio: 1,
        clientId: "cli-1",
        locationId: "loc-1",
        status: "recibido",
        amount: 500,
        applications: [],
        receivedAt: sampleDate,
      },
    },
  };

  const makeSnap = (docsMap: Record<string, Record<string, unknown>>) => ({
    docs: Object.entries(docsMap).map(([id, data]) => ({
      id,
      exists: true,
      data: () => structuredClone(data),
    })),
  });

  return {
    collection: (name: string) => {
      if (name !== "companies") {
        return { doc: () => ({ get: async () => ({ exists: false }) }) };
      }
      return {
        doc: () => ({
          collection: (subName: string) => ({
            get: async () => makeSnap(subcollections[subName] || {}),
          }),
        }),
      };
    },
  } as unknown as Firestore;
}

async function mintReadToken(baseUrl: string): Promise<string> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "CxC PDF Test", redirect_uris: [redirectUri] }),
  });
  const { client_id } = (await regRes.json()) as { client_id: string };
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

  const authRes = await fetch(`${baseUrl}/oauth/authorize/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id_token: "valid-token",
      client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: "mcp:tools erp:read",
    }),
  });
  const { redirect_to } = (await authRes.json()) as { redirect_to: string };
  const code = new URL(redirect_to).searchParams.get("code")!;

  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return access_token;
}

describe("MCP Accounts Receivable PDF Export Tool", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";

  const authorizer: UserAuthorizer = {
    async verifyFirebaseIdToken() {
      return {
        uid: "uid-director",
        email: "direccion@ordendelascosas.com",
        companyId: COMPANY_ID,
        role: "OWNER",
      };
    },
    async revalidateUid() {
      return {
        uid: "uid-director",
        email: "direccion@ordendelascosas.com",
        companyId: COMPANY_ID,
        role: "OWNER",
      };
    },
  };

  before(async () => {
    const db = createCxCMockFirestore();
    const config: ServerConfig = {
      port: 0,
      baseUrl: "http://127.0.0.1:0",
      oauthSigningSecret: "test-secret-0123456789abcdef0123456789abcdef",
      allowedEmailDomain: "ordendelascosas.com",
      allowedCompanyIds: [COMPANY_ID],
      enableSalesOrderWrite: true,
      salesOrderWriteAllowedEmails: [],
      salesOrderWriteAllowedRoles: [],
      enablePaymentEvidenceWrite: true,
      paymentEvidenceWriteAllowedEmails: [],
      enableBankReconciliationWrite: true,
      bankReconciliationWriteAllowedEmails: [],
      bankReconciliationWriteAllowedRoles: [],
      firebaseStorageBucket: "test-bucket.firebasestorage.app",
      firebaseWeb: { apiKey: "fake", authDomain: "fake.firebaseapp.com", projectId: "fake" },
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86400,
      authCodeTtlSeconds: 300,
    };

    const app = createApp({ config, db, authorizer });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        config.baseUrl = baseUrl;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("generates a signed CxC PDF download link and serves a valid PDF binary", async () => {
    const token = await mintReadToken(baseUrl);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "cxc-pdf-client", version: "1.0.0" });
    await client.connect(transport);

    // 1. Export full CxC report
    const res = await client.callTool({
      name: "export_accounts_receivable_pdf",
      arguments: {},
    });
    assert.notEqual(res.isError, true);
    const parsed = JSON.parse((res.content as { text: string }[])[0].text) as {
      data: {
        downloadUrl: string;
        fileName: string;
        mimeType: string;
        clientsCount: number;
        documentsCount: number;
        kpis: {
          totalCuentasCobrar: number;
          facturasPendientes: number;
          remisionesPedidos: number;
          anticiposCreditos: number;
        };
      };
    };

    assert.equal(parsed.data.mimeType, "application/pdf");
    assert.match(parsed.data.fileName, /^detallado_cuentas_cobrar_\d{4}-\d{2}-\d{2}\.pdf$/);
    assert.equal(parsed.data.clientsCount, 2);
    assert.equal(parsed.data.documentsCount, 4);
    assert.equal(parsed.data.kpis.facturasPendientes, 5800);
    assert.equal(parsed.data.kpis.remisionesPedidos, 13480); // 10000 + 3480
    assert.equal(parsed.data.kpis.anticiposCreditos, 500);
    assert.equal(parsed.data.kpis.totalCuentasCobrar, 18780);
    assert.ok(parsed.data.downloadUrl.startsWith(`${baseUrl}/reports/cxc-pdf?token=`));

    // 2. Download PDF using signed URL
    const pdfResp = await fetch(parsed.data.downloadUrl);
    assert.equal(pdfResp.status, 200);
    assert.equal(pdfResp.headers.get("content-type"), "application/pdf");
    assert.match(
      pdfResp.headers.get("content-disposition") || "",
      /attachment; filename="detallado_cuentas_cobrar_/
    );
    const pdfBuf = Buffer.from(await pdfResp.arrayBuffer());
    assert.ok(pdfBuf.byteLength > 1000);
    assert.equal(pdfBuf.subarray(0, 5).toString("ascii"), "%PDF-");

    // 3. Reject missing or tampered download tokens
    const noTokenResp = await fetch(`${baseUrl}/reports/cxc-pdf`);
    assert.equal(noTokenResp.status, 400);

    const badTokenResp = await fetch(`${baseUrl}/reports/cxc-pdf?token=invalid.jwt.token`);
    assert.equal(badTokenResp.status, 401);

    // 4. Filter by locationName
    const filteredRes = await client.callTool({
      name: "export_accounts_receivable_pdf",
      arguments: { locationName: "Monterrey" },
    });
    const filteredJson = JSON.parse((filteredRes.content as { text: string }[])[0].text) as {
      data: { clientsCount: number; kpis: { totalCuentasCobrar: number }; downloadUrl: string };
    };
    assert.equal(filteredJson.data.clientsCount, 1);
    assert.equal(filteredJson.data.kpis.totalCuentasCobrar, 8780); // 5800 + 3480 - 500
    const filteredPdfResp = await fetch(filteredJson.data.downloadUrl);
    assert.equal(filteredPdfResp.status, 200);

    await client.close();
  });
});

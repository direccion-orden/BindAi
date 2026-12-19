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

function createSalesPdfMockFirestore(): Firestore {
  const companyData = {
    name: "EL ORDEN DE LAS COSAS",
    rfc: "EODC010101AAA",
    address: "Av. Gómez Morín, Monterrey, N.L.",
    phone: "81-0000-0000",
  };
  const subcollections: Record<string, Record<string, Record<string, unknown>>> = {
    settings: {
      ticket: { customCompanyName: "EL ORDEN DE LAS COSAS", showRfc: true },
    },
    clients: {
      "cli-1": { legalName: "Margarita Reyes", number: 42 },
      "cli-2": { legalName: "Constructora del Norte SA", clientNumber: "CLI-00105" },
    },
    pedidos: {
      "ped-1": {
        orderNumber: "PED-02950",
        clientId: "cli-1",
        clientName: "Margarita Reyes",
        status: "remisionado",
        createdAt: "2026-12-10T18:00:00Z",
        quoteNumber: "COT-0100",
        projectName: "Vestidor Principal",
        notes: "Entregar en recepción",
        items: [
          {
            productName: "Organizador Acrílico",
            variantTitle: "Transparente Grande",
            sku: "ORG-001",
            quantity: 2,
            unitPrice: 1000,
            discountPercentage: 10,
          },
        ],
        subtotal: 2000,
        totalDiscount: 200,
        tax: 288,
        totalAmount: 2088,
        paidAmount: 2088,
      },
    },
    remisiones: {
      "rem-legacy": {
        remissionNumber: "34278",
        orderNumber: "PED-02100",
        clientId: "cli-1",
        clientName: "Margarita Reyes",
        status: "pagada",
        date: "2026-01-15",
        items: [
          {
            productName: "Set Hermético",
            quantity: 1,
            unitPrice: 1000,
            // Corrupted legacy percentage > 100 must be sanitized to 0
            discountPercentage: 45000,
          },
        ],
        subtotal: 1000,
        tax: 160,
        totalAmount: 1160,
        paidAmount: 1160,
      },
    },
  };

  const makeQuery = (
    colName: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    limitVal?: number
  ) => {
    const run = () => {
      const col = subcollections[colName] || {};
      let entries = Object.entries(col).map(([id, data]) => ({ id, data }));
      for (const f of filters) {
        entries = entries.filter(({ data }) => (f.op === "==" ? data[f.field] === f.value : true));
      }
      if (limitVal !== undefined) entries = entries.slice(0, limitVal);
      const docs = entries.map(({ id, data }) => ({
        id,
        exists: true,
        data: () => structuredClone(data),
      }));
      return { empty: docs.length === 0, docs };
    };
    return {
      where: (field: string, op: string, value: unknown) =>
        makeQuery(colName, [...filters, { field, op, value }], limitVal),
      limit: (n: number) => makeQuery(colName, filters, n),
      get: async () => run(),
      doc: (docId: string) => ({
        get: async () => {
          const rec = subcollections[colName]?.[docId];
          return {
            id: docId,
            exists: Boolean(rec),
            data: () => (rec ? structuredClone(rec) : undefined),
          };
        },
      }),
    };
  };

  return {
    collection: (name: string) => {
      if (name !== "companies") {
        return { doc: () => ({ get: async () => ({ exists: false }) }) };
      }
      return {
        doc: (id: string) => ({
          get: async () => ({
            id,
            exists: id === COMPANY_ID,
            data: () => (id === COMPANY_ID ? structuredClone(companyData) : undefined),
          }),
          collection: (subName: string) => makeQuery(subName),
        }),
      };
    },
  } as unknown as Firestore;
}

async function mintOAuthToken(baseUrl: string): Promise<string> {
  const redirectUri = "https://agent.meta.ai/api/hatch/oauth/callback";
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "PDF Doc Test", redirect_uris: [redirectUri] }),
  });
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };
  const codeVerifier = crypto.randomBytes(48).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  const cbRes = await fetch(`${baseUrl}/oauth/authorize/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id_token: "valid-token",
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      state: "s1",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: "mcp:tools erp:read",
    }),
  });
  const { redirect_to: redirectTo } = (await cbRes.json()) as { redirect_to: string };
  const code = new URL(redirectTo).searchParams.get("code") || "";
  const tokRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }).toString(),
  });
  const { access_token: accessToken } = (await tokRes.json()) as { access_token: string };
  return accessToken;
}

describe("MCP Pedido & Remisión PDF Export Tool & Endpoint", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";

  const authorizer: UserAuthorizer = {
    async verifyFirebaseIdToken() {
      return { uid: "uid-1", email: "direccion@ordendelascosas.com", companyId: COMPANY_ID, role: "OWNER" };
    },
    async revalidateUid() {
      return { uid: "uid-1", email: "direccion@ordendelascosas.com", companyId: COMPANY_ID, role: "OWNER" };
    },
  };

  before(async () => {
    const db = createSalesPdfMockFirestore();
    const cfg: ServerConfig = {
      port: 0,
      baseUrl: "http://127.0.0.1:0",
      oauthSigningSecret: "test-secret-0123456789abcdef0123456789abcdef",
      allowedEmailDomain: "ordendelascosas.com",
      allowedCompanyIds: [COMPANY_ID],
      enableSalesOrderWrite: false,
      salesOrderWriteAllowedEmails: [],
      salesOrderWriteAllowedRoles: [],
      enablePaymentEvidenceWrite: false,
      paymentEvidenceWriteAllowedEmails: [],
      enableBankReconciliationWrite: false,
      bankReconciliationWriteAllowedEmails: [],
      bankReconciliationWriteAllowedRoles: [],
      firebaseStorageBucket: "test-bucket.firebasestorage.app",
      firebaseWeb: { apiKey: "fake", authDomain: "fake.firebaseapp.com", projectId: "fake" },
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86400,
      authCodeTtlSeconds: 300,
    };
    const app = createApp({ config: cfg, db, authorizer });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        cfg.baseUrl = baseUrl;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("exports pedido and remision PDFs by folio/ID and serves valid PDF bytes", async () => {
    const accessToken = await mintOAuthToken(baseUrl);
    const client = new Client({ name: "sales-pdf-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
      })
    );

    // 1. Export Pedido by numeric folio shorthand "2950"
    const pedRes = await client.callTool({
      name: "export_sales_document_pdf",
      arguments: { documentType: "pedido", documentNumber: "2950" },
    });
    const pedPayload = JSON.parse(((pedRes.content as { text: string }[])[0]).text);
    assert.equal(pedPayload.data.documentNumber, "PED-02950");
    assert.equal(pedPayload.data.fileName, "PED-02950.pdf");
    assert.equal(pedPayload.data.clientNumber, "CLI-00042");
    assert.equal(pedPayload.data.total, 2088);

    const pedPdfResp = await fetch(pedPayload.data.downloadUrl);
    assert.equal(pedPdfResp.status, 200);
    assert.equal(pedPdfResp.headers.get("content-type"), "application/pdf");
    assert.match(pedPdfResp.headers.get("content-disposition") || "", /PED-02950\.pdf/);
    const pedBytes = Buffer.from(await pedPdfResp.arrayBuffer());
    assert.equal(pedBytes.subarray(0, 5).toString("ascii"), "%PDF-");

    // 2. Export Remisión with corrupted legacy discountPercentage > 100 sanitized safely
    const remRes = await client.callTool({
      name: "export_sales_document_pdf",
      arguments: { documentType: "remision", documentNumber: "REM-34278" },
    });
    const remPayload = JSON.parse(((remRes.content as { text: string }[])[0]).text);
    assert.equal(remPayload.data.documentId, "rem-legacy");
    assert.equal(remPayload.data.fileName, "34278.pdf");
    assert.equal(remPayload.data.discount, 0);
    assert.equal(remPayload.data.total, 1160);

    const remPdfResp = await fetch(remPayload.data.downloadUrl);
    assert.equal(remPdfResp.status, 200);
    const remBytes = Buffer.from(await remPdfResp.arrayBuffer());
    assert.equal(remBytes.subarray(0, 5).toString("ascii"), "%PDF-");

    // 3. Reject tampered token
    const badResp = await fetch(`${baseUrl}/reports/document-pdf?token=invalid.jwt.token`);
    assert.equal(badResp.status, 401);

    await client.close();
  });
});

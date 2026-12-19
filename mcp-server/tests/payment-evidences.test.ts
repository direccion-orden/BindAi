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
import type { EvidenceStorageLike } from "../../src/lib/intelligence/index.js";

const COMPANY_ID = "0cb93750-138e-4b7d-832e-3a37b95c5093";

function createEvidenceMockFirestore(): {
  db: Firestore;
  store: Record<string, Record<string, Record<string, unknown>>>;
} {
  const store: Record<string, Record<string, Record<string, unknown>>> = {
    clients: {
      "cli-1": {
        legalName: "Constructora del Norte SA",
        rfc: "CDN010101AAA",
      },
    },
    locations: {
      "loc-1": { name: "Proyectos Monterrey" },
    },
    payment_evidences: {},
  };

  const makeQuery = (
    colName: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    limitVal?: number
  ) => {
    const run = () => {
      const col = store[colName] || {};
      let entries = Object.entries(col).map(([id, data]) => ({ id, data }));
      for (const f of filters) {
        entries = entries.filter(({ data }) => (f.op === "==" ? data[f.field] === f.value : true));
      }
      if (limitVal !== undefined) {
        entries = entries.slice(0, limitVal);
      }
      const docs = entries.map(({ id, data }) => ({
        id,
        exists: true,
        data: () => structuredClone(data),
      }));
      return {
        empty: docs.length === 0,
        docs,
      };
    };

    return {
      where: (field: string, op: string, value: unknown) =>
        makeQuery(colName, [...filters, { field, op, value }], limitVal),
      limit: (n: number) => makeQuery(colName, filters, n),
      get: async () => run(),
      doc: (docId: string) => ({
        get: async () => {
          const rec = store[colName]?.[docId];
          return {
            id: docId,
            exists: Boolean(rec),
            data: () => (rec ? structuredClone(rec) : undefined),
          };
        },
        set: async (payload: Record<string, unknown>) => {
          store[colName] = store[colName] || {};
          store[colName][docId] = { ...payload };
        },
      }),
    };
  };

  const db = {
    collection: (name: string) => {
      if (name !== "companies") {
        return { doc: () => ({ get: async () => ({ exists: false }) }) };
      }
      return {
        doc: (_companyId: string) => ({
          collection: (subName: string) => makeQuery(subName),
        }),
      };
    },
  } as unknown as Firestore;

  return { db, store };
}

function createMockStorage(): {
  storage: EvidenceStorageLike;
  uploads: Array<{ path: string; bytes: Buffer; options?: Record<string, unknown> }>;
} {
  const uploads: Array<{ path: string; bytes: Buffer; options?: Record<string, unknown> }> = [];
  const storage: EvidenceStorageLike = {
    bucket: (name?: string) => ({
      name: name || "test-bucket.firebasestorage.app",
      file: (path: string) => ({
        name: path,
        save: async (data: Buffer, options?: Record<string, unknown>) => {
          uploads.push({ path, bytes: data, options });
        },
      }),
    }),
  };
  return { storage, uploads };
}

async function mintOAuthToken(baseUrl: string, scope?: string): Promise<string> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Evidence Test", redirect_uris: [redirectUri] }),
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
      ...(scope ? { scope } : {}),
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

describe("MCP Payment Evidence Upload Tool (Image & PDF via openai/fileParams)", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";
  let fetchCount = 0;

  const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const samplePdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF", "ascii");

  const mockFetcher: typeof fetch = async (input) => {
    fetchCount += 1;
    const url = String(input);
    if (url.includes("comprobante-png")) {
      return new Response(samplePng, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (url.includes("comprobante-pdf")) {
      return new Response(samplePdf, {
        status: 200,
        headers: { "content-type": "application/pdf" },
      });
    }
    if (url.includes("bad-html")) {
      return new Response("<html>Not a receipt</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("Not Found", { status: 404 });
  };

  const authorizer: UserAuthorizer = {
    async verifyFirebaseIdToken() {
      return {
        uid: "uid-ventas",
        email: "ventas@ordendelascosas.com",
        companyId: COMPANY_ID,
        role: "ventas",
      };
    },
    async revalidateUid() {
      return {
        uid: "uid-ventas",
        email: "ventas@ordendelascosas.com",
        companyId: COMPANY_ID,
        role: "ventas",
      };
    },
  };

  before(async () => {
    const { db } = createEvidenceMockFirestore();
    const { storage } = createMockStorage();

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

    const app = createApp({
      config,
      db,
      storage,
      authorizer,
    });

    // Inject mock fetcher via direct request test + app server; wait: createApp doesn't expose evidenceFetcher,
    // so let's test tools/list & scope via HTTP and invoke createPaymentEvidence with mockFetcher too!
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

  it("advertises openai/fileParams schema and enforces erp:evidences:write scope", async () => {
    const readOnlyToken = await mintOAuthToken(baseUrl, "mcp:tools erp:read");
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${readOnlyToken}` } },
    });
    const client = new Client({ name: "ev-ro-client", version: "1.0.0" });
    await client.connect(transport);

    const listed = await client.listTools();
    const evTool = listed.tools.find((t) => t.name === "create_payment_evidence");
    assert.ok(evTool, "create_payment_evidence must be registered");
    assert.deepEqual(evTool._meta?.["openai/fileParams"], ["file"]);
    const fileSchema = (evTool.inputSchema.properties as Record<string, any>).file;
    assert.deepEqual(fileSchema.required, ["download_url", "file_id"]);
    assert.equal(fileSchema.additionalProperties, false);

    const callRes = await client.callTool({
      name: "create_payment_evidence",
      arguments: {
        file: {
          download_url: "https://files.oaiusercontent.com/comprobante-png",
          file_id: "file_123",
        },
        clientId: "cli-1",
      },
    });
    assert.equal(callRes.isError, true);
    assert.match((callRes.content as { text: string }[])[0].text, /erp:evidences:write/);

    await client.close();
  });

  it("downloads image and PDF safely, validates magic bytes, stores unconfirmed evidence, and deduplicates by file_id", async () => {
    const { createPaymentEvidence } = await import("../../src/lib/intelligence/index.js");
    const { db, store } = createEvidenceMockFirestore();
    const { storage, uploads } = createMockStorage();
    fetchCount = 0;

    // 1. Block SSRF / non-HTTPS URLs
    await assert.rejects(
      () =>
        createPaymentEvidence(
          db,
          storage,
          COMPANY_ID,
          {
            file: { download_url: "http://127.0.0.1/secret.png", file_id: "f-ssrf-1" },
            clientId: "cli-1",
          },
          { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
          { storageBucket: "test-bucket.firebasestorage.app", fetcher: mockFetcher }
        ),
      /HTTPS/
    );

    await assert.rejects(
      () =>
        createPaymentEvidence(
          db,
          storage,
          COMPANY_ID,
          {
            file: { download_url: "https://169.254.169.254/latest/meta-data", file_id: "f-ssrf-2" },
            clientId: "cli-1",
          },
          { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
          { storageBucket: "test-bucket.firebasestorage.app", fetcher: mockFetcher }
        ),
      /privado/
    );

    // 2. Reject HTML disguised as file
    await assert.rejects(
      () =>
        createPaymentEvidence(
          db,
          storage,
          COMPANY_ID,
          {
            file: {
              download_url: "https://files.oaiusercontent.com/bad-html",
              file_id: "f-bad",
              file_name: "fake.pdf",
            },
            clientId: "cli-1",
          },
          { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
          { storageBucket: "test-bucket.firebasestorage.app", fetcher: mockFetcher }
        ),
      /no corresponde a una imagen válida/
    );

    // 3. Valid PNG upload
    const pngRes = await createPaymentEvidence(
      db,
      storage,
      COMPANY_ID,
      {
        file: {
          download_url: "https://files.oaiusercontent.com/comprobante-png",
          file_id: "file_png_1",
          file_name: "transferencia bbva",
        },
        clientId: "cli-1",
        amount: 2500.5,
        date: "2026-12-09",
        notes: "SPEI ref 1234",
      },
      { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
      { storageBucket: "test-bucket.firebasestorage.app", fetcher: mockFetcher }
    );
    assert.equal(pngRes.data.deduplicated, false);
    assert.equal(pngRes.data.evidence.fileType, "image");
    assert.equal(pngRes.data.evidence.mimeType, "image/png");
    assert.equal(pngRes.data.evidence.fileName, "transferencia_bbva.png");
    assert.equal(pngRes.data.evidence.confirmed, false);
    assert.equal(pngRes.data.evidence.status, "available");
    assert.match(pngRes.data.evidence.imageUrl, /\?alt=media&token=/);
    assert.equal(uploads.length, 1);

    // 4. Valid PDF upload
    const pdfRes = await createPaymentEvidence(
      db,
      storage,
      COMPANY_ID,
      {
        file: {
          download_url: "https://files.oaiusercontent.com/comprobante-pdf",
          file_id: "file_pdf_1",
          file_name: "comprobante.pdf",
        },
        clientId: "cli-1",
        locationName: "Monterrey",
      },
      { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
      { storageBucket: "test-bucket.firebasestorage.app", fetcher: mockFetcher }
    );
    assert.equal(pdfRes.data.deduplicated, false);
    assert.equal(pdfRes.data.evidence.fileType, "pdf");
    assert.equal(pdfRes.data.evidence.mimeType, "application/pdf");
    assert.equal(pdfRes.data.evidence.fileName, "comprobante.pdf");
    assert.equal(pdfRes.data.evidence.confirmed, false);
    assert.equal(uploads.length, 2);

    // 5. Idempotency by file_id skips download & storage upload
    const prevFetches = fetchCount;
    const retryRes = await createPaymentEvidence(
      db,
      storage,
      COMPANY_ID,
      {
        file: {
          download_url: "https://files.oaiusercontent.com/comprobante-pdf",
          file_id: "file_pdf_1",
        },
        clientId: "cli-1",
      },
      { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
      { storageBucket: "test-bucket.firebasestorage.app", fetcher: mockFetcher }
    );
    assert.equal(retryRes.data.deduplicated, true);
    assert.equal(retryRes.data.evidence.id, pdfRes.data.evidence.id);
    assert.equal(fetchCount, prevFetches);
    assert.equal(uploads.length, 2);
    assert.equal(Object.keys(store.payment_evidences).length, 2);

    // 6. Generic / Muse client: fileBase64 data URI upload & SHA-256 content deduplication
    const pngBase64 = samplePng.toString("base64");
    const b64Res = await createPaymentEvidence(
      db,
      storage,
      COMPANY_ID,
      {
        fileBase64: `data:image/png;base64,${pngBase64}`,
        fileName: "comprobante-muse.png",
        clientId: "cli-1",
        amount: 2500,
        notes: "Enviado desde Muse WhatsApp",
      },
      { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
      { storageBucket: "test-bucket.firebasestorage.app" }
    );
    assert.equal(b64Res.data.deduplicated, false);
    assert.equal(b64Res.data.evidence.fileType, "image");
    assert.equal(b64Res.data.evidence.mimeType, "image/png");
    assert.equal(b64Res.data.evidence.fileName, "comprobante-muse.png");
    assert.equal(b64Res.data.evidence.amount, 2500);
    assert.equal(uploads.length, 3);

    const b64Retry = await createPaymentEvidence(
      db,
      storage,
      COMPANY_ID,
      {
        fileBase64: pngBase64,
        clientId: "cli-1",
      },
      { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
      { storageBucket: "test-bucket.firebasestorage.app" }
    );
    assert.equal(b64Retry.data.deduplicated, true);
    assert.equal(b64Retry.data.evidence.id, b64Res.data.evidence.id);
    assert.equal(uploads.length, 3);

    // 7. Generic / Muse client: fileUrl HTTPS upload without ChatGPT file_id
    const urlRes = await createPaymentEvidence(
      db,
      storage,
      COMPANY_ID,
      {
        fileUrl: "https://files.oaiusercontent.com/comprobante-pdf",
        fileName: "spei.pdf",
        clientId: "cli-1",
        idempotencyKey: "muse-msg-999",
      },
      { uid: "uid-ventas", email: "ventas@ordendelascosas.com" },
      { storageBucket: "test-bucket.firebasestorage.app", fetcher: mockFetcher }
    );
    assert.equal(urlRes.data.deduplicated, false);
    assert.equal(urlRes.data.evidence.fileType, "pdf");
    assert.equal(urlRes.data.evidence.fileName, "spei.pdf");
    assert.equal(uploads.length, 4);
  });
});

import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Firestore } from "firebase-admin/firestore";
import { SignJWT } from "jose";
import { createApp } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import type { UserAuthorizer } from "../src/firebase.js";
import type { EvidenceStorageLike } from "../../src/lib/intelligence/index.js";

const COMPANY_ID = "0cb93750-138e-4b7d-832e-3a37b95c5093";

// Minimal valid 1x1 PNG binary
const TINY_PNG_BASE64 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
).toString("base64");

function createTransferMockFirestore(): {
  db: Firestore;
  store: Record<string, Record<string, Record<string, unknown>>>;
  txStore: Record<string, Record<string, Record<string, unknown>>>;
} {
  const store: Record<string, Record<string, Record<string, unknown>>> = {
    bankAccounts: {
      "ba-bbva": {
        name: "BBVA CUENTA 97444",
        accountNumber: "01234597444",
        type: "bank",
        currency: "MXN",
        initialBalance: 50000,
        balance: 50000,
        accountId: "acc-102-1",
      },
      "ba-banregio": {
        name: "Banregio Operativa 11223",
        accountNumber: "11223",
        type: "bank",
        currency: "MXN",
        initialBalance: 20000,
        balance: 20000,
        accountId: "acc-102-2",
      },
    },
    accounts: {
      "acc-102-1": { code: "102.01", name: "BBVA MXN", type: "ACTIVO", level: 2, balance: 50000 },
      "acc-102-2": { code: "102.02", name: "Banregio MXN", type: "ACTIVO", level: 2, balance: 20000 },
      "acc-118-1": { code: "118.01", name: "IVA Acreditable", type: "ACTIVO", level: 2, balance: 0 },
      "acc-601-1": { code: "601.01", name: "Gastos Generales", type: "GASTOS", level: 2, balance: 0 },
      "acc-602-1": { code: "602.01", name: "Honorarios Legales y Notariales", type: "GASTOS", level: 2, balance: 0 },
    },
    locations: {
      "loc-1": { name: "Matriz Monterrey" },
    },
    vendors: {},
    expense_classification_rules: {},
    counters: {
      sequences: { gastos: 0, vendors: 0 },
    },
    expenses_inbox: {
      "cfdi-gg-1": {
        invoiceNumber: "F-9021",
        uuid: "11111111-2222-3333-4444-555555555555",
        emisorName: "GG CONSULTORIA LEGAL SC",
        emisorRfc: "GCL200101AB1",
        total: 2784,
        subtotal: 2400,
        tax: 384,
        vatRate: 0.16,
        paidAmount: 0,
        status: "pending",
        date: "2026-12-21",
        concept: "Honorarios notariales",
      },
      "cfdi-mensajeria": {
        invoiceNumber: "ENV-778",
        uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        emisorName: "PAQUETERIA EXPRESS SA",
        emisorRfc: "PEX190202XY2",
        total: 812,
        subtotal: 700,
        tax: 112,
        vatRate: 0.16,
        paidAmount: 0,
        status: "pending",
        date: "2026-12-22",
        concept: "Envío de mercancía",
      },
    },
    expenses: {},
    outflows: {},
    journal_entries: {},
  };

  const txStore: Record<string, Record<string, Record<string, unknown>>> = {
    "ba-bbva": {
      "tx-bbva-notario": {
        date: "2026-12-21",
        concept: "SPEI ENVIADO GG CONSULTORIA LEGAL BNET01002612210045425330 NOTARIO",
        reference: "2112260",
        amount: -2784,
        type: "EXPENSE",
        reconciled: false,
      },
      "tx-bbva-comision": {
        date: "2026-12-21",
        concept: "COMISION TRANSFERENCIA SPEI",
        reference: "COM-2112",
        amount: -6.5,
        type: "EXPENSE",
        reconciled: false,
      },
    },
    "ba-banregio": {},
  };

  const makeSnap = (
    colData: Record<string, Record<string, unknown>>,
    targetBacking: Record<string, Record<string, unknown>> = colData
  ) => ({
    empty: Object.keys(colData).length === 0,
    docs: Object.entries(colData).map(([id, data]) => ({
      id,
      exists: true,
      ref: {
        id,
        update: async (patch: Record<string, unknown>) => {
          targetBacking[id] = { ...targetBacking[id], ...structuredClone(patch) };
        },
        delete: async () => {
          delete targetBacking[id];
        },
      },
      data: () => structuredClone(data),
    })),
  });

  const makeSubCollection = (colName: string, backing: Record<string, Record<string, unknown>>) => ({
    get: async () => makeSnap(backing, backing),
    where: (field: string, op: string, value: unknown) => ({
      get: async () => {
        const filtered: Record<string, Record<string, unknown>> = {};
        for (const [id, rec] of Object.entries(backing)) {
          if (op === "==" && rec[field] === value) {
            filtered[id] = rec;
          }
        }
        return makeSnap(filtered, backing);
      },
    }),
    doc: (docId: string) => ({
      id: docId,
      get: async () => {
        const rec = backing[docId];
        return {
          id: docId,
          exists: Boolean(rec),
          data: () => (rec ? structuredClone(rec) : undefined),
        };
      },
      set: async (payload: Record<string, unknown>, opts?: { merge?: boolean }) => {
        backing[docId] = opts?.merge
          ? { ...(backing[docId] || {}), ...structuredClone(payload) }
          : structuredClone(payload);
      },
      update: async (patch: Record<string, unknown>) => {
        if (!backing[docId]) throw new Error(`Document ${colName}/${docId} not found`);
        backing[docId] = { ...backing[docId], ...structuredClone(patch) };
      },
      collection: (nestedName: string) => {
        if (colName === "bankAccounts" && nestedName === "transactions") {
          txStore[docId] = txStore[docId] || {};
          return makeSubCollection(`bankAccounts/${docId}/transactions`, txStore[docId]);
        }
        throw new Error(`Unsupported subcollection: ${colName}/${docId}/${nestedName}`);
      },
    }),
  });

  const db = {
    collection: (name: string) => {
      if (name !== "companies") {
        return { doc: () => ({ get: async () => ({ exists: false }) }) };
      }
      return {
        doc: (_cid: string) => ({
          collection: (subName: string) => {
            store[subName] = store[subName] || {};
            return makeSubCollection(subName, store[subName]);
          },
        }),
      };
    },
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: { get: () => Promise<unknown> }) => Promise<unknown>;
        set: (ref: { set: (data: Record<string, unknown>, opts?: { merge?: boolean }) => Promise<void> }, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      }) => Promise<T>
    ) => {
      const pendingSets: Array<() => Promise<void>> = [];
      const txObj = {
        get: (ref: { get: () => Promise<unknown> }) => ref.get(),
        set: (
          ref: { set: (data: Record<string, unknown>, opts?: { merge?: boolean }) => Promise<void> },
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) => {
          pendingSets.push(() => ref.set(data, opts));
        },
      };
      const result = await fn(txObj);
      for (const op of pendingSets) await op();
      return result;
    },
  } as unknown as Firestore;

  return { db, store, txStore };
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
    body: JSON.stringify({ client_name: "Transfer Expense Test", redirect_uris: [redirectUri] }),
  });
  const reg = (await regRes.json()) as { client_id: string };

  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");

  const approveRes = await fetch(`${baseUrl}/oauth/authorize/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id_token: "valid-token",
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: scope || "mcp:tools erp:read erp:reconciliation:write",
    }),
  });
  const approved = (await approveRes.json()) as { redirect_to: string };
  const code = new URL(approved.redirect_to).searchParams.get("code")!;

  const tokRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: reg.client_id,
      code_verifier: verifier,
    }).toString(),
  });
  const tok = (await tokRes.json()) as { access_token: string };
  return tok.access_token;
}

describe("MCP register_expense_from_transfer", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";
  let mockDb: ReturnType<typeof createTransferMockFirestore>;
  let mockStorage: ReturnType<typeof createMockStorage>;
  let client: Client;

  before(async () => {
    mockDb = createTransferMockFirestore();
    mockStorage = createMockStorage();

    const secret = "test-secret-0123456789abcdef0123456789abcdef";
    const config: ServerConfig = {
      port: 0,
      baseUrl: "http://127.0.0.1:0",
      oauthSigningSecret: secret,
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
      firebaseWeb: {
        apiKey: "fake",
        authDomain: "fake.firebaseapp.com",
        projectId: "fake",
      },
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86400,
      authCodeTtlSeconds: 300,
    };

    const authorizer: UserAuthorizer = {
      verifyFirebaseIdToken: async () => ({
        uid: "u-admin",
        email: "direccion@ordendelascosas.com",
        companyId: COMPANY_ID,
        role: "admin",
      }),
      revalidateUid: async () => ({
        uid: "u-admin",
        email: "direccion@ordendelascosas.com",
        companyId: COMPANY_ID,
        role: "admin",
      }),
    };

    const placeholderApp = createApp({
      db: mockDb.db,
      config,
      authorizer,
      storage: mockStorage.storage,
    });

    await new Promise<void>((resolve) => {
      server = placeholderApp.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    config.baseUrl = baseUrl;

    const accessToken = await mintOAuthToken(baseUrl);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    });
    client = new Client({ name: "transfer-test-client", version: "1.0.0" });
    await client.connect(transport);
  });

  after(async () => {
    await client?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const callJson = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(result.isError), false, JSON.stringify(result));
    const textItem = (result.content as { type: string; text?: string }[])[0];
    return JSON.parse(textItem.text || "{}") as { data: any; metadata: any };
  };

  it("registers BBVA receipt, links SAT CFDI, uploads file, creates vendor, and reconciles bank tx + deduplicates", async () => {
    const res = await callJson("register_expense_from_transfer", {
      amount: 2784,
      date: "21 diciembre 2026, 10:12",
      beneficiaryName: "GG CONSULTORIA LEGAL",
      concept: "NOTARIO",
      reference: "2112260",
      operationFolio: "0045425330",
      trackingKey: "BNET01002612210045425330",
      sourceBankName: "BBVA",
      sourceAccountLast4: "97444",
      destinationAccountLast4: "00105",
      transferCommission: 6.5,
      fileBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
      fileName: "comprobante_bbva_notario.png",
    });

    assert.equal(res.data.deduplicated, false);
    assert.equal(res.data.expense.documentNumber, "GAS-00001");
    assert.equal(res.data.expense.date, "2026-12-21");
    assert.equal(res.data.expense.amount, 2784);
    assert.equal(res.data.expense.subtotal, 2400);
    assert.equal(res.data.expense.tax, 384);
    assert.equal(res.data.expense.accountCode, "602.01");
    assert.equal(res.data.expense.vendorCreated, true);
    assert.equal(res.data.expense.status, "paid");
    assert.equal(res.data.expense.paidAmount, 2784);
    assert.ok(res.data.expense.receiptUrl?.includes("firebasestorage.googleapis.com"));
    assert.equal(mockStorage.uploads.length, 1);

    // Linked & paid SAT CFDI
    assert.equal(res.data.fiscalInvoice.status, "linked");
    assert.equal(res.data.fiscalInvoice.satInvoiceId, "cfdi-gg-1");
    assert.equal(mockDb.store.expenses_inbox["cfdi-gg-1"].status, "paid");
    assert.equal(mockDb.store.expenses_inbox["cfdi-gg-1"].linkedExpenseId, res.data.expense.id);

    // Reconciled bank movement + accounting balances
    assert.equal(res.data.bankReconciliation.status, "reconciled");
    assert.equal(res.data.bankReconciliation.bankAccountId, "ba-bbva");
    assert.equal(res.data.bankReconciliation.transactionId, "tx-bbva-notario");
    assert.equal(mockDb.txStore["ba-bbva"]["tx-bbva-notario"].reconciled, true);
    assert.equal(mockDb.store.accounts["acc-602-1"].balance, 2400);
    assert.equal(mockDb.store.accounts["acc-118-1"].balance, 384);
    assert.equal(mockDb.store.accounts["acc-102-1"].balance, 50000 - 2784);
    assert.equal(mockDb.store.bankAccounts["ba-bbva"].balance, 50000 - 2784);
    assert.equal(res.data.bankReconciliation.commissionBankCandidate?.transactionId, "tx-bbva-comision");

    // Retrying with same tracking key deduplicates cleanly
    const retry = await callJson("register_expense_from_transfer", {
      amount: 2784,
      date: "2026-12-21",
      trackingKey: "BNET01002612210045425330",
    });
    assert.equal(retry.data.deduplicated, true);
    assert.equal(retry.data.expense.id, res.data.expense.id);
    assert.equal(Object.keys(mockDb.store.expenses).length, 1);
  });

  it("links SAT CFDI as processed and leaves expense pending when bank movement is not yet imported", async () => {
    const res = await callJson("register_expense_from_transfer", {
      amount: 812,
      date: "2026-12-22",
      beneficiaryName: "PAQUETERIA EXPRESS",
      concept: "Envío urgente",
      trackingKey: "SPEI-ENV-0001",
    });

    assert.equal(res.data.deduplicated, false);
    assert.equal(res.data.expense.documentNumber, "GAS-00002");
    assert.equal(res.data.expense.status, "pending");
    assert.equal(res.data.expense.paidAmount, 0);
    assert.equal(res.data.fiscalInvoice.status, "linked");
    assert.equal(res.data.fiscalInvoice.satInvoiceId, "cfdi-mensajeria");
    assert.equal(mockDb.store.expenses_inbox["cfdi-mensajeria"].status, "processed");
    assert.equal(mockDb.store.expenses_inbox["cfdi-mensajeria"].linkedExpenseId, res.data.expense.id);
    assert.equal(res.data.bankReconciliation.status, "not_found_pending_import");
    assert.equal(res.data.bankReconciliation.outflowId, null);
  });

  it("marks expense pending fiscal invoice and pending bank reconciliation when neither exists", async () => {
    const res = await callJson("register_expense_from_transfer", {
      amount: 1500,
      date: "2026-12-22",
      beneficiaryName: "TALLER DE DISEÑO LOCAL",
      concept: "Reparación de mueble",
      operationFolio: "99887766",
    });

    assert.equal(res.data.expense.documentNumber, "GAS-00003");
    assert.equal(res.data.expense.status, "pending");
    assert.equal(res.data.fiscalInvoice.status, "pending_invoice");
    assert.equal(res.data.bankReconciliation.status, "not_found_pending_import");

    const saved = mockDb.store.expenses[res.data.expense.id];
    assert.equal(saved.isPendingFiscalInvoice, true);
    assert.equal(saved.isProvisional, true);
    assert.equal(saved.createdFromTransferReceipt, true);
  });

  it("supports dryRun preview without mutating Firestore and blocks tokens without erp:reconciliation:write", async () => {
    const beforeCount = Object.keys(mockDb.store.expenses).length;
    const preview = await callJson("register_expense_from_transfer", {
      amount: 450,
      date: "2026-12-22",
      beneficiaryName: "PAPELERIA DEMO",
      dryRun: true,
    });
    assert.equal(preview.data.dryRun, true);
    assert.equal(Object.keys(mockDb.store.expenses).length, beforeCount);

    // Token missing erp:reconciliation:write
    const readOnlyToken = await new SignJWT({
      typ: "access",
      client_id: "c1",
      scope: "mcp:tools erp:read",
      sub: "u-admin",
      email: "direccion@ordendelascosas.com",
      companyId: COMPANY_ID,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(baseUrl)
      .setAudience(`${baseUrl}/mcp`)
      .setExpirationTime("1h")
      .sign(crypto.createHash("sha256").update("test-secret-0123456789abcdef0123456789abcdef", "utf8").digest());

    const roTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${readOnlyToken}` } },
    });
    const roClient = new Client({ name: "ro-client", version: "1.0.0" });
    await roClient.connect(roTransport);
    const errRes = await roClient.callTool({
      name: "register_expense_from_transfer",
      arguments: { amount: 100 },
    });
    assert.equal(Boolean(errRes.isError), true);
    await roClient.close();
  });
});

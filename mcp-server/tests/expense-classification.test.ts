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

const COMPANY_ID = "0cb93750-138e-4b7d-832e-3a37b95c5093";

function createClassificationMockFirestore(): {
  db: Firestore;
  store: Record<string, Record<string, Record<string, unknown>>>;
} {
  const store: Record<string, Record<string, Record<string, unknown>>> = {
    accounts: {
      "acc-100": { code: "600", name: "Gastos", type: "GASTOS", level: 0, balance: 0 },
      "acc-102-1": { code: "102.01", name: "BBVA MXN", type: "ACTIVO", level: 2, balance: 50000 },
      "acc-118-1": { code: "118.01", name: "IVA Acreditable", type: "ACTIVO", level: 2, balance: 320 },
      "acc-601-1": { code: "601.01", name: "Gastos Generales", type: "GASTOS", level: 2, balance: 2000 },
      "acc-602-1": { code: "602.01", name: "Honorarios Legales", type: "GASTOS", level: 2, balance: 0 },
      "acc-501-1": { code: "501.01", name: "Costo de Empaque", type: "COSTOS", level: 2, balance: 500 },
    },
    cost_centers: {
      "cc-admin": { code: "ADM", name: "Administración", classification: "gasto" },
      "cc-ventas": { code: "VTA", name: "Ventas Digitales", classification: "gasto" },
      "cc-prod": { code: "PRO", name: "Producción", classification: "costo" },
    },
    locations: {
      "loc-1": { name: "Matriz Monterrey", channelType: "traditional" },
      "loc-2": { name: "TikTok", channelType: "digital" },
    },
    vendors: {
      "ven-1": { name: "Despacho Legal Norte SC", rfc: "DLN100101AA1" },
    },
    expense_classification_rules: {},
    expenses: {
      "exp-1": {
        documentNumber: "GAS-00010",
        date: "2026-12-20",
        vendorId: "ven-1",
        vendorName: "Despacho Legal Norte SC",
        concept: "Escrituración",
        subtotal: 2000,
        tax: 320,
        amount: 2320,
        status: "paid",
        accountId: "acc-601-1",
        accountCode: "601.01",
        accountName: "Gastos Generales",
        costCenterId: "cc-admin",
        costCenterName: "Administración",
        locationId: "loc-1",
        locationName: "Matriz Monterrey",
        satInvoiceId: "cfdi-1",
        journalEntryId: "je-1",
        items: [
          {
            productName: "Escrituración",
            claveProdServ: "80121600",
            quantity: 1,
            unitCost: 2000,
            accountId: "acc-601-1",
            costCenterId: "cc-admin",
            locationId: "loc-1",
          },
        ],
      },
      "exp-pending": {
        documentNumber: "GAS-00011",
        date: "2026-12-21",
        vendorName: "Proveedor Empaques",
        concept: "Cajas",
        subtotal: 1000,
        amount: 1160,
        status: "pending",
        accountId: "acc-601-1",
        accountCode: "601.01",
        accountName: "Gastos Generales",
        costCenterId: null,
        locationId: "loc-1",
        items: [{ productName: "Cajas", quantity: 1, unitCost: 1000, accountId: "acc-601-1", costCenterId: null }],
      },
    },
    expenses_inbox: {
      "cfdi-1": {
        folio: "F-100",
        uuid: "11111111-1111-1111-1111-111111111111",
        emisorName: "Despacho Legal Norte SC",
        total: 2320,
        status: "paid",
        linkedExpenseId: "exp-1",
        accountId: "acc-601-1",
        accountCode: "601.01",
        accountName: "Gastos Generales",
        costCenterId: "cc-admin",
      },
    },
    outflows: {},
    journal_entries: {
      "je-1": {
        type: "egreso",
        date: "2026-12-20",
        documentId: "exp-1",
        status: "activa",
        entries: [
          {
            accountId: "acc-601-1",
            accountCode: "601.01",
            accountName: "Gastos Generales",
            costCenterId: "cc-admin",
            debit: 2000,
            credit: 0,
          },
          {
            accountId: "acc-118-1",
            accountCode: "118.01",
            accountName: "IVA Acreditable",
            debit: 320,
            credit: 0,
          },
          {
            accountId: "acc-102-1",
            accountCode: "102.01",
            accountName: "BBVA MXN",
            debit: 0,
            credit: 2320,
          },
        ],
      },
    },
  };

  const makeSnap = (colName: string, colData: Record<string, Record<string, unknown>>) => ({
    empty: Object.keys(colData).length === 0,
    docs: Object.entries(colData).map(([id, data]) => ({
      id,
      exists: true,
      ref: {
        id,
        update: async (patch: Record<string, unknown>) => {
          store[colName][id] = { ...store[colName][id], ...structuredClone(patch) };
        },
        set: async (payload: Record<string, unknown>, opts?: { merge?: boolean }) => {
          store[colName][id] = opts?.merge
            ? { ...(store[colName][id] || {}), ...structuredClone(payload) }
            : structuredClone(payload);
        },
      },
      data: () => structuredClone(data),
    })),
  });

  const makeCol = (colName: string) => {
    store[colName] = store[colName] || {};
    const backing = store[colName];
    return {
      get: async () => makeSnap(colName, backing),
      where: (field: string, op: string, value: unknown) => ({
        get: async () => {
          const filtered: Record<string, Record<string, unknown>> = {};
          for (const [id, rec] of Object.entries(backing)) {
            if (op === "==" && rec[field] === value) {
              filtered[id] = rec;
            }
          }
          return makeSnap(colName, filtered);
        },
      }),
      doc: (docId: string) => ({
        id: docId,
        get: async () => {
          const rec = backing[docId];
          return {
            id: docId,
            exists: Boolean(rec),
            ref: {
              id: docId,
              update: async (patch: Record<string, unknown>) => {
                backing[docId] = { ...backing[docId], ...structuredClone(patch) };
              },
              set: async (payload: Record<string, unknown>, opts?: { merge?: boolean }) => {
                backing[docId] = opts?.merge
                  ? { ...(backing[docId] || {}), ...structuredClone(payload) }
                  : structuredClone(payload);
              },
            },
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
      }),
    };
  };

  const db = {
    collection: (name: string) => {
      if (name !== "companies") {
        return { doc: () => ({ get: async () => ({ exists: false }) }) };
      }
      return {
        doc: () => ({
          collection: (subName: string) => makeCol(subName),
        }),
      };
    },
  } as unknown as Firestore;

  return { db, store };
}

async function mintOAuthToken(baseUrl: string): Promise<string> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Classification Test", redirect_uris: [redirectUri] }),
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
      scope: "mcp:tools erp:read erp:reconciliation:write",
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

describe("MCP list_accounting_catalogs & update_expense_classification", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";
  let mockDb: ReturnType<typeof createClassificationMockFirestore>;
  let client: Client;

  before(async () => {
    mockDb = createClassificationMockFirestore();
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

    const app = createApp({ db: mockDb.db, config, authorizer });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    config.baseUrl = baseUrl;

    const accessToken = await mintOAuthToken(baseUrl);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    client = new Client({ name: "classification-test-client", version: "1.0.0" });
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

  it("lists accounting catalogs (filtering out top-level summary accounts) and exposes account/costCenter on list_expenses_and_costs", async () => {
    const cats = await callJson("list_accounting_catalogs", { accountScope: "egresos" });
    assert.equal(cats.data.accounts.some((a: any) => a.code === "600"), false);
    assert.equal(cats.data.accounts.some((a: any) => a.code === "102.01"), false);
    assert.equal(cats.data.accounts.some((a: any) => a.code === "602.01"), true);
    assert.equal(cats.data.costCenters.length, 3);
    assert.equal(cats.data.locations.length, 2);

    const listRes = await callJson("list_expenses_and_costs", {
      period: { year: 2026, month: 12 },
    });
    const exp1 = listRes.data.items.find((i: any) => i.id === "exp-1");
    assert.ok(exp1);
    assert.equal(exp1.accountCode, "601.01");
    assert.equal(exp1.costCenterId, "cc-admin");
  });

  it("supports dryRun and reclassifies expense + linked SAT inbox + journal entry + account balances", async () => {
    const preview = await callJson("update_expense_classification", {
      documentNumber: "GAS-00010",
      accountingAccountCode: "602.01",
      costCenterName: "Ventas Digitales",
      dryRun: true,
    });
    assert.equal(preview.data.dryRun, true);
    assert.equal(preview.data.previous.accountCode, "601.01");
    assert.equal(preview.data.updated.accountCode, "602.01");
    assert.equal(preview.data.updated.costCenterId, "cc-ventas");
    assert.deepEqual(preview.data.updatedJournalEntryIds, ["je-1"]);
    assert.equal(mockDb.store.expenses["exp-1"].accountId, "acc-601-1"); // unchanged

    const applied = await callJson("update_expense_classification", {
      documentNumber: "GAS-00010",
      accountingAccountCode: "602.01",
      costCenterName: "Ventas Digitales",
      locationName: "TikTok",
    });

    assert.equal(applied.data.dryRun, false);
    assert.equal(applied.data.expenseId, "exp-1");
    assert.equal(applied.data.satInvoiceId, "cfdi-1");
    assert.equal(applied.data.updated.accountId, "acc-602-1");
    assert.equal(applied.data.updated.costCenterId, "cc-ventas");
    assert.equal(applied.data.updated.locationId, "loc-2");
    assert.equal(applied.data.learnedRuleSaved, true);

    // Both expenses and expenses_inbox updated synchronously
    assert.equal(mockDb.store.expenses["exp-1"].accountId, "acc-602-1");
    assert.equal(mockDb.store.expenses["exp-1"].costCenterId, "cc-ventas");
    assert.equal((mockDb.store.expenses["exp-1"].items as any[])[0].accountId, "acc-602-1");
    assert.equal((mockDb.store.expenses["exp-1"].items as any[])[0].costCenterId, "cc-ventas");
    assert.equal(mockDb.store.expenses_inbox["cfdi-1"].accountId, "acc-602-1");
    assert.equal(mockDb.store.expenses_inbox["cfdi-1"].costCenterId, "cc-ventas");

    // Journal entry debit line updated & VAT/bank untouched; account balances shifted
    const jeEntries = mockDb.store.journal_entries["je-1"].entries as any[];
    assert.equal(jeEntries[0].accountId, "acc-602-1");
    assert.equal(jeEntries[0].costCenterId, "cc-ventas");
    assert.equal(jeEntries[1].accountCode, "118.01"); // VAT intact
    assert.equal(jeEntries[2].accountCode, "102.01"); // Bank intact
    assert.equal(mockDb.store.accounts["acc-601-1"].balance, 0);
    assert.equal(mockDb.store.accounts["acc-602-1"].balance, 2000);
    assert.equal(mockDb.store.vendors["ven-1"].defaultAccountId, "acc-602-1");
    assert.equal(mockDb.store.vendors["ven-1"].defaultCostCenterId, "cc-ventas");
  });

  it("updates costCenterId alone on pending expense and blocks tokens without write scope", async () => {
    const res = await callJson("update_expense_classification", {
      expenseId: "exp-pending",
      costCenterCode: "PRO",
    });
    assert.equal(res.data.updated.accountId, "acc-601-1");
    assert.equal(res.data.updated.costCenterId, "cc-prod");
    assert.equal(res.data.updatedJournalEntryIds.length, 0);
    assert.equal(mockDb.store.expenses["exp-pending"].costCenterId, "cc-prod");

    const roToken = await new SignJWT({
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
      requestInit: { headers: { Authorization: `Bearer ${roToken}` } },
    });
    const roClient = new Client({ name: "ro-cls-client", version: "1.0.0" });
    await roClient.connect(roTransport);
    const errRes = await roClient.callTool({
      name: "update_expense_classification",
      arguments: { expenseId: "exp-pending", costCenterId: null },
    });
    assert.equal(Boolean(errRes.isError), true);
    await roClient.close();
  });
});

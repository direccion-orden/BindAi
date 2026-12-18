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

function createBankMockFirestore(): {
  db: Firestore;
  store: Record<string, Record<string, Record<string, unknown>>>;
  txStore: Record<string, Record<string, Record<string, unknown>>>;
} {
  const store: Record<string, Record<string, Record<string, unknown>>> = {
    bankAccounts: {
      "ba-bbva": {
        name: "BBVA MXN",
        type: "bank",
        currency: "MXN",
        initialBalance: 10000,
        balance: 10000,
        accountId: "acc-102-1",
      },
      "ba-santander": {
        name: "Santander Empresarial",
        type: "bank",
        currency: "MXN",
        initialBalance: 5000,
        balance: 5000,
        accountId: "acc-102-2",
      },
    },
    accounts: {
      "acc-102-1": { code: "102.01", name: "BBVA MXN", type: "ACTIVO", level: 2, balance: 10000 },
      "acc-102-2": { code: "102.02", name: "Santander Empresarial", type: "ACTIVO", level: 2, balance: 5000 },
      "acc-118-1": { code: "118.01", name: "IVA Acreditable", type: "ACTIVO", level: 2, balance: 0 },
      "acc-501-1": { code: "501.01", name: "Materiales y Empaques", type: "GASTOS", level: 2, balance: 0 },
      "acc-401-1": { code: "401.01", name: "Otros Ingresos", type: "INGRESOS", level: 2, balance: 0 },
    },
    locations: {
      "loc-1": { name: "CEDIS Monterrey" },
    },
    vendors: {
      "ven-1": { name: "Acrilicos del Norte SA", rfc: "ANO010101BBB" },
    },
    counters: {
      sequences: { gastos: 0 },
    },
    pedidos: {
      "ped-1": {
        orderNumber: "PED-00500",
        clientId: "cli-1",
        clientName: "Cliente Constructora",
        status: "remisionado",
        totalAmount: 2320,
        paidAmount: 0,
      },
    },
    remisiones: {
      "rem-1": {
        remissionNumber: "REM-36100",
        orderId: "ped-1",
        clientId: "cli-1",
        clientName: "Cliente Constructora",
        status: "activa",
        totalAmount: 2320,
        paidAmount: 0,
        date: "2026-12-10",
      },
    },
    facturas: {
      "fac-1": {
        invoiceNumber: "F-900",
        clientId: "cli-2",
        clientName: "Hotel Plaza",
        status: "por_cobrar",
        totalAmount: 5800,
        paidAmount: 0,
        date: "2026-12-11",
      },
    },
    expenses_inbox: {
      "cfdi-1": {
        invoiceNumber: "A-1234",
        emisorName: "Acrilicos del Norte SA",
        emisorRfc: "ANO010101BBB",
        total: 1160,
        paidAmount: 0,
        status: "pending",
        date: "2026-12-12",
        concept: "Laminas de acrilico",
      },
    },
    expenses: {},
    outflows: {},
    payments: {},
    journal_entries: {},
  };

  const txStore: Record<string, Record<string, Record<string, unknown>>> = {
    "ba-bbva": {
      "tx-in-rem": {
        date: "2026-12-12",
        concept: "SPEI RECIBIDO CLIENTE CONSTRUCTORA REM-36100",
        reference: "REM-36100",
        amount: 2320,
        type: "INCOME",
        reconciled: false,
      },
      "tx-out-cfdi": {
        date: "2026-12-13",
        concept: "PAGO ACRILICOS DEL NORTE A-1234",
        reference: "SPEI 8844",
        amount: -1160,
        type: "EXPENSE",
        reconciled: false,
      },
      "tx-out-direct": {
        date: "2026-12-14",
        concept: "COMISION BANCARIA MENSUAL",
        reference: "COM-DIC",
        amount: -348,
        type: "EXPENSE",
        reconciled: false,
      },
      "tx-out-trasp": {
        date: "2026-12-15",
        concept: "TRASPASO A SANTANDER PROPIO",
        reference: "TRASP-01",
        amount: -3000,
        type: "EXPENSE",
        reconciled: false,
      },
    },
    "ba-santander": {
      "tx-in-trasp": {
        date: "2026-12-15",
        concept: "TRASPASO DE BBVA PROPIO",
        reference: "TRASP-01",
        amount: 3000,
        type: "INCOME",
        reconciled: false,
      },
    },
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
      __colName: colName,
      __docId: docId,
      id: docId,
      get: async () => {
        const rec = backing[docId];
        return {
          id: docId,
          exists: Boolean(rec),
          ref: {
            id: docId,
            update: async (patch: Record<string, unknown>) => {
              if (!backing[docId]) throw new Error(`Document ${colName}/${docId} not found`);
              backing[docId] = { ...backing[docId], ...structuredClone(patch) };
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
      collection: (nestedName: string) => {
        if (colName === "bankAccounts" && nestedName === "transactions") {
          txStore[docId] = txStore[docId] || {};
          return makeSubCollection(`bankAccounts/${docId}/transactions`, txStore[docId]);
        }
        throw new Error(`Unsupported nested subcollection: ${colName}/${docId}/${nestedName}`);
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
        get: (ref: { __colName: string; __docId: string }) => Promise<unknown>;
        set: (
          ref: { __colName: string; __docId: string },
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const tx = {
        get: async (ref: { __colName: string; __docId: string }) => {
          const rec = store[ref.__colName]?.[ref.__docId];
          return {
            id: ref.__docId,
            exists: Boolean(rec),
            data: () => (rec ? structuredClone(rec) : undefined),
          };
        },
        set: (
          ref: { __colName: string; __docId: string },
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) => {
          store[ref.__colName] = store[ref.__colName] || {};
          store[ref.__colName][ref.__docId] = opts?.merge
            ? { ...(store[ref.__colName][ref.__docId] || {}), ...structuredClone(data) }
            : structuredClone(data);
        },
      };
      return fn(tx);
    },
  } as unknown as Firestore;

  return { db, store, txStore };
}

async function mintOAuthToken(baseUrl: string, scope?: string): Promise<string> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Reconcile Test", redirect_uris: [redirectUri] }),
  });
  const regJson = (await regRes.json()) as { client_id: string };
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");

  const cbRes = await fetch(`${baseUrl}/oauth/authorize/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: regJson.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      state: "st-reconcile",
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...(scope ? { scope } : {}),
      id_token: "valid-token",
    }),
  });
  const cbJson = (await cbRes.json()) as { redirect_to: string };
  const code = new URL(cbJson.redirect_to).searchParams.get("code") || "";

  const tokRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: regJson.client_id,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  const tokJson = (await tokRes.json()) as { access_token: string };
  return tokJson.access_token;
}

describe("Bank Reconciliation MCP Tools", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";
  let mockData: ReturnType<typeof createBankMockFirestore>;

  const authorizer: UserAuthorizer = {
    async verifyFirebaseIdToken() {
      return {
        uid: "uid-finanzas",
        email: "finanzas@ordendelascosas.com",
        companyId: COMPANY_ID,
        role: "ADMIN",
      };
    },
    async revalidateUid() {
      return {
        uid: "uid-finanzas",
        email: "finanzas@ordendelascosas.com",
        companyId: COMPANY_ID,
        role: "ADMIN",
      };
    },
  };

  before(async () => {
    mockData = createBankMockFirestore();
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

    const app = createApp({ config, db: mockData.db, authorizer });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    config.baseUrl = baseUrl;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  });

  it("lists bank accounts, transactions, finds candidates, reconciles (match/direct/transfer), and unreconciles cleanly", async () => {
    const token = await mintOAuthToken(baseUrl);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "reconcile-client", version: "1.0.0" });
    await client.connect(transport);

    const callJson = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      assert.notEqual(res.isError, true, `${name} failed: ${JSON.stringify(res.content)}`);
      const textItem = (res.content as { type: string; text?: string }[])[0];
      return JSON.parse(textItem.text || "{}") as { data: any; metadata: any };
    };

    // 1. list_bank_accounts
    const accountsRes = await callJson("list_bank_accounts", {});
    assert.equal(accountsRes.data.summary.totalAccounts, 2);
    assert.equal(accountsRes.data.summary.totalPendingTransactions, 5);
    const bbvaAcc = accountsRes.data.accounts.find((a: any) => a.id === "ba-bbva");
    assert.equal(bbvaAcc.computedBalance, 10000 + 2320 - 1160 - 348 - 3000);

    // 2. list_bank_transactions
    const txList = await callJson("list_bank_transactions", {
      bankAccountId: "ba-bbva",
      status: "pending",
    });
    assert.equal(txList.data.totalMatched, 4);

    // 3. find_reconciliation_candidates for inflow (rem-1)
    const candIn = await callJson("find_reconciliation_candidates", {
      bankAccountId: "ba-bbva",
      transactionId: "tx-in-rem",
    });
    assert.equal(candIn.data.documentCandidates[0].id, "rem-1");
    assert.ok(candIn.data.documentCandidates[0].score >= 80);

    // 4. reconcile_bank_transaction (match inflow -> rem-1)
    const recIn = await callJson("reconcile_bank_transaction", {
      bankAccountId: "ba-bbva",
      transactionIds: ["tx-in-rem"],
      mode: "match",
      documentIds: ["rem-1"],
      idempotencyKey: "rec-in-1",
    });
    assert.equal(recIn.data.createdPaymentIds.length, 1);
    assert.equal(mockData.store.remisiones["rem-1"].status, "pagada");
    assert.equal(mockData.store.remisiones["rem-1"].paidAmount, 2320);
    assert.equal(mockData.store.pedidos["ped-1"].status, "pagado");
    assert.equal(mockData.txStore["ba-bbva"]["tx-in-rem"].reconciled, true);

    // Idempotent retry returns deduplicated=true without duplicating payments
    const recInRetry = await callJson("reconcile_bank_transaction", {
      bankAccountId: "ba-bbva",
      transactionIds: ["tx-in-rem"],
      mode: "match",
      documentIds: ["rem-1"],
      idempotencyKey: "rec-in-1",
    });
    assert.equal(recInRetry.data.deduplicated, true);
    assert.equal(Object.keys(mockData.store.payments).length, 1);

    // 5. find_reconciliation_candidates for outflow (cfdi-1)
    const candOut = await callJson("find_reconciliation_candidates", {
      bankAccountId: "ba-bbva",
      transactionId: "tx-out-cfdi",
    });
    assert.equal(candOut.data.documentCandidates[0].id, "cfdi-1");

    // 6. reconcile_bank_transaction (match outflow -> cfdi-1)
    const recOut = await callJson("reconcile_bank_transaction", {
      bankAccountId: "ba-bbva",
      transactionIds: ["tx-out-cfdi"],
      mode: "match",
      documentIds: ["cfdi-1"],
      accountingAccountId: "acc-501-1",
      locationId: "loc-1",
      vatRate: 0.16,
    });
    assert.ok(recOut.data.createdExpenseId);
    assert.equal(recOut.data.createdOutflowIds.length, 1);
    assert.equal(recOut.data.createdJournalEntryIds.length, 1);
    assert.equal(mockData.store.expenses_inbox["cfdi-1"].status, "paid");
    assert.equal(mockData.store.expenses[recOut.data.createdExpenseId].documentNumber, "GAS-00001");

    // 7. reconcile_bank_transaction (direct outflow)
    const recDirect = await callJson("reconcile_bank_transaction", {
      bankAccountId: "ba-bbva",
      transactionIds: ["tx-out-direct"],
      mode: "direct",
      accountingAccountId: "acc-501-1",
      locationId: "loc-1",
      description: "Comisión bancaria diciembre",
      vatRate: 0.16,
    });
    assert.ok(recDirect.data.createdExpenseId);
    assert.equal(mockData.store.expenses[recDirect.data.createdExpenseId].documentNumber, "GAS-00002");

    // 8. reconcile_bank_transaction (transfer between BBVA and Santander)
    const candTrasp = await callJson("find_reconciliation_candidates", {
      bankAccountId: "ba-bbva",
      transactionId: "tx-out-trasp",
    });
    assert.equal(candTrasp.data.transferCandidates[0].id, "tx-in-trasp");

    const recTrasp = await callJson("reconcile_bank_transaction", {
      bankAccountId: "ba-bbva",
      transactionIds: ["tx-out-trasp"],
      mode: "transfer",
      targetBankAccountId: "ba-santander",
      targetTransactionId: "tx-in-trasp",
    });
    assert.deepEqual(recTrasp.data.matchedDocumentIds, ["tx-in-trasp"]);
    assert.equal(mockData.txStore["ba-bbva"]["tx-out-trasp"].reconcileType, "transfer");
    assert.equal(mockData.txStore["ba-santander"]["tx-in-trasp"].reconciled, true);

    // 9. unreconcile_bank_transaction (inflow remision + transfer)
    const unrecIn = await callJson("unreconcile_bank_transaction", {
      bankAccountId: "ba-bbva",
      transactionId: "tx-in-rem",
      reason: "Prueba de reversión",
    });
    assert.equal(unrecIn.data.cancelledPaymentIds.length, 1);
    assert.equal(mockData.store.remisiones["rem-1"].status, "activa");
    assert.equal(mockData.store.remisiones["rem-1"].paidAmount, 0);
    assert.equal(mockData.store.pedidos["ped-1"].status, "por_surtir");
    assert.equal(mockData.txStore["ba-bbva"]["tx-in-rem"].reconciled, false);

    const unrecTrasp = await callJson("unreconcile_bank_transaction", {
      bankAccountId: "ba-bbva",
      transactionId: "tx-out-trasp",
    });
    assert.equal(unrecTrasp.data.revertedCounterpartTxId, "tx-in-trasp");
    assert.equal(mockData.txStore["ba-bbva"]["tx-out-trasp"].reconciled, false);
    assert.equal(mockData.txStore["ba-santander"]["tx-in-trasp"].reconciled, false);

    await client.close();
  });

  it("blocks write tools when token lacks erp:reconciliation:write and upgrades legacy DCR clients", async () => {
    const readOnlyToken = await mintOAuthToken(baseUrl, "mcp:tools erp:read");
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${readOnlyToken}` } },
    });
    const client = new Client({ name: "readonly-client", version: "1.0.0" });
    await client.connect(transport);

    const res = await client.callTool({
      name: "reconcile_bank_transaction",
      arguments: {
        bankAccountId: "ba-bbva",
        transactionIds: ["tx-in-rem"],
        mode: "match",
        documentIds: ["rem-1"],
      },
    });
    assert.equal(res.isError, true);
    const errText = ((res.content as { text?: string }[])[0]?.text || "");
    assert.match(errText, /erp:reconciliation:write/);
    await client.close();

    // Legacy v3 DCR client receives erp:reconciliation:write when reauthorizing with scopes="mcp:tools erp:read"
    const key = crypto
      .createHash("sha256")
      .update("test-secret-0123456789abcdef0123456789abcdef", "utf8")
      .digest();
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const legacyClientId = await new SignJWT({
      typ: "dcr_client",
      client_name: "Legacy v3",
      redirect_uris: [redirectUri],
      scopes_version: 3,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(baseUrl)
      .setIssuedAt()
      .setExpirationTime("30d")
      .sign(key);

    const authPageRes = await fetch(
      `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(legacyClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=s1&code_challenge=${"a".repeat(43)}&code_challenge_method=S256&scope=${encodeURIComponent("mcp:tools erp:read")}`
    );
    const html = await authPageRes.text();
    assert.match(html, /erp:reconciliation:write/);
  });

  it("does not label $61.11 as 'Importe exacto' for a $61.08 tx nor match $61.11 as a transfer", async () => {
    mockData.store.expenses_inbox["cfdi-6111"] = {
      invoiceNumber: "B-6111",
      emisorName: "Otro Proveedor",
      total: 61.11,
      paidAmount: 0,
      status: "pending",
      date: "2026-12-01",
      concept: "Cargo menor",
    };
    mockData.txStore["ba-bbva"]["tx-6108"] = {
      date: "2026-12-16",
      concept: "CARGO DIVERSO 61.08",
      reference: "REF-6108",
      amount: -61.08,
      type: "EXPENSE",
      reconciled: false,
    };
    mockData.txStore["ba-santander"]["tx-6111-other"] = {
      date: "2026-12-10",
      concept: "ABONO OTRO BANCO",
      reference: "REF-999",
      amount: 61.11,
      type: "INCOME",
      reconciled: false,
    };

    const token = await mintOAuthToken(baseUrl);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "precision-client", version: "1.0.0" });
    await client.connect(transport);

    const resDefault = await client.callTool({
      name: "find_reconciliation_candidates",
      arguments: {
        bankAccountId: "ba-bbva",
        transactionId: "tx-6108",
        includeCatalogs: false,
      },
    });
    assert.notEqual(resDefault.isError, true);
    const parsedDefault = JSON.parse(((resDefault.content as { text?: string }[])[0]?.text || "{}")) as { data: any };

    assert.equal(
      parsedDefault.data.documentCandidates.find((d: any) => d.id === "cfdi-6111"),
      undefined
    );

    const badTransfer = parsedDefault.data.transferCandidates.find((t: any) => t.id === "tx-6111-other");
    assert.equal(badTransfer, undefined);

    const resWeak = await client.callTool({
      name: "find_reconciliation_candidates",
      arguments: {
        bankAccountId: "ba-bbva",
        transactionId: "tx-6108",
        includeCatalogs: false,
        includeWeakCandidates: true,
      },
    });
    assert.notEqual(resWeak.isError, true);
    const parsedWeak = JSON.parse(((resWeak.content as { text?: string }[])[0]?.text || "{}")) as { data: any };

    const doc6111 = parsedWeak.data.documentCandidates.find((d: any) => d.id === "cfdi-6111");
    assert.ok(doc6111);
    assert.equal(doc6111.isStrongMatch, false);
    assert.equal(doc6111.reasons.includes("Importe exacto"), false);
    assert.ok(doc6111.reasons.some((r: string) => r.includes("dif. $0.03")));
    assert.ok(Array.isArray(doc6111.mismatchWarnings) && doc6111.mismatchWarnings.length > 0);

    await client.close();
  });

  it("partially unreconciles a grouped provisional expense without cancelling sibling transactions until the last one is reverted", async () => {
    mockData.store.expenses["exp-grp-1"] = {
      id: "exp-grp-1",
      documentNumber: "PROV-888111",
      amount: 300,
      paidAmount: 300,
      status: "paid",
      isProvisional: true,
      linkedBankTransactionId: "tx-grp-1",
      linkedBankTransactionIds: ["tx-grp-1", "tx-grp-2"],
      groupedCount: 2,
    };
    mockData.store.outflows["out-grp-1"] = {
      id: "out-grp-1",
      documentId: "exp-grp-1",
      amount: 300,
      bankTransactionIds: ["tx-grp-1", "tx-grp-2"],
    };
    mockData.txStore["ba-bbva"]["tx-grp-1"] = {
      date: "2026-12-16",
      concept: "TASA DE DESCUENTO TPV",
      amount: -200,
      type: "EXPENSE",
      reconciled: true,
      reconcileType: "direct",
      reconciledDocId: "exp-grp-1",
      matchedDocumentId: "exp-grp-1",
    };
    mockData.txStore["ba-bbva"]["tx-grp-2"] = {
      date: "2026-12-16",
      concept: "IVA TASA TPV",
      amount: -100,
      type: "EXPENSE",
      reconciled: true,
      reconcileType: "direct",
      reconciledDocId: "exp-grp-1",
      matchedDocumentId: "exp-grp-1",
    };

    const token = await mintOAuthToken(baseUrl);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "group-unrec-client", version: "1.0.0" });
    await client.connect(transport);

    const res1 = await client.callTool({
      name: "unreconcile_bank_transaction",
      arguments: { bankAccountId: "ba-bbva", transactionId: "tx-grp-1" },
    });
    assert.notEqual(res1.isError, true);
    assert.equal(mockData.store.expenses["exp-grp-1"].status, "paid");
    assert.equal(mockData.store.expenses["exp-grp-1"].amount, 100);
    assert.deepEqual(mockData.store.expenses["exp-grp-1"].linkedBankTransactionIds, ["tx-grp-2"]);
    assert.equal(mockData.txStore["ba-bbva"]["tx-grp-1"].reconciled, false);
    assert.equal(mockData.txStore["ba-bbva"]["tx-grp-2"].reconciled, true);

    const res2 = await client.callTool({
      name: "unreconcile_bank_transaction",
      arguments: { bankAccountId: "ba-bbva", transactionId: "tx-grp-2" },
    });
    assert.notEqual(res2.isError, true);
    assert.equal(mockData.store.expenses["exp-grp-1"].status, "cancelado");
    assert.equal(mockData.store.outflows["out-grp-1"], undefined);

    await client.close();
  });

  it("blocks S.A./E.R. counterparty false positives across banks and detects Shopify Payments batch inflows + coverage warnings", async () => {
    mockData.store.bankAccounts["ba-bbva"].lastSync = "2026-12-16T18:00:00Z";
    mockData.store.expenses["exp-banregio-sa"] = {
      documentNumber: "EXP-BANREGIO-1329",
      vendorName: "Banco Regional, S.A., E.R. Banregio",
      concept: "Comision Banregio",
      amount: 13.29,
      paidAmount: 0,
      status: "pending",
      date: "2026-12-10",
    };
    mockData.txStore["ba-bbva"]["tx-bbva-1329"] = {
      date: "2026-12-10",
      concept: "TASA DE INTERES POR SOBREGIRO TRANSFER",
      reference: "REF-1329",
      amount: -13.29,
      type: "EXPENSE",
      reconciled: false,
    };

    mockData.store.remisiones["rem-shop-1"] = {
      remissionNumber: "REM-SHOP-1",
      clientId: "cli-web",
      clientName: "SHOPIFY WEB",
      status: "activa",
      totalAmount: 40000,
      paidAmount: 0,
      date: "2026-12-13",
    };
    mockData.store.remisiones["rem-shop-2"] = {
      remissionNumber: "REM-SHOP-2",
      clientId: "cli-web",
      clientName: "TIENDA ONLINE",
      status: "activa",
      totalAmount: 31200,
      paidAmount: 0,
      date: "2026-12-14",
    };
    mockData.store.remisiones["rem-tpv-small"] = {
      remissionNumber: "REM-TPV-SMALL",
      clientId: "cli-pos",
      clientName: "PUBLICO EN GENERAL",
      status: "pagada",
      paymentMethod: "Tarjeta de Crédito",
      totalAmount: 850,
      paidAmount: 850,
      date: "2026-12-15",
    };
    mockData.txStore["ba-bbva"]["tx-shopify-in"] = {
      date: "2026-12-15",
      concept: "ABONO SHOPIFY PAYMENTS SETTLEMENT",
      reference: "SHOP-BATCH-15",
      amount: 68840.55,
      type: "INCOME",
      reconciled: false,
    };

    const token = await mintOAuthToken(baseUrl);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "audit-guards-client", version: "1.0.0" });
    await client.connect(transport);

    const saDefault = await client.callTool({
      name: "find_reconciliation_candidates",
      arguments: { bankAccountId: "ba-bbva", transactionId: "tx-bbva-1329", includeCatalogs: false },
    });
    const saDefaultData = JSON.parse(((saDefault.content as { text?: string }[])[0]?.text || "{}")) as { data: any };
    assert.equal(
      saDefaultData.data.documentCandidates.find((d: any) => d.id === "exp-banregio-sa"),
      undefined
    );

    const saWeak = await client.callTool({
      name: "find_reconciliation_candidates",
      arguments: {
        bankAccountId: "ba-bbva",
        transactionId: "tx-bbva-1329",
        includeCatalogs: false,
        includeWeakCandidates: true,
      },
    });
    const saWeakData = JSON.parse(((saWeak.content as { text?: string }[])[0]?.text || "{}")) as { data: any };
    const banregioCand = saWeakData.data.documentCandidates.find((d: any) => d.id === "exp-banregio-sa");
    assert.ok(banregioCand);
    assert.equal(banregioCand.isStrongMatch, false);
    assert.ok(banregioCand.mismatchWarnings.some((w: string) => w.includes("Institución bancaria distinta")));

    const shopifyRes = await client.callTool({
      name: "find_reconciliation_candidates",
      arguments: { bankAccountId: "ba-bbva", transactionId: "tx-shopify-in", includeCatalogs: false },
    });
    const shopifyData = JSON.parse(((shopifyRes.content as { text?: string }[])[0]?.text || "{}")) as { data: any };
    assert.equal(shopifyData.data.transaction.settlementType, "gateway_batch");
    assert.equal(shopifyData.data.transaction.gatewayName, "Shopify Payments");
    assert.ok(shopifyData.data.batchSuggestion);
    assert.equal(shopifyData.data.batchSuggestion.matchType, "gateway_net_window");
    assert.deepEqual(
      [...shopifyData.data.batchSuggestion.documentIds].sort(),
      ["rem-shop-1", "rem-shop-2"]
    );
    assert.equal(
      shopifyData.data.documentCandidates.find((d: any) => d.id === "rem-tpv-small"),
      undefined
    );

    const listRes = await client.callTool({
      name: "list_bank_transactions",
      arguments: {
        bankAccountId: "ba-bbva",
        period: {
          startDate: "2026-12-17",
          endDate: "2026-12-20",
        },
        search: "523.33",
      },
    });
    const listData = JSON.parse(((listRes.content as { text?: string }[])[0]?.text || "{}")) as {
      data: any;
      metadata: { warnings: string[] };
    };
    assert.ok(listData.data.coverage);
    assert.equal(listData.data.coverage.accounts[0].lastSync, "2026-12-16T18:00:00Z");
    assert.ok(listData.data.coverage.accounts[0].latestTransactionDate <= "2026-12-16");
    assert.ok(listData.metadata.warnings.some((w) => w.includes("movimientos registrados hasta")));

    await client.close();
  });

  it("uses real CFDI zero-VAT split when matching exempt expenses without explicit vatRate", async () => {
    mockData.store.expenses_inbox["cfdi-exempt"] = {
      invoiceNumber: "EX-900",
      emisorName: "Seguro Medico Exempt",
      total: 1000,
      subtotal: 1000,
      tax: 0,
      paidAmount: 0,
      status: "pending",
      date: "2026-12-15",
      concept: "Poliza exenta de IVA",
    };
    mockData.txStore["ba-bbva"]["tx-out-exempt"] = {
      date: "2026-12-15",
      concept: "PAGO SEGURO MEDICO EXEMPT EX-900",
      reference: "EX-900",
      amount: -1000,
      type: "EXPENSE",
      reconciled: false,
    };

    const token = await mintOAuthToken(baseUrl);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "vat-split-client", version: "1.0.0" });
    await client.connect(transport);

    const recRes = await client.callTool({
      name: "reconcile_bank_transaction",
      arguments: {
        bankAccountId: "ba-bbva",
        transactionIds: ["tx-out-exempt"],
        mode: "match",
        documentIds: ["cfdi-exempt"],
        accountingAccountId: "acc-501-1",
        locationId: "loc-1",
      },
    });
    assert.notEqual(recRes.isError, true);
    const recData = JSON.parse(((recRes.content as { text?: string }[])[0]?.text || "{}")) as { data: any };
    const createdExp = mockData.store.expenses[recData.data.createdExpenseId] as any;
    const createdJe = mockData.store.journal_entries[recData.data.createdJournalEntryIds[0]] as any;
    assert.equal(createdExp.vatRate, 0);
    assert.equal(createdJe.entries.length, 2);
    assert.equal(createdJe.entries[0].debit, 1000);

    await client.close();
  });
});

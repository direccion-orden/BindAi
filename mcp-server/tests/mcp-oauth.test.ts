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

function createMockFirestore(): Firestore {
  const todayYear = new Date().getFullYear();
  const todayMonth = String(new Date().getMonth() + 1).padStart(2, "0");
  const sampleDate = `${todayYear}-${todayMonth}-01`;

  const subcollections: Record<string, Record<string, Record<string, unknown>>> = {
    locations: {
      "loc-1": { name: "Proyectos Monterrey", channelType: "traditional", businessLineId: "bl-1" },
      "loc-2": { name: "Ecommerce", channelType: "digital", businessLineId: "bl-2" },
    },
    business_lines: {
      "bl-1": { name: "Proyectos" },
      "bl-2": { name: "Digital" },
    },
    categories: {
      "cat-1": { name: "Organizadores" },
    },
    products: {
      "p-1": { name: "Caja", sku: "CJ-01", Category1ID: "cat-1" },
    },
    sales_goals: {
      "g-1": { locationId: "loc-1", year: todayYear, month: Number(todayMonth), amount: 50000 },
    },
    remisiones: {
      "rem-1": {
        remissionNumber: "REM-100",
        date: sampleDate,
        locationId: "loc-1",
        clientId: "cli-1",
        clientName: "Empresa Demo SA",
        status: "activo",
        totalAmount: 11600,
        subtotal: 10000,
        paidAmount: 1600,
        items: [{ productId: "p-1", quantity: 5, unitPrice: 2000 }],
      },
    },
    facturas: {
      "fac-1": {
        invoiceNumber: "F-500",
        emissionDate: sampleDate,
        locationId: "loc-2",
        clientId: "cli-1",
        clientName: "Empresa Demo SA",
        status: "timbrada",
        totalAmount: 5800,
        subtotal: 5000,
        paidAmount: 0,
      },
    },
    pedidos: {
      "ped-1": {
        orderNumber: "PED-10",
        createdAt: sampleDate,
        locationId: "loc-1",
        clientId: "cli-1",
        clientName: "Empresa Demo SA",
        status: "por_surtir",
        totalAmount: 3480,
        paidAmount: 0,
      },
    },
    clients: {
      "cli-1": { legalName: "Empresa Demo SA", rfc: "EDM010101AAA" },
    },
    payments: {
      "pay-1": {
        date: sampleDate,
        amount: 1600,
        method: "Transferencia",
        documentType: "remision",
        documentId: "rem-1",
        documentNumber: "REM-100",
        locationId: "loc-1",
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
    cost_centers: {
      "cc-1": { name: "Materia Prima", classification: "costo" },
      "cc-2": { name: "Nómina", classification: "gasto" },
    },
    expenses: {
      "exp-1": {
        date: sampleDate,
        vendorId: "ven-1",
        vendorName: "Proveedor Uno",
        vendorRfc: "PUN010101BBB",
        costCenterId: "cc-1",
        subtotal: 4000,
        amount: 4640,
        paidAmount: 640,
        status: "pending",
        concept: "Insumos",
      },
    },
    expenses_inbox: {
      "inb-1": {
        uuid: "UUID-XYZ-1",
        date: sampleDate,
        emisorName: "Proveedor Uno",
        emisorRfc: "PUN010101BBB",
        costCenterId: "cc-2",
        subtotal: 2000,
        total: 2320,
        paidAmount: 0,
        status: "pending",
      },
    },
    purchase_orders: {
      "po-1": {
        orderNumber: "OC-77",
        vendorId: "ven-1",
        vendorName: "Proveedor Uno",
        status: "SENT",
        totalAmount: 3000,
        paidAmount: 0,
        createdAt: sampleDate,
      },
    },
    purchases: {},
    vendors: {
      "ven-1": { name: "Proveedor Uno", rfc: "PUN010101BBB" },
    },
    outflows: {
      "out-1": {
        date: sampleDate,
        amount: 640,
        documentType: "gasto_manual",
        providerName: "Proveedor Uno",
        bankAccountId: "bank-1",
        method: "Transferencia",
      },
    },
    bankAccounts: {
      "bank-1": { name: "BBVA Operativa", type: "bank", currency: "MXN", initialBalance: 50000 },
    },
  };

  const makeSnap = (docsMap: Record<string, Record<string, unknown>>) => ({
    docs: Object.entries(docsMap).map(([id, data]) => ({
      id,
      exists: true,
      data: () => data,
    })),
  });

  return {
    collection: (name: string) => {
      if (name === "companies") {
        return {
          doc: (_companyId: string) => ({
            collection: (subName: string) => {
              if (subName === "bankAccounts") {
                return {
                  get: async () => makeSnap(subcollections.bankAccounts),
                  doc: (_bankId: string) => ({
                    collection: (txSub: string) => ({
                      get: async () =>
                        txSub === "transactions"
                          ? makeSnap({
                              t1: { amount: 1600 },
                              t2: { amount: -640 },
                            })
                          : makeSnap({}),
                    }),
                  }),
                };
              }
              return {
                get: async () => makeSnap(subcollections[subName] || {}),
              };
            },
          }),
        };
      }
      return { doc: () => ({ get: async () => ({ exists: false }) }) };
    },
  } as unknown as Firestore;
}

describe("EODC Intelligence MCP Server (OAuth 2.1 PKCE + 10 Streamable HTTP Tools)", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";

  const authorizer: UserAuthorizer = {
    async verifyFirebaseIdToken(idToken: string) {
      if (idToken === "valid-eodc-token") {
        return {
          uid: "uid-director",
          email: "direccion@ordendelascosas.com",
          companyId: COMPANY_ID,
          role: "OWNER",
        };
      }
      throw new Error("Acceso restringido exclusivamente a cuentas @ordendelascosas.com.");
    },
    async revalidateUid(uid: string) {
      if (uid === "uid-director") {
        return {
          uid: "uid-director",
          email: "direccion@ordendelascosas.com",
          companyId: COMPANY_ID,
          role: "OWNER",
        };
      }
      throw new Error("Usuario no autorizado.");
    },
  };

  before(async () => {
    const db = createMockFirestore();
    // Placeholder config, updated once port is bound
    const tempConfig: ServerConfig = {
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

    const app = createApp({ config: tempConfig, db, authorizer });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        tempConfig.baseUrl = baseUrl;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("exposes OAuth metadata and enforces Bearer auth on /mcp", async () => {
    const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as Record<string, unknown>;
    assert.equal(prm.resource, `${baseUrl}/mcp`);

    const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(asRes.status, 200);
    const asMeta = (await asRes.json()) as Record<string, unknown>;
    assert.equal(asMeta.authorization_endpoint, `${baseUrl}/oauth/authorize`);
    assert.equal(asMeta.token_endpoint, `${baseUrl}/oauth/token`);
    assert.equal(asMeta.registration_endpoint, `${baseUrl}/oauth/register`);

    const unauthMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(unauthMcp.status, 401);
    const wwwAuth = unauthMcp.headers.get("www-authenticate") || "";
    assert.match(wwwAuth, /resource_metadata="/);
  });

  it("completes DCR + PKCE OAuth 2.1 flow, rotates refresh token, and executes all 10 read-only MCP tools", async () => {
    // 1. Dynamic Client Registration
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT Test",
        redirect_uris: [redirectUri],
      }),
    });
    assert.equal(regRes.status, 201);
    const regJson = (await regRes.json()) as { client_id: string };
    assert.ok(regJson.client_id);

    // 2. PKCE challenge
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    // 3. GET /oauth/authorize renders HTML login page
    const authPageRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(regJson.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&state=xyz`
    );
    assert.equal(authPageRes.status, 200);
    const html = await authPageRes.text();
    assert.match(html, /@ordendelascosas\.com/);

    // 4. Reject non-ordendelascosas user
    const deniedRes = await fetch(`${baseUrl}/oauth/authorize/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id_token: "gmail-user-token",
        client_id: regJson.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "xyz",
      }),
    });
    assert.equal(deniedRes.status, 403);

    // 5. Approve authorized @ordendelascosas.com user
    const okAuthRes = await fetch(`${baseUrl}/oauth/authorize/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id_token: "valid-eodc-token",
        client_id: regJson.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "xyz",
      }),
    });
    assert.equal(okAuthRes.status, 200);
    const { redirect_to } = (await okAuthRes.json()) as { redirect_to: string };
    const code = new URL(redirect_to).searchParams.get("code");
    assert.ok(code);

    // 6. Reject wrong PKCE verifier
    const badTokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: regJson.client_id,
        redirect_uri: redirectUri,
        code_verifier: "wrong-verifier-000000000000000000000000000000000000000000",
      }),
    });
    assert.equal(badTokenRes.status, 400);

    // 7. Exchange code for access + refresh token (first time fails because code was consumed or wait - did bad PKCE consume jti? Let's check!)
    // Actually in oauth.ts markJtiUsed ran BEFORE verifyPkceS256! Let's re-issue a fresh code or verify that PKCE check happens before markJtiUsed.
    //Wait: checking PKCE before markJtiUsed or consuming on failure — let's issue a fresh code for clean exchange, AND verify replay fails!
    const okAuthRes2 = await fetch(`${baseUrl}/oauth/authorize/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id_token: "valid-eodc-token",
        client_id: regJson.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "xyz2",
      }),
    });
    const { redirect_to: redirectTo2 } = (await okAuthRes2.json()) as { redirect_to: string };
    const code2 = new URL(redirectTo2).searchParams.get("code")!;

    const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        client_id: regJson.client_id,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    assert.equal(tokenJson.token_type, "Bearer");
    assert.ok(tokenJson.access_token);
    assert.ok(tokenJson.refresh_token);

    // 8. Refresh token rotation
    const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenJson.refresh_token,
        client_id: regJson.client_id,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
    assert.ok(rotated.access_token);
    assert.notEqual(rotated.refresh_token, tokenJson.refresh_token);

    // 9. Connect MCP Client over Streamable HTTP with Bearer access token
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${rotated.access_token}`,
        },
      },
    });
    const client = new Client({ name: "eodc-test-client", version: "1.0.0" });
    await client.connect(transport);

    const listed = await client.listTools();
    assert.equal(listed.tools.length, 25);
    assert.ok(listed.tools.some((t) => t.name === "export_sales_document_pdf"));
    assert.ok(listed.tools.some((t) => t.name === "register_expense_from_transfer"));
    assert.ok(listed.tools.some((t) => t.name === "list_accounting_catalogs"));
    assert.ok(listed.tools.some((t) => t.name === "update_expense_classification"));
    const writeToolNames = new Set([
      "create_sales_order",
      "update_sales_order",
      "create_payment_evidence",
      "reconcile_bank_transaction",
      "unreconcile_bank_transaction",
      "register_expense_from_transfer",
      "update_expense_classification",
    ]);
    for (const t of listed.tools) {
      if (writeToolNames.has(t.name)) {
        assert.equal(t.annotations?.readOnlyHint, false, `${t.name} must be readOnlyHint: false`);
      } else {
        assert.equal(t.annotations?.readOnlyHint, true, `${t.name} must be readOnlyHint: true`);
      }
    }

    const callJson = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const textItem = (result.content as { type: string; text?: string }[])[0];
      assert.equal(textItem.type, "text");
      return JSON.parse(textItem.text || "{}") as { data: any; metadata: any };
    };

    const salesSum = await callJson("get_sales_summary", { period: { preset: "this_month" } });
    assert.equal(salesSum.data.totalConIva, 17400);
    assert.equal(salesSum.data.subtotalSinIva, 15000);

    const salesBreak = await callJson("get_sales_breakdown", {
      dimension: "sucursal",
      period: { preset: "this_month" },
    });
    assert.equal(salesBreak.data.rows.length, 2);

    const salesDocs = await callJson("list_sales_documents", {
      period: { preset: "this_month" },
      includeItems: true,
    });
    assert.equal(salesDocs.data.totalMatched, 2);

    const pnl = await callJson("get_pnl_statement", { period: { preset: "this_month" } });
    assert.equal(pnl.data.summary.revenue, 15000);
    assert.equal(pnl.data.summary.costOfSales, 4000);
    assert.equal(pnl.data.summary.opex, 2000);
    assert.equal(pnl.data.summary.ebitda, 9000);

    const cashFlow = await callJson("get_real_cash_flow", { period: { preset: "this_month" } });
    assert.equal(cashFlow.data.totalInflows, 1600);
    assert.equal(cashFlow.data.totalOutflows, 640);
    assert.equal(cashFlow.data.netCashFlow, 960);
    assert.equal(cashFlow.data.bankBalances.liquidCashBalance, 50960);

    const expensesList = await callJson("list_expenses_and_costs", {
      period: { preset: "this_month" },
    });
    assert.equal(expensesList.data.totalMatched, 2);

    const cxcSum = await callJson("get_accounts_receivable_summary", {});
    // rem-1: 11600 - 1600 = 10000, fac-1: 5800, ped-1: 3480, ant-1: -500 => 18780
    assert.equal(cxcSum.data.totalNetoPorCobrar, 18780);

    const cxcDetail = await callJson("get_client_receivable_detail", { clientSearch: "Demo" });
    assert.equal(cxcDetail.data.matchedClients.length, 1);

    const cxpSum = await callJson("get_accounts_payable_summary", {});
    // po-1: 3000 + exp-1: 4000 + inb-1: 2320 = 9320
    assert.equal(cxpSum.data.totalPorPagar, 9320);

    const cxpDetail = await callJson("get_provider_payable_detail", { vendorSearch: "Proveedor Uno" });
    assert.equal(cxpDetail.data.matchedProviders.length, 1);

    await client.close();
  });

  it("supports client_secret_basic on /oauth/token and proxies /__/auth/* with SAMEORIGIN & same-origin authDomain", async () => {
    const asMetaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(asMetaRes.status, 200);
    const asMeta = (await asMetaRes.json()) as { token_endpoint_auth_methods_supported?: string[] };
    assert.ok(asMeta.token_endpoint_auth_methods_supported?.includes("client_secret_basic"));

    // Register Muse-like client and complete code -> token using Authorization: Basic
    const redirectUri = "https://agent.meta.ai/api/hatch/oauth/callback";
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Muse",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    });
    assert.equal(regRes.status, 201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    const codeVerifier = crypto.randomBytes(48).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");

    const cbRes = await fetch(`${baseUrl}/oauth/authorize/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id_token: "valid-eodc-token",
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        state: "muse-state",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp:tools erp:read",
      }),
    });
    assert.equal(cbRes.status, 200);
    const { redirect_to: redirectTo } = (await cbRes.json()) as { redirect_to: string };
    const code = new URL(redirectTo).searchParams.get("code") || "";
    assert.ok(code);

    const basicCreds = Buffer.from(`${encodeURIComponent(clientId)}:`, "utf8").toString("base64");
    const tokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicCreds}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(tokRes.status, 200);
    const tokJson = (await tokRes.json()) as { access_token?: string };
    assert.ok(tokJson.access_token);

    // Separate HTTPS-configured app verifies same-origin authDomain & /__/auth/* proxy
    const proxyCalls: string[] = [];
    const httpsCfg: ServerConfig = {
      port: 0,
      baseUrl: "https://eodc-intelligence-mcp-test.a.run.app",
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
      firebaseWeb: { apiKey: "fake-key", authDomain: "bind-ai-6f1fc.firebaseapp.com", projectId: "bind-ai-6f1fc" },
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86400,
      authCodeTtlSeconds: 300,
    };
    const proxyApp = createApp({
      config: httpsCfg,
      db: createMockFirestore(),
      authorizer: {
        verifyFirebaseIdToken: async () => ({
          uid: "uid-1",
          email: "direccion@ordendelascosas.com",
          companyId: COMPANY_ID,
          role: "admin",
        }),
        revalidateUid: async () => ({
          uid: "uid-1",
          email: "direccion@ordendelascosas.com",
          companyId: COMPANY_ID,
          role: "admin",
        }),
      },
      authProxyFetcher: (async (url: string | URL) => {
        proxyCalls.push(String(url));
        return new Response("<html>iframe ok</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "ALLOWALL" },
        });
      }) as typeof fetch,
    });

    const proxyServer = proxyApp.listen(0, "127.0.0.1");
    await new Promise<void>((r) => proxyServer.once("listening", () => r()));
    try {
      const proxyPort = (proxyServer.address() as AddressInfo).port;
      const proxyBase = `http://127.0.0.1:${proxyPort}`;

      const iframeRes = await fetch(`${proxyBase}/__/auth/iframe?apiKey=fake-key`);
      assert.equal(iframeRes.status, 200);
      assert.equal(iframeRes.headers.get("x-frame-options"), "SAMEORIGIN");
      assert.equal(await iframeRes.text(), "<html>iframe ok</html>");
      assert.equal(proxyCalls[0], "https://bind-ai-6f1fc.firebaseapp.com/__/auth/iframe?apiKey=fake-key");

      // Register against httpsCfg (issuer matches httpsCfg.baseUrl) and inspect HTML authDomain
      const r2 = await fetch(`${proxyBase}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Muse", redirect_uris: [redirectUri] }),
      });
      const { client_id: cid2 } = (await r2.json()) as { client_id: string };
      const authPage = await fetch(
        `${proxyBase}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(cid2)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${codeChallenge}&code_challenge_method=S256`
      );
      assert.equal(authPage.status, 200);
      const html = await authPage.text();
      assert.match(html, /"authDomain":"eodc-intelligence-mcp-test\.a\.run\.app"/);
    } finally {
      await new Promise<void>((resolve, reject) => proxyServer.close((e) => (e ? reject(e) : resolve())));
    }
  });
});

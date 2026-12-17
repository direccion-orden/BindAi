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

function createWritableMockFirestore(): {
  db: Firestore;
  store: Record<string, Record<string, Record<string, unknown>>>;
} {
  const store: Record<string, Record<string, Record<string, unknown>>> = {
    clients: {
      "cli-1": {
        legalName: "Constructora del Norte SA",
        rfc: "CDN010101AAA",
        number: 7,
      },
    },
    products: {
      "prod-1": {
        title: "Caja Organizadora XL",
        productType: "Organizadores",
        tags: ["Bodega"],
        variants: [
          {
            id: "var-1",
            title: "Azul",
            sku: "CAJ-XL-AZ",
            price: 1000,
          },
        ],
      },
    },
    locations: {
      "loc-1": { name: "Proyectos Monterrey", channelType: "traditional" },
    },
    warehouses: {
      "wh-1": { name: "Almacén Central", locationId: "loc-1", isDefault: true },
    },
    projects: {
      "proj-1": { name: "Torre Alba", clientId: "cli-1" },
    },
    discounts: {
      "disc-1": {
        method: "code",
        code: "VIP10",
        type: "percentage",
        value: 10,
        targetType: "order",
        status: "active",
      },
    },
    accounts: {
      "acc-1": { code: "401.1", name: "Ventas Nacionales" },
    },
    counters: {
      sequences: { pedidos: 0 },
    },
    pedidos: {
      "ped-rem": {
        id: "ped-rem",
        orderNumber: "PED-00099",
        clientId: "cli-1",
        clientName: "Constructora del Norte SA",
        locationId: "loc-1",
        locationName: "Proyectos Monterrey",
        warehouseId: "wh-1",
        warehouseName: "Almacén Central",
        items: [],
        status: "remisionado",
        totalAmount: 1160,
        createdAt: "2026-12-01T10:00:00.000Z",
      },
      "ped-linked": {
        id: "ped-linked",
        orderNumber: "PED-00100",
        clientId: "cli-1",
        clientName: "Constructora del Norte SA",
        locationId: "loc-1",
        locationName: "Proyectos Monterrey",
        warehouseId: "wh-1",
        warehouseName: "Almacén Central",
        items: [],
        status: "por_surtir",
        totalAmount: 1160,
        createdAt: "2026-12-01T11:00:00.000Z",
      },
    },
    remisiones: {
      "rem-linked": {
        id: "rem-linked",
        remissionNumber: "REM-00500",
        orderId: "ped-linked",
        status: "activo",
      },
    },
    facturas: {},
  };

  const makeQuery = (
    colName: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    orderField?: string,
    orderDir: "asc" | "desc" = "asc",
    limitVal?: number
  ) => {
    const run = () => {
      const col = store[colName] || {};
      let entries = Object.entries(col).map(([id, data]) => ({ id, data }));
      for (const f of filters) {
        entries = entries.filter(({ data }) => {
          if (f.op === "==") return data[f.field] === f.value;
          return true;
        });
      }
      if (orderField) {
        entries.sort((a, b) => {
          const av = String(a.data[orderField] || "");
          const bv = String(b.data[orderField] || "");
          return orderDir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv);
        });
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

    const q = {
      where: (field: string, op: string, value: unknown) =>
        makeQuery(colName, [...filters, { field, op, value }], orderField, orderDir, limitVal),
      orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
        makeQuery(colName, filters, field, dir, limitVal),
      limit: (n: number) => makeQuery(colName, filters, orderField, orderDir, n),
      get: async () => run(),
      doc: (docId: string) => ({
        __colName: colName,
        __docId: docId,
        get: async () => {
          const rec = store[colName]?.[docId];
          return {
            id: docId,
            exists: Boolean(rec),
            data: () => (rec ? structuredClone(rec) : undefined),
          };
        },
        set: async (payload: Record<string, unknown>, opts?: { merge?: boolean }) => {
          store[colName] = store[colName] || {};
          store[colName][docId] = opts?.merge
            ? { ...(store[colName][docId] || {}), ...structuredClone(payload) }
            : structuredClone(payload);
        },
        update: async (patch: Record<string, unknown>) => {
          if (!store[colName]?.[docId]) {
            throw new Error(`Document ${colName}/${docId} not found`);
          }
          store[colName][docId] = {
            ...store[colName][docId],
            ...structuredClone(patch),
          };
        },
      }),
    };
    return q;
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

  return { db, store };
}

async function mintOAuthToken(
  baseUrl: string,
  scope?: string
): Promise<string> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Order Test", redirect_uris: [redirectUri] }),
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

describe("MCP Sales Orders Write Tools (Create & Edit Only)", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";
  let storeRef: Record<string, Record<string, Record<string, unknown>>>;
  let configRef: ServerConfig;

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
    const { db, store } = createWritableMockFirestore();
    storeRef = store;
    configRef = {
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

    const app = createApp({ config: configRef, db, authorizer });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        configRef.baseUrl = baseUrl;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("blocks create_sales_order and update_sales_order when token lacks erp:orders:write scope", async () => {
    const readOnlyToken = await mintOAuthToken(baseUrl, "mcp:tools erp:read");
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${readOnlyToken}` } },
    });
    const client = new Client({ name: "ro-client", version: "1.0.0" });
    await client.connect(transport);

    const catalogRes = await client.callTool({
      name: "search_order_catalog",
      arguments: { entityType: "clients", query: "Norte" },
    });
    const catalogJson = JSON.parse((catalogRes.content as { text: string }[])[0].text);
    assert.equal(catalogJson.data.clients.length, 1);
    assert.equal(catalogJson.data.clients[0].clientNumber, "CLI-00007");

    const createRes = await client.callTool({
      name: "create_sales_order",
      arguments: {
        clientId: "cli-1",
        items: [{ variantId: "var-1", quantity: 2 }],
      },
    });
    assert.equal(createRes.isError, true);
    const errText = (createRes.content as { text: string }[])[0].text;
    assert.match(errText, /erp:orders:write/);

    await client.close();
  });

  it("creates, reads, deduplicates, edits editable orders, and blocks non-editable orders", async () => {
    const token = await mintOAuthToken(baseUrl, "mcp:tools erp:read erp:orders:write");
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "rw-client", version: "1.0.0" });
    await client.connect(transport);

    const callJson = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text: string }[])[0].text;
      if (res.isError) {
        throw new Error(text);
      }
      return JSON.parse(text) as { data: any; metadata: any };
    };

    // 1. Create order with promoCode VIP10 (2 * 1000 = 2000; 10% off = 1800; IVA 16% = 288; total = 2088)
    const created = await callJson("create_sales_order", {
      clientId: "cli-1",
      items: [{ sku: "CAJ-XL-AZ", quantity: 2 }],
      promoCode: "VIP10",
      notes: "Entrega urgente",
      idempotencyKey: "idem-key-1",
    });
    assert.equal(created.data.deduplicated, false);
    assert.equal(created.data.order.orderNumber, "PED-00001");
    assert.equal(created.data.order.status, "por_surtir");
    assert.equal(created.data.order.clientNumber, "CLI-00007");
    assert.equal(created.data.order.subtotal, 2000);
    assert.equal(created.data.order.totalDiscount, 200);
    assert.equal(created.data.order.tax, 288);
    assert.equal(created.data.order.totalAmount, 2088);
    assert.equal(created.data.order.createdBy, "ventas@ordendelascosas.com");

    // 2. Idempotent retry returns same PED-00001 without incrementing counter
    const retried = await callJson("create_sales_order", {
      clientId: "cli-1",
      items: [{ sku: "CAJ-XL-AZ", quantity: 2 }],
      promoCode: "VIP10",
      idempotencyKey: "idem-key-1",
    });
    assert.equal(retried.data.deduplicated, true);
    assert.equal(retried.data.order.orderNumber, "PED-00001");
    assert.equal(storeRef.counters.sequences.pedidos, 1);

    // 3. Get order by folio
    const fetched = await callJson("get_sales_order", { orderNumber: "PED-00001" });
    assert.equal(fetched.data.canEdit, true);
    assert.equal(fetched.data.notes, "Entrega urgente");

    // 4. Edit PED-00001 (quantity -> 3, remove promoCode => 3000 + 480 IVA = 3480)
    const updated = await callJson("update_sales_order", {
      orderNumber: "PED-00001",
      items: [{ variantId: "var-1", quantity: 3 }],
      promoCode: null,
      notes: "Actualizado vía ChatGPT",
    });
    assert.equal(updated.data.order.orderNumber, "PED-00001");
    assert.equal(updated.data.order.subtotal, 3000);
    assert.equal(updated.data.order.totalDiscount, 0);
    assert.equal(updated.data.order.tax, 480);
    assert.equal(updated.data.order.totalAmount, 3480);
    assert.equal(updated.data.order.notes, "Actualizado vía ChatGPT");
    assert.equal(updated.data.order.updatedBy, "ventas@ordendelascosas.com");

    // 5. Reject editing remisionado order
    const remRes = await client.callTool({
      name: "update_sales_order",
      arguments: { orderNumber: "PED-00099", notes: "No debe dejar" },
    });
    assert.equal(remRes.isError, true);
    assert.match((remRes.content as { text: string }[])[0].text, /remisionado/);

    // 6. Reject editing por_surtir order that already has a linked remision
    const linkedRes = await client.callTool({
      name: "update_sales_order",
      arguments: { orderId: "ped-linked", notes: "Tiene remision" },
    });
    assert.equal(linkedRes.isError, true);
    assert.match((linkedRes.content as { text: string }[])[0].text, /REM-00500/);

    // 7. Reject when user email not in allowlist
    configRef.salesOrderWriteAllowedEmails = ["direccion@ordendelascosas.com"];
    const deniedUserRes = await client.callTool({
      name: "create_sales_order",
      arguments: { clientId: "cli-1", items: [{ variantId: "var-1", quantity: 1 }] },
    });
    assert.equal(deniedUserRes.isError, true);
    assert.match((deniedUserRes.content as { text: string }[])[0].text, /no tiene permisos/);
    configRef.salesOrderWriteAllowedEmails = [];

    await client.close();
  });

  it("upgrades legacy DCR client requesting 'mcp:tools erp:read' to include 'erp:orders:write'", async () => {
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const signingKey = crypto
      .createHash("sha256")
      .update(configRef.oauthSigningSecret, "utf8")
      .digest();
    const legacyClientId = await new SignJWT({
      typ: "dcr_client",
      client_name: "ChatGPT",
      redirect_uris: [redirectUri],
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(configRef.baseUrl)
      .setIssuedAt()
      .setExpirationTime("30d")
      .sign(signingKey);

    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    const authRes = await fetch(`${baseUrl}/oauth/authorize/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id_token: "valid-token",
        client_id: legacyClientId,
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
        client_id: legacyClientId,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    const tokenJson = (await tokenRes.json()) as { scope: string; access_token: string };
    assert.match(tokenJson.scope, /erp:orders:write/);
    assert.match(tokenJson.scope, /erp:evidences:write/);
    assert.ok(tokenJson.access_token);
  });
});

import crypto from "node:crypto";

export interface TikTokClientConfig {
  appKey: string;
  appSecret: string;
  accessToken?: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
  shopCipher?: string;
  baseUrl?: string;
  authBaseUrl?: string;
  onTokenRefreshed?: (tokens: TikTokTokenBundle) => Promise<void> | void;
}

export interface TikTokTokenBundle {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  refreshTokenExpiresAt?: number;
  openId?: string;
  sellerName?: string;
}

export interface TikTokShopInfo {
  id: string;
  cipher: string;
  name: string;
  region?: string;
  seller_type?: string;
  code?: string;
}

export interface TikTokApiEnvelope<T = unknown> {
  code: number;
  message: string;
  data?: T;
  request_id?: string;
}

export interface TikTokOrdersSearchResponse {
  orders?: Array<Record<string, any>>;
  next_page_token?: string;
  total_count?: number;
}

export interface TikTokOrdersDetailResponse {
  orders?: Array<Record<string, any>>;
}

export interface TikTokStatementsResponse {
  statements?: Array<Record<string, any>>;
  next_page_token?: string;
}

export interface TikTokStatementTransactionsResponse {
  transactions?: Array<Record<string, any>>;
  next_page_token?: string;
  total_count?: number;
}

const DEFAULT_API_BASE_URL = "https://open-api.tiktokglobalshop.com";
const DEFAULT_AUTH_BASE_URL = "https://auth.tiktok-shops.com";

/**
 * Computes TikTok Shop Open API v202309+ HMAC-SHA256 request signature.
 *
 * Formula: HMAC-SHA256(appSecret, appSecret + path + sortedKeyValues + rawBody + appSecret)
 * excluding `sign` and `access_token` query parameters.
 */
export function generateTikTokSignature(params: {
  appSecret: string;
  path: string;
  queryParams: Record<string, string | number | boolean | undefined>;
  method?: string;
  rawBody?: string;
}): string {
  const { appSecret, path, queryParams, method = "GET", rawBody = "" } = params;

  const sortedEntries = Object.entries(queryParams)
    .filter(([key, val]) => key !== "sign" && key !== "access_token" && val !== undefined && val !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  let concatenatedQuery = "";
  for (const [k, v] of sortedEntries) {
    concatenatedQuery += `${k}${String(v)}`;
  }

  let baseString = `${path}${concatenatedQuery}`;
  if (method.toUpperCase() !== "GET" && rawBody) {
    baseString += rawBody;
  }

  const wrapped = `${appSecret}${baseString}${appSecret}`;
  return crypto.createHmac("sha256", appSecret).update(wrapped, "utf8").digest("hex");
}

/**
 * Verifies inbound TikTok Shop Webhook HMAC-SHA256 signature.
 * Signed string is `appKey + rawBody` using `appSecret` as key.
 */
export function verifyTikTokWebhookSignature(params: {
  appKey: string;
  appSecret: string;
  rawBody: string;
  signatureHeader: string | null | undefined;
}): boolean {
  const cleanHeader = (params.signatureHeader || "")
    .trim()
    .replace(/^(sha256=|Bearer\s+)/i, "")
    .toLowerCase();
  if (!cleanHeader || !params.appSecret || !params.appKey) {
    return false;
  }

  const expectedHex = crypto
    .createHmac("sha256", params.appSecret)
    .update(`${params.appKey}${params.rawBody}`, "utf8")
    .digest("hex")
    .toLowerCase();

  const a = Buffer.from(cleanHeader, "utf8");
  const b = Buffer.from(expectedHex, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Exchanges a one-time `auth_code` from TikTok Shop OAuth callback for access and refresh tokens.
 */
export async function exchangeTikTokAuthCode(params: {
  appKey: string;
  appSecret: string;
  authCode: string;
  authBaseUrl?: string;
}): Promise<TikTokTokenBundle> {
  const baseUrl = (params.authBaseUrl || DEFAULT_AUTH_BASE_URL).replace(/\/+$/, "");
  const url = new URL(`${baseUrl}/api/v2/token/get`);
  url.searchParams.set("app_key", params.appKey.trim());
  url.searchParams.set("app_secret", params.appSecret.trim());
  url.searchParams.set("auth_code", params.authCode.trim());
  url.searchParams.set("grant_type", "authorized_code");

  const resp = await fetch(url.toString(), { method: "GET" });
  const payload = (await resp.json().catch(() => ({}))) as TikTokApiEnvelope<Record<string, any>>;

  if (!resp.ok || payload.code !== 0 || !payload.data?.access_token) {
    throw new Error(
      `Error al obtener token OAuth de TikTok Shop (${resp.status}): ${payload.message || "respuesta inválida"}`
    );
  }

  const data = payload.data;
  const nowSec = Math.floor(Date.now() / 1000);
  const accessExpRaw = Number(data.access_token_expire_in || nowSec + 7 * 86400);
  const accessExpMs = accessExpRaw > 1e12 ? accessExpRaw : accessExpRaw * 1000;
  const refreshExpRaw = Number(data.refresh_token_expire_in || 0);
  const refreshExpMs = refreshExpRaw
    ? refreshExpRaw > 1e12
      ? refreshExpRaw
      : refreshExpRaw * 1000
    : undefined;

  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token || ""),
    accessTokenExpiresAt: accessExpMs,
    refreshTokenExpiresAt: refreshExpMs,
    openId: data.open_id ? String(data.open_id) : undefined,
    sellerName: data.seller_name ? String(data.seller_name) : undefined,
  };
}

/**
 * Refreshes an expired or near-expiry TikTok Shop access token.
 */
export async function refreshTikTokAccessToken(params: {
  appKey: string;
  appSecret: string;
  refreshToken: string;
  authBaseUrl?: string;
}): Promise<TikTokTokenBundle> {
  const baseUrl = (params.authBaseUrl || DEFAULT_AUTH_BASE_URL).replace(/\/+$/, "");
  const url = new URL(`${baseUrl}/api/v2/token/refresh`);
  url.searchParams.set("app_key", params.appKey.trim());
  url.searchParams.set("app_secret", params.appSecret.trim());
  url.searchParams.set("refresh_token", params.refreshToken.trim());
  url.searchParams.set("grant_type", "refresh_token");

  const resp = await fetch(url.toString(), { method: "GET" });
  const payload = (await resp.json().catch(() => ({}))) as TikTokApiEnvelope<Record<string, any>>;

  if (!resp.ok || payload.code !== 0 || !payload.data?.access_token) {
    throw new Error(
      `Error al renovar token de TikTok Shop (${resp.status}): ${payload.message || "respuesta inválida"}`
    );
  }

  const data = payload.data;
  const nowSec = Math.floor(Date.now() / 1000);
  const accessExpRaw = Number(data.access_token_expire_in || nowSec + 7 * 86400);
  const accessExpMs = accessExpRaw > 1e12 ? accessExpRaw : accessExpRaw * 1000;
  const refreshExpRaw = Number(data.refresh_token_expire_in || 0);
  const refreshExpMs = refreshExpRaw
    ? refreshExpRaw > 1e12
      ? refreshExpRaw
      : refreshExpRaw * 1000
    : undefined;

  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token || params.refreshToken),
    accessTokenExpiresAt: accessExpMs,
    refreshTokenExpiresAt: refreshExpMs,
    openId: data.open_id ? String(data.open_id) : undefined,
    sellerName: data.seller_name ? String(data.seller_name) : undefined,
  };
}

export class TikTokShopClient {
  private appKey: string;
  private appSecret: string;
  private accessToken?: string;
  private refreshToken?: string;
  private accessTokenExpiresAt?: number;
  private shopCipher?: string;
  private baseUrl: string;
  private authBaseUrl: string;
  private onTokenRefreshed?: (tokens: TikTokTokenBundle) => Promise<void> | void;

  constructor(config: TikTokClientConfig) {
    this.appKey = config.appKey.trim();
    this.appSecret = config.appSecret.trim();
    this.accessToken = config.accessToken?.trim() || undefined;
    this.refreshToken = config.refreshToken?.trim() || undefined;
    this.accessTokenExpiresAt = config.accessTokenExpiresAt;
    this.shopCipher = config.shopCipher?.trim() || undefined;
    this.baseUrl = (config.baseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
    this.authBaseUrl = (config.authBaseUrl || DEFAULT_AUTH_BASE_URL).replace(/\/+$/, "");
    this.onTokenRefreshed = config.onTokenRefreshed;
  }

  setShopCipher(cipher: string) {
    this.shopCipher = cipher.trim() || undefined;
  }

  async ensureAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    const stillValid =
      !forceRefresh &&
      Boolean(this.accessToken) &&
      (!this.accessTokenExpiresAt || this.accessTokenExpiresAt - now > 5 * 60 * 1000);

    if (stillValid && this.accessToken) {
      return this.accessToken;
    }

    if (!this.refreshToken) {
      if (this.accessToken && !forceRefresh) {
        return this.accessToken;
      }
      throw new Error(
        "No hay Access Token vigente ni Refresh Token de TikTok Shop. Conecta la tienda vía OAuth primero."
      );
    }

    const bundle = await refreshTikTokAccessToken({
      appKey: this.appKey,
      appSecret: this.appSecret,
      refreshToken: this.refreshToken,
      authBaseUrl: this.authBaseUrl,
    });

    this.accessToken = bundle.accessToken;
    this.refreshToken = bundle.refreshToken;
    this.accessTokenExpiresAt = bundle.accessTokenExpiresAt;

    if (this.onTokenRefreshed) {
      await this.onTokenRefreshed(bundle);
    }

    return bundle.accessToken;
  }

  private async request<T>(
    path: string,
    options: {
      method?: "GET" | "POST";
      query?: Record<string, string | number | boolean | undefined>;
      bodyObj?: Record<string, unknown>;
      includeShopCipher?: boolean;
      retryOnAuthError?: boolean;
    } = {}
  ): Promise<T> {
    const method = options.method || "GET";
    const retryOnAuthError = options.retryOnAuthError ?? true;
    const token = await this.ensureAccessToken(false);

    const timestamp = Math.floor(Date.now() / 1000);
    const queryParams: Record<string, string | number | boolean | undefined> = {
      app_key: this.appKey,
      timestamp,
      ...(options.includeShopCipher !== false && this.shopCipher
        ? { shop_cipher: this.shopCipher }
        : {}),
      ...(options.query || {}),
    };

    const rawBody = method !== "GET" && options.bodyObj ? JSON.stringify(options.bodyObj) : "";
    const sign = generateTikTokSignature({
      appSecret: this.appSecret,
      path,
      queryParams,
      method,
      rawBody,
    });

    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
    url.searchParams.set("sign", sign);

    const resp = await fetch(url.toString(), {
      method,
      headers: {
        "Content-Type": "application/json",
        "x-tts-access-token": token,
      },
      ...(method !== "GET" ? { body: rawBody || "{}" } : {}),
    });

    const payload = (await resp.json().catch(() => ({}))) as TikTokApiEnvelope<T>;

    // Token expired / invalid codes in TikTok Open API (typically 105002 / 105004 / 401)
    if (
      retryOnAuthError &&
      this.refreshToken &&
      (resp.status === 401 || payload.code === 105002 || payload.code === 105004)
    ) {
      await this.ensureAccessToken(true);
      return this.request<T>(path, { ...options, retryOnAuthError: false });
    }

    if (!resp.ok || payload.code !== 0) {
      throw new Error(
        `TikTok Shop API Error (${resp.status}, code ${payload.code ?? "N/A"}): ${payload.message || resp.statusText}`
      );
    }

    return (payload.data ?? {}) as T;
  }

  /**
   * Lists seller shops authorized for the current access token.
   */
  async getAuthorizedShops(): Promise<TikTokShopInfo[]> {
    const data = await this.request<{ shops?: TikTokShopInfo[] }>("/authorization/202309/shops", {
      method: "GET",
      includeShopCipher: false,
    });
    return Array.isArray(data.shops) ? data.shops : [];
  }

  /**
   * Searches paginated orders using TikTok Shop Order API v202309.
   */
  async searchOrders(params: {
    createTimeGe?: number;
    createTimeLt?: number;
    updateTimeGe?: number;
    updateTimeLt?: number;
    orderStatus?: string;
    pageSize?: number;
    pageToken?: string;
  }): Promise<TikTokOrdersSearchResponse> {
    if (!this.shopCipher) {
      throw new Error("Falta 'shop_cipher' autorizado para consultar órdenes de TikTok Shop.");
    }

    const body: Record<string, unknown> = {};
    if (params.createTimeGe !== undefined) body.create_time_ge = params.createTimeGe;
    if (params.createTimeLt !== undefined) body.create_time_lt = params.createTimeLt;
    if (params.updateTimeGe !== undefined) body.update_time_ge = params.updateTimeGe;
    if (params.updateTimeLt !== undefined) body.update_time_lt = params.updateTimeLt;
    if (params.orderStatus) body.order_status = params.orderStatus;

    return this.request<TikTokOrdersSearchResponse>("/order/202309/orders/search", {
      method: "POST",
      query: {
        page_size: params.pageSize ?? 50,
        ...(params.pageToken ? { page_token: params.pageToken } : {}),
      },
      bodyObj: body,
    });
  }

  /**
   * Fetches full order details for up to 50 order IDs per call.
   */
  async getOrderDetails(orderIds: string[]): Promise<Array<Record<string, any>>> {
    if (!this.shopCipher) {
      throw new Error("Falta 'shop_cipher' autorizado para consultar detalle de órdenes.");
    }
    const cleanIds = Array.from(new Set(orderIds.map((id) => id.trim()).filter(Boolean)));
    if (cleanIds.length === 0) return [];

    const allOrders: Array<Record<string, any>> = [];
    for (let i = 0; i < cleanIds.length; i += 50) {
      const chunk = cleanIds.slice(i, i + 50);
      const data = await this.request<TikTokOrdersDetailResponse>("/order/202309/orders", {
        method: "GET",
        query: {
          ids: chunk.join(","),
        },
      });
      if (Array.isArray(data.orders)) {
        allOrders.push(...data.orders);
      }
    }
    return allOrders;
  }

  /**
   * Lists daily financial settlement statements (requires `seller.finance.info` scope).
   */
  async getStatements(params: {
    statementTimeGe?: number;
    statementTimeLt?: number;
    paymentStatus?: "PAID" | "PROCESSING" | "PENDING" | "FAILED";
    pageSize?: number;
    pageToken?: string;
  }): Promise<TikTokStatementsResponse> {
    if (!this.shopCipher) {
      throw new Error("Falta 'shop_cipher' autorizado para consultar liquidaciones.");
    }
    return this.request<TikTokStatementsResponse>("/finance/202309/statements", {
      method: "GET",
      query: {
        statement_time_ge: params.statementTimeGe,
        statement_time_lt: params.statementTimeLt,
        payment_status: params.paymentStatus,
        page_size: params.pageSize ?? 50,
        page_token: params.pageToken,
      },
    });
  }

  /**
   * Lists order-level fee and payout transactions inside a settlement statement.
   */
  async getStatementTransactions(
    statementId: string,
    params: { pageSize?: number; pageToken?: string } = {}
  ): Promise<TikTokStatementTransactionsResponse> {
    if (!this.shopCipher) {
      throw new Error("Falta 'shop_cipher' autorizado para consultar movimientos del estado.");
    }
    return this.request<TikTokStatementTransactionsResponse>(
      `/finance/202309/statements/${encodeURIComponent(statementId)}/statement_transactions`,
      {
        method: "GET",
        query: {
          page_size: params.pageSize ?? 100,
          page_token: params.pageToken,
        },
      }
    );
  }
}

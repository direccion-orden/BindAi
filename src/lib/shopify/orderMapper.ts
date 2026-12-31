export interface ShopifyLocationResolution {
  locationId: string;
  locationName: string;
}

export interface ShopifyPaymentState {
  totalAmount: number;
  paidAmount: number;
  isCancelled: boolean;
  isPaid: boolean;
  status: "activa" | "pagada" | "cancelada";
  paymentStatus: "paid" | "partial" | "pending" | "cancelled";
  paymentMethod: string;
}

function roundMoney2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function parseMoney(raw: unknown): number {
  const n = typeof raw === "number" ? raw : parseFloat(String(raw ?? "0"));
  return Number.isFinite(n) ? roundMoney2(n) : 0;
}

function extractMexicoDateISO(rawIso: unknown): string {
  const str = String(rawIso || "").trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  return new Date().toISOString().slice(0, 10);
}

/**
 * Resolves ERP locationId and locationName for a Shopify order using store mappings.
 */
export function resolveShopifyLocation(
  locationMappings?: Record<string, string> | null,
  shopifyPayloadLocationId?: unknown
): ShopifyLocationResolution {
  let locationId = "shopify";
  const locationName = "eCOMMERCE";
  const mappings = locationMappings || {};
  const mappingKeys = Object.keys(mappings);
  if (mappingKeys.length > 0) {
    const shopifyLocId = shopifyPayloadLocationId != null ? String(shopifyPayloadLocationId) : mappingKeys[0];
    const mappedId = mappings[shopifyLocId] || mappings[mappingKeys[0]];
    if (mappedId) {
      locationId = mappedId;
    }
  }
  return { locationId, locationName };
}

/**
 * Maps Shopify payment gateway names to the unified ERP payment method label.
 */
export function mapShopifyPaymentMethod(gatewayNames: unknown): string {
  const gateways = Array.isArray(gatewayNames)
    ? gatewayNames.map((g) => String(g || "").toLowerCase()).join(" ")
    : String(gatewayNames || "").toLowerCase();
  const normalized = gateways.replace(/[_-]+/g, " ");

  if (/\b(cash|oxxo|efectivo)\b/.test(normalized)) return "Efectivo";
  if (/\b(spei|transfer|bank deposit)\b/.test(normalized)) return "Transferencia";
  return "Tarjeta de Crédito";
}

/**
 * Computes remission paidAmount, paymentStatus, and terminal ERP status from a Shopify order payload.
 */
export function computeShopifyOrderPaymentState(payload: Record<string, any>): ShopifyPaymentState {
  const totalAmount = Math.max(0, parseMoney(payload.total_price));
  const financialStatus = String(payload.financial_status || "").trim().toLowerCase();
  const isCancelled = Boolean(payload.cancelled_at);

  let paidAmount = 0;
  if (isCancelled) {
    paidAmount = 0;
  } else if (
    payload.total_outstanding !== undefined &&
    payload.total_outstanding !== null &&
    String(payload.total_outstanding).trim() !== ""
  ) {
    const outstanding = Math.max(0, parseMoney(payload.total_outstanding));
    paidAmount = Math.max(0, roundMoney2(totalAmount - outstanding));
  } else if (financialStatus === "paid") {
    paidAmount = totalAmount;
  }

  paidAmount = Math.min(totalAmount, paidAmount);

  const isPaid =
    !isCancelled &&
    (totalAmount <= 0.01 ? financialStatus === "paid" || totalAmount === 0 : paidAmount >= totalAmount - 0.01);

  const status: "activa" | "pagada" | "cancelada" = isCancelled
    ? "cancelada"
    : isPaid
      ? "pagada"
      : "activa";

  const paymentStatus: "paid" | "partial" | "pending" | "cancelled" = isCancelled
    ? "cancelled"
    : financialStatus === "paid" || isPaid
      ? "paid"
      : paidAmount > 0.009
        ? "partial"
        : "pending";

  return {
    totalAmount,
    paidAmount,
    isCancelled,
    isPaid,
    status,
    paymentStatus,
    paymentMethod: mapShopifyPaymentMethod(payload.payment_gateway_names),
  };
}

/**
 * Builds the Firestore remision document payload for a Shopify order.
 */
export function buildShopifyRemissionPayload(
  payload: Record<string, any>,
  options: {
    companyId?: string;
    locationId: string;
    locationName: string;
    createdBy: string;
  }
): Record<string, any> {
  const orderId = String(payload.id);
  const orderNumber = payload.order_number || payload.number || orderId;
  const paymentState = computeShopifyOrderPaymentState(payload);
  const clientName = payload.customer
    ? `${payload.customer.first_name || ""} ${payload.customer.last_name || ""}`.trim() || "Cliente Shopify"
    : "Cliente Shopify";

  const remission: Record<string, any> = {
    id: orderId,
    ...(options.companyId ? { companyId: options.companyId } : {}),
    remissionNumber: `Ecom-${orderNumber}`,
    orderId: null,
    orderNumber: `SHOPIFY-${orderNumber}`,
    clientName,
    items: (payload.line_items || []).map((item: any) => ({
      productId: item.product_id?.toString() || "",
      variantId: item.variant_id?.toString() || "",
      productName: item.name || item.title || "",
      variantTitle: item.variant_title || "",
      quantity: item.quantity || 1,
      unitPrice: parseFloat(item.price) || 0,
      discountPercentage: 0,
      imageUrl: "",
    })),
    totalAmount: paymentState.totalAmount,
    subtotal: parseMoney(payload.subtotal_price),
    tax: parseMoney(payload.total_tax),
    paidAmount: paymentState.paidAmount,
    paymentStatus: paymentState.paymentStatus,
    paymentMethod: paymentState.paymentMethod,
    locationId: options.locationId,
    locationName: options.locationName,
    status: paymentState.status,
    createdAt: payload.created_at || new Date().toISOString(),
    createdBy: options.createdBy,
    isShopifySale: true,
  };

  if (paymentState.isCancelled) {
    remission.canceledAt = payload.cancelled_at || new Date().toISOString();
    remission.cancelReason = payload.cancel_reason ? `Cancelado en Shopify (${payload.cancel_reason})` : "Cancelado en Shopify";
  }

  return remission;
}

/**
 * Returns deterministic payment ID and payload for a paid Shopify order, or null when no payment is recorded.
 */
export function buildShopifyPaymentPayload(
  remissionData: Record<string, any>,
  options?: { nowIso?: string; bankAccountId?: string }
): { paymentId: string; data: Record<string, any> } | null {
  const paidAmount = roundMoney2(Number(remissionData.paidAmount) || 0);
  if (remissionData.status === "cancelada" || paidAmount <= 0.009) {
    return null;
  }

  const orderId = String(remissionData.id);
  const paymentId = `pay_shopify_${orderId}`;
  const nowIso = options?.nowIso || new Date().toISOString();
  const paymentDate = extractMexicoDateISO(remissionData.createdAt);

  return {
    paymentId,
    data: {
      amount: paidAmount,
      date: paymentDate,
      method: String(remissionData.paymentMethod || "Tarjeta de Crédito"),
      reference: `Pago Shopify ${remissionData.orderNumber || remissionData.remissionNumber}`,
      documentId: orderId,
      documentType: "remision",
      documentNumber: String(remissionData.remissionNumber || `Ecom-${orderId}`),
      clientId: remissionData.clientId || null,
      clientName: String(remissionData.clientName || "Cliente Shopify"),
      locationId: remissionData.locationId || "shopify",
      locationName: String(remissionData.locationName || "eCOMMERCE"),
      bankAccountId: options?.bankAccountId || "shopify",
      bankAccountName: "Shopify Payments",
      shopifyOrderId: orderId,
      createdAt: remissionData.createdAt || nowIso,
      updatedAt: nowIso,
      createdBy: String(remissionData.createdBy || "Shopify Webhook"),
    },
  };
}

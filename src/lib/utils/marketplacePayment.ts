function roundMoney2(value: unknown): number {
  const n = typeof value === "number" ? value : parseFloat(String(value ?? "0"));
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function extractDateISO(raw: unknown): string {
  const str = String(raw || "").trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  return new Date().toISOString().slice(0, 10);
}

/**
 * Builds an idempotent `payments` document payload for paid marketplace remissions (Amazon / TikTok),
 * or returns null when the order is cancelled or has zero paid amount.
 */
export function buildMarketplacePaymentPayload(params: {
  channel: "amazon" | "tiktok";
  orderId: string;
  remissionData: Record<string, any>;
  nowIso?: string;
}): { paymentId: string; data: Record<string, any> } | null {
  const { channel, orderId, remissionData } = params;
  const paidAmount = roundMoney2(remissionData.paidAmount);
  if (String(remissionData.status || "").toLowerCase() === "cancelada" || paidAmount <= 0.009) {
    return null;
  }

  const nowIso = params.nowIso || new Date().toISOString();
  const isAmazon = channel === "amazon";
  const orderIdField = isAmazon ? "amazonOrderId" : "tiktokOrderId";

  return {
    paymentId: `pay_${channel}_${orderId}`,
    data: {
      amount: paidAmount,
      date: extractDateISO(remissionData.createdAt),
      method: String(remissionData.paymentMethod || (isAmazon ? "Tarjeta de Crédito" : "TikTok Shop")),
      reference: `Pago ${isAmazon ? "Amazon" : "TikTok"} ${remissionData.orderNumber || remissionData.remissionNumber || orderId}`,
      documentId: orderId,
      documentType: "remision",
      documentNumber: String(remissionData.remissionNumber || orderId),
      clientId: remissionData.clientId || null,
      clientName: String(remissionData.clientName || (isAmazon ? "Cliente Amazon" : "Cliente TikTok Shop")),
      locationId: remissionData.locationId || (isAmazon ? "amazon-location" : "tiktok-location"),
      locationName: String(remissionData.locationName || (isAmazon ? "Amazon" : "TikTok")),
      bankAccountId: channel,
      bankAccountName: isAmazon ? "Amazon Seller" : "TikTok Shop",
      [orderIdField]: orderId,
      createdAt: remissionData.createdAt || nowIso,
      updatedAt: nowIso,
      createdBy: String(remissionData.createdBy || (isAmazon ? "Amazon Sync" : "TikTok Shop Sync")),
    },
  };
}

/**
 * Maps an Amazon SP-API order into BusinessFlow's `remisiones` schema with `pagada`/`cancelada` status.
 */
export function buildAmazonRemissionPayload(params: {
  companyId: string;
  order: Record<string, any>;
  items: any[];
  locationId: string;
  locationName: string;
}): Record<string, any> {
  const { companyId, order, items, locationId, locationName } = params;
  const orderId = String(order.AmazonOrderId);
  const isCancelled = order.OrderStatus === "Canceled";
  const totalAmount = Math.max(0, roundMoney2(order.OrderTotal?.Amount));
  const paidAmount = isCancelled ? 0 : totalAmount;

  return {
    id: orderId,
    companyId,
    remissionNumber: `Amz-${orderId}`,
    orderId: null,
    orderNumber: `AMAZON-${orderId}`,
    clientName: order.BuyerInfo?.BuyerName || order.BuyerEmail || "Cliente Amazon",
    items,
    totalAmount,
    subtotal: totalAmount,
    tax: 0,
    paidAmount,
    paymentStatus: isCancelled ? "canceled" : "paid",
    paymentMethod: "Tarjeta de Crédito",
    locationId,
    locationName,
    status: isCancelled ? "cancelada" : "pagada",
    createdAt: order.PurchaseDate || new Date().toISOString(),
    createdBy: "Amazon Sync",
    isAmazonSale: true,
  };
}

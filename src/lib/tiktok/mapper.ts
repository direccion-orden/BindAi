export interface MappedTikTokLineItem {
  productId: string;
  variantId: string;
  sku: string;
  productName: string;
  variantTitle: string;
  quantity: number;
  unitPrice: number;
  discountPercentage: number;
  imageUrl: string;
}

export interface MappedTikTokRemision {
  shouldSkip: boolean;
  skipReason?: string;
  orderId: string;
  isCancelled: boolean;
  remissionData: {
    id: string;
    companyId: string;
    remissionNumber: string;
    orderId: null;
    orderNumber: string;
    clientName: string;
    items: MappedTikTokLineItem[];
    totalAmount: number;
    subtotal: number;
    tax: number;
    paidAmount: number;
    paymentStatus: "paid" | "canceled" | "pending";
    paymentMethod: string;
    locationId: string;
    locationName: string;
    channelHint: "ecommerce";
    status: "activa" | "cancelada";
    tiktokOrderStatus: string;
    createdAt: string;
    createdBy: string;
    isTikTokSale: true;
  };
}

function roundMoney2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function parseNum(val: unknown, fallback = 0): number {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (typeof val === "string") {
    const parsed = Number(val.trim());
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function toIsoFromUnixOrString(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      const ms = num > 1e12 ? num : num * 1000;
      return new Date(ms).toISOString();
    }
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Maps a raw TikTok Shop Open API order into BusinessFlow's `remisiones` schema.
 *
 * Groups identical SKUs/line items cleanly when TikTok emits one `line_items` entry per unit.
 */
export function mapTikTokOrderToRemision(params: {
  companyId: string;
  order: Record<string, any>;
  locationId: string;
  locationName: string;
  resolvedProductsBySku?: Record<string, string>;
}): MappedTikTokRemision {
  const { companyId, order, locationId, locationName, resolvedProductsBySku = {} } = params;
  const orderId = String(order.id || order.order_id || "").trim();
  if (!orderId) {
    return {
      shouldSkip: true,
      skipReason: "Orden sin ID válido.",
      orderId: "",
      isCancelled: false,
      remissionData: {} as MappedTikTokRemision["remissionData"],
    };
  }

  const rawStatus = String(order.status || order.order_status || "")
    .trim()
    .toUpperCase();

  if (rawStatus === "UNPAID") {
    return {
      shouldSkip: true,
      skipReason: "Orden UNPAID pendiente de confirmación de pago en TikTok.",
      orderId,
      isCancelled: false,
      remissionData: {} as MappedTikTokRemision["remissionData"],
    };
  }

  const isCancelled = rawStatus === "CANCELLED" || rawStatus === "CANCELED";
  const payment = (order.payment || {}) as Record<string, any>;
  const rawLineItems = Array.isArray(order.line_items)
    ? (order.line_items as Array<Record<string, any>>)
    : [];

  // TikTok API often returns 1 line_item per unit (each sharing sku_id/seller_sku).
  // Aggregate identical line keys so inventory quantities and ERP display stay concise.
  const aggregated = new Map<string, MappedTikTokLineItem>();
  for (const li of rawLineItems) {
    const sku = String(li.seller_sku || li.sku_id || "").trim();
    const productName = String(li.product_name || "Producto TikTok Shop").trim();
    const variantTitle = String(li.sku_name || "").trim();
    const unitPrice = roundMoney2(parseNum(li.sale_price ?? li.original_price, 0));
    const qty = Math.max(1, parseNum(li.quantity, 1));
    const imageUrl = String(li.sku_image || "");

    const dedupeKey = `${sku}|${productName}|${variantTitle}|${unitPrice}`;
    const existing = aggregated.get(dedupeKey);
    if (existing) {
      existing.quantity += qty;
    } else {
      aggregated.set(dedupeKey, {
        productId: (sku && resolvedProductsBySku[sku]) || "",
        variantId: String(li.sku_id || ""),
        sku,
        productName,
        variantTitle,
        quantity: qty,
        unitPrice,
        discountPercentage: 0,
        imageUrl,
      });
    }
  }

  const items = Array.from(aggregated.values());
  const computedItemsSum = roundMoney2(
    items.reduce((sum, it) => sum + it.quantity * it.unitPrice, 0)
  );
  const totalAmount = roundMoney2(parseNum(payment.total_amount, computedItemsSum));
  const rawTax = roundMoney2(parseNum(payment.tax, 0));
  const subtotal =
    rawTax > 0 && rawTax < totalAmount
      ? roundMoney2(totalAmount - rawTax)
      : roundMoney2(totalAmount / 1.16);
  const tax = rawTax > 0 ? rawTax : roundMoney2(totalAmount - subtotal);

  const recipientName = String(
    order.recipient_address?.name || order.buyer_email || ""
  ).trim();
  const clientName = recipientName || "Cliente TikTok Shop";
  const shortSuffix = orderId.length > 8 ? orderId.slice(-8) : orderId;

  return {
    shouldSkip: false,
    orderId,
    isCancelled,
    remissionData: {
      id: orderId,
      companyId,
      remissionNumber: `TT-${shortSuffix}`,
      orderId: null,
      orderNumber: `TIKTOK-${orderId}`,
      clientName,
      items,
      totalAmount,
      subtotal,
      tax,
      paidAmount: isCancelled ? 0 : totalAmount,
      paymentStatus: isCancelled ? "canceled" : "paid",
      paymentMethod: "TikTok Shop",
      locationId,
      locationName,
      channelHint: "ecommerce",
      status: isCancelled ? "cancelada" : "activa",
      tiktokOrderStatus: rawStatus || "UNKNOWN",
      createdAt: toIsoFromUnixOrString(order.create_time ?? order.paid_time),
      createdBy: "TikTok Shop Sync",
      isTikTokSale: true,
    },
  };
}

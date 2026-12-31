import crypto from "node:crypto";
import { admin, adminDb } from "@/lib/firebase/admin";
import { TikTokShopClient, type TikTokTokenBundle } from "@/lib/tiktok/client";
import { mapTikTokOrderToRemision } from "@/lib/tiktok/mapper";
import { buildMarketplacePaymentPayload } from "@/lib/utils/marketplacePayment";

export interface TikTokSettings {
  appKey: string;
  appSecret: string;
  serviceId?: string;
  accessToken?: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
  refreshTokenExpiresAt?: number;
  shopId?: string;
  shopCipher?: string;
  shopName?: string;
  sellerName?: string;
  isActive: boolean;
  syncOrders: boolean;
  syncInventory: boolean;
  syncSettlements?: boolean;
  lastSyncAt?: string;
  oauthConnectedAt?: string;
}

export interface TikTokLocationResult {
  locationId: string;
  locationName: string;
  created: boolean;
}

function getDb() {
  if (!adminDb) {
    throw new Error("Firebase Admin is not configured");
  }
  return adminDb;
}

export async function getTikTokCredentials(companyId: string): Promise<TikTokSettings | null> {
  if (!adminDb) return null;
  const docSnap = await adminDb
    .collection("companies")
    .doc(companyId)
    .collection("credentials")
    .doc("tiktok")
    .get();
  return docSnap.exists ? (docSnap.data() as TikTokSettings) : null;
}

export async function saveTikTokCredentials(
  companyId: string,
  settings: Partial<TikTokSettings>
): Promise<void> {
  const db = getDb();
  await db
    .collection("companies")
    .doc(companyId)
    .collection("credentials")
    .doc("tiktok")
    .set(settings, { merge: true });
}

export function buildTikTokClientForCompany(
  companyId: string,
  settings: TikTokSettings
): TikTokShopClient {
  return new TikTokShopClient({
    appKey: settings.appKey,
    appSecret: settings.appSecret,
    accessToken: settings.accessToken,
    refreshToken: settings.refreshToken,
    accessTokenExpiresAt: settings.accessTokenExpiresAt,
    shopCipher: settings.shopCipher,
    onTokenRefreshed: async (bundle: TikTokTokenBundle) => {
      await saveTikTokCredentials(companyId, {
        accessToken: bundle.accessToken,
        refreshToken: bundle.refreshToken,
        accessTokenExpiresAt: bundle.accessTokenExpiresAt,
        ...(bundle.refreshTokenExpiresAt ? { refreshTokenExpiresAt: bundle.refreshTokenExpiresAt } : {}),
      });
    },
  });
}

/**
 * Ensures the `"TikTok"` digital sales location exists in `companies/{companyId}/locations`.
 */
export async function ensureTikTokLocation(companyId: string): Promise<TikTokLocationResult> {
  const db = getDb();
  const companyRef = db.collection("companies").doc(companyId);
  const locationsCol = companyRef.collection("locations");
  const locSnap = await locationsCol.get();

  const existing = locSnap.docs.find((d) => {
    const rawName = String(d.data().name || d.data().Name || "")
      .toLowerCase()
      .trim();
    return rawName === "tiktok" || rawName === "tiktok shop";
  });

  if (existing) {
    return {
      locationId: existing.id,
      locationName: String(existing.data().name || existing.data().Name || "TikTok"),
      created: false,
    };
  }

  // Inherit Digital/eCommerce business line if present in the ERP
  let digitalBusinessLineId = "";
  try {
    const blSnap = await companyRef.collection("business_lines").get();
    const digitalBl = blSnap.docs.find((d) => {
      const name = String(d.data().name || d.data().Name || "").toLowerCase();
      return name.includes("digital") || name.includes("ecommerce") || name.includes("e-commerce");
    });
    if (digitalBl) {
      digitalBusinessLineId = digitalBl.id;
    }
  } catch {
    // Non-blocking
  }

  const tiktokLocationId = "tiktok-location";
  await locationsCol.doc(tiktokLocationId).set({
    name: "TikTok",
    address: "TikTok Shop Seller Center (MX)",
    warehouses: [
      { id: "tiktok-default-warehouse", name: "Almacén Principal TikTok" },
    ],
    businessLineId: digitalBusinessLineId,
    channelType: "digital",
  });

  return {
    locationId: tiktokLocationId,
    locationName: "TikTok",
    created: true,
  };
}

async function findExistingProductBySkus(
  productsCol: FirebaseFirestore.CollectionReference,
  skus: string[]
): Promise<FirebaseFirestore.DocumentSnapshot | null> {
  const cleanSkus = Array.from(new Set(skus.map((s) => s.trim()).filter(Boolean))).slice(0, 30);
  if (cleanSkus.length === 0) return null;

  for (const sku of cleanSkus) {
    const direct = await productsCol.doc(sku).get();
    if (direct.exists) return direct;
  }

  const [qSku, qCode, qVar] = await Promise.all([
    productsCol.where("SKU", "in", cleanSkus).limit(1).get(),
    productsCol.where("Code", "in", cleanSkus).limit(1).get(),
    productsCol.where("variantSkus", "array-contains-any", cleanSkus).limit(1).get(),
  ]);

  if (!qSku.empty) return qSku.docs[0];
  if (!qCode.empty) return qCode.docs[0];
  if (!qVar.empty) return qVar.docs[0];
  return null;
}

/**
 * Upserts a single TikTok order into `remisiones` and deducts inventory once if enabled.
 */
export async function upsertTikTokOrder(params: {
  companyId: string;
  order: Record<string, any>;
  location: TikTokLocationResult;
  syncInventory: boolean;
}): Promise<"imported" | "updated_status" | "skipped"> {
  const { companyId, order, location, syncInventory } = params;
  const db = getDb();
  const companyRef = db.collection("companies").doc(companyId);
  const remisionesCol = companyRef.collection("remisiones");
  const paymentsCol = companyRef.collection("payments");
  const productsCol = companyRef.collection("products");

  const ensureTikTokPaymentDoc = async (remData: Record<string, any>) => {
    const pay = buildMarketplacePaymentPayload({
      channel: "tiktok",
      orderId: String(remData.id),
      remissionData: remData,
    });
    if (!pay) return;
    const payRef = paymentsCol.doc(pay.paymentId);
    const paySnap = await payRef.get();
    if (!paySnap.exists) {
      await payRef.set(pay.data);
    }
  };

  const orderId = String(order.id || order.order_id || "").trim();
  if (!orderId) return "skipped";

  const rawItems = Array.isArray(order.line_items)
    ? (order.line_items as Array<Record<string, any>>)
    : [];

  // Resolve product IDs by SKU first
  const skuToProductDoc = new Map<string, FirebaseFirestore.DocumentSnapshot>();
  const resolvedProductsBySku: Record<string, string> = {};
  for (const li of rawItems) {
    const sku = String(li.seller_sku || li.sku_id || "").trim();
    if (!sku || skuToProductDoc.has(sku)) continue;
    const found = await findExistingProductBySkus(productsCol, [sku]);
    if (found) {
      skuToProductDoc.set(sku, found);
      resolvedProductsBySku[sku] = found.id;
    }
  }

  const mapped = mapTikTokOrderToRemision({
    companyId,
    order,
    locationId: location.locationId,
    locationName: location.locationName,
    resolvedProductsBySku,
  });

  if (mapped.shouldSkip) return "skipped";

  const existingSnap = await remisionesCol.doc(mapped.orderId).get();
  if (existingSnap.exists) {
    const existingData = existingSnap.data() || {};
    const statusChanged =
      existingData.status !== mapped.remissionData.status ||
      existingData.tiktokOrderStatus !== mapped.remissionData.tiktokOrderStatus;

    if (statusChanged) {
      const nowIso = new Date().toISOString();
      await existingSnap.ref.update({
        status: mapped.remissionData.status,
        paidAmount: mapped.remissionData.paidAmount,
        paymentStatus: mapped.remissionData.paymentStatus,
        tiktokOrderStatus: mapped.remissionData.tiktokOrderStatus,
        updatedAt: nowIso,
      });
      if (mapped.isCancelled) {
        const relPays = await paymentsCol.where("documentId", "==", mapped.orderId).get();
        for (const pDoc of relPays.docs) {
          if (String(pDoc.data()?.status || "").toLowerCase() !== "cancelado") {
            await pDoc.ref.update({
              status: "cancelado",
              canceledAt: nowIso,
              cancelReason: "Cancelado en TikTok Shop",
              updatedAt: nowIso,
            });
          }
        }
      } else {
        await ensureTikTokPaymentDoc({ ...existingData, ...mapped.remissionData });
      }
      return "updated_status";
    }
    return "skipped";
  }

  await remisionesCol.doc(mapped.orderId).set(mapped.remissionData);
  await ensureTikTokPaymentDoc(mapped.remissionData);

  // Deduct stock once on initial import for non-cancelled orders
  if (syncInventory && !mapped.isCancelled && mapped.remissionData.items.length > 0) {
    for (const item of mapped.remissionData.items) {
      if (!item.sku) continue;
      const prodSnap = skuToProductDoc.get(item.sku);
      if (!prodSnap) continue;

      const productData = prodSnap.data() || {};
      const variants = Array.isArray(productData.variants) ? productData.variants : [];
      if (variants.length > 0) {
        let matched = false;
        const updatedVariants = variants.map((v: any) => {
          if (v.sku === item.sku) {
            matched = true;
            return { ...v, stock: Math.max(0, (Number(v.stock) || 0) - item.quantity) };
          }
          return v;
        });
        if (matched) {
          await prodSnap.ref.update({
            variants: updatedVariants,
            salesCount: admin.firestore.FieldValue.increment(item.quantity),
          });
        }
      } else {
        const currentStock = Number(productData.stock) || 0;
        await prodSnap.ref.update({
          stock: Math.max(0, currentStock - item.quantity),
          salesCount: admin.firestore.FieldValue.increment(item.quantity),
        });
      }

      const movId = crypto.randomUUID();
      await companyRef
        .collection("inventory_movements")
        .doc(movId)
        .set({
          id: movId,
          productId: prodSnap.id,
          variantId: item.variantId || "",
          sku: item.sku,
          type: "OUT",
          quantity: item.quantity,
          reason: `Venta TikTok Shop #${mapped.remissionData.orderNumber}`,
          referenceId: mapped.orderId,
          createdAt: new Date().toISOString(),
        });
    }
  }

  return "imported";
}

/**
 * Syncs recent TikTok Shop orders (and optional finance settlements) into BusinessFlow.
 */
export async function syncTikTokOrdersCore(
  companyId: string,
  daysBack = 7
): Promise<{ imported: number; updated: number; settlementsSynced: number }> {
  const settings = await getTikTokCredentials(companyId);
  if (!settings || !settings.isActive || !settings.appKey || !settings.appSecret || (!settings.accessToken && !settings.refreshToken)) {
    throw new Error("La integración con TikTok Shop no está activa o faltan credenciales OAuth.");
  }

  const client = buildTikTokClientForCompany(companyId, settings);

  // Auto-resolve shopCipher if not yet cached
  if (!settings.shopCipher) {
    const shops = await client.getAuthorizedShops();
    if (shops.length === 0) {
      throw new Error("No se encontraron tiendas autorizadas en TikTok Shop para este token.");
    }
    const chosen = shops.find((s) => String(s.region || "").toUpperCase() === "MX") || shops[0];
    client.setShopCipher(chosen.cipher);
    await saveTikTokCredentials(companyId, {
      shopCipher: chosen.cipher,
      shopId: chosen.id,
      shopName: chosen.name,
    });
  }

  const location = await ensureTikTokLocation(companyId);

  const nowSec = Math.floor(Date.now() / 1000);
  const safeDays = Math.min(Math.max(Number(daysBack) || 7, 1), 90);
  const fromSec = nowSec - safeDays * 86400;

  let pageToken: string | undefined;
  let imported = 0;
  let updated = 0;
  const collectedOrderIdsForDetail: string[] = [];
  const fullOrders: Array<Record<string, any>> = [];

  do {
    const searchRes = await client.searchOrders({
      createTimeGe: fromSec,
      createTimeLt: nowSec,
      pageSize: 50,
      pageToken,
    });
    const batch = Array.isArray(searchRes.orders) ? searchRes.orders : [];
    for (const ord of batch) {
      if (Array.isArray(ord.line_items) && ord.line_items.length > 0) {
        fullOrders.push(ord);
      } else if (ord.id || ord.order_id) {
        collectedOrderIdsForDetail.push(String(ord.id || ord.order_id));
      }
    }
    pageToken = searchRes.next_page_token || undefined;
  } while (pageToken);

  if (collectedOrderIdsForDetail.length > 0) {
    const detailed = await client.getOrderDetails(collectedOrderIdsForDetail);
    fullOrders.push(...detailed);
  }

  for (const order of fullOrders) {
    const outcome = await upsertTikTokOrder({
      companyId,
      order,
      location,
      syncInventory: Boolean(settings.syncInventory),
    });
    if (outcome === "imported") imported++;
    else if (outcome === "updated_status") updated++;
  }

  let settlementsSynced = 0;
  if (settings.syncSettlements) {
    try {
      const db = getDb();
      const settlementsCol = db.collection("companies").doc(companyId).collection("tiktok_settlements");
      let stPageToken: string | undefined;
      do {
        const stRes = await client.getStatements({
          statementTimeGe: fromSec,
          statementTimeLt: nowSec,
          pageSize: 50,
          pageToken: stPageToken,
        });
        const statements = Array.isArray(stRes.statements) ? stRes.statements : [];
        for (const st of statements) {
          const stId = String(st.id || st.statement_id || "").trim();
          if (!stId) continue;
          await settlementsCol.doc(stId).set(
            {
              ...st,
              id: stId,
              syncedAt: new Date().toISOString(),
            },
            { merge: true }
          );
          settlementsSynced++;
        }
        stPageToken = stRes.next_page_token || undefined;
      } while (stPageToken);
    } catch (finErr) {
      console.warn("TikTok finance statements sync skipped/failed (scope seller.finance.info optional):", finErr);
    }
  }

  await saveTikTokCredentials(companyId, {
    lastSyncAt: new Date().toISOString(),
  });

  return { imported, updated, settlementsSynced };
}

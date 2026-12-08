import crypto from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { formatClientNumber } from "../utils/clientNumber";
import {
  calculateOrderTotals,
  type EngineDiscount,
  type EngineItem,
} from "../utils/discountEngine";
import { getMexicoTodayISO } from "./dateUtils";
import {
  clearIntelligenceCache,
  fetchCompanyCollection,
  type RawRecord,
} from "./firestoreLoader";
import { normalizeText, roundMoney, toNumber } from "./normalize";
import type { IntelligenceResult } from "./types";

export const EDITABLE_ORDER_STATUSES = ["por_surtir", "pagado"] as const;

export type OrderCatalogScope =
  | "all"
  | "clients"
  | "products"
  | "locations"
  | "warehouses"
  | "projects";

export interface SearchOrderCatalogOptions {
  entityType?: OrderCatalogScope;
  query?: string;
  clientId?: string;
  limit?: number;
}

export interface OrderCatalogClientRow {
  id: string;
  name: string;
  clientNumber: string | null;
  rfc: string | null;
  email: string | null;
  phone: string | null;
}

export interface OrderCatalogProductRow {
  productId: string;
  variantId: string;
  productName: string;
  variantTitle: string;
  sku: string;
  price: number;
  isService: boolean;
  categoryIds: string[];
}

export interface OrderCatalogLocationRow {
  id: string;
  name: string;
  address: string | null;
  channelType: string | null;
}

export interface OrderCatalogWarehouseRow {
  id: string;
  name: string;
  locationId: string | null;
  isDefault: boolean;
}

export interface OrderCatalogProjectRow {
  id: string;
  name: string;
  clientId: string | null;
}

export interface SearchOrderCatalogData {
  clients: OrderCatalogClientRow[];
  products: OrderCatalogProductRow[];
  locations: OrderCatalogLocationRow[];
  warehouses: OrderCatalogWarehouseRow[];
  projects: OrderCatalogProjectRow[];
}

export interface OrderLineInput {
  productId?: string;
  variantId?: string;
  sku?: string;
  quantity: number;
  unitPrice?: number;
  discountPercentage?: number;
  comment?: string;
  description?: string;
}

export interface SerializedOrderItem {
  lineKey: string;
  productId: string;
  variantId: string;
  productName: string;
  variantTitle: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  discountPercentage: number;
  imageUrl: string;
  categoryIds: string[];
  isService: boolean;
  description: string;
  comment: string;
  showComment: boolean;
}

export interface SalesOrderDetailData {
  id: string;
  orderNumber: string;
  status: string;
  canEdit: boolean;
  editBlockedReason: string | null;
  relatedDocuments: Array<{ id: string; docType: "remision" | "factura"; number: string; status: string }>;
  clientId: string;
  clientName: string;
  clientNumber: string | null;
  locationId: string;
  locationName: string;
  warehouseId: string;
  warehouseName: string;
  projectId: string | null;
  projectName: string | null;
  items: SerializedOrderItem[];
  subtotal: number;
  totalDiscount: number;
  promoCode: string | null;
  globalDiscountType: "none" | "percentage" | "fixed_amount";
  globalDiscountValue: number;
  globalDiscountAmount: number;
  tax: number;
  totalAmount: number;
  paidAmount: number;
  notes: string | null;
  createdAt: string;
  createdBy: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface CreateSalesOrderInput {
  clientId: string;
  locationId?: string;
  locationName?: string;
  warehouseId?: string;
  warehouseName?: string;
  projectId?: string | null;
  orderDate?: string;
  items: OrderLineInput[];
  promoCode?: string | null;
  globalDiscountType?: "none" | "percentage" | "fixed_amount";
  globalDiscountValue?: number;
  notes?: string;
  idempotencyKey?: string;
}

export interface UpdateSalesOrderInput {
  orderId?: string;
  orderNumber?: string;
  clientId?: string;
  locationId?: string;
  warehouseId?: string;
  projectId?: string | null;
  orderDate?: string;
  items?: OrderLineInput[];
  promoCode?: string | null;
  globalDiscountType?: "none" | "percentage" | "fixed_amount";
  globalDiscountValue?: number;
  notes?: string | null;
}

export interface SalesOrderMutationData {
  order: SalesOrderDetailData;
  deduplicated?: boolean;
}

export interface OrderActor {
  uid: string;
  email: string;
}

function buildResult<T>(
  companyId: string,
  data: T,
  scannedDocsCount: number,
  warnings: string[] = []
): IntelligenceResult<T> {
  const today = getMexicoTodayISO();
  return {
    data,
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: {
        startDate: today,
        endDate: today,
        label: "Operación Pedidos",
        timezone: "America/Mexico_City",
      },
      taxCriteria: "Subtotal sin IVA + descuentos en cascada + IVA 16%",
      warnings,
      scannedDocsCount,
      generatedAt: new Date().toISOString(),
    },
  };
}

function extractClientName(c: RawRecord): string {
  const raw =
    c.LegalName ||
    c.CommercialName ||
    c.ClientName ||
    c.legalName ||
    c.name ||
    c.razonSocial ||
    c.businessName ||
    "Cliente sin nombre";
  return String(raw).trim() || "Cliente sin nombre";
}

function normalizeOrderNumberInput(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (/^\d+$/.test(trimmed)) {
    return `PED-${trimmed.padStart(5, "0")}`;
  }
  return trimmed;
}

interface CatalogVariantMatch {
  productId: string;
  variantId: string;
  productName: string;
  variantTitle: string;
  sku: string;
  defaultPrice: number;
  imageUrl: string;
  categoryIds: string[];
  isService: boolean;
  description: string;
}

function flattenProductVariants(products: RawRecord[]): CatalogVariantMatch[] {
  const result: CatalogVariantMatch[] = [];
  for (const product of products) {
    const productName = String(product.title || product.name || "Producto").trim();
    const productType = typeof product.productType === "string" ? product.productType.trim() : "";
    const tags = Array.isArray(product.tags)
      ? product.tags.filter((t): t is string => typeof t === "string" && Boolean(t.trim()))
      : [];
    const categoryIds = Array.from(new Set([...(productType ? [productType] : []), ...tags]));
    const images = Array.isArray(product.images) ? product.images : [];
    const firstImage =
      images[0] && typeof images[0] === "object" && images[0] !== null
        ? String((images[0] as Record<string, unknown>).src || "")
        : "";
    const bodyHtml = typeof product.bodyHtml === "string" ? product.bodyHtml : "";
    const variants = Array.isArray(product.variants) ? product.variants : [];

    if (variants.length === 0) {
      const sku = String(product.sku || "");
      const isService =
        Boolean(product.isService) ||
        sku.toUpperCase().startsWith("SER-") ||
        productType.toLowerCase().includes("servicio") ||
        tags.some((t) => t.toLowerCase().includes("servicio"));
      result.push({
        productId: product.id,
        variantId: product.id,
        productName,
        variantTitle: "",
        sku,
        defaultPrice: roundMoney(toNumber(product.price)),
        imageUrl: firstImage,
        categoryIds,
        isService,
        description: isService ? bodyHtml || productName : "",
      });
      continue;
    }

    for (const rawVariant of variants) {
      if (!rawVariant || typeof rawVariant !== "object") continue;
      const variant = rawVariant as Record<string, unknown>;
      const variantId = String(variant.id || product.id);
      const rawTitle = String(variant.title || "");
      const variantTitle = rawTitle && rawTitle !== "Default Title" ? rawTitle : "";
      const sku = String(variant.sku || product.sku || "");
      const isService =
        Boolean(product.isService) ||
        sku.toUpperCase().startsWith("SER-") ||
        productType.toLowerCase().includes("servicio") ||
        tags.some((t) => t.toLowerCase().includes("servicio"));
      result.push({
        productId: product.id,
        variantId,
        productName,
        variantTitle,
        sku,
        defaultPrice: roundMoney(toNumber(variant.price ?? product.price)),
        imageUrl: firstImage,
        categoryIds,
        isService,
        description: isService ? bodyHtml || productName : "",
      });
    }
  }
  return result;
}

async function fetchActiveDiscounts(db: Firestore, companyId: string): Promise<EngineDiscount[]> {
  const snap = await db
    .collection("companies")
    .doc(companyId)
    .collection("discounts")
    .where("status", "==", "active")
    .get();
  return snap.docs.map((doc) => ({
    id: doc.id,
    ...(doc.data() as Omit<EngineDiscount, "id">),
  }));
}

function resolveCatalogItems(
  inputItems: OrderLineInput[],
  catalogVariants: CatalogVariantMatch[]
): SerializedOrderItem[] {
  if (!Array.isArray(inputItems) || inputItems.length === 0) {
    throw new Error("El pedido debe incluir al menos una partida.");
  }

  return inputItems.map((line, index) => {
    const qty = Number(line.quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error(`La partida #${index + 1} debe tener una cantidad mayor a 0.`);
    }

    const discountPct = line.discountPercentage ?? 0;
    if (!Number.isFinite(discountPct) || discountPct < 0 || discountPct > 100) {
      throw new Error(`La partida #${index + 1} tiene un descuento inválido (debe ser 0 a 100).`);
    }

    let match: CatalogVariantMatch | undefined;
    if (line.variantId) {
      match = catalogVariants.find(
        (v) =>
          v.variantId === line.variantId &&
          (!line.productId || v.productId === line.productId)
      );
    }
    if (!match && line.sku) {
      const targetSku = line.sku.trim().toLowerCase();
      match = catalogVariants.find((v) => v.sku.trim().toLowerCase() === targetSku);
    }
    if (!match && line.productId && !line.variantId) {
      const productMatches = catalogVariants.filter((v) => v.productId === line.productId);
      if (productMatches.length === 1) {
        match = productMatches[0];
      } else if (productMatches.length > 1) {
        throw new Error(
          `El producto ${line.productId} tiene ${productMatches.length} variantes; especifica variantId o sku.`
        );
      }
    }

    if (!match) {
      throw new Error(
        `No se encontró el producto/variante para la partida #${index + 1}. Usa search_order_catalog para obtener productId, variantId y sku válidos.`
      );
    }

    const unitPrice =
      line.unitPrice !== undefined ? roundMoney(Number(line.unitPrice)) : match.defaultPrice;
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new Error(`La partida #${index + 1} tiene un precio unitario inválido.`);
    }

    const comment = typeof line.comment === "string" ? line.comment.trim() : "";
    const description =
      typeof line.description === "string" && line.description.trim()
        ? line.description.trim()
        : match.description;

    return {
      lineKey: match.isService ? crypto.randomUUID() : match.variantId,
      productId: match.productId,
      variantId: match.variantId,
      productName: match.productName,
      variantTitle: match.variantTitle,
      sku: match.sku,
      quantity: qty,
      unitPrice,
      discountPercentage: roundMoney(discountPct),
      imageUrl: match.imageUrl,
      categoryIds: match.categoryIds,
      isService: match.isService,
      description,
      comment,
      showComment: Boolean(comment),
    };
  });
}

function serializeOrderDoc(
  docId: string,
  data: Record<string, unknown>,
  relatedDocuments: Array<{ id: string; docType: "remision" | "factura"; number: string; status: string }>
): SalesOrderDetailData {
  const status = String(data.status || "por_surtir");
  const isEditableStatus = (EDITABLE_ORDER_STATUSES as readonly string[]).includes(status);
  let editBlockedReason: string | null = null;
  if (!isEditableStatus) {
    editBlockedReason = `El pedido está en estatus '${status}' y solo pueden editarse pedidos en estatus 'por_surtir' o 'pagado'.`;
  } else if (relatedDocuments.length > 0) {
    editBlockedReason = `El pedido ya tiene ${relatedDocuments.length} documento(s) relacionado(s) (${relatedDocuments.map((d) => d.number).join(", ")}).`;
  }

  const rawItems = Array.isArray(data.items) ? data.items : [];
  const items: SerializedOrderItem[] = rawItems.map((raw) => {
    const it = (raw || {}) as Record<string, unknown>;
    return {
      lineKey: String(it.lineKey || it.variantId || it.productId || ""),
      productId: String(it.productId || ""),
      variantId: String(it.variantId || ""),
      productName: String(it.productName || ""),
      variantTitle: String(it.variantTitle || ""),
      sku: String(it.sku || ""),
      quantity: toNumber(it.quantity),
      unitPrice: roundMoney(toNumber(it.unitPrice)),
      discountPercentage: roundMoney(toNumber(it.discountPercentage)),
      imageUrl: String(it.imageUrl || ""),
      categoryIds: Array.isArray(it.categoryIds)
        ? it.categoryIds.filter((c): c is string => typeof c === "string")
        : [],
      isService: Boolean(it.isService),
      description: String(it.description || ""),
      comment: String(it.comment || ""),
      showComment: Boolean(it.showComment),
    };
  });

  const globalType =
    data.globalDiscountType === "percentage" || data.globalDiscountType === "fixed_amount"
      ? data.globalDiscountType
      : "none";

  return {
    id: docId,
    orderNumber: String(data.orderNumber || docId),
    status,
    canEdit: editBlockedReason === null,
    editBlockedReason,
    relatedDocuments,
    clientId: String(data.clientId || ""),
    clientName: String(data.clientName || ""),
    clientNumber: typeof data.clientNumber === "string" ? data.clientNumber : null,
    locationId: String(data.locationId || ""),
    locationName: String(data.locationName || ""),
    warehouseId: String(data.warehouseId || ""),
    warehouseName: String(data.warehouseName || ""),
    projectId: typeof data.projectId === "string" && data.projectId ? data.projectId : null,
    projectName: typeof data.projectName === "string" && data.projectName ? data.projectName : null,
    items,
    subtotal: roundMoney(toNumber(data.subtotal)),
    totalDiscount: roundMoney(toNumber(data.totalDiscount)),
    promoCode: typeof data.promoCode === "string" && data.promoCode ? data.promoCode : null,
    globalDiscountType: globalType,
    globalDiscountValue: roundMoney(toNumber(data.globalDiscountValue)),
    globalDiscountAmount: roundMoney(toNumber(data.globalDiscountAmount)),
    tax: roundMoney(toNumber(data.tax)),
    totalAmount: roundMoney(toNumber(data.totalAmount)),
    paidAmount: roundMoney(toNumber(data.paidAmount)),
    notes: typeof data.notes === "string" && data.notes ? data.notes : null,
    createdAt: String(data.createdAt || ""),
    createdBy: typeof data.createdBy === "string" ? data.createdBy : null,
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
    updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null,
  };
}

async function fetchRelatedOrderDocuments(
  db: Firestore,
  companyId: string,
  orderId: string
): Promise<Array<{ id: string; docType: "remision" | "factura"; number: string; status: string }>> {
  const companyRef = db.collection("companies").doc(companyId);
  const [remSnap, facSnap] = await Promise.all([
    companyRef.collection("remisiones").where("orderId", "==", orderId).get(),
    companyRef.collection("facturas").where("orderId", "==", orderId).get(),
  ]);

  const docs: Array<{ id: string; docType: "remision" | "factura"; number: string; status: string }> = [];
  for (const d of remSnap.docs) {
    const data = d.data();
    docs.push({
      id: d.id,
      docType: "remision",
      number: String(data.remissionNumber || data.folio || d.id),
      status: String(data.status || "activo"),
    });
  }
  for (const d of facSnap.docs) {
    const data = d.data();
    docs.push({
      id: d.id,
      docType: "factura",
      number: String(data.invoiceNumber || data.folio || d.id),
      status: String(data.status || "activo"),
    });
  }
  return docs;
}

async function resolveLocationAndWarehouse(
  locations: RawRecord[],
  warehouses: RawRecord[],
  opts: {
    locationId?: string;
    locationName?: string;
    warehouseId?: string;
    warehouseName?: string;
  }
): Promise<{
  locationId: string;
  locationName: string;
  warehouseId: string;
  warehouseName: string;
}> {
  let loc: RawRecord | undefined;
  if (opts.locationId) {
    loc = locations.find((l) => l.id === opts.locationId);
    if (!loc) {
      throw new Error(`No se encontró la sucursal '${opts.locationId}'.`);
    }
  } else if (opts.locationName) {
    const target = normalizeText(opts.locationName);
    const matches = locations.filter((l) =>
      normalizeText(String(l.name || l.Name || "")).includes(target)
    );
    if (matches.length === 1) {
      loc = matches[0];
    } else if (matches.length > 1) {
      loc = matches.find((l) => normalizeText(String(l.name || l.Name || "")) === target);
      if (!loc) {
        throw new Error(
          `Múltiples sucursales coinciden con '${opts.locationName}': ${matches.map((m) => String(m.name || m.Name || m.id)).join(", ")}. Especifica locationId.`
        );
      }
    } else {
      throw new Error(`No se encontró ninguna sucursal coincidente con '${opts.locationName}'.`);
    }
  } else if (locations.length === 1) {
    loc = locations[0];
  } else {
    throw new Error(
      `Debes especificar locationId o locationName. Sucursales disponibles: ${locations
        .map((l) => `${l.id} (${String(l.name || l.Name || "")})`)
        .join(", ")}.`
    );
  }

  let wh: RawRecord | undefined;
  if (opts.warehouseId) {
    wh = warehouses.find((w) => w.id === opts.warehouseId);
    if (!wh) {
      throw new Error(`No se encontró el almacén '${opts.warehouseId}'.`);
    }
  } else if (opts.warehouseName) {
    const targetWh = normalizeText(opts.warehouseName);
    wh = warehouses.find((w) => normalizeText(String(w.name || "")).includes(targetWh));
    if (!wh) {
      throw new Error(`No se encontró ningún almacén coincidente con '${opts.warehouseName}'.`);
    }
  } else {
    const byLocation = warehouses.filter((w) => w.locationId === loc.id);
    wh =
      byLocation.find((w) => Boolean(w.isDefault)) ||
      byLocation[0] ||
      warehouses.find((w) => Boolean(w.isDefault)) ||
      (warehouses.length === 1 ? warehouses[0] : undefined);

    if (!wh) {
      throw new Error(
        `No se pudo determinar automáticamente el almacén para la sucursal '${String(loc.name || loc.Name || loc.id)}'. Especifica warehouseId.`
      );
    }
  }

  return {
    locationId: loc.id,
    locationName: String(loc.name || loc.Name || "Sucursal"),
    warehouseId: wh.id,
    warehouseName: String(wh.name || "Almacén"),
  };
}

export async function searchOrderCatalog(
  db: Firestore,
  companyId: string,
  options: SearchOrderCatalogOptions = {}
): Promise<IntelligenceResult<SearchOrderCatalogData>> {
  const scope: OrderCatalogScope = options.entityType || "all";
  const q = normalizeText(options.query || "");
  const limit = Math.min(Math.max(options.limit ?? 15, 1), 50);

  const needClients = scope === "all" || scope === "clients";
  const needProducts = scope === "all" || scope === "products";
  const needLocations = scope === "all" || scope === "locations";
  const needWarehouses = scope === "all" || scope === "warehouses";
  const needProjects = scope === "all" || scope === "projects";

  const [rawClients, rawProducts, rawLocations, rawWarehouses, rawProjects] = await Promise.all([
    needClients ? fetchCompanyCollection(db, companyId, "clients") : Promise.resolve([]),
    needProducts ? fetchCompanyCollection(db, companyId, "products") : Promise.resolve([]),
    needLocations ? fetchCompanyCollection(db, companyId, "locations") : Promise.resolve([]),
    needWarehouses ? fetchCompanyCollection(db, companyId, "warehouses") : Promise.resolve([]),
    needProjects ? fetchCompanyCollection(db, companyId, "projects") : Promise.resolve([]),
  ]);

  const clients: OrderCatalogClientRow[] = rawClients
    .map((c) => ({
      id: c.id,
      name: extractClientName(c),
      clientNumber: formatClientNumber(c),
      rfc: typeof (c.rfc || c.RFC || c.Rfc) === "string" ? String(c.rfc || c.RFC || c.Rfc) : null,
      email: typeof (c.email || c.Email) === "string" ? String(c.email || c.Email) : null,
      phone: typeof (c.phone || c.Phone) === "string" ? String(c.phone || c.Phone) : null,
    }))
    .filter((c) => {
      if (!q) return true;
      return (
        normalizeText(c.name).includes(q) ||
        normalizeText(c.clientNumber || "").includes(q) ||
        normalizeText(c.rfc || "").includes(q) ||
        normalizeText(c.email || "").includes(q) ||
        normalizeText(c.id).includes(q)
      );
    })
    .slice(0, limit);

  const products: OrderCatalogProductRow[] = flattenProductVariants(rawProducts)
    .filter((p) => {
      if (!q) return true;
      return (
        normalizeText(p.productName).includes(q) ||
        normalizeText(p.variantTitle).includes(q) ||
        normalizeText(p.sku).includes(q) ||
        normalizeText(p.productId).includes(q) ||
        normalizeText(p.variantId).includes(q)
      );
    })
    .map((p) => ({
      productId: p.productId,
      variantId: p.variantId,
      productName: p.productName,
      variantTitle: p.variantTitle,
      sku: p.sku,
      price: p.defaultPrice,
      isService: p.isService,
      categoryIds: p.categoryIds,
    }))
    .slice(0, limit);

  const locations: OrderCatalogLocationRow[] = rawLocations
    .map((l) => ({
      id: l.id,
      name: String(l.name || l.Name || "Sucursal"),
      address: typeof l.address === "string" ? l.address : null,
      channelType: typeof l.channelType === "string" ? l.channelType : null,
    }))
    .filter((l) => !q || normalizeText(l.name).includes(q) || normalizeText(l.id).includes(q))
    .slice(0, limit);

  const warehouses: OrderCatalogWarehouseRow[] = rawWarehouses
    .map((w) => ({
      id: w.id,
      name: String(w.name || "Almacén"),
      locationId: typeof w.locationId === "string" ? w.locationId : null,
      isDefault: Boolean(w.isDefault),
    }))
    .filter((w) => !q || normalizeText(w.name).includes(q) || normalizeText(w.id).includes(q))
    .slice(0, limit);

  const projects: OrderCatalogProjectRow[] = rawProjects
    .filter((p) => !options.clientId || p.clientId === options.clientId)
    .map((p) => ({
      id: p.id,
      name: String(p.name || "Proyecto"),
      clientId: typeof p.clientId === "string" ? p.clientId : null,
    }))
    .filter((p) => !q || normalizeText(p.name).includes(q) || normalizeText(p.id).includes(q))
    .slice(0, limit);

  const scannedDocsCount =
    rawClients.length +
    rawProducts.length +
    rawLocations.length +
    rawWarehouses.length +
    rawProjects.length;

  return buildResult(
    companyId,
    { clients, products, locations, warehouses, projects },
    scannedDocsCount
  );
}

async function loadOrderDocumentByRef(
  db: Firestore,
  companyId: string,
  refInput: { orderId?: string; orderNumber?: string }
): Promise<{ id: string; data: Record<string, unknown> }> {
  const pedidosCol = db.collection("companies").doc(companyId).collection("pedidos");
  if (refInput.orderId) {
    const snap = await pedidosCol.doc(refInput.orderId.trim()).get();
    if (!snap.exists) {
      throw new Error(`No se encontró el pedido con ID '${refInput.orderId}'.`);
    }
    return { id: snap.id, data: (snap.data() || {}) as Record<string, unknown> };
  }

  if (refInput.orderNumber) {
    const normalized = normalizeOrderNumberInput(refInput.orderNumber);
    const snap = await pedidosCol.where("orderNumber", "==", normalized).limit(1).get();
    if (snap.empty) {
      throw new Error(`No se encontró ningún pedido con folio '${normalized}'.`);
    }
    const docSnap = snap.docs[0];
    return { id: docSnap.id, data: (docSnap.data() || {}) as Record<string, unknown> };
  }

  throw new Error("Debes especificar orderId u orderNumber.");
}

export async function getSalesOrder(
  db: Firestore,
  companyId: string,
  refInput: { orderId?: string; orderNumber?: string }
): Promise<IntelligenceResult<SalesOrderDetailData>> {
  const { id, data } = await loadOrderDocumentByRef(db, companyId, refInput);
  const related = await fetchRelatedOrderDocuments(db, companyId, id);
  return buildResult(companyId, serializeOrderDoc(id, data, related), 1 + related.length);
}

export async function createSalesOrder(
  db: Firestore,
  companyId: string,
  input: CreateSalesOrderInput,
  actor: OrderActor
): Promise<IntelligenceResult<SalesOrderMutationData>> {
  if (!input.clientId?.trim()) {
    throw new Error("clientId es obligatorio para crear un pedido.");
  }

  const companyRef = db.collection("companies").doc(companyId);

  if (input.idempotencyKey?.trim()) {
    const existingSnap = await companyRef
      .collection("pedidos")
      .where("mcpIdempotencyKey", "==", input.idempotencyKey.trim())
      .limit(1)
      .get();
    if (!existingSnap.empty) {
      const existing = existingSnap.docs[0];
      const related = await fetchRelatedOrderDocuments(db, companyId, existing.id);
      return buildResult(
        companyId,
        {
          order: serializeOrderDoc(existing.id, existing.data() as Record<string, unknown>, related),
          deduplicated: true,
        },
        1,
        ["Pedido retornado por idempotencyKey existente (sin duplicar)."]
      );
    }
  }

  const [clientSnap, rawProducts, rawLocations, rawWarehouses, rawProjects, activeDiscounts, rawAccounts] =
    await Promise.all([
      companyRef.collection("clients").doc(input.clientId.trim()).get(),
      fetchCompanyCollection(db, companyId, "products"),
      fetchCompanyCollection(db, companyId, "locations"),
      fetchCompanyCollection(db, companyId, "warehouses"),
      input.projectId ? fetchCompanyCollection(db, companyId, "projects") : Promise.resolve([]),
      fetchActiveDiscounts(db, companyId),
      fetchCompanyCollection(db, companyId, "accounts"),
    ]);

  if (!clientSnap.exists) {
    throw new Error(
      `El cliente '${input.clientId}' no existe en la empresa. Usa search_order_catalog primero.`
    );
  }
  const clientData = { id: clientSnap.id, ...(clientSnap.data() || {}) } as RawRecord;
  const clientName = extractClientName(clientData);
  const clientNumber = formatClientNumber(clientData);

  const catalogVariants = flattenProductVariants(rawProducts);
  const resolvedItems = resolveCatalogItems(input.items, catalogVariants);

  const globalDiscountType = input.globalDiscountType || "none";
  const globalDiscountValue = roundMoney(Number(input.globalDiscountValue || 0));
  if (globalDiscountValue < 0) {
    throw new Error("El descuento global no puede ser negativo.");
  }
  if (globalDiscountType === "percentage" && globalDiscountValue > 100) {
    throw new Error("El porcentaje de descuento global no puede ser mayor a 100.");
  }

  const promoCode = input.promoCode?.trim() ? input.promoCode.trim().toUpperCase() : null;
  const engineItems: EngineItem[] = resolvedItems.map((i) => ({
    id: i.lineKey || i.variantId,
    quantity: i.quantity,
    unitPrice: i.unitPrice,
    manualDiscountPercentage: i.discountPercentage,
    categoryIds: i.categoryIds,
  }));

  const totals = calculateOrderTotals(
    engineItems,
    activeDiscounts,
    promoCode,
    globalDiscountType,
    globalDiscountValue
  );
  if (totals.error) {
    throw new Error(`Error al aplicar descuento/cupón: ${totals.error}`);
  }

  const { locationId, locationName, warehouseId, warehouseName } =
    await resolveLocationAndWarehouse(rawLocations, rawWarehouses, {
      locationId: input.locationId,
      locationName: input.locationName,
      warehouseId: input.warehouseId,
      warehouseName: input.warehouseName,
    });

  let projectId: string | null = null;
  let projectName: string | null = null;
  if (input.projectId) {
    const project = rawProjects.find((p) => p.id === input.projectId);
    if (!project) {
      throw new Error(`No se encontró el proyecto '${input.projectId}'.`);
    }
    projectId = project.id;
    projectName = String(project.name || "");
  }

  const targetAcc = rawAccounts.find((a) => a.code === "401.1");
  const accountId = targetAcc ? targetAcc.id : "";
  const accountCode = targetAcc && typeof targetAcc.code === "string" ? targetAcc.code : "401.1";
  const accountName =
    targetAcc && typeof targetAcc.name === "string" ? targetAcc.name : "Ventas Nacionales";

  // Duplicate guard (60s window for same client, totalAmount, and item count)
  const sixtySecondsAgo = Date.now() - 60_000;
  const recentSnap = await companyRef
    .collection("pedidos")
    .orderBy("createdAt", "desc")
    .limit(5)
    .get();
  for (const recentDoc of recentSnap.docs) {
    const r = recentDoc.data();
    const createdMs = new Date(String(r.createdAt || "")).getTime();
    if (
      Number.isFinite(createdMs) &&
      createdMs >= sixtySecondsAgo &&
      r.clientId === clientData.id &&
      Math.abs(toNumber(r.totalAmount) - totals.total) < 0.05 &&
      Array.isArray(r.items) &&
      r.items.length === resolvedItems.length
    ) {
      const related = await fetchRelatedOrderDocuments(db, companyId, recentDoc.id);
      return buildResult(
        companyId,
        {
          order: serializeOrderDoc(recentDoc.id, r as Record<string, unknown>, related),
          deduplicated: true,
        },
        1,
        ["Se detectó un pedido idéntico creado hace menos de 60 segundos; se retornó el existente."]
      );
    }
  }

  const orderDate = input.orderDate?.trim() || getMexicoTodayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) {
    throw new Error("orderDate debe tener formato YYYY-MM-DD.");
  }
  const nowIso = new Date().toISOString();
  const createdAt = `${orderDate}T${nowIso.split("T")[1]}`;
  const orderId = crypto.randomUUID();
  const counterRef = companyRef.collection("counters").doc("sequences");
  const orderRef = companyRef.collection("pedidos").doc(orderId);

  const createdData = await db.runTransaction(async (transaction) => {
    const counterSnap = await transaction.get(counterRef);
    const currentVal =
      counterSnap.exists && counterSnap.data()?.pedidos !== undefined
        ? Number(counterSnap.data()?.pedidos || 0)
        : 0;
    const nextVal = currentVal + 1;
    const orderNumber = `PED-${nextVal.toString().padStart(5, "0")}`;

    const payload: Record<string, unknown> = {
      id: orderId,
      orderNumber,
      quoteNumber: null,
      clientId: clientData.id,
      clientName,
      ...(clientNumber ? { clientNumber } : {}),
      items: resolvedItems,
      subtotal: totals.subtotal,
      totalDiscount: totals.totalDiscount,
      promoCode: totals.appliedPromo?.code || null,
      globalDiscountType,
      globalDiscountValue,
      globalDiscountAmount: totals.globalDiscountTotal,
      tax: totals.tax,
      totalAmount: totals.total,
      projectId,
      projectName,
      locationId,
      locationName,
      warehouseId,
      warehouseName,
      accountId,
      accountCode,
      accountName,
      status: "por_surtir",
      notes: input.notes?.trim() || null,
      createdAt,
      createdBy: actor.email,
      createdByUid: actor.uid,
      createdVia: "mcp",
      updatedAt: nowIso,
      updatedBy: actor.email,
      ...(input.idempotencyKey?.trim()
        ? { mcpIdempotencyKey: input.idempotencyKey.trim() }
        : {}),
    };

    transaction.set(counterRef, { pedidos: nextVal }, { merge: true });
    transaction.set(orderRef, payload);
    return payload;
  });

  clearIntelligenceCache(companyId);

  return buildResult(
    companyId,
    {
      order: serializeOrderDoc(orderId, createdData, []),
      deduplicated: false,
    },
    rawProducts.length + rawLocations.length + rawWarehouses.length + 1
  );
}

export async function updateSalesOrder(
  db: Firestore,
  companyId: string,
  input: UpdateSalesOrderInput,
  actor: OrderActor
): Promise<IntelligenceResult<SalesOrderMutationData>> {
  const { id: orderId, data: existing } = await loadOrderDocumentByRef(db, companyId, {
    orderId: input.orderId,
    orderNumber: input.orderNumber,
  });

  const related = await fetchRelatedOrderDocuments(db, companyId, orderId);
  const currentSerialized = serializeOrderDoc(orderId, existing, related);

  if (!currentSerialized.canEdit) {
    throw new Error(
      currentSerialized.editBlockedReason ||
        "El pedido no puede editarse en su estado actual."
    );
  }

  const companyRef = db.collection("companies").doc(companyId);
  const needProducts = input.items !== undefined;
  const needClient = input.clientId !== undefined && input.clientId !== existing.clientId;
  const needLocations = input.locationId !== undefined;
  const needWarehouses = input.warehouseId !== undefined || input.locationId !== undefined;
  const needProjects = input.projectId !== undefined && input.projectId !== null;

  const [rawProducts, clientSnap, rawLocations, rawWarehouses, rawProjects, activeDiscounts] =
    await Promise.all([
      needProducts ? fetchCompanyCollection(db, companyId, "products") : Promise.resolve([]),
      needClient
        ? companyRef.collection("clients").doc(input.clientId!.trim()).get()
        : Promise.resolve(null),
      needLocations ? fetchCompanyCollection(db, companyId, "locations") : Promise.resolve([]),
      needWarehouses ? fetchCompanyCollection(db, companyId, "warehouses") : Promise.resolve([]),
      needProjects ? fetchCompanyCollection(db, companyId, "projects") : Promise.resolve([]),
      fetchActiveDiscounts(db, companyId),
    ]);

  const updatePatch: Record<string, unknown> = {};

  if (needClient) {
    if (!clientSnap || !clientSnap.exists) {
      throw new Error(`El cliente '${input.clientId}' no existe.`);
    }
    const clientData = { id: clientSnap.id, ...(clientSnap.data() || {}) } as RawRecord;
    updatePatch.clientId = clientData.id;
    updatePatch.clientName = extractClientName(clientData);
    const clientNum = formatClientNumber(clientData);
    if (clientNum) {
      updatePatch.clientNumber = clientNum;
    }
  }

  if (input.locationId !== undefined || input.warehouseId !== undefined) {
    const locId = input.locationId ?? String(existing.locationId || "");
    const whId = input.warehouseId;
    if (needLocations) {
      const resolvedLocWh = await resolveLocationAndWarehouse(rawLocations, rawWarehouses, {
        locationId: locId,
        warehouseId: whId,
      });
      updatePatch.locationId = resolvedLocWh.locationId;
      updatePatch.locationName = resolvedLocWh.locationName;
      updatePatch.warehouseId = resolvedLocWh.warehouseId;
      updatePatch.warehouseName = resolvedLocWh.warehouseName;
    } else if (whId !== undefined) {
      const wh = rawWarehouses.find((w) => w.id === whId);
      if (!wh) {
        throw new Error(`No se encontró el almacén '${whId}'.`);
      }
      updatePatch.warehouseId = wh.id;
      updatePatch.warehouseName = String(wh.name || "Almacén");
    }
  }

  if (input.projectId !== undefined) {
    if (input.projectId === null || input.projectId === "") {
      updatePatch.projectId = null;
      updatePatch.projectName = null;
    } else {
      const proj = rawProjects.find((p) => p.id === input.projectId);
      if (!proj) {
        throw new Error(`No se encontró el proyecto '${input.projectId}'.`);
      }
      updatePatch.projectId = proj.id;
      updatePatch.projectName = String(proj.name || "");
    }
  }

  if (input.orderDate !== undefined) {
    const trimmedDate = input.orderDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
      throw new Error("orderDate debe tener formato YYYY-MM-DD.");
    }
    const existingTime = String(existing.createdAt || "").split("T")[1] || new Date().toISOString().split("T")[1];
    updatePatch.createdAt = `${trimmedDate}T${existingTime}`;
  }

  if (input.notes !== undefined) {
    updatePatch.notes = input.notes === null ? null : input.notes.trim();
  }

  const nextItems: SerializedOrderItem[] =
    input.items !== undefined
      ? resolveCatalogItems(input.items, flattenProductVariants(rawProducts))
      : currentSerialized.items;

  const nextGlobalDiscountType =
    input.globalDiscountType !== undefined
      ? input.globalDiscountType
      : currentSerialized.globalDiscountType;
  const nextGlobalDiscountValue =
    input.globalDiscountValue !== undefined
      ? roundMoney(Number(input.globalDiscountValue))
      : currentSerialized.globalDiscountValue;

  if (nextGlobalDiscountValue < 0) {
    throw new Error("El descuento global no puede ser negativo.");
  }
  if (nextGlobalDiscountType === "percentage" && nextGlobalDiscountValue > 100) {
    throw new Error("El porcentaje de descuento global no puede ser mayor a 100.");
  }

  const nextPromoCode =
    input.promoCode !== undefined
      ? input.promoCode?.trim()
        ? input.promoCode.trim().toUpperCase()
        : null
      : currentSerialized.promoCode;

  const engineItems: EngineItem[] = nextItems.map((i) => ({
    id: i.lineKey || i.variantId,
    quantity: i.quantity,
    unitPrice: i.unitPrice,
    manualDiscountPercentage: i.discountPercentage,
    categoryIds: i.categoryIds,
  }));

  const totals = calculateOrderTotals(
    engineItems,
    activeDiscounts,
    nextPromoCode,
    nextGlobalDiscountType,
    nextGlobalDiscountValue
  );
  if (totals.error) {
    throw new Error(`Error al aplicar descuento/cupón: ${totals.error}`);
  }

  const nowIso = new Date().toISOString();
  updatePatch.items = nextItems;
  updatePatch.subtotal = totals.subtotal;
  updatePatch.totalDiscount = totals.totalDiscount;
  updatePatch.promoCode = totals.appliedPromo?.code || null;
  updatePatch.globalDiscountType = nextGlobalDiscountType;
  updatePatch.globalDiscountValue = nextGlobalDiscountValue;
  updatePatch.globalDiscountAmount = totals.globalDiscountTotal;
  updatePatch.tax = totals.tax;
  updatePatch.totalAmount = totals.total;
  updatePatch.updatedAt = nowIso;
  updatePatch.updatedBy = actor.email;
  updatePatch.updatedByUid = actor.uid;
  updatePatch.updatedVia = "mcp";

  const orderRef = companyRef.collection("pedidos").doc(orderId);
  await orderRef.update(updatePatch);
  clearIntelligenceCache(companyId);

  const mergedOrder: Record<string, unknown> = {
    ...existing,
    ...updatePatch,
  };

  return buildResult(
    companyId,
    {
      order: serializeOrderDoc(orderId, mergedOrder, related),
    },
    1 + rawProducts.length + related.length
  );
}

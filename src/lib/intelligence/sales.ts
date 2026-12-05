import type { Firestore } from "firebase-admin/firestore";
import { NAME_TO_CATEGORY_MAP, SKU_TO_CATEGORY_MAP } from "../data/otros_ventas_mapping";
import {
  MONTH_SHORT_ES,
  getMexicoTodayISO,
  isISODateInRange,
  normalizeDateToMexicoISO,
  parseISODateParts,
  resolvePeriodRange,
} from "./dateUtils";
import { type RawRecord, fetchCompanyCollection } from "./firestoreLoader";
import { normalizeText, roundMoney, roundPct, toNumber } from "./normalize";
import type { IntelligenceResult, PeriodFilter, ResolvedDateRange } from "./types";

export interface SalesInputDataset {
  locations: RawRecord[];
  remisiones: RawRecord[];
  facturas: RawRecord[];
  pedidos: RawRecord[];
  goals: RawRecord[];
  categories: RawRecord[];
  products: RawRecord[];
  businessLines: RawRecord[];
  salesChannels?: RawRecord[];
}

export interface SalesFilterOptions {
  period?: PeriodFilter;
  locationId?: string;
  locationName?: string;
  businessLineId?: string;
  businessLineName?: string;
  channel?: "traditional" | "digital" | "all";
  segment?: "proyectos" | "independiente" | "all";
  category?: string;
  clientId?: string;
  clientSearch?: string;
}

export interface SalesSummaryData {
  totalConIva: number;
  subtotalSinIva: number;
  documentCount: number;
  remisionesCount: number;
  facturasCount: number;
  totalUnits: number;
  avgTicketConIva: number;
  avgTicketSinIva: number;
  goals: {
    targetAmount: number;
    fullPeriodGoalAmount: number;
    attainmentPct: number;
    varianceConIva: number;
  };
  backlog: {
    pendingOrdersCount: number;
    backlogAmountConIva: number;
    backlogBalanceConIva: number;
  };
}

export type SalesBreakdownDimension =
  | "sucursal"
  | "linea_negocio"
  | "canal"
  | "proyectos_vs_independiente"
  | "categoria"
  | "top_clientes"
  | "top_productos"
  | "mensual";

export interface SalesBreakdownRow {
  key: string;
  label: string;
  totalConIva: number;
  subtotalSinIva: number;
  sharePct: number;
  documentCount: number;
  units: number;
  goalAmount?: number;
  attainmentPct?: number;
  sku?: string;
}

export interface SalesBreakdownData {
  dimension: SalesBreakdownDimension;
  totalConIva: number;
  subtotalSinIva: number;
  rows: SalesBreakdownRow[];
}

export interface SalesDocumentItem {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  total: number;
  category: string;
}

export interface SalesDocumentRow {
  id: string;
  docType: "remision" | "factura" | "pedido";
  number: string;
  date: string;
  clientId: string;
  clientName: string;
  locationId: string;
  locationName: string;
  status: string;
  paymentStatus: string;
  totalConIva: number;
  subtotalSinIva: number;
  paidAmount: number;
  pendingBalance: number;
  units: number;
  items?: SalesDocumentItem[];
}

export interface SalesDocumentsListData {
  totalMatched: number;
  totalConIva: number;
  subtotalSinIva: number;
  documents: SalesDocumentRow[];
}

interface SalesLookups {
  locationById: Map<string, { id: string; name: string; channelType: string; businessLineId: string }>;
  businessLineById: Map<string, string>;
  categoryById: Map<string, string>;
  categoryIdByNormName: Map<string, string>;
  productById: Map<
    string,
    {
      id: string;
      name: string;
      sku: string;
      Category1ID?: string | null;
      categoryId?: string | null;
      productType?: string | null;
    }
  >;
}

function buildSalesLookups(dataset: SalesInputDataset): SalesLookups {
  const locationById = new Map<string, { id: string; name: string; channelType: string; businessLineId: string }>();
  for (const loc of dataset.locations) {
    locationById.set(loc.id, {
      id: loc.id,
      name: String(loc.name || loc.Name || "Sucursal sin nombre").trim(),
      channelType: String(loc.channelType || "traditional").toLowerCase().trim(),
      businessLineId: String(loc.businessLineId || "").trim(),
    });
  }

  const businessLineById = new Map<string, string>();
  for (const bl of dataset.businessLines) {
    businessLineById.set(bl.id, String(bl.name || bl.Name || bl.id).trim());
  }

  const categoryById = new Map<string, string>();
  const categoryIdByNormName = new Map<string, string>();
  for (const cat of dataset.categories) {
    const name = String(cat.name || cat.Name || cat.id).trim();
    categoryById.set(cat.id, name);
    categoryIdByNormName.set(normalizeText(name), cat.id);
  }

  const productById = new Map<
    string,
    {
      id: string;
      name: string;
      sku: string;
      Category1ID?: string | null;
      categoryId?: string | null;
      productType?: string | null;
    }
  >();
  for (const prod of dataset.products) {
    productById.set(prod.id, {
      id: prod.id,
      name: String(prod.name || prod.Name || prod.id),
      sku: String(prod.sku || prod.SKU || ""),
      Category1ID: (prod.Category1ID as string | null) ?? null,
      categoryId: (prod.categoryId as string | null) ?? null,
      productType: (prod.productType as string | null) ?? null,
    });
  }

  return {
    locationById,
    businessLineById,
    categoryById,
    categoryIdByNormName,
    productById,
  };
}

function resolveItemCategoryId(item: Record<string, unknown>, lookups: SalesLookups): string {
  if (!item) return "";
  const prodId = String(item.productId || "").trim();
  const prod = prodId ? lookups.productById.get(prodId) : undefined;
  if (prod) {
    if (prod.Category1ID) return prod.Category1ID;
    if (prod.categoryId) return prod.categoryId;
    if (prod.productType) {
      const foundId = lookups.categoryIdByNormName.get(normalizeText(prod.productType));
      if (foundId) return foundId;
    }
  }

  const catIds = Array.isArray(item.categoryIds) ? item.categoryIds : [];
  if (catIds.length > 0) {
    const catVal = String(catIds[0] || "").trim();
    if (lookups.categoryById.has(catVal)) return catVal;
    const foundId = lookups.categoryIdByNormName.get(normalizeText(catVal));
    if (foundId) return foundId;
  }

  const skuVal = String(item.sku || item.productId || "").trim();
  if (skuVal && SKU_TO_CATEGORY_MAP[skuVal]) {
    return SKU_TO_CATEGORY_MAP[skuVal];
  }

  const nameLower = String(item.productName || item.name || item.description || "")
    .toLowerCase()
    .trim();
  if (nameLower && NAME_TO_CATEGORY_MAP[nameLower]) {
    return NAME_TO_CATEGORY_MAP[nameLower];
  }

  const upperProdId = prodId.toUpperCase();
  if (upperProdId.startsWith("SER-ENVIO") || upperProdId.includes("ENVIO")) {
    for (const [id, name] of lookups.categoryById.entries()) {
      if (name.toUpperCase().includes("ENVIO")) return id;
    }
  }
  if (upperProdId.startsWith("SER-ARRE") || upperProdId.includes("ARRENDAMIENTO")) {
    for (const [id, name] of lookups.categoryById.entries()) {
      if (name.toUpperCase().includes("ARRENDAMIENTO")) return id;
    }
  }
  if (upperProdId.startsWith("SER-") || upperProdId.includes("SERVICIO")) {
    for (const [id, name] of lookups.categoryById.entries()) {
      if (name.toUpperCase().includes("SERVICIOS")) return id;
    }
  }

  return "";
}

function getOfficialSalesDate(doc: RawRecord): string {
  return normalizeDateToMexicoISO(doc.date || doc.emissionDate || doc.createdAt);
}

function getDocTotals(doc: RawRecord): { totalConIva: number; subtotalSinIva: number; subtotalEstimated: boolean } {
  const totalConIva = toNumber(doc.totalAmount ?? doc.total, 0);
  const rawSub = doc.subtotal !== undefined && doc.subtotal !== null ? toNumber(doc.subtotal, 0) : 0;
  if (rawSub > 0) {
    return { totalConIva, subtotalSinIva: rawSub, subtotalEstimated: false };
  }
  return {
    totalConIva,
    subtotalSinIva: totalConIva > 0 ? totalConIva / 1.16 : 0,
    subtotalEstimated: totalConIva > 0,
  };
}

function resolveDocLocationInfo(doc: RawRecord, lookups: SalesLookups) {
  const locId = String(doc.locationId || "").trim();
  const loc = locId ? lookups.locationById.get(locId) : undefined;
  const locName = loc?.name || String(doc.locationName || "Sin Sucursal").trim();
  const channelType = loc?.channelType || "traditional";
  const businessLineId = loc?.businessLineId || "";
  const businessLineName = businessLineId
    ? lookups.businessLineById.get(businessLineId) || "Sin Línea de Negocio"
    : "Sin Línea de Negocio";
  const normLocName = locName.toLowerCase().trim();
  const isProyecto = normLocName === "proyectos monterrey" || normLocName === "cdmx";

  return {
    locationId: locId,
    locationName: locName,
    channel: channelType === "digital" ? ("digital" as const) : ("traditional" as const),
    businessLineId,
    businessLineName,
    segment: isProyecto ? ("proyectos" as const) : ("independiente" as const),
  };
}

function matchesLocationAndOrgFilters(
  doc: RawRecord,
  lookups: SalesLookups,
  filters?: SalesFilterOptions
): boolean {
  const locInfo = resolveDocLocationInfo(doc, lookups);

  if (filters?.locationId && filters.locationId !== "all") {
    if (locInfo.locationId !== filters.locationId) return false;
  }
  if (filters?.locationName) {
    if (normalizeText(locInfo.locationName) !== normalizeText(filters.locationName)) return false;
  }
  if (filters?.businessLineId && filters.businessLineId !== "all") {
    if (locInfo.businessLineId !== filters.businessLineId) return false;
  }
  if (filters?.businessLineName) {
    if (normalizeText(locInfo.businessLineName) !== normalizeText(filters.businessLineName)) return false;
  }
  if (filters?.channel && filters.channel !== "all") {
    if (locInfo.channel !== filters.channel) return false;
  }
  if (filters?.segment && filters.segment !== "all") {
    if (locInfo.segment !== filters.segment) return false;
  }
  if (filters?.clientId) {
    if (String(doc.clientId || "") !== filters.clientId) return false;
  }
  if (filters?.clientSearch) {
    const q = normalizeText(filters.clientSearch);
    const cName = normalizeText(doc.clientName || "");
    if (!cName.includes(q)) return false;
  }

  return true;
}

function getCategoryFilteredValues(
  doc: RawRecord,
  lookups: SalesLookups,
  categoryFilter?: string
): { totalConIva: number; subtotalSinIva: number; units: number; matched: boolean } {
  const { totalConIva, subtotalSinIva } = getDocTotals(doc);
  const items = Array.isArray(doc.items) ? (doc.items as Record<string, unknown>[]) : [];

  if (!categoryFilter || categoryFilter === "all") {
    const units = items.reduce((s, it) => s + toNumber(it.quantity, 0), 0);
    return { totalConIva, subtotalSinIva, units, matched: true };
  }

  if (items.length === 0) {
    return { totalConIva: 0, subtotalSinIva: 0, units: 0, matched: false };
  }

  const targetNorm = normalizeText(categoryFilter);
  const itemsSum = items.reduce(
    (sum, it) => sum + toNumber(it.quantity, 0) * toNumber(it.unitPrice, 0),
    0
  );

  let matchedConIva = 0;
  let matchedSinIva = 0;
  let matchedUnits = 0;
  let hasMatch = false;

  for (const it of items) {
    const catId = resolveItemCategoryId(it, lookups);
    const catName = (catId && lookups.categoryById.get(catId)) || "Otros";
    if (catId === categoryFilter || normalizeText(catName) === targetNorm) {
      hasMatch = true;
      const itemVal = toNumber(it.quantity, 0) * toNumber(it.unitPrice, 0);
      const weight = itemsSum > 0 ? itemVal / itemsSum : 1 / items.length;
      matchedConIva += weight * totalConIva;
      matchedSinIva += weight * subtotalSinIva;
      matchedUnits += toNumber(it.quantity, 0);
    }
  }

  return {
    totalConIva: matchedConIva,
    subtotalSinIva: matchedSinIva,
    units: matchedUnits,
    matched: hasMatch,
  };
}

function computeGoalsForRange(
  goals: RawRecord[],
  lookups: SalesLookups,
  range: ResolvedDateRange,
  filters?: SalesFilterOptions
): { targetAmount: number; fullPeriodGoalAmount: number } {
  const startParts = range.startDate ? parseISODateParts(range.startDate) : null;
  const endParts = range.endDate ? parseISODateParts(range.endDate) : null;

  let targetAmount = 0;
  let fullPeriodGoalAmount = 0;

  for (const g of goals) {
    const gYear = toNumber(g.year, 0);
    const gMonth = toNumber(g.month, 0); // 1-12
    const gAmount = toNumber(g.amount, 0);
    if (!gYear || !gMonth || gAmount <= 0) continue;

    // Org filters on goal's locationId
    const locId = String(g.locationId || "").trim();
    const loc = locId ? lookups.locationById.get(locId) : undefined;
    if (filters?.locationId && filters.locationId !== "all" && locId !== filters.locationId) continue;
    if (filters?.locationName && normalizeText(loc?.name || "") !== normalizeText(filters.locationName)) continue;
    if (filters?.businessLineId && filters.businessLineId !== "all" && loc?.businessLineId !== filters.businessLineId) continue;
    if (filters?.channel && filters.channel !== "all") {
      const ch = loc?.channelType === "digital" ? "digital" : "traditional";
      if (ch !== filters.channel) continue;
    }
    if (filters?.segment && filters.segment !== "all") {
      const normName = (loc?.name || "").toLowerCase().trim();
      const seg = normName === "proyectos monterrey" || normName === "cdmx" ? "proyectos" : "independiente";
      if (seg !== filters.segment) continue;
    }

    const monthStart = `${gYear}-${String(gMonth).padStart(2, "0")}-01`;
    const daysInMonth = new Date(Date.UTC(gYear, gMonth, 0)).getUTCDate();
    const monthEnd = `${gYear}-${String(gMonth).padStart(2, "0")}-${String(daysInMonth).padStart(2, "0")}`;

    if (startParts && monthEnd < range.startDate!) continue;
    if (endParts && monthStart > range.endDate!) continue;

    fullPeriodGoalAmount += gAmount;

    const effStartDay =
      range.startDate && range.startDate > monthStart
        ? parseISODateParts(range.startDate)!.day
        : 1;
    const effEndDay =
      range.endDate && range.endDate < monthEnd
        ? parseISODateParts(range.endDate)!.day
        : daysInMonth;

    const activeDays = Math.max(0, effEndDay - effStartDay + 1);
    targetAmount += (gAmount / daysInMonth) * activeDays;
  }

  return { targetAmount, fullPeriodGoalAmount };
}

function filterActiveSalesDocs(
  dataset: SalesInputDataset,
  lookups: SalesLookups,
  range: ResolvedDateRange,
  filters?: SalesFilterOptions
) {
  const warnings: string[] = [];
  let docsWithoutDate = 0;
  let docsWithEstimatedSubtotal = 0;

  const activeRemisiones: RawRecord[] = [];
  for (const r of dataset.remisiones) {
    const st = String(r.status || "").toLowerCase().trim();
    if (st === "cancelada" || st === "cancelado") continue;
    if (!matchesLocationAndOrgFilters(r, lookups, filters)) continue;
    const dateISO = getOfficialSalesDate(r);
    if (!dateISO) {
      docsWithoutDate++;
      continue;
    }
    if (!isISODateInRange(dateISO, range)) continue;
    if (getDocTotals(r).subtotalEstimated) docsWithEstimatedSubtotal++;
    activeRemisiones.push(r);
  }

  const activeFacturas: RawRecord[] = [];
  for (const f of dataset.facturas) {
    const st = String(f.status || "").toLowerCase().trim();
    if (st === "cancelada" || st === "cancelado") continue;
    if (f.posSaleId || f.remisionId || f.remissionId) continue;
    if (!matchesLocationAndOrgFilters(f, lookups, filters)) continue;
    const dateISO = getOfficialSalesDate(f);
    if (!dateISO) {
      docsWithoutDate++;
      continue;
    }
    if (!isISODateInRange(dateISO, range)) continue;
    if (getDocTotals(f).subtotalEstimated) docsWithEstimatedSubtotal++;
    activeFacturas.push(f);
  }

  if (docsWithoutDate > 0) {
    warnings.push(`${docsWithoutDate} documentos de venta sin fecha válida fueron omitidos del rango.`);
  }
  if (docsWithEstimatedSubtotal > 0) {
    warnings.push(
      `${docsWithEstimatedSubtotal} documentos sin campo subtotal explícito estimaron subtotalSinIva como totalAmount / 1.16.`
    );
  }

  return { activeRemisiones, activeFacturas, warnings };
}

export function computeSalesSummary(
  companyId: string,
  dataset: SalesInputDataset,
  filters?: SalesFilterOptions,
  referenceDate: Date = new Date()
): IntelligenceResult<SalesSummaryData> {
  const range = resolvePeriodRange(filters?.period, "this_month", referenceDate);
  const lookups = buildSalesLookups(dataset);
  const { activeRemisiones, activeFacturas, warnings } = filterActiveSalesDocs(
    dataset,
    lookups,
    range,
    filters
  );

  let totalConIva = 0;
  let subtotalSinIva = 0;
  let totalUnits = 0;
  let remisionesCount = 0;
  let facturasCount = 0;

  for (const r of activeRemisiones) {
    const vals = getCategoryFilteredValues(r, lookups, filters?.category);
    if (!vals.matched) continue;
    totalConIva += vals.totalConIva;
    subtotalSinIva += vals.subtotalSinIva;
    totalUnits += vals.units;
    remisionesCount++;
  }

  for (const f of activeFacturas) {
    const vals = getCategoryFilteredValues(f, lookups, filters?.category);
    if (!vals.matched) continue;
    totalConIva += vals.totalConIva;
    subtotalSinIva += vals.subtotalSinIva;
    totalUnits += vals.units;
    facturasCount++;
  }

  const documentCount = remisionesCount + facturasCount;
  const avgTicketConIva = documentCount > 0 ? totalConIva / documentCount : 0;
  const avgTicketSinIva = documentCount > 0 ? subtotalSinIva / documentCount : 0;

  // Goals
  const { targetAmount, fullPeriodGoalAmount } = computeGoalsForRange(
    dataset.goals,
    lookups,
    range,
    filters
  );
  const attainmentPct = targetAmount > 0 ? (totalConIva / targetAmount) * 100 : 0;

  // Backlog (pedidos por_surtir within range)
  let pendingOrdersCount = 0;
  let backlogAmountConIva = 0;
  let backlogBalanceConIva = 0;
  for (const p of dataset.pedidos) {
    const st = String(p.status || "").toLowerCase().trim();
    if (st !== "por_surtir") continue;
    if (!matchesLocationAndOrgFilters(p, lookups, filters)) continue;
    const dateISO = getOfficialSalesDate(p);
    if (dateISO && !isISODateInRange(dateISO, range)) continue;
    const vals = getCategoryFilteredValues(p, lookups, filters?.category);
    if (!vals.matched) continue;
    pendingOrdersCount++;
    backlogAmountConIva += vals.totalConIva;
    backlogBalanceConIva += Math.max(0, vals.totalConIva - toNumber(p.paidAmount, 0));
  }

  const scannedDocsCount =
    dataset.remisiones.length +
    dataset.facturas.length +
    dataset.pedidos.length +
    dataset.goals.length +
    dataset.locations.length;

  return {
    data: {
      totalConIva: roundMoney(totalConIva),
      subtotalSinIva: roundMoney(subtotalSinIva),
      documentCount,
      remisionesCount,
      facturasCount,
      totalUnits: roundMoney(totalUnits),
      avgTicketConIva: roundMoney(avgTicketConIva),
      avgTicketSinIva: roundMoney(avgTicketSinIva),
      goals: {
        targetAmount: roundMoney(targetAmount),
        fullPeriodGoalAmount: roundMoney(fullPeriodGoalAmount),
        attainmentPct: roundPct(attainmentPct),
        varianceConIva: roundMoney(totalConIva - targetAmount),
      },
      backlog: {
        pendingOrdersCount,
        backlogAmountConIva: roundMoney(backlogAmountConIva),
        backlogBalanceConIva: roundMoney(backlogBalanceConIva),
      },
    },
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Ventas con IVA (totalAmount) como métrica principal; subtotalSinIva calculado desde subtotal (o totalAmount / 1.16 si falta). Fecha oficial: date || emissionDate || createdAt.",
      warnings,
      scannedDocsCount,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export function computeSalesBreakdown(
  companyId: string,
  dataset: SalesInputDataset,
  dimension: SalesBreakdownDimension,
  filters?: SalesFilterOptions,
  limit: number = 15,
  referenceDate: Date = new Date()
): IntelligenceResult<SalesBreakdownData> {
  const defaultPreset = dimension === "mensual" ? "this_year" : "this_month";
  const range = resolvePeriodRange(filters?.period, defaultPreset, referenceDate);
  const lookups = buildSalesLookups(dataset);
  const { activeRemisiones, activeFacturas, warnings } = filterActiveSalesDocs(
    dataset,
    lookups,
    range,
    filters
  );
  const allDocs = [...activeRemisiones, ...activeFacturas];

  type BucketAcc = {
    key: string;
    label: string;
    totalConIva: number;
    subtotalSinIva: number;
    documentCount: number;
    units: number;
    sku?: string;
  };
  const buckets = new Map<string, BucketAcc>();

  const addBucket = (
    key: string,
    label: string,
    conIva: number,
    sinIva: number,
    units: number,
    docCountDelta: number = 1,
    sku?: string
  ) => {
    const existing = buckets.get(key);
    if (existing) {
      existing.totalConIva += conIva;
      existing.subtotalSinIva += sinIva;
      existing.units += units;
      existing.documentCount += docCountDelta;
    } else {
      buckets.set(key, {
        key,
        label,
        totalConIva: conIva,
        subtotalSinIva: sinIva,
        documentCount: docCountDelta,
        units,
        sku,
      });
    }
  };

  let grandTotalConIva = 0;
  let grandSubtotalSinIva = 0;

  if (dimension === "sucursal") {
    for (const loc of lookups.locationById.values()) {
      if (filters?.locationId && filters.locationId !== "all" && loc.id !== filters.locationId) continue;
      if (filters?.businessLineId && filters.businessLineId !== "all" && loc.businessLineId !== filters.businessLineId) continue;
      addBucket(loc.id, loc.name, 0, 0, 0, 0);
    }
  }

  for (const doc of allDocs) {
    const vals = getCategoryFilteredValues(doc, lookups, filters?.category);
    if (!vals.matched) continue;

    grandTotalConIva += vals.totalConIva;
    grandSubtotalSinIva += vals.subtotalSinIva;
    const locInfo = resolveDocLocationInfo(doc, lookups);

    switch (dimension) {
      case "sucursal":
        addBucket(
          locInfo.locationId || locInfo.locationName,
          locInfo.locationName,
          vals.totalConIva,
          vals.subtotalSinIva,
          vals.units
        );
        break;
      case "linea_negocio":
        addBucket(
          locInfo.businessLineId || locInfo.businessLineName,
          locInfo.businessLineName,
          vals.totalConIva,
          vals.subtotalSinIva,
          vals.units
        );
        break;
      case "canal":
        addBucket(
          locInfo.channel,
          locInfo.channel === "digital" ? "Canal Digital" : "Canal Tradicional",
          vals.totalConIva,
          vals.subtotalSinIva,
          vals.units
        );
        break;
      case "proyectos_vs_independiente":
        addBucket(
          locInfo.segment,
          locInfo.segment === "proyectos" ? "Proyectos (Mty + CDMX)" : "Venta Independiente",
          vals.totalConIva,
          vals.subtotalSinIva,
          vals.units
        );
        break;
      case "top_clientes": {
        const clientId = String(doc.clientId || "").trim();
        const clientName = String(doc.clientName || "Público en General").trim();
        addBucket(
          clientId || normalizeText(clientName) || "general",
          clientName,
          vals.totalConIva,
          vals.subtotalSinIva,
          vals.units
        );
        break;
      }
      case "mensual": {
        const dateISO = getOfficialSalesDate(doc);
        const p = parseISODateParts(dateISO);
        if (p) {
          const ym = `${p.year}-${String(p.monthOne).padStart(2, "0")}`;
          const label = `${MONTH_SHORT_ES[p.monthZero]} ${p.year}`;
          addBucket(ym, label, vals.totalConIva, vals.subtotalSinIva, vals.units);
        }
        break;
      }
      case "categoria":
      case "top_productos": {
        const items = Array.isArray(doc.items) ? (doc.items as Record<string, unknown>[]) : [];
        if (items.length === 0) {
          if (dimension === "categoria" && (!filters?.category || filters.category === "all")) {
            addBucket("otros", "Otros", vals.totalConIva, vals.subtotalSinIva, 0);
          }
          break;
        }
        const docTotals = getDocTotals(doc);
        const itemsSum = items.reduce(
          (sum, it) => sum + toNumber(it.quantity, 0) * toNumber(it.unitPrice, 0),
          0
        );

        for (const it of items) {
          const catId = resolveItemCategoryId(it, lookups);
          const catName = (catId && lookups.categoryById.get(catId)) || "Otros";
          if (
            filters?.category &&
            filters.category !== "all" &&
            catId !== filters.category &&
            normalizeText(catName) !== normalizeText(filters.category)
          ) {
            continue;
          }

          const itemVal = toNumber(it.quantity, 0) * toNumber(it.unitPrice, 0);
          const weight = itemsSum > 0 ? itemVal / itemsSum : 1 / items.length;
          const itemConIva = weight * docTotals.totalConIva;
          const itemSinIva = weight * docTotals.subtotalSinIva;
          const qty = toNumber(it.quantity, 0);

          if (dimension === "categoria") {
            addBucket(catId || normalizeText(catName), catName, itemConIva, itemSinIva, qty);
          } else {
            const prodId = String(it.productId || "unknown").trim();
            const pInfo = lookups.productById.get(prodId);
            const prodName = String(
              it.productName || it.name || it.description || pInfo?.name || prodId || "Producto desconocido"
            ).trim();
            const prodSku = String(it.sku || pInfo?.sku || "S/K").trim();
            const key = `${prodId}_${prodSku}_${normalizeText(prodName)}`;
            addBucket(key, prodName, itemConIva, itemSinIva, qty, 1, prodSku);
          }
        }
        break;
      }
    }
  }

  let rows: SalesBreakdownRow[] = Array.from(buckets.values()).map((b) => {
    const sharePct = grandTotalConIva > 0 ? (b.totalConIva / grandTotalConIva) * 100 : 0;
    const row: SalesBreakdownRow = {
      key: b.key,
      label: b.label,
      totalConIva: roundMoney(b.totalConIva),
      subtotalSinIva: roundMoney(b.subtotalSinIva),
      sharePct: roundPct(sharePct),
      documentCount: b.documentCount,
      units: roundMoney(b.units),
    };
    if (b.sku) row.sku = b.sku;
    return row;
  });

  if (dimension === "sucursal") {
    for (const row of rows) {
      const { targetAmount } = computeGoalsForRange(dataset.goals, lookups, range, {
        ...filters,
        locationId: row.key,
      });
      row.goalAmount = roundMoney(targetAmount);
      row.attainmentPct = targetAmount > 0 ? roundPct((row.totalConIva / targetAmount) * 100) : 0;
    }
  } else if (dimension === "mensual") {
    for (const row of rows) {
      const [yStr, mStr] = row.key.split("-");
      const y = parseInt(yStr, 10);
      const m = parseInt(mStr, 10);
      if (!Number.isNaN(y) && !Number.isNaN(m)) {
        const monthRange = resolvePeriodRange({ year: y, month: m }, "this_month", referenceDate);
        const { targetAmount } = computeGoalsForRange(dataset.goals, lookups, monthRange, filters);
        row.goalAmount = roundMoney(targetAmount);
        row.attainmentPct = targetAmount > 0 ? roundPct((row.totalConIva / targetAmount) * 100) : 0;
      }
    }
  }

  if (dimension === "mensual") {
    rows.sort((a, b) => a.key.localeCompare(b.key));
  } else {
    rows.sort((a, b) => b.totalConIva - a.totalConIva);
    if (limit > 0 && (dimension === "top_clientes" || dimension === "top_productos" || rows.length > limit)) {
      rows = rows.slice(0, limit);
    }
  }

  return {
    data: {
      dimension,
      totalConIva: roundMoney(grandTotalConIva),
      subtotalSinIva: roundMoney(grandSubtotalSinIva),
      rows,
    },
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Ventas con IVA (totalAmount) como métrica principal; subtotalSinIva complementario. Fecha oficial: date || emissionDate || createdAt.",
      warnings,
      scannedDocsCount: dataset.remisiones.length + dataset.facturas.length + dataset.locations.length,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export function computeSalesDocumentsList(
  companyId: string,
  dataset: SalesInputDataset,
  options?: SalesFilterOptions & {
    docType?: "all" | "remision" | "factura" | "pedido";
    status?: string;
    paymentStatus?: string;
    includeItems?: boolean;
    limit?: number;
    offset?: number;
  },
  referenceDate: Date = new Date()
): IntelligenceResult<SalesDocumentsListData> {
  const range = resolvePeriodRange(options?.period, "this_month", referenceDate);
  const lookups = buildSalesLookups(dataset);
  const docType = options?.docType ?? "all";
  const limit = Math.min(Math.max(options?.limit ?? 25, 1), 100);
  const offset = Math.max(options?.offset ?? 0, 0);

  const matched: SalesDocumentRow[] = [];

  const pushDoc = (raw: RawRecord, kind: "remision" | "factura" | "pedido") => {
    const st = String(raw.status || "").toLowerCase().trim();
    if (st === "cancelada" || st === "cancelado") return;
    if (kind === "factura" && docType === "all" && (raw.posSaleId || raw.remisionId || raw.remissionId)) {
      return;
    }
    if (options?.status && normalizeText(st) !== normalizeText(options.status)) return;
    if (
      options?.paymentStatus &&
      normalizeText(String(raw.paymentStatus || "")) !== normalizeText(options.paymentStatus)
    ) {
      return;
    }
    if (!matchesLocationAndOrgFilters(raw, lookups, options)) return;

    const dateISO = getOfficialSalesDate(raw);
    if (!dateISO || !isISODateInRange(dateISO, range)) return;

    const vals = getCategoryFilteredValues(raw, lookups, options?.category);
    if (!vals.matched) return;

    const locInfo = resolveDocLocationInfo(raw, lookups);
    const { totalConIva, subtotalSinIva } = getDocTotals(raw);
    const paidAmount = toNumber(raw.paidAmount, 0);
    const pendingBalance = Math.max(0, totalConIva - paidAmount);

    let docNum = "";
    if (kind === "remision") {
      docNum = String(raw.remissionNumber || raw.number || `REM-${raw.id.slice(0, 6)}`);
    } else if (kind === "factura") {
      docNum = raw.invoiceNumber ? `FAC-${raw.invoiceNumber}` : `FAC-${raw.id.slice(0, 6)}`;
    } else {
      docNum = String(raw.orderNumber || raw.number || `PED-${raw.id.slice(0, 6)}`);
    }

    const row: SalesDocumentRow = {
      id: raw.id,
      docType: kind,
      number: docNum,
      date: dateISO,
      clientId: String(raw.clientId || ""),
      clientName: String(raw.clientName || "Público en General"),
      locationId: locInfo.locationId,
      locationName: locInfo.locationName,
      status: String(raw.status || ""),
      paymentStatus: String(raw.paymentStatus || (pendingBalance <= 0.01 ? "pagado" : "pendiente")),
      totalConIva: roundMoney(totalConIva),
      subtotalSinIva: roundMoney(subtotalSinIva),
      paidAmount: roundMoney(paidAmount),
      pendingBalance: roundMoney(pendingBalance),
      units: roundMoney(vals.units),
    };

    if (options?.includeItems && Array.isArray(raw.items)) {
      row.items = (raw.items as Record<string, unknown>[]).map((it) => {
        const catId = resolveItemCategoryId(it, lookups);
        const qty = toNumber(it.quantity, 0);
        const unitPrice = toNumber(it.unitPrice, 0);
        return {
          productId: String(it.productId || ""),
          sku: String(it.sku || lookups.productById.get(String(it.productId || ""))?.sku || ""),
          productName: String(it.productName || it.name || it.description || ""),
          quantity: qty,
          unitPrice: roundMoney(unitPrice),
          total: roundMoney(qty * unitPrice),
          category: (catId && lookups.categoryById.get(catId)) || "Otros",
        };
      });
    }

    matched.push(row);
  };

  if (docType === "all" || docType === "remision") {
    dataset.remisiones.forEach((r) => pushDoc(r, "remision"));
  }
  if (docType === "all" || docType === "factura") {
    dataset.facturas.forEach((f) => pushDoc(f, "factura"));
  }
  if (docType === "pedido") {
    dataset.pedidos.forEach((p) => pushDoc(p, "pedido"));
  }

  matched.sort((a, b) => b.date.localeCompare(a.date));

  const totalConIva = matched.reduce((s, d) => s + d.totalConIva, 0);
  const subtotalSinIva = matched.reduce((s, d) => s + d.subtotalSinIva, 0);
  const paged = matched.slice(offset, offset + limit);

  return {
    data: {
      totalMatched: matched.length,
      totalConIva: roundMoney(totalConIva),
      subtotalSinIva: roundMoney(subtotalSinIva),
      documents: paged,
    },
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Montos con IVA (totalAmount) y subtotalSinIva por documento. En docType='all' se excluyen facturas vinculadas a remisión/POS para evitar doble conteo.",
      warnings: [],
      scannedDocsCount: dataset.remisiones.length + dataset.facturas.length + dataset.pedidos.length,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export async function loadSalesDataset(db: Firestore, companyId: string): Promise<SalesInputDataset> {
  const [locations, remisiones, facturas, pedidos, goals, categories, products, businessLines] =
    await Promise.all([
      fetchCompanyCollection(db, companyId, "locations"),
      fetchCompanyCollection(db, companyId, "remisiones"),
      fetchCompanyCollection(db, companyId, "facturas"),
      fetchCompanyCollection(db, companyId, "pedidos"),
      fetchCompanyCollection(db, companyId, "sales_goals"),
      fetchCompanyCollection(db, companyId, "categories"),
      fetchCompanyCollection(db, companyId, "products"),
      fetchCompanyCollection(db, companyId, "business_lines"),
    ]);

  return {
    locations,
    remisiones,
    facturas,
    pedidos,
    goals,
    categories,
    products,
    businessLines,
  };
}

export async function getSalesSummary(
  db: Firestore,
  companyId: string,
  filters?: SalesFilterOptions
): Promise<IntelligenceResult<SalesSummaryData>> {
  const dataset = await loadSalesDataset(db, companyId);
  return computeSalesSummary(companyId, dataset, filters);
}

export async function getSalesBreakdown(
  db: Firestore,
  companyId: string,
  dimension: SalesBreakdownDimension,
  filters?: SalesFilterOptions,
  limit: number = 15
): Promise<IntelligenceResult<SalesBreakdownData>> {
  const dataset = await loadSalesDataset(db, companyId);
  return computeSalesBreakdown(companyId, dataset, dimension, filters, limit);
}

export async function listSalesDocuments(
  db: Firestore,
  companyId: string,
  options?: SalesFilterOptions & {
    docType?: "all" | "remision" | "factura" | "pedido";
    status?: string;
    paymentStatus?: string;
    includeItems?: boolean;
    limit?: number;
    offset?: number;
  }
): Promise<IntelligenceResult<SalesDocumentsListData>> {
  const dataset = await loadSalesDataset(db, companyId);
  return computeSalesDocumentsList(companyId, dataset, options);
}

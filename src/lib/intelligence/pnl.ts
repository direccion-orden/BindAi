import type { Firestore } from "firebase-admin/firestore";
import {
  MONTH_NAMES_ES,
  MONTH_SHORT_ES,
  isISODateInRange,
  normalizeDateToMexicoISO,
  parseISODateParts,
  resolvePeriodRange,
} from "./dateUtils";
import { type RawRecord, fetchCompanyCollection } from "./firestoreLoader";
import { normalizeText, roundMoney, roundPct, toNumber } from "./normalize";
import type { IntelligenceResult, PeriodFilter, ResolvedDateRange } from "./types";

export interface PnlInputDataset {
  locations: RawRecord[];
  remisiones: RawRecord[];
  facturas: RawRecord[];
  expenses: RawRecord[];
  expensesInbox: RawRecord[];
  costCenters: RawRecord[];
}

export type PnlComparisonMode =
  | "period"
  | "monthly"
  | "quarterly"
  | "mom"
  | "yoy_month"
  | "qoq"
  | "yoy_quarter"
  | "yoy_year";

export interface PnlQueryOptions {
  period?: PeriodFilter;
  mode?: PnlComparisonMode;
  locationId?: string;
  locationName?: string;
  includeCostCenterBreakdown?: boolean;
  includeBranchBreakdown?: boolean;
}

export interface PnlColumnTotals {
  columnId: string;
  label: string;
  subLabel?: string;
  revenue: number;
  costOfSales: number;
  grossProfit: number;
  grossMarginPct: number;
  opex: number;
  opexBuckets: {
    nomina: number;
    renta: number;
    marketing: number;
    servicios: number;
    otrosOpex: number;
  };
  ebitda: number;
  ebitdaMarginPct: number;
  gastosFinancieros: number;
  impuestos: number;
  netProfit: number;
  netMarginPct: number;
  dividendos: number;
  retainedProfit: number;
  retainedMarginPct: number;
}

export interface PnlCostCenterLine {
  costCenterName: string;
  classification: "costo" | "gasto" | "financiero" | "impuestos" | "dividendos";
  amount: number;
  shareOfRevenuePct: number;
}

export interface PnlStatementData {
  mode: PnlComparisonMode;
  summary: PnlColumnTotals;
  columns: PnlColumnTotals[];
  comparison?: {
    currentLabel: string;
    previousLabel: string;
    revenueDelta: number;
    revenueDeltaPct: number;
    grossProfitDelta: number;
    grossProfitDeltaPct: number;
    ebitdaDelta: number;
    ebitdaDeltaPct: number;
    netProfitDelta: number;
    netProfitDeltaPct: number;
  };
  costCenterBreakdown?: PnlCostCenterLine[];
  branchRevenueBreakdown?: { locationName: string; revenue: number; sharePct: number }[];
}

export type PnlClassification =
  | "costo"
  | "gasto"
  | "financiero"
  | "impuestos"
  | "dividendos"
  | "balance";

export interface CostCenterLookup {
  byId: Record<string, RawRecord>;
  byNormName: Record<string, RawRecord>;
}

export function buildCostCenterLookup(costCenters: RawRecord[]): CostCenterLookup {
  const byId: Record<string, RawRecord> = {};
  const byNormName: Record<string, RawRecord> = {};
  for (const cc of costCenters) {
    byId[cc.id] = cc;
    if (cc.name) {
      byNormName[normalizeText(cc.name)] = cc;
    }
  }
  return { byId, byNormName };
}

export function isCostoOperativo(name: string, typeOrClass?: string): boolean {
  if (typeOrClass) {
    const lower = typeOrClass.toLowerCase();
    if (lower === "costo") return true;
    if (lower === "gasto") return false;
    if (["financiero", "impuestos", "dividendos", "balance"].includes(lower)) {
      return false;
    }
  }

  const lower = normalizeText(name);
  if (lower.includes("sin centro")) return false;

  const costoKeywords = [
    "materia prima",
    "maquila",
    "compra de inventario",
    "inventario",
    "insumos de proyectos",
    "insumos",
    "fletes",
    "empaque ecommerce",
    "empaque producto",
    "empaque tienda",
    "empaque",
    "costo directo",
    "costo de venta",
    "costo operativo",
    "consignacion",
    "produccion",
    "fabricacion",
  ];
  return costoKeywords.some((kw) => lower.includes(kw));
}

export function resolveCostCenterName(
  doc: RawRecord,
  lookups: CostCenterLookup,
  item?: Record<string, unknown>
): string {
  // 1. Authoritative root costCenterId or costCenterName
  const docCcId = typeof doc.costCenterId === "string" ? doc.costCenterId : "";
  if (docCcId && lookups.byId[docCcId]) {
    return String(lookups.byId[docCcId].name || docCcId);
  }
  if (doc.costCenterName) {
    const norm = normalizeText(doc.costCenterName);
    if (lookups.byNormName[norm]) return String(lookups.byNormName[norm].name);
  }

  // 2. Item-level costCenter (when root is unassigned / split expense)
  if (item) {
    const itemCcId = typeof item.costCenterId === "string" ? item.costCenterId : "";
    if (itemCcId && lookups.byId[itemCcId]) {
      return String(lookups.byId[itemCcId].name || itemCcId);
    }
    if (item.costCenterName) {
      const norm = normalizeText(item.costCenterName);
      if (lookups.byNormName[norm]) return String(lookups.byNormName[norm].name);
    }
  }

  // 3. Fallback to first item with costCenter in doc.items
  if (Array.isArray(doc.items)) {
    for (const it of doc.items as Record<string, unknown>[]) {
      const itCcId = typeof it.costCenterId === "string" ? it.costCenterId : "";
      if (itCcId && lookups.byId[itCcId]) {
        return String(lookups.byId[itCcId].name || itCcId);
      }
      if (it.costCenterName) {
        const norm = normalizeText(it.costCenterName);
        if (lookups.byNormName[norm]) return String(lookups.byNormName[norm].name);
      }
    }
  }

  // 4. Fallback to accountName heuristics
  const accName = normalizeText(doc.accountName || (item && item.accountName) || "");
  if (accName) {
    for (const [normCC, cc] of Object.entries(lookups.byNormName)) {
      if (normCC && (accName.includes(normCC) || normCC.includes(accName))) {
        return String(cc.name);
      }
    }
    if (accName.includes("sueldo") || accName.includes("salario") || accName.includes("asimilad")) {
      return lookups.byNormName["nomina"] ? String(lookups.byNormName["nomina"].name) : "Nómina";
    }
    if (accName.includes("combustible") || accName.includes("gasolina")) {
      return lookups.byNormName["gasolina"] ? String(lookups.byNormName["gasolina"].name) : "Gasolina";
    }
    if (accName.includes("comision") || accName.includes("bancari")) {
      if (lookups.byNormName["comisiones tpv"]) return String(lookups.byNormName["comisiones tpv"].name);
    }
    if (accName.includes("transporte") || accName.includes("flete") || accName.includes("envio")) {
      if (lookups.byNormName["fletes"]) return String(lookups.byNormName["fletes"].name);
    }
    if (accName.includes("personal")) {
      if (lookups.byNormName["gastos personales"]) return String(lookups.byNormName["gastos personales"].name);
    }
    if (accName.includes("arrendamiento") || accName.includes("renta")) {
      return lookups.byNormName["renta tienda"]
        ? String(lookups.byNormName["renta tienda"].name)
        : "Renta";
    }
    if (accName.includes("general")) {
      if (lookups.byNormName["gastos generales"]) return String(lookups.byNormName["gastos generales"].name);
    }
    if (accName.includes("mantenimiento")) {
      if (lookups.byNormName["mantenimiento fabrica"]) {
        return String(lookups.byNormName["mantenimiento fabrica"].name);
      }
    }
    if (accName.includes("publicidad") || accName.includes("marketing")) {
      return lookups.byNormName["publicidad"]
        ? String(lookups.byNormName["publicidad"].name)
        : "Publicidad";
    }
  }

  return "Sin Centro de Costos Asignado";
}

export function isBalanceSheetPassThrough(
  doc: RawRecord,
  ccName: string,
  lookups: CostCenterLookup,
  item?: Record<string, unknown>
): boolean {
  const ccId = (item && typeof item.costCenterId === "string" && item.costCenterId) ||
    (typeof doc.costCenterId === "string" ? doc.costCenterId : "");
  const ccObj = (ccId && lookups.byId[ccId]) || (ccName && lookups.byNormName[normalizeText(ccName)]);
  if (ccObj) {
    const classif = String(ccObj.classification || ccObj.type || "").toLowerCase();
    if (classif === "balance") return true;
  }

  const concept = normalizeText(doc.concept || (item && item.concept) || "");
  const vendor = normalizeText(doc.vendorName || doc.providerName || "");
  const cc = normalizeText(ccName || (ccObj && ccObj.name) || doc.costCenterName || "");
  const acc = normalizeText(doc.accountName || "");
  const combined = `${concept} ${vendor} ${cc} ${acc}`;

  if (
    combined.includes("pago de servicio de tarjeta") ||
    combined.includes("pago de tarjeta de credito") ||
    combined.includes("pago tarjeta de credito") ||
    combined.includes("pago de tarjeta") ||
    combined.includes("pago tc") ||
    combined.includes("pago tarjeta b") ||
    (concept.includes("tarjeta de credito") && concept.includes("pago"))
  ) {
    return true;
  }

  if (
    cc.includes("pago deuda") ||
    combined.includes("pago deuda") ||
    combined.includes("pago de deuda") ||
    combined.includes("amortizacion") ||
    combined.includes("pago de prestamo") ||
    combined.includes("cobro automatico de recibo/prestamo") ||
    combined.includes("recibo/prestamo") ||
    (concept.includes("prestamo") && concept.includes("pago"))
  ) {
    return true;
  }

  if (
    cc.includes("pago iva trasladado") ||
    combined.includes("pago iva trasladado") ||
    combined.includes("pago de iva trasladado") ||
    combined.includes("iva trasladado")
  ) {
    return true;
  }

  if (combined.includes("traspaso") || combined.includes("transferencia entre cuentas")) {
    return true;
  }

  return false;
}

export function classifyPostEbitda(
  doc: RawRecord,
  ccName: string,
  lookups: CostCenterLookup,
  item?: Record<string, unknown>
): "gastos_financieros" | "impuestos" | "dividendos" | null {
  const ccId = (item && typeof item.costCenterId === "string" && item.costCenterId) ||
    (typeof doc.costCenterId === "string" ? doc.costCenterId : "");
  const ccObj = (ccId && lookups.byId[ccId]) || (ccName && lookups.byNormName[normalizeText(ccName)]);
  if (ccObj) {
    const classif = String(ccObj.classification || ccObj.type || "").toLowerCase();
    if (classif === "financiero" || classif === "gastos_financieros") return "gastos_financieros";
    if (classif === "impuestos") return "impuestos";
    if (classif === "dividendos") return "dividendos";
    if (classif === "costo" || classif === "gasto" || classif === "balance") return null;
  }

  const concept = normalizeText(doc.concept || (item && item.concept) || "");
  const vendor = normalizeText(doc.vendorName || doc.providerName || "");
  const cc = normalizeText(ccName || (ccObj && ccObj.name) || doc.costCenterName || "");
  const acc = normalizeText(doc.accountName || "");

  if (
    cc.includes("intereses") ||
    cc.includes("otras comisiones banco") ||
    acc.includes("gastos financieros") ||
    acc.includes("intereses") ||
    concept.includes("intereses") ||
    concept.includes("interes ") ||
    concept.includes("comision por apertura") ||
    concept.includes("interes moratorio")
  ) {
    return "gastos_financieros";
  }

  if (
    cc.includes("pago de impuestos") ||
    acc.includes("impuestos y derechos") ||
    acc.includes("impuesto sobre la renta") ||
    concept.includes("pago de impuestos") ||
    concept.includes("pago impuestos sat") ||
    concept.includes("impuestos sat") ||
    concept.includes("sat - guia") ||
    concept.includes("impuesto sobre la renta") ||
    concept.includes("isr ") ||
    (vendor.includes("sat") && (concept.includes("impuesto") || concept.includes("declaracion")))
  ) {
    return "impuestos";
  }

  if (
    cc.includes("gastos personales") ||
    concept.includes("gastos personales") ||
    concept.includes("dividendo") ||
    concept.includes("retiro de socio") ||
    concept.includes("retiro socio") ||
    concept.includes("utilidad distribuida")
  ) {
    return "dividendos";
  }

  return null;
}

export function classifyExpenseForPnl(
  doc: RawRecord,
  lookups: CostCenterLookup,
  item?: Record<string, unknown>
): { costCenterName: string; classification: PnlClassification } {
  const costCenterName = resolveCostCenterName(doc, lookups, item);
  if (isBalanceSheetPassThrough(doc, costCenterName, lookups, item)) {
    return { costCenterName, classification: "balance" };
  }
  const post = classifyPostEbitda(doc, costCenterName, lookups, item);
  if (post === "gastos_financieros") return { costCenterName, classification: "financiero" };
  if (post === "impuestos") return { costCenterName, classification: "impuestos" };
  if (post === "dividendos") return { costCenterName, classification: "dividendos" };

  const ccObj =
    (typeof doc.costCenterId === "string" && lookups.byId[doc.costCenterId]) ||
    (item && typeof item.costCenterId === "string" && lookups.byId[item.costCenterId]) ||
    lookups.byNormName[normalizeText(costCenterName)];

  const classifOverride =
    (ccObj && String(ccObj.classification || ccObj.type || "")) ||
    String(doc.classification || doc.type || "");
  const isCost = isCostoOperativo(costCenterName, classifOverride);
  return { costCenterName, classification: isCost ? "costo" : "gasto" };
}

export function classifyOpexBucket(
  costCenterName: string,
  concept?: string
): "nomina" | "renta" | "marketing" | "servicios" | "otrosOpex" {
  const combined = `${normalizeText(costCenterName)} ${normalizeText(concept || "")}`;
  if (
    combined.includes("nomina") ||
    combined.includes("sueldo") ||
    combined.includes("salario") ||
    combined.includes("asimilad") ||
    combined.includes("honorarios") ||
    combined.includes("imss") ||
    combined.includes("aguinaldo")
  ) {
    return "nomina";
  }
  if (combined.includes("renta") || combined.includes("arrendamiento")) {
    return "renta";
  }
  if (
    combined.includes("marketing") ||
    combined.includes("publicidad") ||
    combined.includes("meta") ||
    combined.includes("google")
  ) {
    return "marketing";
  }
  if (
    combined.includes("luz") ||
    combined.includes("cfe") ||
    combined.includes("agua") ||
    combined.includes("internet") ||
    combined.includes("telefono")
  ) {
    return "servicios";
  }
  return "otrosOpex";
}

export function deduplicateExpensesAndInbox(
  expenses: RawRecord[],
  expensesInbox: RawRecord[]
): { entries: { doc: RawRecord; source: "expense" | "expense_inbox" }[]; deduplicatedCount: number } {
  const expSatIds = new Set<string>();
  const expDatesAndAmounts = new Set<string>();
  const seenProvisionalKeys = new Set<string>();
  const entries: { doc: RawRecord; source: "expense" | "expense_inbox" }[] = [];
  let deduplicatedCount = 0;

  for (const e of expenses) {
    if (String(e.status || "").toLowerCase() === "cancelado") continue;
    const dateISO = normalizeDateToMexicoISO(e.date || e.createdAt);
    const val = toNumber(
      e.subtotal !== undefined && e.subtotal !== null && toNumber(e.subtotal, 0) > 0
        ? e.subtotal
        : e.amount ?? e.totalAmount ?? e.total,
      0
    );

    if (e.satInvoiceId) expSatIds.add(String(e.satInvoiceId).toLowerCase());
    if (e.uuid) expSatIds.add(String(e.uuid).toLowerCase());
    const amtCents = Math.round(val * 100);
    if (dateISO && amtCents > 0) {
      expDatesAndAmounts.add(`${dateISO}_${amtCents}`);
    }

    if (e.createdBy === "Agente IA (Provisional)") {
      const provKey = `${dateISO}_${amtCents}_${normalizeText(e.vendorName || e.concept || "")}`;
      if (seenProvisionalKeys.has(provKey)) {
        deduplicatedCount++;
        continue;
      }
      seenProvisionalKeys.add(provKey);
    }

    entries.push({ doc: e, source: "expense" });
  }

  for (const inv of expensesInbox) {
    if (String(inv.status || "").toLowerCase() === "cancelado") continue;
    const invIdLower = String(inv.id || "").toLowerCase();
    const invUuidLower = inv.uuid ? String(inv.uuid).toLowerCase() : "";
    if (expSatIds.has(invIdLower) || (invUuidLower && expSatIds.has(invUuidLower))) {
      deduplicatedCount++;
      continue;
    }

    const dateISO = normalizeDateToMexicoISO(inv.date || inv.createdAt);
    const val = toNumber(
      inv.subtotal !== undefined && inv.subtotal !== null && toNumber(inv.subtotal, 0) > 0
        ? inv.subtotal
        : inv.total ?? inv.amount,
      0
    );
    const amtCents = Math.round(val * 100);
    if (dateISO && amtCents > 0 && expDatesAndAmounts.has(`${dateISO}_${amtCents}`)) {
      deduplicatedCount++;
      continue;
    }

    entries.push({ doc: inv, source: "expense_inbox" });
  }

  return { entries, deduplicatedCount };
}

interface YearMonthBucket {
  revenue: number;
  costOfSales: number;
  opex: number;
  nomina: number;
  renta: number;
  marketing: number;
  servicios: number;
  otrosOpex: number;
  gastosFinancieros: number;
  impuestos: number;
  dividendos: number;
}

function emptyBucket(): YearMonthBucket {
  return {
    revenue: 0,
    costOfSales: 0,
    opex: 0,
    nomina: 0,
    renta: 0,
    marketing: 0,
    servicios: 0,
    otrosOpex: 0,
    gastosFinancieros: 0,
    impuestos: 0,
    dividendos: 0,
  };
}

function finalizeColumn(
  columnId: string,
  label: string,
  b: YearMonthBucket,
  subLabel?: string
): PnlColumnTotals {
  const grossProfit = b.revenue - b.costOfSales;
  const grossMarginPct = b.revenue > 0 ? (grossProfit / b.revenue) * 100 : 0;
  const ebitda = grossProfit - b.opex;
  const ebitdaMarginPct = b.revenue > 0 ? (ebitda / b.revenue) * 100 : 0;
  const netProfit = ebitda - b.gastosFinancieros - b.impuestos;
  const netMarginPct = b.revenue > 0 ? (netProfit / b.revenue) * 100 : 0;
  const retainedProfit = netProfit - b.dividendos;
  const retainedMarginPct = b.revenue > 0 ? (retainedProfit / b.revenue) * 100 : 0;

  return {
    columnId,
    label,
    subLabel,
    revenue: roundMoney(b.revenue),
    costOfSales: roundMoney(b.costOfSales),
    grossProfit: roundMoney(grossProfit),
    grossMarginPct: roundPct(grossMarginPct),
    opex: roundMoney(b.opex),
    opexBuckets: {
      nomina: roundMoney(b.nomina),
      renta: roundMoney(b.renta),
      marketing: roundMoney(b.marketing),
      servicios: roundMoney(b.servicios),
      otrosOpex: roundMoney(b.otrosOpex),
    },
    ebitda: roundMoney(ebitda),
    ebitdaMarginPct: roundPct(ebitdaMarginPct),
    gastosFinancieros: roundMoney(b.gastosFinancieros),
    impuestos: roundMoney(b.impuestos),
    netProfit: roundMoney(netProfit),
    netMarginPct: roundPct(netMarginPct),
    dividendos: roundMoney(b.dividendos),
    retainedProfit: roundMoney(retainedProfit),
    retainedMarginPct: roundPct(retainedMarginPct),
  };
}

function pctDelta(curr: number, prev: number): number {
  if (prev === 0) return curr > 0 ? 100 : curr < 0 ? -100 : 0;
  return roundPct(((curr - prev) / Math.abs(prev)) * 100);
}

export function computePnlStatement(
  companyId: string,
  dataset: PnlInputDataset,
  options?: PnlQueryOptions,
  referenceDate: Date = new Date()
): IntelligenceResult<PnlStatementData> {
  const mode: PnlComparisonMode = options?.mode ?? "period";
  const defaultPreset =
    mode === "monthly" || mode === "quarterly" || mode === "yoy_year"
      ? "this_year"
      : "this_month";
  const range = resolvePeriodRange(options?.period, defaultPreset, referenceDate);

  const locationNameMap: Record<string, string> = {};
  for (const loc of dataset.locations) {
    locationNameMap[loc.id] = String(loc.name || loc.Name || "Sucursal General").trim();
  }

  let selectedLocName = options?.locationName || "";
  if (options?.locationId && options.locationId !== "all" && locationNameMap[options.locationId]) {
    selectedLocName = locationNameMap[options.locationId];
  }

  const matchesLoc = (locId?: unknown, locNameCandidate?: unknown): boolean => {
    if ((!options?.locationId || options.locationId === "all") && !options?.locationName) {
      return true;
    }
    if (options?.locationId && options.locationId !== "all" && locId === options.locationId) {
      return true;
    }
    if (
      selectedLocName &&
      locNameCandidate &&
      normalizeText(locNameCandidate) === normalizeText(selectedLocName)
    ) {
      return true;
    }
    return false;
  };

  const ccLookups = buildCostCenterLookup(dataset.costCenters);
  const warnings: string[] = [];

  // Map year-month -> bucket for all data (we need previous periods for MoM/YoY/QoQ)
  const ymBuckets = new Map<string, YearMonthBucket>();
  const getOrCreateYM = (ym: string) => {
    let b = ymBuckets.get(ym);
    if (!b) {
      b = emptyBucket();
      ymBuckets.set(ym, b);
    }
    return b;
  };

  // Period-specific accumulators (filtered strictly by `range`)
  const periodBucket = emptyBucket();
  const ccTotalsInPeriod = new Map<
    string,
    { classification: Exclude<PnlClassification, "balance">; amount: number }
  >();
  const branchRevInPeriod = new Map<string, number>();

  const addRevenue = (dateISO: string, locName: string, val: number) => {
    if (!dateISO || val <= 0) return;
    const ym = dateISO.slice(0, 7);
    getOrCreateYM(ym).revenue += val;

    if (isISODateInRange(dateISO, range)) {
      periodBucket.revenue += val;
      branchRevInPeriod.set(locName, (branchRevInPeriod.get(locName) || 0) + val);
    }
  };

  // 1. Remisiones
  for (const r of dataset.remisiones) {
    const st = String(r.status || "").toLowerCase();
    if (st === "cancelada" || st === "cancelado") continue;
    if (!matchesLoc(r.locationId, r.locationName)) continue;
    const dateISO = normalizeDateToMexicoISO(r.date || r.emissionDate || r.createdAt);
    const val = toNumber(
      r.subtotal !== undefined && r.subtotal !== null && toNumber(r.subtotal, 0) > 0
        ? r.subtotal
        : r.totalAmount ?? r.total,
      0
    );
    const locName =
      (typeof r.locationId === "string" && locationNameMap[r.locationId]) ||
      String(r.locationName || "Sin Sucursal / General");
    addRevenue(dateISO, locName, val);
  }

  // 2. Facturas directas (sin remisión ni POS)
  for (const f of dataset.facturas) {
    const st = String(f.status || "").toLowerCase();
    if (st === "cancelada" || st === "cancelado") continue;
    if (f.posSaleId || f.remisionId || f.remissionId) continue;
    if (!matchesLoc(f.locationId, f.locationName)) continue;
    const dateISO = normalizeDateToMexicoISO(f.date || f.emissionDate || f.createdAt);
    const val = toNumber(
      f.subtotal !== undefined && f.subtotal !== null && toNumber(f.subtotal, 0) > 0
        ? f.subtotal
        : f.totalAmount ?? f.total,
      0
    );
    const locName =
      (typeof f.locationId === "string" && locationNameMap[f.locationId]) ||
      String(f.locationName || "Sin Sucursal / General");
    addRevenue(dateISO, locName, val);
  }

  // 3. Expenses + Expenses Inbox deduplicated
  const { entries: expenseEntries, deduplicatedCount } = deduplicateExpensesAndInbox(
    dataset.expenses,
    dataset.expensesInbox
  );
  if (deduplicatedCount > 0) {
    warnings.push(
      `Se excluyeron ${deduplicatedCount} registros duplicados entre expenses y expenses_inbox / provisionales IA.`
    );
  }

  let unassignedExpensesCount = 0;

  const recordExpenseSlice = (
    doc: RawRecord,
    dateISO: string,
    actualVal: number,
    item?: Record<string, unknown>
  ) => {
    if (!dateISO || actualVal <= 0) return;

    const itemLocId = doc.locationId || (item && item.locationId);
    const itemLocName =
      doc.locationName ||
      (typeof doc.locationId === "string" && locationNameMap[doc.locationId]) ||
      (item && item.locationName) ||
      (typeof itemLocId === "string" && locationNameMap[itemLocId]);

    if (!matchesLoc(itemLocId, itemLocName)) return;

    const { costCenterName, classification } = classifyExpenseForPnl(doc, ccLookups, item);
    if (classification === "balance") return;

    if (costCenterName === "Sin Centro de Costos Asignado" && isISODateInRange(dateISO, range)) {
      unassignedExpensesCount++;
    }

    const ym = dateISO.slice(0, 7);
    const ymB = getOrCreateYM(ym);
    const inPeriod = isISODateInRange(dateISO, range);

    const applyToBucket = (b: YearMonthBucket) => {
      if (classification === "financiero") {
        b.gastosFinancieros += actualVal;
      } else if (classification === "impuestos") {
        b.impuestos += actualVal;
      } else if (classification === "dividendos") {
        b.dividendos += actualVal;
      } else if (classification === "costo") {
        b.costOfSales += actualVal;
      } else {
        b.opex += actualVal;
        const opexB = classifyOpexBucket(costCenterName, String(doc.concept || ""));
        b[opexB] += actualVal;
      }
    };

    applyToBucket(ymB);
    if (inPeriod) {
      applyToBucket(periodBucket);
      const prevCC = ccTotalsInPeriod.get(costCenterName);
      if (prevCC) {
        prevCC.amount += actualVal;
      } else {
        ccTotalsInPeriod.set(costCenterName, {
          classification,
          amount: actualVal,
        });
      }
    }
  };

  for (const { doc } of expenseEntries) {
    const dateISO = normalizeDateToMexicoISO(doc.date || doc.createdAt);
    const docVal = toNumber(
      doc.subtotal !== undefined && doc.subtotal !== null && toNumber(doc.subtotal, 0) > 0
        ? doc.subtotal
        : doc.amount ?? doc.totalAmount ?? doc.total,
      0
    );
    if (docVal <= 0 || !dateISO) continue;

    const items = Array.isArray(doc.items) ? (doc.items as Record<string, unknown>[]) : [];
    const hasSplitItems =
      items.length > 0 && items.some((it) => it.costCenterId || it.amount || it.subtotal);

    if (hasSplitItems) {
      for (const it of items) {
        const itemVal = toNumber(
          it.subtotal ?? it.amount ?? toNumber(it.quantity, 1) * toNumber(it.unitCost, 0),
          0
        );
        if (itemVal <= 0) continue;
        recordExpenseSlice(doc, dateISO, itemVal, it);
      }
    } else {
      recordExpenseSlice(doc, dateISO, docVal);
    }
  }

  if (unassignedExpensesCount > 0) {
    warnings.push(
      `${unassignedExpensesCount} movimientos de egreso en el periodo no tienen Centro de Costos asignado y se clasificaron en OPEX general.`
    );
  }

  const sumYMs = (yms: string[]): YearMonthBucket => {
    const acc = emptyBucket();
    for (const ym of yms) {
      const b = ymBuckets.get(ym);
      if (!b) continue;
      acc.revenue += b.revenue;
      acc.costOfSales += b.costOfSales;
      acc.opex += b.opex;
      acc.nomina += b.nomina;
      acc.renta += b.renta;
      acc.marketing += b.marketing;
      acc.servicios += b.servicios;
      acc.otrosOpex += b.otrosOpex;
      acc.gastosFinancieros += b.gastosFinancieros;
      acc.impuestos += b.impuestos;
      acc.dividendos += b.dividendos;
    }
    return acc;
  };

  const summary = finalizeColumn("period_total", range.label, periodBucket);
  const columns: PnlColumnTotals[] = [];
  let comparison: PnlStatementData["comparison"] | undefined;

  // Determine anchor year/month/quarter from options or range
  const anchorParts =
    (range.endDate ? parseISODateParts(range.endDate) : null) ||
    parseISODateParts(resolvePeriodRange(undefined, "this_month", referenceDate).endDate!);
  const anchorYear = options?.period?.year ?? anchorParts!.year;
  const anchorMonth = options?.period?.month ?? anchorParts!.monthOne; // 1-12
  const anchorQuarter = options?.period?.quarter ?? Math.floor((anchorMonth - 1) / 3) + 1;

  if (mode === "period") {
    columns.push(summary);
  } else if (mode === "monthly") {
    for (let m = 1; m <= 12; m++) {
      const ym = `${anchorYear}-${String(m).padStart(2, "0")}`;
      const b = ymBuckets.get(ym) || emptyBucket();
      columns.push(finalizeColumn(`month_${m}`, `${MONTH_SHORT_ES[m - 1]} ${anchorYear}`, b));
    }
    const yms = Array.from({ length: 12 }, (_, idx) => `${anchorYear}-${String(idx + 1).padStart(2, "0")}`);
    columns.push(finalizeColumn(`year_${anchorYear}`, `Total ${anchorYear}`, sumYMs(yms)));
  } else if (mode === "quarterly") {
    for (let q = 1; q <= 4; q++) {
      const startM = (q - 1) * 3 + 1;
      const yms = [0, 1, 2].map((o) => `${anchorYear}-${String(startM + o).padStart(2, "0")}`);
      columns.push(finalizeColumn(`q_${q}`, `Q${q} ${anchorYear}`, sumYMs(yms)));
    }
  } else if (mode === "mom") {
    const prevM = anchorMonth === 1 ? 12 : anchorMonth - 1;
    const prevY = anchorMonth === 1 ? anchorYear - 1 : anchorYear;
    const currCol = finalizeColumn(
      "curr_month",
      `${MONTH_NAMES_ES[anchorMonth - 1]} ${anchorYear}`,
      ymBuckets.get(`${anchorYear}-${String(anchorMonth).padStart(2, "0")}`) || emptyBucket(),
      "Mes Actual"
    );
    const prevCol = finalizeColumn(
      "prev_month",
      `${MONTH_NAMES_ES[prevM - 1]} ${prevY}`,
      ymBuckets.get(`${prevY}-${String(prevM).padStart(2, "0")}`) || emptyBucket(),
      "Mes Anterior"
    );
    columns.push(currCol, prevCol);
    comparison = {
      currentLabel: currCol.label,
      previousLabel: prevCol.label,
      revenueDelta: roundMoney(currCol.revenue - prevCol.revenue),
      revenueDeltaPct: pctDelta(currCol.revenue, prevCol.revenue),
      grossProfitDelta: roundMoney(currCol.grossProfit - prevCol.grossProfit),
      grossProfitDeltaPct: pctDelta(currCol.grossProfit, prevCol.grossProfit),
      ebitdaDelta: roundMoney(currCol.ebitda - prevCol.ebitda),
      ebitdaDeltaPct: pctDelta(currCol.ebitda, prevCol.ebitda),
      netProfitDelta: roundMoney(currCol.netProfit - prevCol.netProfit),
      netProfitDeltaPct: pctDelta(currCol.netProfit, prevCol.netProfit),
    };
  } else if (mode === "yoy_month") {
    const prevY = anchorYear - 1;
    const currCol = finalizeColumn(
      "curr_year_month",
      `${MONTH_NAMES_ES[anchorMonth - 1]} ${anchorYear}`,
      ymBuckets.get(`${anchorYear}-${String(anchorMonth).padStart(2, "0")}`) || emptyBucket(),
      "Año Actual"
    );
    const prevCol = finalizeColumn(
      "prev_year_month",
      `${MONTH_NAMES_ES[anchorMonth - 1]} ${prevY}`,
      ymBuckets.get(`${prevY}-${String(anchorMonth).padStart(2, "0")}`) || emptyBucket(),
      "Año Anterior"
    );
    columns.push(currCol, prevCol);
    comparison = {
      currentLabel: currCol.label,
      previousLabel: prevCol.label,
      revenueDelta: roundMoney(currCol.revenue - prevCol.revenue),
      revenueDeltaPct: pctDelta(currCol.revenue, prevCol.revenue),
      grossProfitDelta: roundMoney(currCol.grossProfit - prevCol.grossProfit),
      grossProfitDeltaPct: pctDelta(currCol.grossProfit, prevCol.grossProfit),
      ebitdaDelta: roundMoney(currCol.ebitda - prevCol.ebitda),
      ebitdaDeltaPct: pctDelta(currCol.ebitda, prevCol.ebitda),
      netProfitDelta: roundMoney(currCol.netProfit - prevCol.netProfit),
      netProfitDeltaPct: pctDelta(currCol.netProfit, prevCol.netProfit),
    };
  } else if (mode === "qoq") {
    const prevQ = anchorQuarter === 1 ? 4 : anchorQuarter - 1;
    const prevY = anchorQuarter === 1 ? anchorYear - 1 : anchorYear;
    const currStart = (anchorQuarter - 1) * 3 + 1;
    const prevStart = (prevQ - 1) * 3 + 1;
    const currCol = finalizeColumn(
      "curr_q",
      `Q${anchorQuarter} ${anchorYear}`,
      sumYMs([0, 1, 2].map((o) => `${anchorYear}-${String(currStart + o).padStart(2, "0")}`)),
      "Trimestre Actual"
    );
    const prevCol = finalizeColumn(
      "prev_q",
      `Q${prevQ} ${prevY}`,
      sumYMs([0, 1, 2].map((o) => `${prevY}-${String(prevStart + o).padStart(2, "0")}`)),
      "Trimestre Anterior"
    );
    columns.push(currCol, prevCol);
    comparison = {
      currentLabel: currCol.label,
      previousLabel: prevCol.label,
      revenueDelta: roundMoney(currCol.revenue - prevCol.revenue),
      revenueDeltaPct: pctDelta(currCol.revenue, prevCol.revenue),
      grossProfitDelta: roundMoney(currCol.grossProfit - prevCol.grossProfit),
      grossProfitDeltaPct: pctDelta(currCol.grossProfit, prevCol.grossProfit),
      ebitdaDelta: roundMoney(currCol.ebitda - prevCol.ebitda),
      ebitdaDeltaPct: pctDelta(currCol.ebitda, prevCol.ebitda),
      netProfitDelta: roundMoney(currCol.netProfit - prevCol.netProfit),
      netProfitDeltaPct: pctDelta(currCol.netProfit, prevCol.netProfit),
    };
  } else if (mode === "yoy_quarter") {
    const prevY = anchorYear - 1;
    const startM = (anchorQuarter - 1) * 3 + 1;
    const currCol = finalizeColumn(
      "curr_q_yoy",
      `Q${anchorQuarter} ${anchorYear}`,
      sumYMs([0, 1, 2].map((o) => `${anchorYear}-${String(startM + o).padStart(2, "0")}`)),
      "Año Actual"
    );
    const prevCol = finalizeColumn(
      "prev_q_yoy",
      `Q${anchorQuarter} ${prevY}`,
      sumYMs([0, 1, 2].map((o) => `${prevY}-${String(startM + o).padStart(2, "0")}`)),
      "Año Anterior"
    );
    columns.push(currCol, prevCol);
    comparison = {
      currentLabel: currCol.label,
      previousLabel: prevCol.label,
      revenueDelta: roundMoney(currCol.revenue - prevCol.revenue),
      revenueDeltaPct: pctDelta(currCol.revenue, prevCol.revenue),
      grossProfitDelta: roundMoney(currCol.grossProfit - prevCol.grossProfit),
      grossProfitDeltaPct: pctDelta(currCol.grossProfit, prevCol.grossProfit),
      ebitdaDelta: roundMoney(currCol.ebitda - prevCol.ebitda),
      ebitdaDeltaPct: pctDelta(currCol.ebitda, prevCol.ebitda),
      netProfitDelta: roundMoney(currCol.netProfit - prevCol.netProfit),
      netProfitDeltaPct: pctDelta(currCol.netProfit, prevCol.netProfit),
    };
  } else if (mode === "yoy_year") {
    const prevY = anchorYear - 1;
    const currYMs = Array.from({ length: 12 }, (_, idx) => `${anchorYear}-${String(idx + 1).padStart(2, "0")}`);
    const prevYMs = Array.from({ length: 12 }, (_, idx) => `${prevY}-${String(idx + 1).padStart(2, "0")}`);
    const currCol = finalizeColumn("curr_year", `Año ${anchorYear}`, sumYMs(currYMs), "Año Actual");
    const prevCol = finalizeColumn("prev_year", `Año ${prevY}`, sumYMs(prevYMs), "Año Anterior");
    columns.push(currCol, prevCol);
    comparison = {
      currentLabel: currCol.label,
      previousLabel: prevCol.label,
      revenueDelta: roundMoney(currCol.revenue - prevCol.revenue),
      revenueDeltaPct: pctDelta(currCol.revenue, prevCol.revenue),
      grossProfitDelta: roundMoney(currCol.grossProfit - prevCol.grossProfit),
      grossProfitDeltaPct: pctDelta(currCol.grossProfit, prevCol.grossProfit),
      ebitdaDelta: roundMoney(currCol.ebitda - prevCol.ebitda),
      ebitdaDeltaPct: pctDelta(currCol.ebitda, prevCol.ebitda),
      netProfitDelta: roundMoney(currCol.netProfit - prevCol.netProfit),
      netProfitDeltaPct: pctDelta(currCol.netProfit, prevCol.netProfit),
    };
  }

  const data: PnlStatementData = {
    mode,
    summary,
    columns,
    ...(comparison ? { comparison } : {}),
  };

  if (options?.includeCostCenterBreakdown !== false) {
    data.costCenterBreakdown = Array.from(ccTotalsInPeriod.entries())
      .map(([costCenterName, info]) => ({
        costCenterName,
        classification: info.classification,
        amount: roundMoney(info.amount),
        shareOfRevenuePct:
          summary.revenue > 0 ? roundPct((info.amount / summary.revenue) * 100) : 0,
      }))
      .sort((a, b) => b.amount - a.amount);
  }

  if (options?.includeBranchBreakdown) {
    data.branchRevenueBreakdown = Array.from(branchRevInPeriod.entries())
      .map(([locationName, revenue]) => ({
        locationName,
        revenue: roundMoney(revenue),
        sharePct: summary.revenue > 0 ? roundPct((revenue / summary.revenue) * 100) : 0,
      }))
      .sort((a, b) => b.revenue - a.revenue);
  }

  const scannedDocsCount =
    dataset.remisiones.length +
    dataset.facturas.length +
    dataset.expenses.length +
    dataset.expensesInbox.length +
    dataset.costCenters.length;

  return {
    data,
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Estado de Resultados contable SIN IVA (subtotal). Excluye movimientos de balance (traspasos, pago de deuda/TC, pago IVA trasladado) y deduplica expenses vs expenses_inbox.",
      warnings,
      scannedDocsCount,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export async function loadPnlDataset(db: Firestore, companyId: string): Promise<PnlInputDataset> {
  const [locations, remisiones, facturas, expenses, expensesInbox, costCenters] = await Promise.all([
    fetchCompanyCollection(db, companyId, "locations"),
    fetchCompanyCollection(db, companyId, "remisiones"),
    fetchCompanyCollection(db, companyId, "facturas"),
    fetchCompanyCollection(db, companyId, "expenses"),
    fetchCompanyCollection(db, companyId, "expenses_inbox"),
    fetchCompanyCollection(db, companyId, "cost_centers"),
  ]);

  return { locations, remisiones, facturas, expenses, expensesInbox, costCenters };
}

export async function getPnlStatement(
  db: Firestore,
  companyId: string,
  options?: PnlQueryOptions
): Promise<IntelligenceResult<PnlStatementData>> {
  const dataset = await loadPnlDataset(db, companyId);
  return computePnlStatement(companyId, dataset, options);
}

import type { Firestore } from "firebase-admin/firestore";
import {
  addDaysISO,
  addToAgingBuckets,
  classifyAgingBucket,
  createEmptyAgingBuckets,
  daysBetweenISO,
  getMexicoTodayISO,
  isISODateInRange,
  normalizeDateToMexicoISO,
  resolvePeriodRange,
} from "./dateUtils";
import { type RawRecord, fetchCompanyCollection } from "./firestoreLoader";
import { normalizeText, roundMoney, toNumber } from "./normalize";
import type { AgingBuckets, IntelligenceResult, PeriodFilter } from "./types";

export interface AccountsPayableInputDataset {
  purchaseOrders: RawRecord[];
  purchases: RawRecord[];
  expensesInbox: RawRecord[];
  expenses: RawRecord[];
  vendors?: RawRecord[];
}

export type PayableDocType = "purchase_order" | "purchase" | "expense_inbox" | "expense";

export interface PayableDocRow {
  id: string;
  docType: PayableDocType;
  number: string;
  date: string;
  dueDate: string;
  daysOverdue: number;
  agingBucket: keyof AgingBuckets["counts"];
  vendorKey: string;
  vendorId?: string;
  vendorName: string;
  vendorRfc?: string;
  status: string;
  montoOriginal: number;
  pagado: number;
  saldoPendiente: number;
}

export interface ProviderPayableGroup {
  vendorKey: string;
  vendorId?: string;
  vendorName: string;
  vendorRfc?: string;
  totalMonto: number;
  totalPagado: number;
  totalSaldo: number;
  aging: AgingBuckets;
  byDocType: Record<PayableDocType, number>;
  documentsCount: number;
  documents: PayableDocRow[];
}

export interface AccountsPayableSummaryData {
  totalPorPagar: number;
  byDocType: {
    purchase_order: number;
    purchase: number;
    expense_inbox: number;
    expense: number;
  };
  providersCount: number;
  documentsCount: number;
  aging: AgingBuckets;
  providers: {
    vendorKey: string;
    vendorName: string;
    vendorRfc?: string;
    totalMonto: number;
    totalPagado: number;
    totalSaldo: number;
    overdueSaldo: number;
    documentsCount: number;
  }[];
}

export interface ProviderPayableDetailData {
  matchedProviders: ProviderPayableGroup[];
}

export interface AccountsPayableFilterOptions {
  period?: PeriodFilter;
  docType?: PayableDocType | "all";
  vendorSearch?: string;
  onlyOverdue?: boolean;
  limit?: number;
}

function resolveVendorIdentity(
  doc: RawRecord,
  vendorsById: Map<string, RawRecord>
): { vendorKey: string; vendorId?: string; vendorName: string; vendorRfc?: string } {
  const vendorId = typeof doc.vendorId === "string" && doc.vendorId.trim() ? doc.vendorId.trim() : undefined;
  const vendorCatalog = vendorId ? vendorsById.get(vendorId) : undefined;

  const vendorName = String(
    doc.vendorName ||
      doc.emisorName ||
      doc.providerName ||
      vendorCatalog?.name ||
      vendorCatalog?.legalName ||
      "Proveedor General"
  ).trim();
  const vendorRfc =
    String(
      doc.vendorRfc || doc.emisorRfc || vendorCatalog?.rfc || vendorCatalog?.RFC || ""
    )
      .toUpperCase()
      .trim() || undefined;

  const vendorKey = vendorRfc
    ? `rfc:${vendorRfc}`
    : vendorId
      ? `id:${vendorId}`
      : `name:${normalizeText(vendorName) || "general"}`;

  return { vendorKey, vendorId, vendorName, vendorRfc };
}

function buildConsolidatedPayables(
  dataset: AccountsPayableInputDataset,
  filters: AccountsPayableFilterOptions | undefined,
  referenceDate: Date
) {
  const todayISO = getMexicoTodayISO(referenceDate);
  const range = resolvePeriodRange(filters?.period, "all", referenceDate);

  const vendorsById = new Map<string, RawRecord>();
  for (const v of dataset.vendors || []) {
    vendorsById.set(v.id, v);
  }

  const docs: PayableDocRow[] = [];
  let docsMissingDueDate = 0;
  let deduplicatedPoCount = 0;
  let deduplicatedExpenseCount = 0;

  // Track purchaseOrderIds already referenced in active `purchases` (recepciones)
  const receivedPoIds = new Set<string>();
  for (const p of dataset.purchases) {
    const st = String(p.status || "").toLowerCase().trim();
    if (st === "cancelado" || st === "cancelada") continue;
    if (typeof p.purchaseOrderId === "string" && p.purchaseOrderId.trim()) {
      receivedPoIds.add(p.purchaseOrderId.trim());
    }
  }

  // 1. Purchase Orders (active, excluding CANCELLED, COMPLETED, and already received in purchases)
  for (const po of dataset.purchaseOrders) {
    const st = String(po.status || "").toUpperCase().trim();
    if (st === "CANCELLED" || st === "CANCELADA" || st === "CANCELADO" || st === "COMPLETED") {
      continue;
    }
    if (receivedPoIds.has(po.id)) {
      deduplicatedPoCount++;
      continue;
    }
    const total = toNumber(po.totalAmount, 0);
    const paid = toNumber(po.paidAmount, 0);
    const saldo = Math.max(0, total - paid);
    if (saldo <= 0.01) continue;

    const dateISO = normalizeDateToMexicoISO(po.date || po.createdAt);
    const explicitDue = normalizeDateToMexicoISO(po.dueDate || po.expectedDate);
    if (!explicitDue && dateISO) docsMissingDueDate++;
    const dueDate = explicitDue || (dateISO ? addDaysISO(dateISO, 30) : "");
    const agingBucket = classifyAgingBucket(dueDate, todayISO);
    const daysOverdue = dueDate ? Math.max(0, daysBetweenISO(dueDate, todayISO)) : 0;
    const vendor = resolveVendorIdentity(po, vendorsById);

    docs.push({
      id: po.id,
      docType: "purchase_order",
      number: String(po.orderNumber || `OC-${po.id.slice(0, 6)}`),
      date: dateISO,
      dueDate,
      daysOverdue,
      agingBucket,
      ...vendor,
      status: String(po.status || "SENT"),
      montoOriginal: roundMoney(total),
      pagado: roundMoney(paid),
      saldoPendiente: roundMoney(saldo),
    });
  }

  // 2. Purchases (Recepciones)
  for (const p of dataset.purchases) {
    const st = String(p.status || "").toLowerCase().trim();
    if (st === "cancelado" || st === "cancelada" || st === "paid") continue;

    const total = toNumber(p.totalCost ?? p.totalAmount, 0);
    const paid = toNumber(p.paidAmount, 0);
    const saldo = Math.max(0, total - paid);
    if (saldo <= 0.01) continue;

    const dateISO = normalizeDateToMexicoISO(p.date || p.createdAt);
    const explicitDue = normalizeDateToMexicoISO(p.dueDate);
    if (!explicitDue && dateISO) docsMissingDueDate++;
    const dueDate = explicitDue || (dateISO ? addDaysISO(dateISO, 30) : "");
    const agingBucket = classifyAgingBucket(dueDate, todayISO);
    const daysOverdue = dueDate ? Math.max(0, daysBetweenISO(dueDate, todayISO)) : 0;
    const vendor = resolveVendorIdentity(p, vendorsById);

    docs.push({
      id: p.id,
      docType: "purchase",
      number: p.invoiceNumber
        ? `REC-${p.invoiceNumber}`
        : `REC-${p.id.slice(0, 6).toUpperCase()}`,
      date: dateISO,
      dueDate,
      daysOverdue,
      agingBucket,
      ...vendor,
      status: String(p.status || "COMPLETED"),
      montoOriginal: roundMoney(total),
      pagado: roundMoney(paid),
      saldoPendiente: roundMoney(saldo),
    });
  }

  // 3. Expenses Inbox (deduplicated by uuid)
  const seenInboxUuids = new Set<string>();
  const inboxIdsAndUuids = new Set<string>();
  const inboxDatesAndAmounts = new Set<string>();

  for (const inv of dataset.expensesInbox) {
    const uuid = typeof inv.uuid === "string" && inv.uuid.trim() ? inv.uuid.toLowerCase().trim() : "";
    if (uuid) {
      if (seenInboxUuids.has(uuid)) {
        deduplicatedExpenseCount++;
        continue;
      }
      seenInboxUuids.add(uuid);
      inboxIdsAndUuids.add(uuid);
    }
    inboxIdsAndUuids.add(inv.id.toLowerCase());

    const dateISO = normalizeDateToMexicoISO(inv.date || inv.createdAt);
    const total = toNumber(inv.total ?? inv.amount, 0);
    const amtCents = Math.round(total * 100);
    if (dateISO && amtCents > 0) {
      inboxDatesAndAmounts.add(`${dateISO}_${amtCents}`);
    }

    const st = String(inv.status || "").toLowerCase().trim();
    if (st === "paid" || st === "reconciled" || st === "cancelado" || st === "cancelada" || inv.reconciled === true) {
      continue;
    }

    const paid = toNumber(inv.paidAmount, 0);
    const saldo = Math.max(0, total - paid);
    if (saldo <= 0.01) continue;

    const explicitDue = normalizeDateToMexicoISO(inv.dueDate);
    if (!explicitDue && dateISO) docsMissingDueDate++;
    const dueDate = explicitDue || (dateISO ? addDaysISO(dateISO, 30) : "");
    const agingBucket = classifyAgingBucket(dueDate, todayISO);
    const daysOverdue = dueDate ? Math.max(0, daysBetweenISO(dueDate, todayISO)) : 0;
    const vendor = resolveVendorIdentity(inv, vendorsById);

    docs.push({
      id: inv.id,
      docType: "expense_inbox",
      number: inv.folio
        ? String(inv.folio)
        : uuid
          ? `XML-${uuid.slice(0, 8).toUpperCase()}`
          : `EXP-${inv.id.slice(0, 6).toUpperCase()}`,
      date: dateISO,
      dueDate,
      daysOverdue,
      agingBucket,
      ...vendor,
      status: String(inv.status || "pending"),
      montoOriginal: roundMoney(total),
      pagado: roundMoney(paid),
      saldoPendiente: roundMoney(saldo),
    });
  }

  // 4. Expenses (manual/provisional, excluding paid/reconciled/cancelled and linked to expenses_inbox)
  const seenProvisionalKeys = new Set<string>();
  for (const exp of dataset.expenses) {
    const st = String(exp.status || "").toLowerCase().trim();
    if (st === "paid" || st === "reconciled" || st === "cancelado" || st === "cancelada" || exp.reconciled === true) {
      continue;
    }

    const satRef = String(exp.satInvoiceId || exp.uuid || "").toLowerCase().trim();
    if (satRef && inboxIdsAndUuids.has(satRef)) {
      deduplicatedExpenseCount++;
      continue;
    }

    const dateISO = normalizeDateToMexicoISO(exp.date || exp.createdAt);
    const total = toNumber(exp.amount ?? exp.total, 0);
    const amtCents = Math.round(total * 100);
    if (dateISO && amtCents > 0 && inboxDatesAndAmounts.has(`${dateISO}_${amtCents}`)) {
      deduplicatedExpenseCount++;
      continue;
    }

    if (exp.createdBy === "Agente IA (Provisional)") {
      const provKey = `${dateISO}_${amtCents}_${normalizeText(exp.vendorName || exp.concept || "")}`;
      if (seenProvisionalKeys.has(provKey)) {
        deduplicatedExpenseCount++;
        continue;
      }
      seenProvisionalKeys.add(provKey);
    }

    const paid = toNumber(exp.paidAmount, 0);
    const saldo = Math.max(0, total - paid);
    if (saldo <= 0.01) continue;

    const explicitDue = normalizeDateToMexicoISO(exp.dueDate);
    if (!explicitDue && dateISO) docsMissingDueDate++;
    const dueDate = explicitDue || (dateISO ? addDaysISO(dateISO, 30) : "");
    const agingBucket = classifyAgingBucket(dueDate, todayISO);
    const daysOverdue = dueDate ? Math.max(0, daysBetweenISO(dueDate, todayISO)) : 0;
    const vendor = resolveVendorIdentity(exp, vendorsById);

    docs.push({
      id: exp.id,
      docType: "expense",
      number: String(exp.documentNumber || exp.folio || `GAS-${exp.id.slice(0, 6).toUpperCase()}`),
      date: dateISO,
      dueDate,
      daysOverdue,
      agingBucket,
      ...vendor,
      status: String(exp.status || "pending"),
      montoOriginal: roundMoney(total),
      pagado: roundMoney(paid),
      saldoPendiente: roundMoney(saldo),
    });
  }

  const filteredDocs = docs.filter((doc) => {
    if (filters?.docType && filters.docType !== "all" && doc.docType !== filters.docType) {
      return false;
    }
    if (!isISODateInRange(doc.date, range)) return false;
    if (filters?.onlyOverdue && doc.daysOverdue <= 0) return false;
    if (filters?.vendorSearch) {
      const q = normalizeText(filters.vendorSearch);
      const nameMatch = normalizeText(doc.vendorName).includes(q);
      const rfcMatch = doc.vendorRfc ? normalizeText(doc.vendorRfc).includes(q) : false;
      if (!nameMatch && !rfcMatch) return false;
    }
    return true;
  });

  // Group by vendorKey
  const byVendor = new Map<string, PayableDocRow[]>();
  for (const doc of filteredDocs) {
    const arr = byVendor.get(doc.vendorKey) || [];
    arr.push(doc);
    byVendor.set(doc.vendorKey, arr);
  }

  const providerGroups: ProviderPayableGroup[] = [];
  for (const [vendorKey, vDocs] of byVendor.entries()) {
    const first = vDocs[0];
    const aging = createEmptyAgingBuckets();
    const byDocType: Record<PayableDocType, number> = {
      purchase_order: 0,
      purchase: 0,
      expense_inbox: 0,
      expense: 0,
    };

    let totalMonto = 0;
    let totalPagado = 0;
    let totalSaldo = 0;

    for (const d of vDocs) {
      totalMonto += d.montoOriginal;
      totalPagado += d.pagado;
      totalSaldo += d.saldoPendiente;
      byDocType[d.docType] = roundMoney(byDocType[d.docType] + d.saldoPendiente);
      addToAgingBuckets(aging, d.agingBucket, d.saldoPendiente);
    }

    providerGroups.push({
      vendorKey,
      vendorId: first.vendorId,
      vendorName: first.vendorName,
      vendorRfc: first.vendorRfc,
      totalMonto: roundMoney(totalMonto),
      totalPagado: roundMoney(totalPagado),
      totalSaldo: roundMoney(totalSaldo),
      aging,
      byDocType,
      documentsCount: vDocs.length,
      documents: [...vDocs].sort((a, b) => b.date.localeCompare(a.date)),
    });
  }

  providerGroups.sort((a, b) => b.totalSaldo - a.totalSaldo);

  return {
    filteredDocs,
    providerGroups,
    range,
    docsMissingDueDate,
    deduplicatedPoCount,
    deduplicatedExpenseCount,
  };
}

export function computeAccountsPayableSummary(
  companyId: string,
  dataset: AccountsPayableInputDataset,
  filters?: AccountsPayableFilterOptions,
  referenceDate: Date = new Date()
): IntelligenceResult<AccountsPayableSummaryData> {
  const {
    providerGroups,
    range,
    docsMissingDueDate,
    deduplicatedPoCount,
    deduplicatedExpenseCount,
  } = buildConsolidatedPayables(dataset, filters, referenceDate);

  let totalPorPagar = 0;
  let documentsCount = 0;
  const byDocType = {
    purchase_order: 0,
    purchase: 0,
    expense_inbox: 0,
    expense: 0,
  };
  const totalAging = createEmptyAgingBuckets();

  for (const pg of providerGroups) {
    totalPorPagar += pg.totalSaldo;
    documentsCount += pg.documentsCount;
    byDocType.purchase_order = roundMoney(byDocType.purchase_order + pg.byDocType.purchase_order);
    byDocType.purchase = roundMoney(byDocType.purchase + pg.byDocType.purchase);
    byDocType.expense_inbox = roundMoney(byDocType.expense_inbox + pg.byDocType.expense_inbox);
    byDocType.expense = roundMoney(byDocType.expense + pg.byDocType.expense);
    for (const d of pg.documents) {
      addToAgingBuckets(totalAging, d.agingBucket, d.saldoPendiente);
    }
  }

  const warnings: string[] = [];
  if (deduplicatedPoCount > 0) {
    warnings.push(
      `${deduplicatedPoCount} órdenes de compra ya recepcionadas en \`purchases\` fueron excluidas para evitar doble conteo.`
    );
  }
  if (deduplicatedExpenseCount > 0) {
    warnings.push(
      `${deduplicatedExpenseCount} registros duplicados entre \`expenses\` y \`expenses_inbox\` fueron excluidos.`
    );
  }
  if (docsMissingDueDate > 0) {
    warnings.push(
      `${docsMissingDueDate} documentos sin fecha de vencimiento explícita usaron plazo estándar de 30 días para antigüedad.`
    );
  }

  const limit = Math.min(Math.max(filters?.limit ?? 30, 1), 200);

  return {
    data: {
      totalPorPagar: roundMoney(totalPorPagar),
      byDocType,
      providersCount: providerGroups.length,
      documentsCount,
      aging: totalAging,
      providers: providerGroups.slice(0, limit).map((pg) => ({
        vendorKey: pg.vendorKey,
        vendorName: pg.vendorName,
        vendorRfc: pg.vendorRfc,
        totalMonto: pg.totalMonto,
        totalPagado: pg.totalPagado,
        totalSaldo: pg.totalSaldo,
        overdueSaldo: roundMoney(
          pg.aging.days_1_30 + pg.aging.days_31_60 + pg.aging.days_61_90 + pg.aging.over_90
        ),
        documentsCount: pg.documentsCount,
      })),
    },
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Cuentas por Pagar consolidadas con IVA en MXN: purchase_orders activas (no canceladas/completadas ni ya recepcionadas) + purchases + expenses_inbox + expenses (deduplicados por UUID/satInvoiceId y fecha+monto).",
      warnings,
      scannedDocsCount:
        dataset.purchaseOrders.length +
        dataset.purchases.length +
        dataset.expensesInbox.length +
        dataset.expenses.length,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export function computeProviderPayableDetail(
  companyId: string,
  dataset: AccountsPayableInputDataset,
  query: { vendorId?: string; vendorSearch?: string; docType?: PayableDocType | "all"; onlyOverdue?: boolean },
  referenceDate: Date = new Date()
): IntelligenceResult<ProviderPayableDetailData> {
  const { providerGroups, range, docsMissingDueDate } = buildConsolidatedPayables(
    dataset,
    {
      vendorSearch: query.vendorSearch,
      docType: query.docType,
      onlyOverdue: query.onlyOverdue,
    },
    referenceDate
  );

  const matchedProviders = query.vendorId
    ? providerGroups.filter((p) => p.vendorId === query.vendorId || p.vendorKey === query.vendorId)
    : providerGroups;

  const warnings: string[] = [];
  if (docsMissingDueDate > 0) {
    warnings.push(
      `${docsMissingDueDate} documentos sin dueDate usaron plazo estándar de 30 días para antigüedad.`
    );
  }

  return {
    data: {
      matchedProviders: matchedProviders.slice(0, 10),
    },
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Detalle de Cuentas por Pagar por proveedor en MXN con IVA, consolidando OC, recepciones, CFDIs SAT y gastos pendientes.",
      warnings,
      scannedDocsCount:
        dataset.purchaseOrders.length +
        dataset.purchases.length +
        dataset.expensesInbox.length +
        dataset.expenses.length,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export async function loadAccountsPayableDataset(
  db: Firestore,
  companyId: string
): Promise<AccountsPayableInputDataset> {
  const [purchaseOrders, purchases, expensesInbox, expenses, vendors] = await Promise.all([
    fetchCompanyCollection(db, companyId, "purchase_orders"),
    fetchCompanyCollection(db, companyId, "purchases"),
    fetchCompanyCollection(db, companyId, "expenses_inbox"),
    fetchCompanyCollection(db, companyId, "expenses"),
    fetchCompanyCollection(db, companyId, "vendors"),
  ]);

  return { purchaseOrders, purchases, expensesInbox, expenses, vendors };
}

export async function getAccountsPayableSummary(
  db: Firestore,
  companyId: string,
  filters?: AccountsPayableFilterOptions
): Promise<IntelligenceResult<AccountsPayableSummaryData>> {
  const dataset = await loadAccountsPayableDataset(db, companyId);
  return computeAccountsPayableSummary(companyId, dataset, filters);
}

export async function getProviderPayableDetail(
  db: Firestore,
  companyId: string,
  query: { vendorId?: string; vendorSearch?: string; docType?: PayableDocType | "all"; onlyOverdue?: boolean }
): Promise<IntelligenceResult<ProviderPayableDetailData>> {
  const dataset = await loadAccountsPayableDataset(db, companyId);
  return computeProviderPayableDetail(companyId, dataset, query);
}

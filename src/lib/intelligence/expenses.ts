import type { Firestore } from "firebase-admin/firestore";
import { isISODateInRange, normalizeDateToMexicoISO, resolvePeriodRange } from "./dateUtils";
import { type RawRecord, fetchCompanyCollection } from "./firestoreLoader";
import { normalizeText, roundMoney, toNumber } from "./normalize";
import {
  type PnlClassification,
  buildCostCenterLookup,
  classifyExpenseForPnl,
  deduplicateExpensesAndInbox,
} from "./pnl";
import type { IntelligenceResult, PeriodFilter } from "./types";

export interface ExpensesInputDataset {
  expenses: RawRecord[];
  expensesInbox: RawRecord[];
  costCenters: RawRecord[];
  locations: RawRecord[];
}

export interface ExpensesListOptions {
  period?: PeriodFilter;
  costCenterId?: string;
  costCenterName?: string;
  pnlClassification?: PnlClassification | "all";
  vendorSearch?: string;
  locationId?: string;
  fiscalStatus?: "all" | "provisional" | "non_deductible" | "pending_fiscal" | "formal";
  paymentStatus?: "all" | "paid" | "partial" | "pending";
  limit?: number;
  offset?: number;
}

export interface ExpenseRecordRow {
  id: string;
  source: "expense" | "expense_inbox";
  folio: string;
  uuid?: string;
  date: string;
  vendorName: string;
  vendorRfc?: string;
  concept: string;
  accountId: string | null;
  accountCode: string | null;
  accountName: string | null;
  costCenterId: string | null;
  costCenterName: string;
  pnlClassification: PnlClassification;
  locationName: string;
  totalConIva: number;
  subtotalSinIva: number;
  paidAmount: number;
  pendingBalance: number;
  paymentStatus: "paid" | "partial" | "pending";
  fiscalFlags: {
    isProvisional: boolean;
    isNonDeductible: boolean;
    isPendingFiscalInvoice: boolean;
  };
}

export interface ExpensesListData {
  totalMatched: number;
  summary: {
    totalAmountConIva: number;
    totalSubtotalSinIva: number;
    totalPaid: number;
    totalPending: number;
  };
  items: ExpenseRecordRow[];
}

export function computeExpensesAndCostsList(
  companyId: string,
  dataset: ExpensesInputDataset,
  options?: ExpensesListOptions,
  referenceDate: Date = new Date()
): IntelligenceResult<ExpensesListData> {
  const range = resolvePeriodRange(options?.period, "this_month", referenceDate);
  const ccLookups = buildCostCenterLookup(dataset.costCenters);
  const locationMap: Record<string, string> = {};
  for (const l of dataset.locations) {
    locationMap[l.id] = String(l.name || l.Name || "Sucursal General").trim();
  }

  const { entries, deduplicatedCount } = deduplicateExpensesAndInbox(
    dataset.expenses,
    dataset.expensesInbox
  );
  const warnings: string[] = [];
  if (deduplicatedCount > 0) {
    warnings.push(
      `Se excluyeron ${deduplicatedCount} registros duplicados entre expenses y expenses_inbox.`
    );
  }

  const matched: ExpenseRecordRow[] = [];

  for (const { doc, source } of entries) {
    const dateISO = normalizeDateToMexicoISO(doc.date || doc.createdAt);
    if (!dateISO || !isISODateInRange(dateISO, range)) continue;

    if (options?.locationId && options.locationId !== "all") {
      if (String(doc.locationId || "") !== options.locationId) continue;
    }

    const totalConIva =
      source === "expense_inbox"
        ? toNumber(doc.total ?? doc.amount, 0)
        : toNumber(doc.amount ?? doc.totalAmount ?? doc.total, 0);
    const rawSub = toNumber(doc.subtotal, 0);
    const subtotalSinIva = rawSub > 0 ? rawSub : totalConIva;
    const paidAmount = toNumber(doc.paidAmount, 0);
    const statusLower = String(doc.status || "").toLowerCase();
    const isPaid =
      statusLower === "paid" ||
      statusLower === "reconciled" ||
      doc.reconciled === true ||
      (totalConIva > 0 && paidAmount >= totalConIva - 0.01);
    const pendingBalance = isPaid ? 0 : Math.max(0, totalConIva - paidAmount);
    const payStatus: "paid" | "partial" | "pending" = isPaid
      ? "paid"
      : paidAmount > 0.01
        ? "partial"
        : "pending";

    if (options?.paymentStatus && options.paymentStatus !== "all" && payStatus !== options.paymentStatus) {
      continue;
    }

    const isProvisional = Boolean(
      doc.isProvisional ||
        (typeof doc.documentNumber === "string" && doc.documentNumber.startsWith("PROV-"))
    );
    const isNonDeductible = Boolean(doc.isNonDeductible);
    const isPendingFiscalInvoice = Boolean(doc.isPendingFiscalInvoice);

    if (options?.fiscalStatus && options.fiscalStatus !== "all") {
      if (options.fiscalStatus === "provisional" && !isProvisional) continue;
      if (options.fiscalStatus === "non_deductible" && !isNonDeductible) continue;
      if (options.fiscalStatus === "pending_fiscal" && !isPendingFiscalInvoice) continue;
      if (
        options.fiscalStatus === "formal" &&
        (isProvisional || isNonDeductible || isPendingFiscalInvoice)
      ) {
        continue;
      }
    }

    const vendorName = String(
      doc.vendorName || doc.emisorName || doc.providerName || "Proveedor General"
    ).trim();
    const vendorRfc = String(doc.vendorRfc || doc.emisorRfc || "").trim() || undefined;
    if (options?.vendorSearch) {
      const q = normalizeText(options.vendorSearch);
      const vNorm = normalizeText(vendorName);
      const rfcNorm = normalizeText(vendorRfc || "");
      const conceptNorm = normalizeText(doc.concept || "");
      if (!vNorm.includes(q) && !rfcNorm.includes(q) && !conceptNorm.includes(q)) continue;
    }

    const { costCenterName, classification } = classifyExpenseForPnl(doc, ccLookups);

    if (
      options?.pnlClassification &&
      options.pnlClassification !== "all" &&
      classification !== options.pnlClassification
    ) {
      continue;
    }

    if (options?.costCenterId) {
      if (String(doc.costCenterId || "") !== options.costCenterId) continue;
    }
    if (options?.costCenterName) {
      if (!normalizeText(costCenterName).includes(normalizeText(options.costCenterName))) continue;
    }

    const folio = String(
      doc.folio ||
        doc.documentNumber ||
        doc.invoiceNumber ||
        (doc.uuid ? `XML-${String(doc.uuid).slice(0, 8).toUpperCase()}` : doc.id.slice(0, 8))
    );

    matched.push({
      id: doc.id,
      source,
      folio,
      uuid: typeof doc.uuid === "string" ? doc.uuid : undefined,
      date: dateISO,
      vendorName,
      vendorRfc,
      concept: String(doc.concept || doc.description || "Sin concepto"),
      accountId: typeof doc.accountId === "string" && doc.accountId ? doc.accountId : null,
      accountCode: typeof doc.accountCode === "string" && doc.accountCode ? doc.accountCode : null,
      accountName: typeof doc.accountName === "string" && doc.accountName ? doc.accountName : null,
      costCenterId: typeof doc.costCenterId === "string" && doc.costCenterId ? doc.costCenterId : null,
      costCenterName,
      pnlClassification: classification,
      locationName:
        (typeof doc.locationId === "string" && locationMap[doc.locationId]) ||
        String(doc.locationName || "General"),
      totalConIva: roundMoney(totalConIva),
      subtotalSinIva: roundMoney(subtotalSinIva),
      paidAmount: roundMoney(paidAmount),
      pendingBalance: roundMoney(pendingBalance),
      paymentStatus: payStatus,
      fiscalFlags: {
        isProvisional,
        isNonDeductible,
        isPendingFiscalInvoice,
      },
    });
  }

  matched.sort((a, b) => b.date.localeCompare(a.date));

  const limit = Math.min(Math.max(options?.limit ?? 30, 1), 100);
  const offset = Math.max(options?.offset ?? 0, 0);

  const totalAmountConIva = matched.reduce((s, i) => s + i.totalConIva, 0);
  const totalSubtotalSinIva = matched.reduce((s, i) => s + i.subtotalSinIva, 0);
  const totalPaid = matched.reduce((s, i) => s + i.paidAmount, 0);
  const totalPending = matched.reduce((s, i) => s + i.pendingBalance, 0);

  return {
    data: {
      totalMatched: matched.length,
      summary: {
        totalAmountConIva: roundMoney(totalAmountConIva),
        totalSubtotalSinIva: roundMoney(totalSubtotalSinIva),
        totalPaid: roundMoney(totalPaid),
        totalPending: roundMoney(totalPending),
      },
      items: matched.slice(offset, offset + limit),
    },
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Incluye tanto totalConIva como subtotalSinIva por registro. Deduplicado entre expenses y expenses_inbox por satInvoiceId/uuid y fecha+monto.",
      warnings,
      scannedDocsCount: dataset.expenses.length + dataset.expensesInbox.length,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export async function listExpensesAndCosts(
  db: Firestore,
  companyId: string,
  options?: ExpensesListOptions
): Promise<IntelligenceResult<ExpensesListData>> {
  const [expenses, expensesInbox, costCenters, locations] = await Promise.all([
    fetchCompanyCollection(db, companyId, "expenses"),
    fetchCompanyCollection(db, companyId, "expenses_inbox"),
    fetchCompanyCollection(db, companyId, "cost_centers"),
    fetchCompanyCollection(db, companyId, "locations"),
  ]);

  return computeExpensesAndCostsList(
    companyId,
    { expenses, expensesInbox, costCenters, locations },
    options
  );
}

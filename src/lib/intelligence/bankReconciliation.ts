import crypto from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { findBankAccountingAccount, isCreditAccount } from "../../types/bank";
import { parseCfdiItems } from "../cfdi/parseInvoiceItems";
import { cleanText, formatDateDDMMYY, normalizeDate } from "../services/bankTransactionMatcher";
import {
  applyTransferAmbiguityGuards,
  computeRealCfdiVatSplit,
  detectGatewaySettlement,
  findGatewayOrTpvBatchMatch,
  scoreDocumentCandidate,
  scoreTransferCandidate,
  shouldSurfaceDocumentCandidate,
  type BatchCandidateDoc,
  type GatewayBatchSuggestion,
} from "../services/reconciliationMatchingCore";
import {
  daysBetweenISO,
  getMexicoTodayISO,
  isISODateInRange,
  resolvePeriodRange,
} from "./dateUtils";
import {
  clearIntelligenceCache,
  fetchBankAccountTransactions,
  fetchCompanyCollection,
  type RawRecord,
} from "./firestoreLoader";
import { normalizeText, roundMoney, toNumber } from "./normalize";
import type { IntelligenceResult, PeriodFilter } from "./types";

const CANCELLED_STATUSES = new Set(["cancelado", "cancelada", "cancelled"]);

function isCancelledStatus(status: unknown): boolean {
  return CANCELLED_STATUSES.has(String(status || "").trim().toLowerCase());
}

function isCardPaymentMethod(method: unknown): boolean {
  if (!method || typeof method !== "string") return false;
  const clean = method
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim();
  return (
    clean.includes("tarjeta") ||
    clean.includes("debito") ||
    clean.includes("débito") ||
    clean.includes("credito") ||
    clean.includes("crédito") ||
    clean.includes("terminal") ||
    clean.includes("amex") ||
    clean.includes("american express") ||
    clean.includes("tpv")
  );
}

function buildResult<T>(
  companyId: string,
  data: T,
  scannedDocsCount: number,
  warnings: string[] = [],
  appliedRange?: IntelligenceResult<T>["metadata"]["appliedRange"]
): IntelligenceResult<T> {
  return {
    data,
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: appliedRange || resolvePeriodRange({ preset: "all" }),
      taxCriteria:
        "Conciliación bancaria sobre movimientos reales de bankAccounts en MXN (validación determinista y pólizas en servidor).",
      warnings,
      scannedDocsCount,
      generatedAt: new Date().toISOString(),
    },
  };
}

function resolveAccountName(acc: RawRecord): string {
  return String(acc.name || acc.Name || "Cuenta sin nombre").trim();
}

async function allocateNextExpenseSequence(
  db: Firestore,
  companyId: string
): Promise<{ formatted: string; number: number }> {
  const counterRef = db
    .collection("companies")
    .doc(companyId)
    .collection("counters")
    .doc("sequences");

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(counterRef);
    const currentVal =
      snap.exists && snap.data()?.gastos !== undefined ? Number(snap.data()?.gastos || 0) : 0;
    const nextVal = currentVal + 1;
    transaction.set(counterRef, { gastos: nextVal }, { merge: true });
    return {
      formatted: `GAS-${String(nextVal).padStart(5, "0")}`,
      number: nextVal,
    };
  });
}

async function adjustDocNumericField(
  docRef: FirebaseFirestore.DocumentReference,
  fieldName: string,
  delta: number
): Promise<boolean> {
  if (!Number.isFinite(delta) || delta === 0) return false;
  const snap = await docRef.get();
  if (!snap.exists) return false;
  const current = toNumber(snap.data()?.[fieldName], 0);
  await docRef.update({
    [fieldName]: roundMoney(current + delta),
  });
  return true;
}

function findVatInputAccount(accountingAccounts: RawRecord[]): RawRecord | null {
  const match = accountingAccounts.find(
    (a) => String(a.code || "").startsWith("118") && toNumber(a.level, 0) >= 2
  );
  return match || null;
}

function getTxIsoDate(tx: RawRecord): string {
  return normalizeDate(tx.date ?? tx.createdAt, "");
}

// ---------------------------------------------------------------------------
// 1. list_bank_accounts
// ---------------------------------------------------------------------------

export interface BankAccountSummaryRow {
  id: string;
  name: string;
  type: string;
  currency: string;
  isCredit: boolean;
  initialBalance: number;
  storedBalance: number | null;
  computedBalance: number;
  transactionsCount: number;
  pendingCount: number;
  reconciledCount: number;
  pendingInflowsTotal: number;
  pendingOutflowsTotal: number;
  lastTransactionDate: string | null;
  lastSync: string | null;
  syncProvider: string | null;
  accountingAccountId: string | null;
}

export interface ListBankAccountsData {
  accounts: BankAccountSummaryRow[];
  summary: {
    totalAccounts: number;
    totalTransactions: number;
    totalPendingTransactions: number;
    totalReconciledTransactions: number;
    liquidCashBalance: number;
    creditAccountsBalance: number;
    netConsolidatedBalance: number;
  };
}

export async function listBankAccounts(
  db: Firestore,
  companyId: string,
  options?: { includeCredit?: boolean }
): Promise<IntelligenceResult<ListBankAccountsData>> {
  const [rawAccounts, ledgerAccounts] = await Promise.all([
    fetchCompanyCollection(db, companyId, "bankAccounts", 0),
    fetchCompanyCollection(db, companyId, "accounts"),
  ]);

  let scanned = rawAccounts.length + ledgerAccounts.length;
  const includeCredit = options?.includeCredit ?? true;

  const txEntries = await Promise.all(
    rawAccounts.map(async (acc) => ({
      acc,
      txs: await fetchBankAccountTransactions(db, companyId, acc.id, 0),
    }))
  );

  const rows: BankAccountSummaryRow[] = [];
  let totalTransactions = 0;
  let totalPendingTransactions = 0;
  let totalReconciledTransactions = 0;
  let liquidCashBalance = 0;
  let creditAccountsBalance = 0;

  for (const { acc, txs } of txEntries) {
    scanned += txs.length;
    const credit = isCreditAccount(acc);
    if (!includeCredit && credit) continue;

    const initialBalance = roundMoney(toNumber(acc.initialBalance, 0));
    let sumTxs = 0;
    let pendingCount = 0;
    let reconciledCount = 0;
    let pendingInflowsTotal = 0;
    let pendingOutflowsTotal = 0;
    let lastTransactionDate: string | null = null;

    for (const tx of txs) {
      const amt = toNumber(tx.amount, 0);
      sumTxs += amt;
      if (tx.reconciled === true) {
        reconciledCount++;
      } else {
        pendingCount++;
        if (amt >= 0) pendingInflowsTotal += amt;
        else pendingOutflowsTotal += Math.abs(amt);
      }
      const dIso = getTxIsoDate(tx);
      if (/^\d{4}-\d{2}-\d{2}$/.test(dIso) && (!lastTransactionDate || dIso > lastTransactionDate)) {
        lastTransactionDate = dIso;
      }
    }

    const computedBalance = roundMoney(initialBalance + sumTxs);
    const storedBalance = acc.balance !== undefined ? roundMoney(toNumber(acc.balance, 0)) : null;
    const ledgerAcc = findBankAccountingAccount(acc, ledgerAccounts);

    totalTransactions += txs.length;
    totalPendingTransactions += pendingCount;
    totalReconciledTransactions += reconciledCount;

    if (credit) creditAccountsBalance = roundMoney(creditAccountsBalance + computedBalance);
    else liquidCashBalance = roundMoney(liquidCashBalance + computedBalance);

    rows.push({
      id: acc.id,
      name: resolveAccountName(acc),
      type: String(acc.type || (credit ? "credit" : "bank")),
      currency: String(acc.currency || acc.CurrencyCode || "MXN"),
      isCredit: credit,
      initialBalance,
      storedBalance,
      computedBalance,
      transactionsCount: txs.length,
      pendingCount,
      reconciledCount,
      pendingInflowsTotal: roundMoney(pendingInflowsTotal),
      pendingOutflowsTotal: roundMoney(pendingOutflowsTotal),
      lastTransactionDate,
      lastSync: acc.lastSync ? String(acc.lastSync) : null,
      syncProvider: acc.syncProvider ? String(acc.syncProvider) : null,
      accountingAccountId: ledgerAcc?.id ? String(ledgerAcc.id) : null,
    });
  }

  rows.sort((a, b) => a.name.localeCompare(b.name, "es"));

  return buildResult(
    companyId,
    {
      accounts: rows,
      summary: {
        totalAccounts: rows.length,
        totalTransactions,
        totalPendingTransactions,
        totalReconciledTransactions,
        liquidCashBalance,
        creditAccountsBalance,
        netConsolidatedBalance: roundMoney(liquidCashBalance + creditAccountsBalance),
      },
    },
    scanned
  );
}

// ---------------------------------------------------------------------------
// 2. list_bank_transactions
// ---------------------------------------------------------------------------

export interface ListBankTransactionsOptions {
  bankAccountId?: string;
  bankAccountName?: string;
  status?: "pending" | "reconciled" | "all";
  direction?: "income" | "expense" | "all";
  period?: PeriodFilter;
  search?: string;
  minAmount?: number;
  maxAmount?: number;
  limit?: number;
}

export interface BankTransactionRow {
  id: string;
  bankAccountId: string;
  bankAccountName: string;
  date: string;
  dateDisplay: string;
  concept: string;
  reference: string;
  amount: number;
  absAmount: number;
  direction: "income" | "expense";
  type: string;
  reconciled: boolean;
  reconcileType: string | null;
  matchedDocumentId: string | null;
  matchedDocumentIds: string[];
  matchedDocumentNumbers: string[];
  matchedDocumentType: string | null;
  matchedAccountId: string | null;
  matchedAt: string | null;
  aiSuggestedAction: string | null;
  aiMatchReason: string | null;
  aiConfidenceScore: number | null;
}

export interface BankAccountCoverageInfo {
  bankAccountId: string;
  bankAccountName: string;
  syncProvider: string | null;
  lastSync: string | null;
  earliestTransactionDate: string | null;
  latestTransactionDate: string | null;
  totalTransactionsInAccount: number;
}

export interface ListBankTransactionsData {
  transactions: BankTransactionRow[];
  totalMatched: number;
  returnedCount: number;
  totals: {
    inflows: number;
    outflows: number;
    net: number;
  };
  coverage: {
    accounts: BankAccountCoverageInfo[];
    note: string;
  };
}

export async function listBankTransactions(
  db: Firestore,
  companyId: string,
  options?: ListBankTransactionsOptions
): Promise<IntelligenceResult<ListBankTransactionsData>> {
  const bankAccounts = await fetchCompanyCollection(db, companyId, "bankAccounts", 0);
  let targetAccounts = bankAccounts;

  if (options?.bankAccountId) {
    targetAccounts = bankAccounts.filter((a) => a.id === options.bankAccountId);
  } else if (options?.bankAccountName) {
    const q = normalizeText(options.bankAccountName);
    targetAccounts = bankAccounts.filter((a) => normalizeText(resolveAccountName(a)).includes(q));
  }

  const warnings: string[] = [];
  if ((options?.bankAccountId || options?.bankAccountName) && targetAccounts.length === 0) {
    warnings.push("No se encontró la cuenta bancaria solicitada.");
  }

  const appliedRange = options?.period ? resolvePeriodRange(options.period, "this_month") : undefined;
  const statusFilter = options?.status || "pending";
  const directionFilter = options?.direction || "all";
  const searchQuery = options?.search ? normalizeText(options.search) : "";
  const limit = Math.min(Math.max(options?.limit || 50, 1), 200);

  let scanned = bankAccounts.length;
  const txGroups = await Promise.all(
    targetAccounts.map(async (acc) => ({
      acc,
      txs: await fetchBankAccountTransactions(db, companyId, acc.id, 0),
    }))
  );

  const coverageAccounts: BankAccountCoverageInfo[] = [];
  const matched: BankTransactionRow[] = [];
  let inflowsSum = 0;
  let outflowsSum = 0;

  for (const { acc, txs } of txGroups) {
    scanned += txs.length;
    const accName = resolveAccountName(acc);

    let earliestTransactionDate: string | null = null;
    let latestTransactionDate: string | null = null;
    for (const rawTx of txs) {
      const d = getTxIsoDate(rawTx);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
        if (!earliestTransactionDate || d < earliestTransactionDate) earliestTransactionDate = d;
        if (!latestTransactionDate || d > latestTransactionDate) latestTransactionDate = d;
      }
    }

    coverageAccounts.push({
      bankAccountId: acc.id,
      bankAccountName: accName,
      syncProvider: acc.syncProvider ? String(acc.syncProvider) : null,
      lastSync: acc.lastSync ? String(acc.lastSync) : null,
      earliestTransactionDate,
      latestTransactionDate,
      totalTransactionsInAccount: txs.length,
    });

    if (
      appliedRange?.endDate &&
      latestTransactionDate &&
      appliedRange.endDate > latestTransactionDate
    ) {
      warnings.push(
        `La cuenta '${accName}' tiene movimientos registrados hasta ${latestTransactionDate}${acc.lastSync ? ` (última sync: ${String(acc.lastSync)})` : ""}. Si un movimiento más reciente no aparece, puede no estar sincronizado o importado aún en BusinessFlow (no implica que no exista o no esté pagado).`
      );
    }

    for (const tx of txs) {
      const isRec = tx.reconciled === true;
      if (statusFilter === "pending" && isRec) continue;
      if (statusFilter === "reconciled" && !isRec) continue;

      const amt = roundMoney(toNumber(tx.amount, 0));
      const direction: "income" | "expense" = amt >= 0 ? "income" : "expense";
      if (directionFilter !== "all" && direction !== directionFilter) continue;

      const absAmount = roundMoney(Math.abs(amt));
      if (options?.minAmount !== undefined && absAmount < options.minAmount) continue;
      if (options?.maxAmount !== undefined && absAmount > options.maxAmount) continue;

      const isoDate = getTxIsoDate(tx);
      if (appliedRange && !isISODateInRange(isoDate, appliedRange)) continue;

      const concept = String(tx.concept || "");
      const reference = String(tx.reference || "");
      const matchedNums = Array.isArray(tx.matchedDocumentNumbers)
        ? tx.matchedDocumentNumbers.map(String)
        : [];
      const matchedIds = Array.isArray(tx.matchedDocumentIds)
        ? tx.matchedDocumentIds.map(String)
        : tx.matchedDocumentId
        ? [String(tx.matchedDocumentId)]
        : [];

      if (searchQuery) {
        const haystack = normalizeText(
          `${concept} ${reference} ${absAmount.toFixed(2)} ${matchedNums.join(" ")} ${matchedIds.join(" ")} ${accName}`
        );
        if (!haystack.includes(searchQuery)) continue;
      }

      if (amt >= 0) inflowsSum += amt;
      else outflowsSum += absAmount;

      matched.push({
        id: tx.id,
        bankAccountId: acc.id,
        bankAccountName: accName,
        date: isoDate,
        dateDisplay: formatDateDDMMYY(tx.date ?? tx.createdAt),
        concept,
        reference,
        amount: amt,
        absAmount,
        direction,
        type: String(tx.type || (amt >= 0 ? "INCOME" : "EXPENSE")),
        reconciled: isRec,
        reconcileType: tx.reconcileType ? String(tx.reconcileType) : null,
        matchedDocumentId: tx.matchedDocumentId ? String(tx.matchedDocumentId) : null,
        matchedDocumentIds: matchedIds,
        matchedDocumentNumbers: matchedNums,
        matchedDocumentType: tx.matchedDocumentType ? String(tx.matchedDocumentType) : null,
        matchedAccountId: tx.matchedAccountId ? String(tx.matchedAccountId) : null,
        matchedAt: tx.matchedAt ? String(tx.matchedAt) : null,
        aiSuggestedAction: tx.aiSuggestedAction ? String(tx.aiSuggestedAction) : null,
        aiMatchReason: tx.aiMatchReason ? String(tx.aiMatchReason) : null,
        aiConfidenceScore:
          tx.aiConfidenceScore !== undefined ? toNumber(tx.aiConfidenceScore, 0) : null,
      });
    }
  }

  matched.sort((a, b) => {
    const cmp = b.date.localeCompare(a.date);
    return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
  });

  const sliced = matched.slice(0, limit);
  if (matched.length > sliced.length) {
    warnings.push(
      `Se mostraron ${sliced.length} de ${matched.length} movimientos coincidentes; ajusta limit o filtros para acotar.`
    );
  }

  const coverageDates = coverageAccounts
    .map((c) => c.latestTransactionDate)
    .filter((d): d is string => Boolean(d))
    .sort();
  const maxCoverageDate = coverageDates[coverageDates.length - 1] || null;
  if (matched.length === 0 && maxCoverageDate && (options?.search || options?.minAmount !== undefined)) {
    warnings.push(
      `Sin coincidencias visibles en BusinessFlow (corte máximo de movimientos en cuenta(s): ${maxCoverageDate}). Verifica si el movimiento ya fue sincronizado o importado antes de concluir que no se pagó.`
    );
  }

  return buildResult(
    companyId,
    {
      transactions: sliced,
      totalMatched: matched.length,
      returnedCount: sliced.length,
      totals: {
        inflows: roundMoney(inflowsSum),
        outflows: roundMoney(outflowsSum),
        net: roundMoney(inflowsSum - outflowsSum),
      },
      coverage: {
        accounts: coverageAccounts,
        note: maxCoverageDate
          ? `Lectura fresca de Firestore sin caché. Movimientos disponibles hasta ${maxCoverageDate}; fechas posteriores pueden estar pendientes de sincronización/importación bancaria.`
          : "Lectura fresca de Firestore sin caché. Sin movimientos importados/sincronizados en las cuentas consultadas.",
      },
    },
    scanned,
    warnings,
    appliedRange
  );
}

// ---------------------------------------------------------------------------
// 3. find_reconciliation_candidates
// ---------------------------------------------------------------------------

export interface CandidateMatchItem {
  candidateKind: "document" | "transfer";
  collection: "facturas" | "remisiones" | "expenses" | "expenses_inbox" | "bank_transaction";
  id: string;
  documentNumber: string;
  counterpartyName: string;
  rfc: string | null;
  date: string;
  totalAmount: number;
  paidAmount: number;
  outstandingAmount: number;
  isTpvSale?: boolean;
  isRecurring?: boolean;
  targetBankAccountId?: string;
  targetBankAccountName?: string;
  score: number;
  isStrongMatch: boolean;
  reasons: string[];
  mismatchWarnings: string[];
}

export interface FindReconciliationCandidatesData {
  transaction: {
    id: string;
    bankAccountId: string;
    bankAccountName: string;
    date: string;
    dateDisplay: string;
    concept: string;
    reference: string;
    amount: number;
    absAmount: number;
    direction: "income" | "expense";
    reconciled: boolean;
    settlementType: "standard" | "gateway_batch";
    gatewayName: string | null;
  };
  documentCandidates: CandidateMatchItem[];
  transferCandidates: CandidateMatchItem[];
  batchSuggestion: GatewayBatchSuggestion | null;
  catalogs?: {
    accountingAccounts: { id: string; code: string; name: string; type: string }[];
    locations: { id: string; name: string }[];
    vendors: { id: string; name: string; rfc: string | null }[];
  };
}

export async function findReconciliationCandidates(
  db: Firestore,
  companyId: string,
  input: {
    bankAccountId: string;
    transactionId: string;
    candidateLimit?: number;
    includeCatalogs?: boolean;
    includeWeakCandidates?: boolean;
  }
): Promise<IntelligenceResult<FindReconciliationCandidatesData>> {
  const bankAccounts = await fetchCompanyCollection(db, companyId, "bankAccounts", 0);
  const bankAcc = bankAccounts.find((a) => a.id === input.bankAccountId);
  if (!bankAcc) {
    throw new Error(`No se encontró la cuenta bancaria '${input.bankAccountId}'.`);
  }

  const txSnap = await db
    .collection("companies")
    .doc(companyId)
    .collection("bankAccounts")
    .doc(input.bankAccountId)
    .collection("transactions")
    .doc(input.transactionId)
    .get();

  if (!txSnap.exists) {
    throw new Error(
      `No se encontró el movimiento '${input.transactionId}' en la cuenta '${input.bankAccountId}'.`
    );
  }

  const txRaw: RawRecord = { id: txSnap.id, ...(txSnap.data() || {}) };
  const bankAccountName = resolveAccountName(bankAcc);
  const amt = roundMoney(toNumber(txRaw.amount, 0));
  const absAmount = roundMoney(Math.abs(amt));
  const isCharge = amt < 0;
  const isoDate = getTxIsoDate(txRaw);
  const concept = String(txRaw.concept || "");
  const reference = String(txRaw.reference || "");
  const limit = Math.min(Math.max(input.candidateLimit || 15, 1), 50);
  const includeWeak = input.includeWeakCandidates === true;
  const gatewayInfo = !isCharge ? detectGatewaySettlement(concept, reference) : { isGateway: false, gatewayName: null };

  const [accounts, locations, vendors] = await Promise.all([
    fetchCompanyCollection(db, companyId, "accounts"),
    fetchCompanyCollection(db, companyId, "locations"),
    fetchCompanyCollection(db, companyId, "vendors"),
  ]);
  let scanned = bankAccounts.length + 1 + accounts.length + locations.length + vendors.length;

  const docCandidates: CandidateMatchItem[] = [];
  const batchPool: BatchCandidateDoc[] = [];
  const warnings: string[] = [];
  if (gatewayInfo.isGateway) {
    warnings.push(
      `Depósito detectado como liquidación por lote de pasarela/terminal (${gatewayInfo.gatewayName}). Debe cotejarse contra el lote neto de pedidos/remisiones y su comisión, no contra una venta individual suelta.`
    );
  }

  if (!isCharge) {
    const [facturas, remisiones] = await Promise.all([
      fetchCompanyCollection(db, companyId, "facturas", 0),
      fetchCompanyCollection(db, companyId, "remisiones", 0),
    ]);
    scanned += facturas.length + remisiones.length;

    for (const f of facturas) {
      const st = String(f.status || "").trim().toLowerCase();
      if (isCancelledStatus(st) || st === "cobrada" || st === "pagada") continue;
      const total = roundMoney(toNumber(f.totalAmount ?? f.total, 0));
      const paid = roundMoney(toNumber(f.paidAmount, 0));
      const outstanding = roundMoney(total - paid);
      if (outstanding < 0.01) continue;

      const docNum = String(f.invoiceNumber || f.folio || f.id);
      const party = String(f.clientName || f.receptorName || "Cliente");
      const candDate = normalizeDate(f.date ?? f.createdAt, "");
      const scored = scoreDocumentCandidate({
        txAbsAmount: absAmount,
        txIsoDate: isoDate,
        txConcept: concept,
        txReference: reference,
        bankAccountName,
        candAmount: outstanding,
        candIsoDate: candDate,
        candPartyName: party,
        candDocNum: docNum,
        candExtraRfc: String(f.clientRfc || f.rfc || ""),
      });

      if (!shouldSurfaceDocumentCandidate(scored, absAmount, includeWeak)) continue;

      docCandidates.push({
        candidateKind: "document",
        collection: "facturas",
        id: f.id,
        documentNumber: docNum,
        counterpartyName: party,
        rfc: f.clientRfc ? String(f.clientRfc) : null,
        date: candDate,
        totalAmount: total,
        paidAmount: paid,
        outstandingAmount: outstanding,
        score: scored.score,
        isStrongMatch: scored.isStrongMatch,
        reasons: scored.reasons,
        mismatchWarnings: scored.mismatchWarnings,
      });
    }

    for (const r of remisiones) {
      const st = String(r.status || "").trim().toLowerCase();
      if (isCancelledStatus(st) || r.bankReconciled === true) continue;
      const total = roundMoney(toNumber(r.totalAmount ?? r.total, 0));
      const paid = roundMoney(toNumber(r.paidAmount, 0));
      const outstanding = roundMoney(total - paid);

      const docNum = String(r.remissionNumber || r.number || r.id);
      const isEcommerceRem =
        /^ECOM-/i.test(docNum) ||
        /shopify|ecommerce|web|tienda/i.test(String(r.channel || r.origin || r.source || ""));
      const isUnpaidCredit = !isEcommerceRem && st !== "facturada" && st !== "pagada" && outstanding >= 0.01;
      const paymentsArr = Array.isArray(r.payments) ? r.payments : [];
      const cardPayments = paymentsArr.filter((p: any) => isCardPaymentMethod(p?.method));
      const hasCardPayment = cardPayments.length > 0 || isCardPaymentMethod(r.paymentMethod);

      if (!isUnpaidCredit && !hasCardPayment && !(gatewayInfo.isGateway && isEcommerceRem)) continue;
      const isTpvSale = !isUnpaidCredit && !isEcommerceRem && hasCardPayment;
      const cardTotal = cardPayments.reduce((s: number, p: any) => s + toNumber(p?.amount, 0), 0);
      const effectiveOutstanding = isEcommerceRem
        ? roundMoney(total)
        : isTpvSale
        ? roundMoney(cardTotal > 0 ? cardTotal : total)
        : outstanding;
      if (effectiveOutstanding < 0.01) continue;

      const party = String(r.clientName || "Cliente");
      const candDate = normalizeDate(r.date ?? r.createdAt, "");

      if (isTpvSale || (gatewayInfo.isGateway && (isEcommerceRem || isUnpaidCredit))) {
        batchPool.push({
          id: r.id,
          documentNumber: docNum,
          date: candDate,
          amount: effectiveOutstanding,
          clientName: party,
          isTpvSale,
          channelHint: isEcommerceRem ? "ecommerce" : undefined,
        });
      }

      if (isEcommerceRem && !isUnpaidCredit) {
        // Paid Shopify / online orders reconcile via gateway batch payout, not single-client unpaid AR
        continue;
      }

      const scored = scoreDocumentCandidate({
        txAbsAmount: absAmount,
        txIsoDate: isoDate,
        txConcept: concept,
        txReference: reference,
        bankAccountName,
        candAmount: effectiveOutstanding,
        candIsoDate: candDate,
        candPartyName: party,
        candDocNum: docNum,
        isTpvSale,
      });

      if (gatewayInfo.isGateway && scored.amountDiff > Math.max(1.0, absAmount * 0.08)) continue;
      if (!shouldSurfaceDocumentCandidate(scored, absAmount, includeWeak, isTpvSale)) continue;

      const reasons = [...scored.reasons];
      if (isTpvSale) {
        reasons.push("Venta TPV tarjeta pendiente de conciliar");
      }

      docCandidates.push({
        candidateKind: "document",
        collection: "remisiones",
        id: r.id,
        documentNumber: docNum,
        counterpartyName: party,
        rfc: null,
        date: candDate,
        totalAmount: total,
        paidAmount: paid,
        outstandingAmount: effectiveOutstanding,
        isTpvSale,
        score: scored.score,
        isStrongMatch: scored.isStrongMatch,
        reasons,
        mismatchWarnings: scored.mismatchWarnings,
      });
    }
  } else {
    const [inbox, expenses] = await Promise.all([
      fetchCompanyCollection(db, companyId, "expenses_inbox", 0),
      fetchCompanyCollection(db, companyId, "expenses", 0),
    ]);
    scanned += inbox.length + expenses.length;

    for (const inv of inbox) {
      const st = String(inv.status || "").trim().toLowerCase();
      if (isCancelledStatus(st) || st === "paid") continue;
      const total = roundMoney(toNumber(inv.total ?? inv.totalAmount, 0));
      const paid = roundMoney(toNumber(inv.paidAmount, 0));
      const outstanding = roundMoney(total - paid);
      if (outstanding < 0.01) continue;

      const docNum = String(inv.invoiceNumber || inv.folio || inv.uuid || inv.id);
      const party = String(inv.emisorName || inv.vendorName || "Proveedor");
      const candDate = normalizeDate(inv.date ?? inv.createdAt, "");
      const scored = scoreDocumentCandidate({
        txAbsAmount: absAmount,
        txIsoDate: isoDate,
        txConcept: concept,
        txReference: reference,
        bankAccountName,
        candAmount: outstanding,
        candIsoDate: candDate,
        candPartyName: party,
        candDocNum: docNum,
        candExtraRfc: String(inv.emisorRfc || ""),
      });

      if (!shouldSurfaceDocumentCandidate(scored, absAmount, includeWeak)) continue;

      docCandidates.push({
        candidateKind: "document",
        collection: "expenses_inbox",
        id: inv.id,
        documentNumber: docNum,
        counterpartyName: party,
        rfc: inv.emisorRfc ? String(inv.emisorRfc) : null,
        date: candDate,
        totalAmount: total,
        paidAmount: paid,
        outstandingAmount: outstanding,
        score: scored.score,
        isStrongMatch: scored.isStrongMatch,
        reasons: scored.reasons,
        mismatchWarnings: scored.mismatchWarnings,
      });
    }

    for (const exp of expenses) {
      const st = String(exp.status || "").trim().toLowerCase();
      if (isCancelledStatus(st) || st === "paid") continue;
      const isRecurring = exp.isRecurring === true;
      const total = roundMoney(toNumber(exp.amount ?? exp.total, 0));
      const paid = roundMoney(toNumber(exp.paidAmount, 0));
      const outstanding = isRecurring ? total : roundMoney(total - paid);
      if (!isRecurring && outstanding < 0.01) continue;

      const docNum = String(exp.documentNumber || exp.id);
      const party = String(exp.vendorName || exp.concept || "Proveedor");
      const candDate = normalizeDate(exp.date ?? exp.createdAt, "");
      const scored = scoreDocumentCandidate({
        txAbsAmount: absAmount,
        txIsoDate: isoDate,
        txConcept: concept,
        txReference: reference,
        bankAccountName,
        candAmount: outstanding,
        candIsoDate: candDate,
        candPartyName: party,
        candDocNum: docNum,
      });

      if (!shouldSurfaceDocumentCandidate(scored, absAmount, includeWeak)) continue;

      const reasons = [...scored.reasons];
      if (isRecurring) {
        reasons.push("Plantilla de gasto recurrente");
      }

      docCandidates.push({
        candidateKind: "document",
        collection: "expenses",
        id: exp.id,
        documentNumber: docNum,
        counterpartyName: party,
        rfc: null,
        date: candDate,
        totalAmount: total,
        paidAmount: paid,
        outstandingAmount: outstanding,
        isRecurring,
        score: scored.score,
        isStrongMatch: scored.isStrongMatch,
        reasons,
        mismatchWarnings: scored.mismatchWarnings,
      });
    }
  }

  // Transfer candidates in other bank accounts (opposite sign, exact cent amount & <= 7 days)
  const transferCandidates: CandidateMatchItem[] = [];
  const otherAccounts = bankAccounts.filter((a) => a.id !== input.bankAccountId);
  const otherTxLists = await Promise.all(
    otherAccounts.map(async (acc) => ({
      acc,
      txs: await fetchBankAccountTransactions(db, companyId, acc.id, 0),
    }))
  );

  const batchSuggestion =
    !isCharge && absAmount > 0
      ? findGatewayOrTpvBatchMatch(absAmount, isoDate, batchPool, { isGateway: gatewayInfo.isGateway })
      : null;

  const rawTransfers: Array<CandidateMatchItem & { hasSpeiMatch?: boolean }> = [];
  for (const { acc, txs } of otherTxLists) {
    scanned += txs.length;
    const accName = resolveAccountName(acc);
    for (const other of txs) {
      if (other.reconciled === true) continue;
      const otherAmt = roundMoney(toNumber(other.amount, 0));
      // Must be opposite sign
      if ((amt >= 0 && otherAmt >= 0) || (amt < 0 && otherAmt < 0)) continue;
      const otherAbs = roundMoney(Math.abs(otherAmt));
      const diff = roundMoney(Math.abs(otherAbs - absAmount));
      if (diff >= 0.01) continue;

      const otherDate = getTxIsoDate(other);
      const days =
        /^\d{4}-\d{2}-\d{2}$/.test(isoDate) && /^\d{4}-\d{2}-\d{2}$/.test(otherDate)
          ? Math.abs(daysBetweenISO(otherDate, isoDate))
          : 99;
      if (days > 7) continue;

      const scoredTransfer = scoreTransferCandidate({
        sourceBankAccountName: bankAccountName,
        sourceConcept: concept,
        sourceReference: reference,
        sourceAmount: absAmount,
        targetBankAccountName: accName,
        targetConcept: String(other.concept || ""),
        targetReference: String(other.reference || ""),
        targetAmount: otherAbs,
        daysDiff: days,
      });

      if (!includeWeak && (scoredTransfer.hasBankConflict || scoredTransfer.isThirdParty || scoredTransfer.hasSpeiConflict)) {
        continue;
      }

      rawTransfers.push({
        candidateKind: "transfer",
        collection: "bank_transaction",
        id: other.id,
        documentNumber: String(other.reference || other.id),
        counterpartyName: `${accName} · ${String(other.concept || "")}`.trim(),
        rfc: null,
        date: otherDate,
        totalAmount: otherAbs,
        paidAmount: 0,
        outstandingAmount: otherAbs,
        targetBankAccountId: acc.id,
        targetBankAccountName: accName,
        score: scoredTransfer.score,
        isStrongMatch: scoredTransfer.isStrongMatch,
        hasSpeiMatch: scoredTransfer.hasSpeiMatch,
        reasons: scoredTransfer.reasons,
        mismatchWarnings: scoredTransfer.mismatchWarnings,
      });
    }
  }

  const guardedTransfers = applyTransferAmbiguityGuards(rawTransfers);
  for (const t of guardedTransfers) {
    const { hasSpeiMatch: _h, ...cleanItem } = t;
    transferCandidates.push(cleanItem);
  }

  docCandidates.sort((a, b) => b.score - a.score || a.date.localeCompare(b.date));
  transferCandidates.sort((a, b) => b.score - a.score);

  const includeCatalogs = input.includeCatalogs ?? true;
  const filteredAccounts = accounts.filter((a) => {
    const t = String(a.type || "").toUpperCase();
    return isCharge ? t === "GASTOS" || t === "COSTOS" || t === "EGRESO" : t === "INGRESOS" || t === "INGRESO";
  });
  const catalogAccountsSource = filteredAccounts.length > 0 ? filteredAccounts : accounts;

  return buildResult(
    companyId,
    {
      transaction: {
        id: txRaw.id,
        bankAccountId: input.bankAccountId,
        bankAccountName,
        date: isoDate,
        dateDisplay: formatDateDDMMYY(txRaw.date ?? txRaw.createdAt),
        concept,
        reference,
        amount: amt,
        absAmount,
        direction: isCharge ? "expense" : "income",
        reconciled: txRaw.reconciled === true,
        settlementType: gatewayInfo.isGateway ? "gateway_batch" : "standard",
        gatewayName: gatewayInfo.gatewayName,
      },
      documentCandidates: docCandidates.slice(0, limit),
      transferCandidates: transferCandidates.slice(0, 10),
      batchSuggestion,
      ...(includeCatalogs
        ? {
            catalogs: {
              accountingAccounts: catalogAccountsSource
                .map((a) => ({
                  id: a.id,
                  code: String(a.code || ""),
                  name: String(a.name || ""),
                  type: String(a.type || ""),
                }))
                .sort((a, b) => a.code.localeCompare(b.code)),
              locations: locations
                .map((l) => ({ id: l.id, name: String(l.name || l.Name || "") }))
                .sort((a, b) => a.name.localeCompare(b.name, "es")),
              vendors: vendors
                .map((v) => ({
                  id: v.id,
                  name: String(v.name || v.legalName || v.Name || ""),
                  rfc: v.rfc ? String(v.rfc) : null,
                }))
                .sort((a, b) => a.name.localeCompare(b.name, "es")),
            },
          }
        : {}),
    },
    scanned,
    warnings
  );
}

// ---------------------------------------------------------------------------
// 4. reconcile_bank_transaction (write)
// ---------------------------------------------------------------------------

export interface ReconcileBankTransactionInput {
  bankAccountId: string;
  transactionIds: string[];
  mode: "match" | "direct" | "transfer";
  documentIds?: string[];
  documentCollection?: "facturas" | "remisiones" | "expenses" | "expenses_inbox";
  accountingAccountId?: string;
  locationId?: string;
  costCenterId?: string | null;
  vendorId?: string;
  description?: string;
  vatRate?: number;
  expenseDate?: string;
  targetBankAccountId?: string;
  targetTransactionId?: string;
  idempotencyKey?: string;
}

export interface ReconcileBankTransactionResultData {
  mode: "match" | "direct" | "transfer";
  bankAccountId: string;
  reconciledTransactionIds: string[];
  createdPaymentIds: string[];
  createdOutflowIds: string[];
  createdExpenseId: string | null;
  createdJournalEntryIds: string[];
  matchedDocumentIds: string[];
  deduplicated: boolean;
}

export async function reconcileBankTransaction(
  db: Firestore,
  companyId: string,
  input: ReconcileBankTransactionInput,
  actor: { uid: string; email: string }
): Promise<IntelligenceResult<ReconcileBankTransactionResultData>> {
  const companyRef = db.collection("companies").doc(companyId);
  const bankAccRef = companyRef.collection("bankAccounts").doc(input.bankAccountId);
  const bankAccSnap = await bankAccRef.get();
  if (!bankAccSnap.exists) {
    throw new Error(`La cuenta bancaria '${input.bankAccountId}' no existe.`);
  }
  const physicalBankAccount: RawRecord = { id: bankAccSnap.id, ...(bankAccSnap.data() || {}) };

  const uniqueTxIds = Array.from(new Set(input.transactionIds.map((s) => s.trim()).filter(Boolean)));
  if (uniqueTxIds.length === 0) {
    throw new Error("Debes especificar al menos un transactionId.");
  }

  const txRefs = uniqueTxIds.map((id) => bankAccRef.collection("transactions").doc(id));
  const txSnaps = await Promise.all(txRefs.map((r) => r.get()));
  const txs: RawRecord[] = [];
  for (let i = 0; i < txSnaps.length; i++) {
    if (!txSnaps[i].exists) {
      throw new Error(`El movimiento '${uniqueTxIds[i]}' no existe en la cuenta '${input.bankAccountId}'.`);
    }
    txs.push({ id: txSnaps[i].id, ...(txSnaps[i].data() || {}) });
  }

  // Idempotency shortcut if already reconciled with same idempotencyKey
  if (input.idempotencyKey && txs.every((tx) => tx.reconciled === true && tx.idempotencyKey === input.idempotencyKey)) {
    return buildResult(
      companyId,
      {
        mode: input.mode,
        bankAccountId: input.bankAccountId,
        reconciledTransactionIds: uniqueTxIds,
        createdPaymentIds: [],
        createdOutflowIds: [],
        createdExpenseId: null,
        createdJournalEntryIds: [],
        matchedDocumentIds: (txs[0].matchedDocumentIds as string[]) || (txs[0].matchedDocumentId ? [String(txs[0].matchedDocumentId)] : []),
        deduplicated: true,
      },
      txs.length + 1
    );
  }

  const alreadyReconciled = txs.filter((tx) => tx.reconciled === true);
  if (alreadyReconciled.length > 0) {
    throw new Error(
      `El movimiento '${alreadyReconciled[0].id}' ya está conciliado. Usa unreconcile_bank_transaction primero si necesitas cambiarlo.`
    );
  }

  const allCharges = txs.every((tx) => toNumber(tx.amount, 0) < 0);
  const allInflows = txs.every((tx) => toNumber(tx.amount, 0) >= 0);
  if (!allCharges && !allInflows) {
    throw new Error("No se pueden conciliar juntos cargos (< 0) y abonos (>= 0).");
  }
  const isCharge = allCharges;

  const accountingAccountsAll = await fetchCompanyCollection(db, companyId, "accounts");
  const locations = await fetchCompanyCollection(db, companyId, "locations");
  const vendors = await fetchCompanyCollection(db, companyId, "vendors");
  const nowIso = new Date().toISOString();

  const createdPaymentIds: string[] = [];
  const createdOutflowIds: string[] = [];
  const createdJournalEntryIds: string[] = [];
  const matchedDocumentIds: string[] = [];
  let createdExpenseId: string | null = null;
  const warnings: string[] = [];

  if (input.mode === "transfer") {
    if (uniqueTxIds.length !== 1) {
      throw new Error("La conciliación por traspaso ('transfer') solo acepta 1 movimiento origen a la vez.");
    }
    if (!input.targetBankAccountId || !input.targetTransactionId) {
      throw new Error("Para 'transfer' son obligatorios targetBankAccountId y targetTransactionId.");
    }
    if (input.targetBankAccountId === input.bankAccountId) {
      throw new Error("La cuenta destino del traspaso debe ser diferente a la cuenta origen.");
    }

    const targetAccRef = companyRef.collection("bankAccounts").doc(input.targetBankAccountId);
    const targetAccSnap = await targetAccRef.get();
    if (!targetAccSnap.exists) {
      throw new Error(`La cuenta destino '${input.targetBankAccountId}' no existe.`);
    }
    const targetBankAccount: RawRecord = { id: targetAccSnap.id, ...(targetAccSnap.data() || {}) };

    const targetTxRef = targetAccRef.collection("transactions").doc(input.targetTransactionId);
    const targetTxSnap = await targetTxRef.get();
    if (!targetTxSnap.exists) {
      throw new Error(
        `El movimiento contraparte '${input.targetTransactionId}' no existe en la cuenta '${input.targetBankAccountId}'.`
      );
    }
    const targetTx: RawRecord = { id: targetTxSnap.id, ...(targetTxSnap.data() || {}) };
    if (targetTx.reconciled === true) {
      throw new Error(`El movimiento contraparte '${targetTx.id}' ya se encuentra conciliado.`);
    }

    const currentTx = txs[0];
    const targetAmt = toNumber(targetTx.amount, 0);
    if ((isCharge && targetAmt < 0) || (!isCharge && targetAmt >= 0)) {
      throw new Error("El movimiento contraparte en un traspaso debe tener signo opuesto al movimiento origen.");
    }

    const txAbsAmount = roundMoney(Math.abs(toNumber(currentTx.amount, 0)));
    const sourcePatch = {
      reconciled: true,
      matchedAt: nowIso,
      reconcileType: "transfer",
      matchedDocumentId: targetTx.id,
      matchedAccountId: input.targetBankAccountId,
      reconciledBy: actor.email,
      reconciledVia: "mcp",
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    };
    const targetPatch = {
      reconciled: true,
      matchedAt: nowIso,
      reconcileType: "transfer",
      matchedDocumentId: currentTx.id,
      matchedAccountId: input.bankAccountId,
      reconciledBy: actor.email,
      reconciledVia: "mcp",
    };

    await txRefs[0].update(sourcePatch);
    await targetTxRef.update(targetPatch);

    const currentBankAccounting = findBankAccountingAccount(physicalBankAccount, accountingAccountsAll);
    const targetBankAccounting = findBankAccountingAccount(targetBankAccount, accountingAccountsAll);

    const sourceDelta = isCharge ? -txAbsAmount : txAbsAmount;
    const targetDelta = -sourceDelta;
    await adjustDocNumericField(bankAccRef, "balance", sourceDelta);
    await adjustDocNumericField(targetAccRef, "balance", targetDelta);
    if (currentBankAccounting?.id) {
      await adjustDocNumericField(companyRef.collection("accounts").doc(currentBankAccounting.id), "balance", sourceDelta);
    }
    if (targetBankAccounting?.id) {
      await adjustDocNumericField(companyRef.collection("accounts").doc(targetBankAccounting.id), "balance", targetDelta);
    }

    if (currentBankAccounting && targetBankAccounting) {
      const debitAcc = isCharge ? targetBankAccounting : currentBankAccounting;
      const creditAcc = isCharge ? currentBankAccounting : targetBankAccounting;
      const jeId = crypto.randomUUID();
      await companyRef.collection("journal_entries").doc(jeId).set({
        type: "diario",
        date: getTxIsoDate(currentTx) || getMexicoTodayISO(),
        description: `Traspaso propio (MCP): ${String(currentTx.concept || "")} -> ${String(targetTx.concept || "")}`,
        referenceId: currentTx.id,
        referenceType: "bank_transfer_reconciliation",
        createdAt: nowIso,
        createdBy: actor.email,
        status: "activa",
        entries: [
          { accountId: debitAcc.id, accountCode: debitAcc.code || "", accountName: debitAcc.name || "", debit: txAbsAmount, credit: 0 },
          { accountId: creditAcc.id, accountCode: creditAcc.code || "", accountName: creditAcc.name || "", debit: 0, credit: txAbsAmount },
        ],
      });
      createdJournalEntryIds.push(jeId);
    }

    matchedDocumentIds.push(targetTx.id);
    clearIntelligenceCache(companyId);

    return buildResult(
      companyId,
      {
        mode: "transfer",
        bankAccountId: input.bankAccountId,
        reconciledTransactionIds: uniqueTxIds,
        createdPaymentIds,
        createdOutflowIds,
        createdExpenseId,
        createdJournalEntryIds,
        matchedDocumentIds,
        deduplicated: false,
      },
      txs.length + 3,
      warnings
    );
  }

  if (input.mode === "direct") {
    if (!input.accountingAccountId) {
      throw new Error("Para el modo 'direct' es obligatorio 'accountingAccountId'.");
    }
    const selectedAccount = accountingAccountsAll.find((a) => a.id === input.accountingAccountId);
    if (!selectedAccount) {
      throw new Error(`No se encontró la cuenta contable '${input.accountingAccountId}'.`);
    }

    const bankAccountingAccount = findBankAccountingAccount(physicalBankAccount, accountingAccountsAll);
    const vatRate = input.vatRate !== undefined ? input.vatRate : 0.16;
    const vatAccount = findVatInputAccount(accountingAccountsAll);

    if (isCharge) {
      const locationId = input.locationId || (locations.length === 1 ? locations[0].id : "");
      const loc = locations.find((l) => l.id === locationId);
      if (!locationId || !loc) {
        throw new Error("Para gasto directo es obligatorio 'locationId' válido.");
      }
      const totalAbs = roundMoney(txs.reduce((s, tx) => s + Math.abs(toNumber(tx.amount, 0)), 0));
      const description = (input.description || String(txs[0].concept || "")).trim();
      if (!description) {
        throw new Error("Debes proporcionar una descripción para el gasto directo.");
      }
      const vendor = input.vendorId ? vendors.find((v) => v.id === input.vendorId) : undefined;
      if (input.vendorId && !vendor) {
        throw new Error(`No se encontró el proveedor '${input.vendorId}'.`);
      }
      const vendorName = vendor ? String(vendor.name || vendor.legalName || "Proveedor") : "Proveedor General";
      const locationName = String(loc.name || loc.Name || "");
      const expDate = input.expenseDate || getTxIsoDate(txs[0]) || getMexicoTodayISO();
      const seq = await allocateNextExpenseSequence(db, companyId);
      const expenseId = crypto.randomUUID();
      createdExpenseId = expenseId;

      await companyRef.collection("expenses").doc(expenseId).set({
        id: expenseId,
        number: seq.number,
        documentNumber: seq.formatted,
        date: expDate,
        vendorId: vendor?.id || null,
        vendorName,
        concept: description,
        amount: totalAbs,
        vatRate,
        locationId,
        locationName,
        accountId: selectedAccount.id,
        accountCode: String(selectedAccount.code || ""),
        accountName: String(selectedAccount.name || ""),
        costCenterId: input.costCenterId || null,
        paidAmount: totalAbs,
        status: "paid",
        items: [
          {
            productId: null,
            variantId: null,
            productName: description,
            variantTitle: "",
            quantity: 1,
            unitCost: totalAbs,
            lineKey: "",
            costCenterId: input.costCenterId || null,
            accountId: selectedAccount.id,
            locationId,
          },
        ],
        createdAt: nowIso,
        createdBy: actor.email,
        _type: "gasto_manual",
      });

      for (let i = 0; i < txs.length; i++) {
        const tx = txs[i];
        const txAbs = roundMoney(Math.abs(toNumber(tx.amount, 0)));
        const txDate = getTxIsoDate(tx) || expDate;
        const outflowId = crypto.randomUUID();
        await companyRef.collection("outflows").doc(outflowId).set({
          amount: txAbs,
          date: txDate,
          method: isCreditAccount(physicalBankAccount) ? "Tarjeta de Crédito" : "Transferencia",
          reference: String(tx.reference || "CONCILIACION_DIRECTA"),
          documentId: expenseId,
          documentType: "gasto_manual",
          documentNumber: seq.formatted,
          providerName: vendorName,
          bankAccountId: input.bankAccountId,
          expenseAccountId: selectedAccount.id,
          createdAt: nowIso,
          createdBy: actor.email,
        });
        createdOutflowIds.push(outflowId);

        if (bankAccountingAccount) {
          const subtotal = vatRate > 0 ? roundMoney(txAbs / (1 + vatRate)) : txAbs;
          const vatAmt = vatRate > 0 ? roundMoney(txAbs - subtotal) : 0;
          const entries: Record<string, unknown>[] = [
            {
              accountId: selectedAccount.id,
              accountCode: selectedAccount.code || "",
              accountName: selectedAccount.name || "",
              costCenterId: input.costCenterId || null,
              debit: subtotal,
              credit: 0,
            },
            {
              accountId: bankAccountingAccount.id,
              accountCode: bankAccountingAccount.code || "",
              accountName: bankAccountingAccount.name || "",
              debit: 0,
              credit: txAbs,
            },
          ];
          if (vatAmt > 0 && vatAccount) {
            entries.push({
              accountId: vatAccount.id,
              accountCode: vatAccount.code || "",
              accountName: vatAccount.name || "",
              debit: vatAmt,
              credit: 0,
            });
          }

          const jeId = crypto.randomUUID();
          await companyRef.collection("journal_entries").doc(jeId).set({
            type: "egreso",
            date: txDate,
            description: `Clasificación directa (MCP): ${String(tx.concept || "")} - ${description}`,
            referenceId: tx.id,
            referenceType: "bank_transaction_reconciliation",
            createdAt: nowIso,
            createdBy: actor.email,
            status: "activa",
            entries,
          });
          createdJournalEntryIds.push(jeId);

          await adjustDocNumericField(companyRef.collection("accounts").doc(selectedAccount.id), "balance", subtotal);
          await adjustDocNumericField(companyRef.collection("accounts").doc(bankAccountingAccount.id), "balance", -txAbs);
          await adjustDocNumericField(bankAccRef, "balance", -txAbs);
          if (vatAmt > 0 && vatAccount) {
            await adjustDocNumericField(companyRef.collection("accounts").doc(vatAccount.id), "balance", vatAmt);
          }
        }

        await txRefs[i].update({
          reconciled: true,
          matchedAt: nowIso,
          reconcileType: "direct",
          matchedDocumentId: expenseId,
          matchedDocumentNumbers: [seq.formatted],
          matchedDocumentType: "gasto_manual",
          accountingAccountId: selectedAccount.id,
          reconciledBy: actor.email,
          reconciledVia: "mcp",
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        });
      }
      matchedDocumentIds.push(expenseId);
    } else {
      // Direct income
      for (let i = 0; i < txs.length; i++) {
        const tx = txs[i];
        const txAbs = roundMoney(Math.abs(toNumber(tx.amount, 0)));
        const txDate = getTxIsoDate(tx) || getMexicoTodayISO();
        const paymentId = crypto.randomUUID();
        await companyRef.collection("payments").doc(paymentId).set({
          amount: txAbs,
          date: txDate,
          method: "Transferencia",
          reference: String(tx.reference || "CONCILIACION_DIRECTA"),
          documentId: null,
          documentType: "ingreso_directo",
          documentNumber: `CONC-${tx.id.substring(0, 5)}`,
          clientName: input.description?.trim() || "Público en General / Varios",
          bankAccountId: input.bankAccountId,
          createdAt: nowIso,
          createdBy: actor.email,
        });
        createdPaymentIds.push(paymentId);

        if (bankAccountingAccount) {
          const jeId = crypto.randomUUID();
          await companyRef.collection("journal_entries").doc(jeId).set({
            type: "ingreso",
            date: txDate,
            description: `Conciliación de ingreso directo (MCP): ${String(tx.concept || "")}`,
            referenceId: tx.id,
            referenceType: "bank_transaction_reconciliation",
            createdAt: nowIso,
            createdBy: actor.email,
            status: "activa",
            entries: [
              {
                accountId: bankAccountingAccount.id,
                accountCode: bankAccountingAccount.code || "",
                accountName: bankAccountingAccount.name || "",
                debit: txAbs,
                credit: 0,
              },
              {
                accountId: selectedAccount.id,
                accountCode: selectedAccount.code || "",
                accountName: selectedAccount.name || "",
                debit: 0,
                credit: txAbs,
              },
            ],
          });
          createdJournalEntryIds.push(jeId);

          await adjustDocNumericField(companyRef.collection("accounts").doc(selectedAccount.id), "balance", txAbs);
          await adjustDocNumericField(companyRef.collection("accounts").doc(bankAccountingAccount.id), "balance", txAbs);
          await adjustDocNumericField(bankAccRef, "balance", txAbs);
        }

        await txRefs[i].update({
          reconciled: true,
          matchedAt: nowIso,
          reconcileType: "direct",
          matchedDocumentId: selectedAccount.id,
          matchedDocumentType: "ingreso_directo",
          accountingAccountId: selectedAccount.id,
          reconciledBy: actor.email,
          reconciledVia: "mcp",
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        });
      }
      matchedDocumentIds.push(selectedAccount.id);
    }

    clearIntelligenceCache(companyId);
    return buildResult(
      companyId,
      {
        mode: "direct",
        bankAccountId: input.bankAccountId,
        reconciledTransactionIds: uniqueTxIds,
        createdPaymentIds,
        createdOutflowIds,
        createdExpenseId,
        createdJournalEntryIds,
        matchedDocumentIds,
        deduplicated: false,
      },
      txs.length + 2,
      warnings
    );
  }

  // mode === "match"
  const docIds = Array.from(new Set((input.documentIds || []).map((s) => s.trim()).filter(Boolean)));
  if (docIds.length === 0) {
    throw new Error("Para el modo 'match' debes indicar al menos un documentId en 'documentIds'.");
  }

  if (isCharge) {
    if (docIds.length > 1) {
      throw new Error("Para conciliar egresos en modo 'match' selecciona 1 documento de gasto/CFDI por operación.");
    }
    const docId = docIds[0];
    let targetCollection: "expenses" | "expenses_inbox" | null =
      input.documentCollection === "expenses" || input.documentCollection === "expenses_inbox"
        ? input.documentCollection
        : null;
    let docData: RawRecord | null = null;

    if (targetCollection) {
      const snap = await companyRef.collection(targetCollection).doc(docId).get();
      if (snap.exists) docData = { id: snap.id, ...(snap.data() || {}) };
    } else {
      for (const col of ["expenses_inbox", "expenses"] as const) {
        const snap = await companyRef.collection(col).doc(docId).get();
        if (snap.exists) {
          targetCollection = col;
          docData = { id: snap.id, ...(snap.data() || {}) };
          break;
        }
      }
    }

    if (!targetCollection || !docData) {
      throw new Error(`No se encontró el documento de gasto '${docId}'.`);
    }
    if (isCancelledStatus(docData.status)) {
      throw new Error(`El documento '${docId}' está cancelado y no se puede conciliar.`);
    }

    const effectiveAccId = input.accountingAccountId || (docData.accountId ? String(docData.accountId) : "");
    const selectedAccount = accountingAccountsAll.find((a) => a.id === effectiveAccId);
    if (!selectedAccount) {
      throw new Error("Debes especificar 'accountingAccountId' válido para conciliar el gasto.");
    }

    const effectiveLocId =
      input.locationId ||
      (docData.locationId ? String(docData.locationId) : locations.length === 1 ? locations[0].id : "");
    const selectedLoc = locations.find((l) => l.id === effectiveLocId);
    if (!selectedLoc) {
      throw new Error("Debes especificar 'locationId' válido para conciliar el gasto.");
    }

    const bankAccountingAccount = findBankAccountingAccount(physicalBankAccount, accountingAccountsAll);
    const vatRate =
      input.vatRate !== undefined
        ? input.vatRate
        : computeRealCfdiVatSplit(docData, Math.max(1, toNumber(docData.total ?? docData.amount, 100))).effectiveVatRate;
    const vatAccount = findVatInputAccount(accountingAccountsAll);
    const expDate = input.expenseDate || normalizeDate(docData.date, "") || getTxIsoDate(txs[0]) || getMexicoTodayISO();
    const locationName = String(selectedLoc.name || selectedLoc.Name || "");
    const totalAbsAmount = roundMoney(txs.reduce((s, tx) => s + Math.abs(toNumber(tx.amount, 0)), 0));
    const docTotal = roundMoney(
      toNumber(targetCollection === "expenses" ? docData.amount ?? docData.total : docData.total ?? docData.totalAmount, 0)
    );

    let targetDocId = docData.id;
    let targetDocType = targetCollection === "expenses" ? "gasto_manual" : "gasto";
    let targetDocNumber = String(
      docData.documentNumber || docData.invoiceNumber || docData.folio || docData.uuid || docData.id
    );
    const isRecurringTemplate = targetCollection === "expenses" && docData.isRecurring === true;

    if (isRecurringTemplate) {
      const seq = await allocateNextExpenseSequence(db, companyId);
      targetDocId = crypto.randomUUID();
      targetDocType = "gasto_manual";
      targetDocNumber = seq.formatted;
      createdExpenseId = targetDocId;

      await companyRef.collection("expenses").doc(targetDocId).set({
        id: targetDocId,
        number: seq.number,
        documentNumber: targetDocNumber,
        date: expDate,
        vendorId: docData.vendorId || null,
        vendorName: String(docData.vendorName || "Proveedor Gasto"),
        concept: String(docData.concept || "Pago recurrente"),
        amount: totalAbsAmount,
        vatRate,
        locationId: effectiveLocId,
        locationName,
        accountId: selectedAccount.id,
        accountCode: String(selectedAccount.code || ""),
        accountName: String(selectedAccount.name || ""),
        paidAmount: totalAbsAmount,
        status: "paid",
        reconciled: true,
        parentExpenseId: docData.id,
        items: [
          {
            productId: null,
            variantId: null,
            productName: String(docData.concept || "Pago recurrente"),
            variantTitle: "",
            quantity: 1,
            unitCost: totalAbsAmount,
            lineKey: "",
            costCenterId: input.costCenterId || null,
            accountId: selectedAccount.id,
            locationId: effectiveLocId,
          },
        ],
        createdAt: nowIso,
        createdBy: actor.email,
        _type: "gasto_manual",
      });
    } else if (targetCollection === "expenses_inbox") {
      const existingExpId = (docData.linkedExpenseId || docData.expenseId) as string | undefined;
      let existingExpSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      if (existingExpId) {
        const s = await companyRef.collection("expenses").doc(existingExpId).get();
        if (s.exists) existingExpSnap = s;
      }

      if (existingExpSnap && existingExpId) {
        const eData = existingExpSnap.data() || {};
        targetDocId = existingExpId;
        targetDocType = "gasto_manual";
        targetDocNumber = String(eData.documentNumber || existingExpId);
        const newPaid = roundMoney(toNumber(eData.paidAmount, 0) + totalAbsAmount);
        await existingExpSnap.ref.update({
          paidAmount: newPaid,
          status: newPaid >= docTotal - 0.01 ? "paid" : "pending",
          updatedAt: nowIso,
        });
      } else {
        const seq = await allocateNextExpenseSequence(db, companyId);
        const newExpId = crypto.randomUUID();
        createdExpenseId = newExpId;
        const parsed =
          Array.isArray(docData.items) && docData.items.length > 0
            ? docData.items
            : docData.xmlBase64
            ? parseCfdiItems(String(docData.xmlBase64))
            : [];
        const mappedItems =
          Array.isArray(parsed) && parsed.length > 0
            ? parsed.map((item: any) => ({
                ...item,
                accountId: selectedAccount.id,
                locationId: effectiveLocId,
                costCenterId: input.costCenterId || null,
              }))
            : [
                {
                  productId: null,
                  variantId: null,
                  productName: String(docData.concept || "Gasto desde XML"),
                  variantTitle: "",
                  quantity: 1,
                  unitCost: docTotal,
                  amount: docTotal,
                  lineKey: "",
                  costCenterId: input.costCenterId || null,
                  accountId: selectedAccount.id,
                  locationId: effectiveLocId,
                },
              ];

        const newPaid = roundMoney(toNumber(docData.paidAmount, 0) + totalAbsAmount);
        await companyRef.collection("expenses").doc(newExpId).set({
          id: newExpId,
          number: seq.number,
          documentNumber: seq.formatted,
          date: expDate,
          vendorId: docData.vendorId || null,
          vendorName: String(docData.emisorName || docData.vendorName || "Proveedor"),
          concept: String(docData.concept || `Gasto desde XML ${targetDocNumber}`),
          amount: docTotal,
          vatRate,
          locationId: effectiveLocId,
          locationName,
          accountId: selectedAccount.id,
          accountCode: String(selectedAccount.code || ""),
          accountName: String(selectedAccount.name || ""),
          costCenterId: input.costCenterId || null,
          paidAmount: newPaid,
          status: newPaid >= docTotal - 0.01 ? "paid" : "pending",
          items: mappedItems,
          satInvoiceId: docData.id,
          xmlBase64: docData.xmlBase64 || null,
          createdAt: nowIso,
          createdBy: actor.email,
          _type: "gasto_manual",
        });

        targetDocId = newExpId;
        targetDocType = "gasto_manual";
        targetDocNumber = seq.formatted;
      }

      // Also mark expenses_inbox document paid & linked
      const newInboxPaid = roundMoney(toNumber(docData.paidAmount, 0) + totalAbsAmount);
      await companyRef.collection("expenses_inbox").doc(docData.id).update({
        paidAmount: newInboxPaid,
        status: newInboxPaid >= docTotal - 0.01 ? "paid" : "pending",
        reconciled: newInboxPaid >= docTotal - 0.01,
        accountId: selectedAccount.id,
        accountCode: String(selectedAccount.code || ""),
        accountName: String(selectedAccount.name || ""),
        locationId: effectiveLocId,
        locationName,
        costCenterId: input.costCenterId || null,
        vatRate,
        expenseId: targetDocId,
        linkedExpenseId: targetDocId,
        updatedAt: nowIso,
      });
    } else {
      // Non-recurring manual expense
      const newPaid = roundMoney(toNumber(docData.paidAmount, 0) + totalAbsAmount);
      const expUpdates: Record<string, unknown> = {
        paidAmount: newPaid,
        accountId: selectedAccount.id,
        accountCode: String(selectedAccount.code || ""),
        accountName: String(selectedAccount.name || ""),
        locationId: effectiveLocId,
        locationName,
        costCenterId: input.costCenterId || null,
        vatRate,
        updatedAt: nowIso,
      };
      if (newPaid >= docTotal - 0.01) expUpdates.status = "paid";
      await companyRef.collection("expenses").doc(docData.id).update(expUpdates);

      if (docData.satInvoiceId) {
        const inboxRef = companyRef.collection("expenses_inbox").doc(String(docData.satInvoiceId));
        const inboxSnap = await inboxRef.get();
        if (inboxSnap.exists) {
          const iPaid = roundMoney(toNumber(inboxSnap.data()?.paidAmount, 0) + totalAbsAmount);
          await inboxRef.update({
            paidAmount: iPaid,
            status: iPaid >= docTotal - 0.01 ? "paid" : "pending",
            reconciled: iPaid >= docTotal - 0.01,
            expenseId: docData.id,
            linkedExpenseId: docData.id,
          });
        }
      }
    }

    for (let i = 0; i < txs.length; i++) {
      const tx = txs[i];
      const txAbs = roundMoney(Math.abs(toNumber(tx.amount, 0)));
      const txDate = getTxIsoDate(tx) || expDate;
      const outflowId = crypto.randomUUID();

      await companyRef.collection("outflows").doc(outflowId).set({
        amount: txAbs,
        date: txDate,
        method: isCreditAccount(physicalBankAccount) ? "Tarjeta de Crédito" : "Transferencia",
        reference: String(tx.reference || "CONCILIACION"),
        documentId: targetDocId,
        documentType: targetDocType,
        documentNumber: targetDocNumber,
        providerName: String(docData.emisorName || docData.vendorName || "Proveedor"),
        bankAccountId: input.bankAccountId,
        expenseAccountId: selectedAccount.id,
        createdAt: nowIso,
        createdBy: actor.email,
      });
      createdOutflowIds.push(outflowId);

      if (bankAccountingAccount) {
        const split =
          input.vatRate !== undefined
            ? {
                subtotal: vatRate > 0 ? roundMoney(txAbs / (1 + vatRate)) : txAbs,
                vatAmount: vatRate > 0 ? roundMoney(txAbs - roundMoney(txAbs / (1 + vatRate))) : 0,
              }
            : computeRealCfdiVatSplit(docData, txAbs);
        const subtotal = split.subtotal;
        const vatAmt = split.vatAmount;
        const entries: Record<string, unknown>[] = [
          {
            accountId: selectedAccount.id,
            accountCode: selectedAccount.code || "",
            accountName: selectedAccount.name || "",
            costCenterId: input.costCenterId || null,
            debit: subtotal,
            credit: 0,
          },
          {
            accountId: bankAccountingAccount.id,
            accountCode: bankAccountingAccount.code || "",
            accountName: bankAccountingAccount.name || "",
            debit: 0,
            credit: txAbs,
          },
        ];
        if (vatAmt > 0 && vatAccount) {
          entries.push({
            accountId: vatAccount.id,
            accountCode: vatAccount.code || "",
            accountName: vatAccount.name || "",
            debit: vatAmt,
            credit: 0,
          });
        }

        const jeId = crypto.randomUUID();
        await companyRef.collection("journal_entries").doc(jeId).set({
          type: "egreso",
          date: txDate,
          description: `Pago de gasto (Conciliación MCP): ${targetDocNumber}`,
          referenceId: outflowId,
          referenceType: "payment_outflow",
          createdAt: nowIso,
          createdBy: actor.email,
          status: "activa",
          entries,
        });
        createdJournalEntryIds.push(jeId);

        await adjustDocNumericField(companyRef.collection("accounts").doc(selectedAccount.id), "balance", subtotal);
        await adjustDocNumericField(companyRef.collection("accounts").doc(bankAccountingAccount.id), "balance", -txAbs);
        await adjustDocNumericField(bankAccRef, "balance", -txAbs);
        if (vatAmt > 0 && vatAccount) {
          await adjustDocNumericField(companyRef.collection("accounts").doc(vatAccount.id), "balance", vatAmt);
        }
      }

      await txRefs[i].update({
        reconciled: true,
        matchedAt: nowIso,
        reconcileType: "match",
        matchedDocumentId: targetDocId,
        matchedDocumentIds: [targetDocId],
        matchedDocumentNumbers: [targetDocNumber],
        matchedDocumentType: targetDocType,
        accountingAccountId: selectedAccount.id,
        reconciledBy: actor.email,
        reconciledVia: "mcp",
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });
    }

    matchedDocumentIds.push(targetDocId);
    clearIntelligenceCache(companyId);

    return buildResult(
      companyId,
      {
        mode: "match",
        bankAccountId: input.bankAccountId,
        reconciledTransactionIds: uniqueTxIds,
        createdPaymentIds,
        createdOutflowIds,
        createdExpenseId,
        createdJournalEntryIds,
        matchedDocumentIds,
        deduplicated: false,
      },
      txs.length + 2,
      warnings
    );
  }

  // !isCharge: Income match (facturas / remisiones / TPV batch)
  const resolvedDocs: { col: "facturas" | "remisiones"; data: RawRecord; isTpvSale: boolean; num: string; outstanding: number; total: number }[] = [];
  for (const dId of docIds) {
    let foundCol: "facturas" | "remisiones" | null =
      input.documentCollection === "facturas" || input.documentCollection === "remisiones"
        ? input.documentCollection
        : null;
    let foundData: RawRecord | null = null;

    if (foundCol) {
      const snap = await companyRef.collection(foundCol).doc(dId).get();
      if (snap.exists) foundData = { id: snap.id, ...(snap.data() || {}) };
    } else {
      for (const col of ["remisiones", "facturas"] as const) {
        const snap = await companyRef.collection(col).doc(dId).get();
        if (snap.exists) {
          foundCol = col;
          foundData = { id: snap.id, ...(snap.data() || {}) };
          break;
        }
      }
    }

    if (!foundCol || !foundData) {
      throw new Error(`No se encontró el documento de venta '${dId}'.`);
    }
    if (isCancelledStatus(foundData.status)) {
      throw new Error(`El documento '${dId}' está cancelado y no puede conciliarse.`);
    }

    const total = roundMoney(toNumber(foundData.totalAmount ?? foundData.total, 0));
    const paid = roundMoney(toNumber(foundData.paidAmount, 0));
    const outstanding = roundMoney(Math.max(0, total - paid));
    const st = String(foundData.status || "").trim().toLowerCase();
    const paymentsArr = Array.isArray(foundData.payments) ? foundData.payments : [];
    const hasCard =
      paymentsArr.some((p: any) => isCardPaymentMethod(p?.method)) ||
      isCardPaymentMethod(foundData.paymentMethod);
    const isTpvSale = foundCol === "remisiones" && (st === "pagada" || paid >= total - 0.01) && hasCard;

    resolvedDocs.push({
      col: foundCol,
      data: foundData,
      isTpvSale,
      num: String(foundData.remissionNumber || foundData.invoiceNumber || foundData.number || foundData.id),
      outstanding,
      total,
    });
  }

  const isTpvBatch = resolvedDocs.some((d) => d.isTpvSale) || resolvedDocs.length > 1;
  const matchedNums = resolvedDocs.map((d) => d.num);
  const matchedIds = resolvedDocs.map((d) => d.data.id);

  for (let i = 0; i < txs.length; i++) {
    const tx = txs[i];
    const txAbs = roundMoney(Math.abs(toNumber(tx.amount, 0)));
    const txDate = getTxIsoDate(tx) || getMexicoTodayISO();

    for (const docItem of resolvedDocs) {
      if (docItem.col === "remisiones" && docItem.isTpvSale) {
        await companyRef.collection("remisiones").doc(docItem.data.id).update({
          bankReconciled: true,
          reconciledBankTxId: tx.id,
          reconciledBankAccountId: input.bankAccountId,
          reconciledAt: nowIso,
        });
      } else {
        const applyAmount =
          resolvedDocs.length === 1
            ? roundMoney(docItem.outstanding > 0 ? Math.min(txAbs, docItem.outstanding) : txAbs)
            : roundMoney(docItem.outstanding > 0 ? docItem.outstanding : docItem.total || txAbs);

        const paymentId = crypto.randomUUID();
        const paymentPayload: Record<string, unknown> = {
          amount: applyAmount,
          date: txDate,
          method: "Transferencia",
          reference: String(tx.reference || "CONCILIACION"),
          documentId: docItem.data.id,
          documentType: docItem.col === "remisiones" ? "remision" : "factura",
          documentNumber: docItem.num,
          clientId: docItem.data.clientId || null,
          clientName: String(docItem.data.clientName || "Cliente"),
          bankAccountId: input.bankAccountId,
          createdAt: nowIso,
          createdBy: actor.email,
        };
        if (docItem.col === "remisiones" && docItem.data.orderId) {
          paymentPayload.orderId = docItem.data.orderId;
        }
        await companyRef.collection("payments").doc(paymentId).set(paymentPayload);
        createdPaymentIds.push(paymentId);

        const docRef = companyRef.collection(docItem.col).doc(docItem.data.id);
        const currentPaid = toNumber((await docRef.get()).data()?.paidAmount, 0);
        const newPaid = roundMoney(currentPaid + applyAmount);
        const targetStatus = docItem.col === "remisiones" ? "pagada" : "cobrada";
        const docUpdates: Record<string, unknown> = { paidAmount: newPaid, updatedAt: nowIso };
        if (newPaid >= docItem.total - 0.01 && docItem.total > 0) {
          docUpdates.status = targetStatus;
        }
        await docRef.update(docUpdates);

        if (docItem.col === "remisiones" && docItem.data.orderId) {
          const orderRef = companyRef.collection("pedidos").doc(String(docItem.data.orderId));
          const orderSnap = await orderRef.get();
          if (orderSnap.exists) {
            const oData = orderSnap.data() || {};
            const orderPaid = roundMoney(toNumber(oData.paidAmount, 0) + applyAmount);
            const orderTotal = toNumber(oData.totalAmount, 0);
            const orderUpdates: Record<string, unknown> = {
              paidAmount: orderPaid,
              updatedAt: nowIso,
            };
            if (orderPaid >= orderTotal - 0.01 && orderTotal > 0) {
              orderUpdates.status = "pagado";
            }
            await orderRef.update(orderUpdates);
          }
        }
      }
    }

    await adjustDocNumericField(bankAccRef, "balance", txAbs);

    await txRefs[i].update({
      reconciled: true,
      matchedAt: nowIso,
      reconcileType: isTpvBatch ? "tpv_batch" : "match",
      matchedDocumentId: matchedIds[0],
      matchedDocumentIds: matchedIds,
      matchedDocumentNumbers: matchedNums,
      matchedDocumentType: resolvedDocs[0].col === "remisiones" ? "remision" : "factura",
      reconcileNotes: isTpvBatch ? `Liquidación TPV (${matchedIds.length} documentos)` : null,
      reconciledBy: actor.email,
      reconciledVia: "mcp",
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
  }

  matchedDocumentIds.push(...matchedIds);
  clearIntelligenceCache(companyId);

  return buildResult(
    companyId,
    {
      mode: "match",
      bankAccountId: input.bankAccountId,
      reconciledTransactionIds: uniqueTxIds,
      createdPaymentIds,
      createdOutflowIds,
      createdExpenseId,
      createdJournalEntryIds,
      matchedDocumentIds,
      deduplicated: false,
    },
    txs.length + resolvedDocs.length,
    warnings
  );
}

// ---------------------------------------------------------------------------
// 5. unreconcile_bank_transaction (write)
// ---------------------------------------------------------------------------

export interface UnreconcileBankTransactionResultData {
  bankAccountId: string;
  transactionId: string;
  revertedDocumentIds: string[];
  cancelledPaymentIds: string[];
  revertedCounterpartTxId: string | null;
}

export async function unreconcileBankTransactionServer(
  db: Firestore,
  companyId: string,
  input: { bankAccountId: string; transactionId: string; reason?: string },
  actor: { uid: string; email: string }
): Promise<IntelligenceResult<UnreconcileBankTransactionResultData>> {
  const companyRef = db.collection("companies").doc(companyId);
  const bankAccRef = companyRef.collection("bankAccounts").doc(input.bankAccountId);
  const txRef = bankAccRef.collection("transactions").doc(input.transactionId);
  const txSnap = await txRef.get();
  if (!txSnap.exists) {
    throw new Error(
      `No se encontró el movimiento '${input.transactionId}' en la cuenta '${input.bankAccountId}'.`
    );
  }

  const tx: RawRecord = { id: txSnap.id, ...(txSnap.data() || {}) };
  if (tx.reconciled !== true) {
    throw new Error(`El movimiento '${input.transactionId}' no está conciliado.`);
  }

  const nowIso = new Date().toISOString();
  const amt = toNumber(tx.amount, 0);
  const absAmount = roundMoney(Math.abs(amt));
  const isCharge = amt < 0;
  const docId = (tx.reconciledDocId || tx.matchedDocumentId) as string | undefined;
  const type = String(tx.reconciledType || tx.reconcileType || "match");
  const matchedIds: string[] =
    Array.isArray(tx.matchedDocumentIds) && tx.matchedDocumentIds.length > 0
      ? tx.matchedDocumentIds.map(String)
      : docId
      ? [String(docId)]
      : [];

  const revertedDocumentIds: string[] = [];
  const cancelledPaymentIds: string[] = [];
  let revertedCounterpartTxId: string | null = null;
  const warnings: string[] = [];

  if (!isCharge) {
    for (const mId of matchedIds) {
      const remRef = companyRef.collection("remisiones").doc(mId);
      const remSnap = await remRef.get();
      if (remSnap.exists) {
        const remData = remSnap.data() || {};
        if (remData.bankReconciled || remData.isTpvSale) {
          await remRef.update({
            bankReconciled: false,
            reconciledBankTxId: null,
            reconciledBankAccountId: null,
            reconciledAt: null,
          });
        } else {
          const currentPaid = toNumber(remData.paidAmount, 0);
          const newPaid = roundMoney(Math.max(0, currentPaid - absAmount));
          await remRef.update({
            paidAmount: newPaid,
            status: "activa",
          });
          if (remData.orderId) {
            const orderRef = companyRef.collection("pedidos").doc(String(remData.orderId));
            const orderSnap = await orderRef.get();
            if (orderSnap.exists) {
              const orderPaid = toNumber(orderSnap.data()?.paidAmount, 0);
              await orderRef.update({
                paidAmount: roundMoney(Math.max(0, orderPaid - absAmount)),
                status: "por_surtir",
              });
            }
          }
        }
        revertedDocumentIds.push(mId);
      }
    }

    if (docId && type !== "tpv_batch") {
      const fRef = companyRef.collection("facturas").doc(docId);
      const fSnap = await fRef.get();
      if (fSnap.exists) {
        const currentPaid = toNumber(fSnap.data()?.paidAmount, 0);
        await fRef.update({
          paidAmount: roundMoney(Math.max(0, currentPaid - absAmount)),
          status: "por_cobrar",
        });
        revertedDocumentIds.push(docId);
      }
    }

    // Cancel active payments created by this bank reconciliation so Estado de Cuenta doesn't drift
    if (type !== "tpv_batch" && type !== "transfer") {
      const paymentsSnap = await companyRef
        .collection("payments")
        .where("bankAccountId", "==", input.bankAccountId)
        .get();
      const txIso = getTxIsoDate(tx);
      for (const pDoc of paymentsSnap.docs) {
        const pData = pDoc.data();
        if (isCancelledStatus(pData.status)) continue;
        const pDocId = pData.documentId ? String(pData.documentId) : null;
        const matchesDoc = pDocId ? matchedIds.includes(pDocId) : type === "direct" && pData.documentType === "ingreso_directo";
        const matchesAmount = Math.abs(toNumber(pData.amount, 0) - absAmount) < 0.05;
        const matchesDate = !txIso || normalizeDate(pData.date, "") === txIso;
        if (matchesDoc && matchesAmount && matchesDate) {
          await pDoc.ref.update({
            status: "cancelado",
            canceledAt: nowIso,
            canceledBy: actor.email,
            cancelReason: input.reason || "Desconciliación bancaria MCP",
          });
          cancelledPaymentIds.push(pDoc.id);
        }
      }
    }
  }

  if (isCharge && docId && type !== "transfer") {
    const expRef = companyRef.collection("expenses").doc(docId);
    const expSnap = await expRef.get();
    if (expSnap.exists) {
      const expData = expSnap.data() || {};
      const isProv = Boolean(
        expData.isProvisional ||
          expData.isPendingFiscalInvoice ||
          (typeof expData.documentNumber === "string" && expData.documentNumber.startsWith("PROV-"))
      );

      const linkedIds: string[] = Array.isArray(expData.linkedBankTransactionIds)
        ? expData.linkedBankTransactionIds.map(String)
        : [];
      const remainingLinkedIds = linkedIds.filter((id) => id !== input.transactionId);

      if (isProv && remainingLinkedIds.length > 0) {
        const currentAmount = toNumber(expData.amount, 0);
        const currentPaid = toNumber(expData.paidAmount, currentAmount);
        const newAmount = roundMoney(Math.max(0, currentAmount - absAmount));
        const newPaid = roundMoney(Math.max(0, currentPaid - absAmount));
        await expRef.update({
          amount: newAmount,
          paidAmount: newPaid,
          linkedBankTransactionId: remainingLinkedIds[0],
          linkedBankTransactionIds: remainingLinkedIds,
          groupedCount: remainingLinkedIds.length,
          updatedAt: nowIso,
        });
        const outSnap = await companyRef.collection("outflows").where("documentId", "==", docId).get();
        for (const oDoc of outSnap.docs) {
          const oAmt = toNumber(oDoc.data()?.amount, 0);
          await oDoc.ref.update({
            amount: roundMoney(Math.max(0, oAmt - absAmount)),
            bankTransactionIds: remainingLinkedIds,
          });
        }
      } else if (isProv) {
        await expRef.update({
          status: "cancelado",
          paidAmount: 0,
          linkedBankTransactionIds: [],
          groupedCount: 0,
          cancelledAt: nowIso,
          cancelledReason: input.reason || "Desconciliación bancaria MCP",
        });
        const outSnap = await companyRef.collection("outflows").where("documentId", "==", docId).get();
        for (const oDoc of outSnap.docs) {
          await oDoc.ref.delete();
        }
        const jSnap = await companyRef.collection("journal_entries").where("documentId", "==", docId).get();
        for (const jDoc of jSnap.docs) {
          await jDoc.ref.delete();
        }
      } else {
        const currentPaid = toNumber(expData.paidAmount, 0);
        const updates: Record<string, unknown> = {
          paidAmount: roundMoney(Math.max(0, currentPaid - absAmount)),
          status: "pending",
        };
        if (linkedIds.length > 0) {
          updates.linkedBankTransactionIds = remainingLinkedIds;
          updates.linkedBankTransactionId = remainingLinkedIds[0] || null;
          updates.groupedCount = remainingLinkedIds.length;
        }
        await expRef.update(updates);

        if (expData.satInvoiceId) {
          const satRef = companyRef.collection("expenses_inbox").doc(String(expData.satInvoiceId));
          const satSnap = await satRef.get();
          if (satSnap.exists) {
            const satPaid = toNumber(satSnap.data()?.paidAmount, 0);
            await satRef.update({
              paidAmount: roundMoney(Math.max(0, satPaid - absAmount)),
              status: "pending",
            });
          }
        }
      }
      revertedDocumentIds.push(docId);
    }

    const inbRef = companyRef.collection("expenses_inbox").doc(docId);
    const inbSnap = await inbRef.get();
    if (inbSnap.exists) {
      const currentPaid = toNumber(inbSnap.data()?.paidAmount, 0);
      await inbRef.update({
        paidAmount: roundMoney(Math.max(0, currentPaid - absAmount)),
        status: "pending",
      });
      revertedDocumentIds.push(docId);
    }
  }

  if (type === "transfer" && docId && tx.matchedAccountId) {
    const counterpartAccRef = companyRef.collection("bankAccounts").doc(String(tx.matchedAccountId));
    const counterpartTxRef = counterpartAccRef.collection("transactions").doc(docId);
    const counterpartSnap = await counterpartTxRef.get();
    if (counterpartSnap.exists) {
      await counterpartTxRef.update({
        reconciled: false,
        matchedAt: null,
        reconciledAt: null,
        reconcileType: null,
        reconciledType: null,
        matchedDocumentId: null,
        reconciledDocId: null,
        matchedAccountId: null,
        reconciledBy: null,
        reconciledVia: null,
      });
      revertedCounterpartTxId = docId;
      await adjustDocNumericField(counterpartAccRef, "balance", isCharge ? -absAmount : absAmount);
    } else {
      warnings.push("No se encontró el movimiento contraparte del traspaso para desconciliar.");
    }
  }

  // Revert bank account balance delta
  await adjustDocNumericField(bankAccRef, "balance", isCharge ? absAmount : -absAmount);

  // Cancel journal entries directly linked to this bank transaction
  const txJournalSnap = await companyRef
    .collection("journal_entries")
    .where("referenceId", "==", input.transactionId)
    .get();
  for (const jDoc of txJournalSnap.docs) {
    if (jDoc.data()?.status !== "cancelada") {
      await jDoc.ref.update({
        status: "cancelada",
        canceledAt: nowIso,
        canceledBy: actor.email,
      });
    }
  }

  await txRef.update({
    reconciled: false,
    matchedAt: null,
    reconciledAt: null,
    reconcileType: null,
    reconciledType: null,
    matchedDocumentId: null,
    matchedDocumentIds: null,
    matchedDocumentNumbers: null,
    matchedDocumentType: null,
    reconcileNotes: null,
    reconciledDocId: null,
    matchedAccountId: null,
    accountingAccountId: null,
    reconciledBy: null,
    reconciledVia: null,
    aiMatchReason: null,
    confidenceScore: null,
  });

  clearIntelligenceCache(companyId);

  return buildResult(
    companyId,
    {
      bankAccountId: input.bankAccountId,
      transactionId: input.transactionId,
      revertedDocumentIds,
      cancelledPaymentIds,
      revertedCounterpartTxId,
    },
    3 + revertedDocumentIds.length + cancelledPaymentIds.length,
    warnings
  );
}

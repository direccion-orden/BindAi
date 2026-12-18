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

export interface CandidateAnticipoItem {
  candidateKind: "anticipo";
  collection: "anticipos";
  id: string;
  folio: string;
  clientId: string | null;
  clientName: string;
  date: string;
  amount: number;
  balance: number;
  status: string;
  requiresApplication: boolean;
  appliedToDocNumbers: string[];
  paymentEvidenceId: string | null;
  bankAccountId: string | null;
  score: number;
  isStrongMatch: boolean;
  reasons: string[];
  mismatchWarnings: string[];
}

export interface CandidateExistingPaymentItem {
  candidateKind: "existing_payment";
  collection: "payments";
  id: string;
  clientId: string | null;
  clientName: string;
  date: string;
  amount: number;
  documentId: string | null;
  documentType: string | null;
  documentNumber: string | null;
  anticipoId: string | null;
  bankAccountId: string | null;
  method: string;
  reference: string;
  score: number;
  isStrongMatch: boolean;
  reasons: string[];
  mismatchWarnings: string[];
}

export interface CandidatePaymentEvidenceItem {
  candidateKind: "payment_evidence";
  collection: "payment_evidences";
  id: string;
  clientId: string | null;
  clientName: string;
  date: string;
  amount: number;
  status: string;
  linkedAnticipoId: string | null;
  linkedAnticipoFolio: number | null;
  canApplyDirectly: false;
  actionHint: string;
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
  anticipoCandidates: CandidateAnticipoItem[];
  existingPaymentCandidates: CandidateExistingPaymentItem[];
  paymentEvidenceCandidates: CandidatePaymentEvidenceItem[];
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
  const anticipoCandidates: CandidateAnticipoItem[] = [];
  const existingPaymentCandidates: CandidateExistingPaymentItem[] = [];
  const paymentEvidenceCandidates: CandidatePaymentEvidenceItem[] = [];
  const batchPool: BatchCandidateDoc[] = [];
  const warnings: string[] = [];
  if (gatewayInfo.isGateway) {
    warnings.push(
      `Depósito detectado como liquidación por lote de pasarela/terminal (${gatewayInfo.gatewayName}). Debe cotejarse contra el lote neto de pedidos/remisiones y su comisión, no contra una venta individual suelta.`
    );
  }

  if (!isCharge) {
    const [facturas, remisiones, anticipos, paymentsAll, evidencesAll] = await Promise.all([
      fetchCompanyCollection(db, companyId, "facturas", 0),
      fetchCompanyCollection(db, companyId, "remisiones", 0),
      fetchCompanyCollection(db, companyId, "anticipos", 0),
      fetchCompanyCollection(db, companyId, "payments", 0),
      fetchCompanyCollection(db, companyId, "payment_evidences", 0),
    ]);
    scanned +=
      facturas.length +
      remisiones.length +
      anticipos.length +
      paymentsAll.length +
      evidencesAll.length;

    const anticipoAmountTol = Math.max(0.05, absAmount * 0.02);

    for (const ant of anticipos) {
      const antSt = String(ant.status || "").trim().toLowerCase();
      if (isCancelledStatus(antSt)) continue;
      if (ant.bankTransactionId) continue;

      const totalAmt = roundMoney(toNumber(ant.amount, 0));
      const balanceAmt = roundMoney(toNumber(ant.balance, 0));
      if (totalAmt < 0.01) continue;

      const folioStr = ant.folio !== undefined && ant.folio !== null
        ? `ANT-${String(ant.folio).padStart(4, "0")}`
        : ant.id;
      const party = String(ant.clientName || "Cliente");
      const candDate = normalizeDate(ant.receivedAt ?? ant.date ?? ant.createdAt, "");
      const scored = scoreDocumentCandidate({
        txAbsAmount: absAmount,
        txIsoDate: isoDate,
        txConcept: concept,
        txReference: reference,
        bankAccountName,
        candAmount: totalAmt,
        candIsoDate: candDate,
        candPartyName: party,
        candDocNum: folioStr,
      });

      const exactAmtWindow =
        scored.amountDiff <= anticipoAmountTol &&
        (scored.daysDiff === null || scored.daysDiff <= 15);
      const shouldShow =
        scored.isStrongMatch ||
        (!scored.hasBankConflict && exactAmtWindow) ||
        (includeWeak && scored.hasNonDateEvidence && scored.amountDiff <= Math.max(1, absAmount * 0.05));
      if (!shouldShow) continue;

      let score = scored.score;
      const reasons = [...scored.reasons];
      if (ant.bankAccountId && String(ant.bankAccountId) === input.bankAccountId) {
        score = Math.min(100, score + 15);
        reasons.push("Misma cuenta bancaria registrada en el anticipo");
      }
      const apps = Array.isArray(ant.applications) ? ant.applications : [];
      const appliedToDocNumbers = apps
        .map((a: any) => String(a?.erpDocumentNumber || a?.erpDocumentId || ""))
        .filter(Boolean);
      if (balanceAmt <= 0.01) {
        reasons.push(
          appliedToDocNumbers.length > 0
            ? `Anticipo ya aplicado a ${appliedToDocNumbers.join(", ")}; conciliar sin duplicar cobro`
            : "Anticipo ya aplicado; vincular con el banco sin crear pago nuevo"
        );
      } else {
        reasons.push(`Anticipo con saldo disponible $${balanceAmt.toFixed(2)} (puede aplicarse y vincularse)`);
      }

      anticipoCandidates.push({
        candidateKind: "anticipo",
        collection: "anticipos",
        id: ant.id,
        folio: folioStr,
        clientId: ant.clientId ? String(ant.clientId) : null,
        clientName: party,
        date: candDate,
        amount: totalAmt,
        balance: balanceAmt,
        status: String(ant.status || "pending"),
        requiresApplication: balanceAmt > 0.01,
        appliedToDocNumbers,
        paymentEvidenceId: ant.paymentEvidenceId ? String(ant.paymentEvidenceId) : null,
        bankAccountId: ant.bankAccountId ? String(ant.bankAccountId) : null,
        score,
        isStrongMatch:
          scored.isStrongMatch ||
          (!scored.hasBankConflict &&
            scored.amountDiff < 0.01 &&
            (scored.daysDiff === null || scored.daysDiff <= 7) &&
            Boolean(ant.bankAccountId && String(ant.bankAccountId) === input.bankAccountId)),
        reasons,
        mismatchWarnings: scored.mismatchWarnings,
      });
    }

    for (const pm of paymentsAll) {
      if (isCancelledStatus(pm.status)) continue;
      if (pm.bankTransactionId) continue;
      if (String(pm.documentType || "") === "ingreso_directo") continue;

      const pAmt = roundMoney(toNumber(pm.amount, 0));
      if (pAmt < 0.01) continue;

      const party = String(pm.clientName || "Cliente");
      const docNum = String(pm.documentNumber || pm.id);
      const candDate = normalizeDate(pm.date ?? pm.createdAt, "");
      const scored = scoreDocumentCandidate({
        txAbsAmount: absAmount,
        txIsoDate: isoDate,
        txConcept: concept,
        txReference: reference,
        bankAccountName,
        candAmount: pAmt,
        candIsoDate: candDate,
        candPartyName: party,
        candDocNum: docNum,
      });

      const exactAmtWindow =
        scored.amountDiff < 0.01 &&
        (scored.daysDiff === null || scored.daysDiff <= 15);
      if (!scored.isStrongMatch && !(!scored.hasBankConflict && exactAmtWindow)) continue;

      let score = scored.score;
      const reasons = [...scored.reasons];
      if (pm.bankAccountId && String(pm.bankAccountId) === input.bankAccountId) {
        score = Math.min(100, score + 15);
        reasons.push("Misma cuenta bancaria en el pago");
      }
      if (pm.anticipoId) {
        reasons.push(`Generado por aplicación de anticipo (${String(pm.anticipoId)})`);
      } else {
        reasons.push("Cobro preexistente en ERP sin conciliar en banco (vincular sin duplicar)");
      }

      existingPaymentCandidates.push({
        candidateKind: "existing_payment",
        collection: "payments",
        id: pm.id,
        clientId: pm.clientId ? String(pm.clientId) : null,
        clientName: party,
        date: candDate,
        amount: pAmt,
        documentId: pm.documentId ? String(pm.documentId) : null,
        documentType: pm.documentType ? String(pm.documentType) : null,
        documentNumber: pm.documentNumber ? String(pm.documentNumber) : null,
        anticipoId: pm.anticipoId ? String(pm.anticipoId) : null,
        bankAccountId: pm.bankAccountId ? String(pm.bankAccountId) : null,
        method: String(pm.method || "Transferencia"),
        reference: String(pm.reference || ""),
        score,
        isStrongMatch: scored.isStrongMatch,
        reasons,
        mismatchWarnings: scored.mismatchWarnings,
      });
    }

    for (const ev of evidencesAll) {
      const evSt = String(ev.status || "").trim().toLowerCase();
      if (isCancelledStatus(evSt) || ev.bankTransactionId) continue;
      if (evSt !== "available" && evSt !== "linked") continue;

      const evAmt = roundMoney(toNumber(ev.amount, 0));
      if (evAmt < 0.01) continue;
      const candDate = normalizeDate(ev.date ?? ev.createdAt, "");
      const party = String(ev.clientName || "Cliente");
      const scored = scoreDocumentCandidate({
        txAbsAmount: absAmount,
        txIsoDate: isoDate,
        txConcept: concept,
        txReference: reference,
        bankAccountName,
        candAmount: evAmt,
        candIsoDate: candDate,
        candPartyName: party,
        candDocNum: ev.id,
      });

      const exactAmtWindow =
        scored.amountDiff < 0.01 &&
        (scored.daysDiff === null || scored.daysDiff <= 15);
      if (!scored.isStrongMatch && !exactAmtWindow) continue;

      const linkedTo = (ev.linkedTo && typeof ev.linkedTo === "object" ? ev.linkedTo : {}) as Record<string, unknown>;
      const linkedAnticipoId = linkedTo.anticipoId ? String(linkedTo.anticipoId) : null;
      const linkedAnticipoFolio =
        typeof linkedTo.anticipoFolio === "number" ? linkedTo.anticipoFolio : null;

      paymentEvidenceCandidates.push({
        candidateKind: "payment_evidence",
        collection: "payment_evidences",
        id: ev.id,
        clientId: ev.clientId ? String(ev.clientId) : null,
        clientName: party,
        date: candDate,
        amount: evAmt,
        status: evSt,
        linkedAnticipoId,
        linkedAnticipoFolio,
        canApplyDirectly: false,
        actionHint:
          evSt === "available"
            ? "Evidencia disponible sin anticipo: NO se puede aplicar directamente como pago; primero debe convertirse en anticipo en el ERP."
            : `Evidencia ligada al anticipo ${linkedAnticipoFolio ? `ANT-${String(linkedAnticipoFolio).padStart(4, "0")}` : linkedAnticipoId || ""}; concilia vinculando ese anticipo.`,
      });
    }

    if (anticipoCandidates.length > 0 || existingPaymentCandidates.length > 0 || paymentEvidenceCandidates.length > 0) {
      warnings.push(
        "Se detectaron anticipos, pagos o evidencias preexistentes para este importe/fecha. Valídalos antes de crear un ingreso nuevo para evitar duplicar cobros."
      );
    }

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
  anticipoCandidates.sort((a, b) => b.score - a.score || a.date.localeCompare(b.date));
  existingPaymentCandidates.sort((a, b) => b.score - a.score || a.date.localeCompare(b.date));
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
      anticipoCandidates: anticipoCandidates.slice(0, limit),
      existingPaymentCandidates: existingPaymentCandidates.slice(0, limit),
      paymentEvidenceCandidates: paymentEvidenceCandidates.slice(0, limit),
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
  mode: "match" | "direct" | "transfer" | "link_anticipo" | "link_payment";
  documentIds?: string[];
  documentCollection?: "facturas" | "remisiones" | "expenses" | "expenses_inbox" | "anticipos" | "payments";
  anticipoId?: string;
  existingPaymentIds?: string[];
  allowNewPaymentIfPreexisting?: boolean;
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
  mode: "match" | "direct" | "transfer" | "link_anticipo" | "link_payment";
  bankAccountId: string;
  reconciledTransactionIds: string[];
  createdPaymentIds: string[];
  linkedPaymentIds?: string[];
  linkedAnticipoId?: string | null;
  createdOutflowIds: string[];
  createdExpenseId: string | null;
  createdJournalEntryIds: string[];
  matchedDocumentIds: string[];
  deduplicated: boolean;
}

async function detectInflowPreexistenceMessage(
  db: Firestore,
  companyId: string,
  bankAccountId: string,
  tx: RawRecord,
  targetClientId?: string | null
): Promise<string | null> {
  const txAbs = roundMoney(Math.abs(toNumber(tx.amount, 0)));
  const txIso = getTxIsoDate(tx);
  const [anticipos, payments, evidences] = await Promise.all([
    fetchCompanyCollection(db, companyId, "anticipos", 0),
    fetchCompanyCollection(db, companyId, "payments", 0),
    fetchCompanyCollection(db, companyId, "payment_evidences", 0),
  ]);

  const inWindow = (rawDate: unknown) => {
    const d = normalizeDate(rawDate, "");
    if (!txIso || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return true;
    return Math.abs(daysBetweenISO(d, txIso)) <= 15;
  };
  const sameClient = (cid: unknown) =>
    !targetClientId || !cid || String(cid) === String(targetClientId);

  const matchingAnticipo = anticipos.find((a) => {
    if (isCancelledStatus(a.status) || a.bankTransactionId) return false;
    const amt = roundMoney(toNumber(a.amount, 0));
    if (Math.abs(amt - txAbs) > 0.05) return false;
    if (!inWindow(a.receivedAt ?? a.date ?? a.createdAt)) return false;
    return sameClient(a.clientId) || String(a.bankAccountId || "") === bankAccountId;
  });
  if (matchingAnticipo) {
    const folioStr =
      matchingAnticipo.folio !== undefined && matchingAnticipo.folio !== null
        ? `ANT-${String(matchingAnticipo.folio).padStart(4, "0")}`
        : matchingAnticipo.id;
    return `Preexistencia detectada: ya existe el anticipo '${folioStr}' (id: ${matchingAnticipo.id}, cliente: ${String(matchingAnticipo.clientName || "Cliente")}, monto: $${toNumber(matchingAnticipo.amount, 0).toFixed(2)}, estatus: ${String(matchingAnticipo.status || "")}) sin conciliar con el banco. Usa mode='link_anticipo' con anticipoId='${matchingAnticipo.id}' en lugar de crear un pago nuevo.`;
  }

  const matchingPayment = payments.find((p) => {
    if (isCancelledStatus(p.status) || p.bankTransactionId) return false;
    if (String(p.documentType || "") === "ingreso_directo") return false;
    const amt = roundMoney(toNumber(p.amount, 0));
    if (Math.abs(amt - txAbs) > 0.05) return false;
    if (!inWindow(p.date ?? p.createdAt)) return false;
    return sameClient(p.clientId) || String(p.bankAccountId || "") === bankAccountId;
  });
  if (matchingPayment) {
    return `Preexistencia detectada: ya existe un cobro registrado en payments (id: ${matchingPayment.id}, cliente: ${String(matchingPayment.clientName || "Cliente")}, doc: ${String(matchingPayment.documentNumber || "")}, monto: $${toNumber(matchingPayment.amount, 0).toFixed(2)}) sin conciliar en banco. Usa mode='link_payment' con existingPaymentIds=['${matchingPayment.id}'] en lugar de duplicar el ingreso.`;
  }

  const availableEvidence = evidences.find((ev) => {
    const evSt = String(ev.status || "").trim().toLowerCase();
    if (evSt !== "available" || ev.bankTransactionId) return false;
    const amt = roundMoney(toNumber(ev.amount, 0));
    if (Math.abs(amt - txAbs) > 0.05) return false;
    if (!inWindow(ev.date ?? ev.createdAt)) return false;
    return sameClient(ev.clientId);
  });
  if (availableEvidence) {
    return `Preexistencia detectada: existe la evidencia de pago disponible '${availableEvidence.id}' (cliente: ${String(availableEvidence.clientName || "Cliente")}, monto: $${toNumber(availableEvidence.amount, 0).toFixed(2)}) que aún no se convierte en anticipo. Una evidencia no puede aplicarse directamente como pago; debe convertirse primero en anticipo en el ERP antes de conciliarla.`;
  }

  return null;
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
      // Direct income — check preexistence first unless explicitly overridden
      if (!input.allowNewPaymentIfPreexisting) {
        for (const tx of txs) {
          const preMsg = await detectInflowPreexistenceMessage(db, companyId, input.bankAccountId, tx);
          if (preMsg) {
            throw new Error(preMsg);
          }
        }
      }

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
          bankTransactionId: tx.id,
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
          createdPaymentIds: [paymentId],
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

  // Link pre-existing anticipo (applied or pending) without creating duplicate revenue
  const resolvedAnticipoId =
    input.anticipoId?.trim() ||
    (input.documentCollection === "anticipos" ? (input.documentIds?.[0] || "").trim() : "");
  if (input.mode === "link_anticipo" || (input.mode === "match" && resolvedAnticipoId)) {
    if (isCharge) {
      throw new Error("La vinculación de anticipos solo aplica a abonos bancarios (> 0).");
    }
    if (uniqueTxIds.length !== 1) {
      throw new Error("La vinculación de un anticipo solo acepta 1 movimiento bancario por operación.");
    }
    if (!resolvedAnticipoId) {
      throw new Error("Debes indicar 'anticipoId' para vincular un anticipo preexistente.");
    }

    const antRef = companyRef.collection("anticipos").doc(resolvedAnticipoId);
    const antSnap = await antRef.get();
    if (!antSnap.exists) {
      throw new Error(`No se encontró el anticipo '${resolvedAnticipoId}'.`);
    }
    const antData = antSnap.data() || {};
    if (isCancelledStatus(antData.status)) {
      throw new Error(`El anticipo '${resolvedAnticipoId}' está cancelado.`);
    }
    if (antData.bankTransactionId && String(antData.bankTransactionId) !== uniqueTxIds[0]) {
      throw new Error(
        `El anticipo '${resolvedAnticipoId}' ya está conciliado con el movimiento '${String(antData.bankTransactionId)}'.`
      );
    }

    const tx = txs[0];
    const txAbs = roundMoney(Math.abs(toNumber(tx.amount, 0)));
    const txDate = getTxIsoDate(tx) || getMexicoTodayISO();
    const folioNum = antData.folio;
    const folioStr =
      folioNum !== undefined && folioNum !== null ? `ANT-${String(folioNum).padStart(4, "0")}` : antSnap.id;
    let antBalance = roundMoney(toNumber(antData.balance, 0));
    const antApplications: any[] = Array.isArray(antData.applications) ? [...antData.applications] : [];
    const targetDocIds = Array.from(
      new Set((input.documentIds || []).filter((id) => id && id !== resolvedAnticipoId))
    );

    const linkedPaymentIds: string[] = [];
    const touchedDocIds: string[] = [];
    const touchedDocNums: string[] = [];
    let createdApplication = false;

    const existingAntPaysSnap = await companyRef
      .collection("payments")
      .where("anticipoId", "==", resolvedAnticipoId)
      .get();

    for (const ep of existingAntPaysSnap.docs) {
      const epData = ep.data();
      if (isCancelledStatus(epData.status)) continue;
      await ep.ref.update({
        bankTransactionId: tx.id,
        bankAccountId: input.bankAccountId,
        bankReconciled: true,
        reconciledAt: nowIso,
      });
      linkedPaymentIds.push(ep.id);
      if (epData.documentId) touchedDocIds.push(String(epData.documentId));
      if (epData.documentNumber) touchedDocNums.push(String(epData.documentNumber));
    }

    // Also resolve remisiones linked to existing order/doc applications on the anticipo
    for (const app of antApplications) {
      const appDocId = String(app?.erpDocumentId || "");
      if (!appDocId) continue;
      const appRemSnap = await companyRef.collection("remisiones").doc(appDocId).get();
      if (appRemSnap.exists && !isCancelledStatus(appRemSnap.data()?.status)) {
        await appRemSnap.ref.update({
          bankReconciled: true,
          reconciledBankTxId: tx.id,
          reconciledBankAccountId: input.bankAccountId,
          reconciledAt: nowIso,
        });
        if (!touchedDocIds.includes(appDocId)) touchedDocIds.push(appDocId);
        const rn = String(appRemSnap.data()?.remissionNumber || appDocId);
        if (!touchedDocNums.includes(rn)) touchedDocNums.push(rn);
      } else {
        const orderRems = await companyRef.collection("remisiones").where("orderId", "==", appDocId).get();
        for (const orDoc of orderRems.docs) {
          if (isCancelledStatus(orDoc.data()?.status)) continue;
          await orDoc.ref.update({
            bankReconciled: true,
            reconciledBankTxId: tx.id,
            reconciledBankAccountId: input.bankAccountId,
            reconciledAt: nowIso,
          });
          if (!touchedDocIds.includes(orDoc.id)) touchedDocIds.push(orDoc.id);
          const rn = String(orDoc.data()?.remissionNumber || orDoc.id);
          if (!touchedDocNums.includes(rn)) touchedDocNums.push(rn);
        }
      }
    }

    // If caller passed target documentIds AND anticipo still has available balance, apply it atomically
    for (const dId of targetDocIds) {
      let col: "remisiones" | "facturas" | "pedidos" | null = null;
      let docSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      for (const c of ["remisiones", "facturas", "pedidos"] as const) {
        const s = await companyRef.collection(c).doc(dId).get();
        if (s.exists) {
          col = c;
          docSnap = s;
          break;
        }
      }
      if (!col || !docSnap) {
        throw new Error(`No se encontró el documento '${dId}' para vincular con '${folioStr}'.`);
      }
      const dData = docSnap.data() || {};
      if (isCancelledStatus(dData.status)) {
        throw new Error(`El documento '${dId}' está cancelado.`);
      }
      const docNum = String(dData.remissionNumber || dData.invoiceNumber || dData.orderNumber || docSnap.id);
      const docTotal = roundMoney(toNumber(dData.totalAmount ?? dData.total, 0));
      const docPaid = roundMoney(toNumber(dData.paidAmount, 0));
      const docOutstanding = roundMoney(Math.max(0, docTotal - docPaid));

      const alreadyCoveredByAnt =
        linkedPaymentIds.length > 0 &&
        (touchedDocIds.includes(docSnap.id) ||
          (dData.orderId && antApplications.some((a) => String(a?.erpDocumentId || "") === String(dData.orderId))));

      if (alreadyCoveredByAnt || docOutstanding < 0.01) {
        await docSnap.ref.update({
          bankReconciled: true,
          reconciledBankTxId: tx.id,
          reconciledBankAccountId: input.bankAccountId,
          reconciledAt: nowIso,
        });
        if (!touchedDocIds.includes(docSnap.id)) touchedDocIds.push(docSnap.id);
        if (!touchedDocNums.includes(docNum)) touchedDocNums.push(docNum);
        continue;
      }

      if (antBalance < 0.01) {
        throw new Error(
          `El anticipo '${folioStr}' ya tiene balance $0.00 y no cubre el saldo pendiente de '${docNum}' ($${docOutstanding.toFixed(2)}).`
        );
      }

      const applyAmt = roundMoney(Math.min(antBalance, docOutstanding));
      const payId = crypto.randomUUID();
      await companyRef.collection("payments").doc(payId).set({
        amount: applyAmt,
        date: txDate,
        method: String(antData.paymentTermName || "Transferencia Electrónica"),
        originalMethod: "Anticipo",
        reference: `Aplicación de Anticipo ${folioStr} (${String(antData.paymentTermName || "Transferencia Electrónica")})`,
        anticipoId: resolvedAnticipoId,
        documentId: docSnap.id,
        documentType: col === "facturas" ? "factura" : col === "pedidos" ? "pedido" : "remision",
        documentNumber: docNum,
        clientId: dData.clientId || antData.clientId || null,
        clientName: String(dData.clientName || antData.clientName || "Cliente"),
        bankAccountId: input.bankAccountId,
        bankTransactionId: tx.id,
        bankReconciled: true,
        ...(dData.orderId ? { orderId: dData.orderId } : {}),
        createdAt: nowIso,
        createdBy: actor.email,
      });
      createdPaymentIds.push(payId);
      createdApplication = true;

      const newPaid = roundMoney(docPaid + applyAmt);
      const updates: Record<string, unknown> = {
        paidAmount: newPaid,
        bankReconciled: true,
        reconciledBankTxId: tx.id,
        reconciledBankAccountId: input.bankAccountId,
        reconciledAt: nowIso,
        updatedAt: nowIso,
      };
      if (newPaid >= docTotal - 0.01 && docTotal > 0) {
        updates.status = col === "remisiones" ? "pagada" : col === "facturas" ? "cobrada" : "pagado";
      }
      await docSnap.ref.update(updates);

      if (col === "remisiones" && dData.orderId) {
        const orderRef = companyRef.collection("pedidos").doc(String(dData.orderId));
        const orderSnap = await orderRef.get();
        if (orderSnap.exists) {
          const oPaid = roundMoney(toNumber(orderSnap.data()?.paidAmount, 0) + applyAmt);
          await orderRef.update({ paidAmount: oPaid, updatedAt: nowIso });
        }
      }

      antBalance = roundMoney(antBalance - applyAmt);
      antApplications.push({
        erpDocumentId: docSnap.id,
        erpDocumentNumber: docNum,
        erpDocumentType: col === "facturas" ? "Invoice" : col === "pedidos" ? "Order" : "Remission",
        amount: applyAmt,
        appliedAt: txDate,
      });
      if (!touchedDocIds.includes(docSnap.id)) touchedDocIds.push(docSnap.id);
      if (!touchedDocNums.includes(docNum)) touchedDocNums.push(docNum);
    }

    await antRef.update({
      balance: antBalance,
      status: antBalance <= 0.01 ? "applied" : antApplications.length > 0 ? "partially_applied" : "pending",
      applications: antApplications,
      bankTransactionId: tx.id,
      bankAccountId: input.bankAccountId,
      bankReconciled: true,
      reconciledAt: nowIso,
      updatedAt: nowIso,
    });

    if (antData.paymentEvidenceId) {
      const evRef = companyRef.collection("payment_evidences").doc(String(antData.paymentEvidenceId));
      const evSnap = await evRef.get();
      if (evSnap.exists) {
        await evRef.update({
          bankTransactionId: tx.id,
          bankAccountId: input.bankAccountId,
          reconciledAt: nowIso,
        });
      }
    }

    await adjustDocNumericField(bankAccRef, "balance", txAbs);

    const matchedIdsOut = touchedDocIds.length > 0 ? touchedDocIds : [resolvedAnticipoId];
    await txRefs[0].update({
      reconciled: true,
      matchedAt: nowIso,
      reconcileType: "link_anticipo",
      matchedAnticipoId: resolvedAnticipoId,
      matchedDocumentId: matchedIdsOut[0],
      matchedDocumentIds: matchedIdsOut,
      matchedDocumentNumbers: touchedDocNums.length > 0 ? touchedDocNums : [folioStr],
      matchedDocumentType: "anticipo",
      createdAnticipoApplication: createdApplication,
      createdPaymentIds,
      linkedPaymentIds,
      reconcileNotes: createdApplication
        ? `Anticipo ${folioStr} aplicado y conciliado con banco`
        : `Anticipo ${folioStr} vinculado con banco sin duplicar cobro`,
      reconciledBy: actor.email,
      reconciledVia: "mcp",
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });

    clearIntelligenceCache(companyId);
    return buildResult(
      companyId,
      {
        mode: "link_anticipo",
        bankAccountId: input.bankAccountId,
        reconciledTransactionIds: uniqueTxIds,
        createdPaymentIds,
        linkedPaymentIds,
        linkedAnticipoId: resolvedAnticipoId,
        createdOutflowIds,
        createdExpenseId,
        createdJournalEntryIds,
        matchedDocumentIds: matchedIdsOut,
        deduplicated: false,
      },
      txs.length + matchedIdsOut.length + 2,
      warnings
    );
  }

  // Link pre-existing payments in ERP without duplicating revenue or paidAmount
  const existingPayIds = Array.from(
    new Set(
      (input.existingPaymentIds || (input.documentCollection === "payments" ? input.documentIds : []) || [])
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
  if (input.mode === "link_payment" || (input.mode === "match" && existingPayIds.length > 0)) {
    if (isCharge) {
      throw new Error("La vinculación de pagos preexistentes solo aplica a abonos bancarios (> 0).");
    }
    if (uniqueTxIds.length !== 1) {
      throw new Error("La vinculación de pagos preexistentes solo acepta 1 movimiento bancario por operación.");
    }
    if (existingPayIds.length === 0) {
      throw new Error("Debes especificar 'existingPaymentIds' para vincular pagos preexistentes.");
    }

    const tx = txs[0];
    const txAbs = roundMoney(Math.abs(toNumber(tx.amount, 0)));
    const linkedDocs: string[] = [];
    const linkedDocNums: string[] = [];

    for (const pId of existingPayIds) {
      const pRef = companyRef.collection("payments").doc(pId);
      const pSnap = await pRef.get();
      if (!pSnap.exists) {
        throw new Error(`No se encontró el pago '${pId}'.`);
      }
      const pData = pSnap.data() || {};
      if (isCancelledStatus(pData.status)) {
        throw new Error(`El pago '${pId}' está cancelado.`);
      }
      if (pData.bankTransactionId && String(pData.bankTransactionId) !== tx.id) {
        throw new Error(`El pago '${pId}' ya está conciliado con el movimiento '${String(pData.bankTransactionId)}'.`);
      }
      await pRef.update({
        bankTransactionId: tx.id,
        bankAccountId: input.bankAccountId,
        bankReconciled: true,
        reconciledAt: nowIso,
      });

      const docRefId = pData.documentId ? String(pData.documentId) : "";
      if (docRefId) {
        const docCol = String(pData.documentType || "") === "factura" ? "facturas" : "remisiones";
        const dRef = companyRef.collection(docCol).doc(docRefId);
        if ((await dRef.get()).exists) {
          await dRef.update({
            bankReconciled: true,
            reconciledBankTxId: tx.id,
            reconciledBankAccountId: input.bankAccountId,
            reconciledAt: nowIso,
          });
        }
        if (!linkedDocs.includes(docRefId)) linkedDocs.push(docRefId);
      }
      if (pData.documentNumber && !linkedDocNums.includes(String(pData.documentNumber))) {
        linkedDocNums.push(String(pData.documentNumber));
      }
      if (pData.anticipoId) {
        const aRef = companyRef.collection("anticipos").doc(String(pData.anticipoId));
        if ((await aRef.get()).exists) {
          await aRef.update({ bankTransactionId: tx.id, bankReconciled: true, reconciledAt: nowIso });
        }
      }
    }

    await adjustDocNumericField(bankAccRef, "balance", txAbs);
    const matchedIdsOut = linkedDocs.length > 0 ? linkedDocs : existingPayIds;
    await txRefs[0].update({
      reconciled: true,
      matchedAt: nowIso,
      reconcileType: "link_payment",
      matchedDocumentId: matchedIdsOut[0],
      matchedDocumentIds: matchedIdsOut,
      matchedDocumentNumbers: linkedDocNums.length > 0 ? linkedDocNums : existingPayIds,
      matchedDocumentType: "existing_payment",
      linkedPaymentIds: existingPayIds,
      reconcileNotes: `Cobro(s) preexistente(s) vinculados sin duplicar ingreso`,
      reconciledBy: actor.email,
      reconciledVia: "mcp",
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });

    clearIntelligenceCache(companyId);
    return buildResult(
      companyId,
      {
        mode: "link_payment",
        bankAccountId: input.bankAccountId,
        reconciledTransactionIds: uniqueTxIds,
        createdPaymentIds,
        linkedPaymentIds: existingPayIds,
        createdOutflowIds,
        createdExpenseId,
        createdJournalEntryIds,
        matchedDocumentIds: matchedIdsOut,
        deduplicated: false,
      },
      txs.length + existingPayIds.length + 1,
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
    const isEcommerceRem =
      foundCol === "remisiones" &&
      (/^ECOM-/i.test(String(foundData.remissionNumber || foundData.number || "")) ||
        /shopify|ecommerce|web|tienda/i.test(String(foundData.channel || foundData.origin || "")));
    const isTpvSale = foundCol === "remisiones" && ((st === "pagada" || paid >= total - 0.01) && (hasCard || isEcommerceRem));

    if (!isTpvSale && !input.allowNewPaymentIfPreexisting && outstanding < 0.01 && total > 0) {
      throw new Error(
        `El documento '${String(foundData.remissionNumber || foundData.invoiceNumber || foundData.id)}' ya está pagado ($${paid.toFixed(2)} de $${total.toFixed(2)}). Verifica en find_reconciliation_candidates si corresponde a un anticipo o cobro preexistente y usa mode='link_anticipo' o 'link_payment' sin crear otro ingreso.`
      );
    }

    resolvedDocs.push({
      col: foundCol,
      data: foundData,
      isTpvSale,
      num: String(foundData.remissionNumber || foundData.invoiceNumber || foundData.number || foundData.id),
      outstanding,
      total,
    });
  }

  // Also guard non-TPV single/multi document match against pre-existing unlinked anticipos/payments/evidences
  if (!resolvedDocs.some((d) => d.isTpvSale) && !input.allowNewPaymentIfPreexisting) {
    const targetClient = resolvedDocs[0]?.data?.clientId ? String(resolvedDocs[0].data.clientId) : null;
    for (const tx of txs) {
      const preMsg = await detectInflowPreexistenceMessage(db, companyId, input.bankAccountId, tx, targetClient);
      if (preMsg) {
        throw new Error(preMsg);
      }
    }
  }

  const isTpvBatch = resolvedDocs.some((d) => d.isTpvSale) || resolvedDocs.length > 1;
  const matchedNums = resolvedDocs.map((d) => d.num);
  const matchedIds = resolvedDocs.map((d) => d.data.id);

  for (let i = 0; i < txs.length; i++) {
    const tx = txs[i];
    const txAbs = roundMoney(Math.abs(toNumber(tx.amount, 0)));
    const txDate = getTxIsoDate(tx) || getMexicoTodayISO();
    const txCreatedPaymentIds: string[] = [];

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
          bankTransactionId: tx.id,
          createdAt: nowIso,
          createdBy: actor.email,
        };
        if (docItem.col === "remisiones" && docItem.data.orderId) {
          paymentPayload.orderId = docItem.data.orderId;
        }
        await companyRef.collection("payments").doc(paymentId).set(paymentPayload);
        createdPaymentIds.push(paymentId);
        txCreatedPaymentIds.push(paymentId);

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
            if (
              String(oData.status || "").toLowerCase() !== "remisionado" &&
              orderPaid >= orderTotal - 0.01 &&
              orderTotal > 0
            ) {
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
      ...(txCreatedPaymentIds.length > 0 ? { createdPaymentIds: txCreatedPaymentIds } : {}),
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
    const matchedAnticipoId = tx.matchedAnticipoId ? String(tx.matchedAnticipoId) : null;
    const storedCreatedPayIds: string[] = Array.isArray(tx.createdPaymentIds)
      ? tx.createdPaymentIds.map(String)
      : [];
    const storedLinkedPayIds: string[] = Array.isArray(tx.linkedPaymentIds)
      ? tx.linkedPaymentIds.map(String)
      : [];

    if (type === "link_payment" || (type !== "tpv_batch" && storedLinkedPayIds.length > 0 && type === "link_anticipo" && tx.createdAnticipoApplication !== true)) {
      for (const pId of storedLinkedPayIds) {
        const pRef = companyRef.collection("payments").doc(pId);
        const pSnap = await pRef.get();
        if (pSnap.exists) {
          await pRef.update({ bankTransactionId: null, bankReconciled: false, reconciledAt: null });
        }
      }
      if (matchedAnticipoId) {
        const aRef = companyRef.collection("anticipos").doc(matchedAnticipoId);
        const aSnap = await aRef.get();
        if (aSnap.exists) {
          await aRef.update({ bankTransactionId: null, bankReconciled: false, reconciledAt: null });
          if (aSnap.data()?.paymentEvidenceId) {
            const evRef = companyRef.collection("payment_evidences").doc(String(aSnap.data()?.paymentEvidenceId));
            if ((await evRef.get()).exists) {
              await evRef.update({ bankTransactionId: null, reconciledAt: null });
            }
          }
        }
        revertedDocumentIds.push(matchedAnticipoId);
      }
      for (const mId of matchedIds) {
        const remRef = companyRef.collection("remisiones").doc(mId);
        const remSnap = await remRef.get();
        if (remSnap.exists && remSnap.data()?.bankReconciled) {
          await remRef.update({
            bankReconciled: false,
            reconciledBankTxId: null,
            reconciledBankAccountId: null,
            reconciledAt: null,
          });
          if (!revertedDocumentIds.includes(mId)) revertedDocumentIds.push(mId);
        }
      }
    } else if (type === "link_anticipo" && matchedAnticipoId) {
      const aRef = companyRef.collection("anticipos").doc(matchedAnticipoId);
      const aSnap = await aRef.get();
      let revertAmt = 0;
      if (tx.createdAnticipoApplication === true && storedCreatedPayIds.length > 0) {
        for (const cpId of storedCreatedPayIds) {
          const cpRef = companyRef.collection("payments").doc(cpId);
          const cpSnap = await cpRef.get();
          if (cpSnap.exists && !isCancelledStatus(cpSnap.data()?.status)) {
            revertAmt += toNumber(cpSnap.data()?.amount, 0);
            await cpRef.update({
              status: "cancelado",
              canceledAt: nowIso,
              canceledBy: actor.email,
              cancelReason: input.reason || "Desconciliación bancaria MCP",
            });
            cancelledPaymentIds.push(cpId);
          }
        }
      }
      if (aSnap.exists) {
        const aData = aSnap.data() || {};
        const aUpdates: Record<string, unknown> = {
          bankTransactionId: null,
          bankReconciled: false,
          reconciledAt: null,
          updatedAt: nowIso,
        };
        if (revertAmt > 0) {
          const origAmt = toNumber(aData.amount, 0);
          const newBal = roundMoney(Math.min(origAmt, toNumber(aData.balance, 0) + revertAmt));
          const oldApps = Array.isArray(aData.applications) ? aData.applications : [];
          const filteredApps = oldApps.filter((app: any) => !matchedIds.includes(String(app?.erpDocumentId || "")));
          aUpdates.balance = newBal;
          aUpdates.applications = filteredApps;
          aUpdates.status = filteredApps.length === 0 || newBal >= origAmt - 0.01 ? "pending" : "partially_applied";
        }
        await aRef.update(aUpdates);
        if (aData.paymentEvidenceId) {
          const evRef = companyRef.collection("payment_evidences").doc(String(aData.paymentEvidenceId));
          if ((await evRef.get()).exists) {
            await evRef.update({ bankTransactionId: null, reconciledAt: null });
          }
        }
        revertedDocumentIds.push(matchedAnticipoId);
      }

      if (revertAmt > 0) {
        for (const mId of matchedIds) {
          if (mId === matchedAnticipoId) continue;
          const remRef = companyRef.collection("remisiones").doc(mId);
          const remSnap = await remRef.get();
          if (remSnap.exists) {
            const remData = remSnap.data() || {};
            const remTotal = roundMoney(toNumber(remData.totalAmount ?? remData.total, 0));
            const newPaid = roundMoney(Math.max(0, toNumber(remData.paidAmount, 0) - revertAmt));
            await remRef.update({
              paidAmount: newPaid,
              status: newPaid >= remTotal - 0.01 && remTotal > 0 ? "pagada" : "activa",
              bankReconciled: false,
              reconciledBankTxId: null,
              reconciledBankAccountId: null,
              reconciledAt: null,
            });
            revertedDocumentIds.push(mId);
          }
        }
      }
    } else {
      // Standard match / direct / tpv_batch inflow unmatch
      let cancelledSum = 0;
      if (type !== "tpv_batch" && type !== "transfer") {
        if (storedCreatedPayIds.length > 0) {
          for (const cpId of storedCreatedPayIds) {
            const cpRef = companyRef.collection("payments").doc(cpId);
            const cpSnap = await cpRef.get();
            if (cpSnap.exists && !isCancelledStatus(cpSnap.data()?.status)) {
              cancelledSum += toNumber(cpSnap.data()?.amount, 0);
              await cpRef.update({
                status: "cancelado",
                canceledAt: nowIso,
                canceledBy: actor.email,
                cancelReason: input.reason || "Desconciliación bancaria MCP",
              });
              cancelledPaymentIds.push(cpId);
            }
          }
        } else {
          const paymentsSnap = await companyRef
            .collection("payments")
            .where("bankAccountId", "==", input.bankAccountId)
            .get();
          const txIso = getTxIsoDate(tx);
          for (const pDoc of paymentsSnap.docs) {
            const pData = pDoc.data();
            if (isCancelledStatus(pData.status)) continue;
            // Never cancel pre-existing anticipo application payments during a non-anticipo unmatch
            if (pData.anticipoId || String(pData.originalMethod || "") === "Anticipo") continue;
            const pDocId = pData.documentId ? String(pData.documentId) : null;
            const matchesDoc = pDocId
              ? matchedIds.includes(pDocId)
              : type === "direct" && pData.documentType === "ingreso_directo";
            const matchesAmount = Math.abs(toNumber(pData.amount, 0) - absAmount) < 0.05;
            const matchesDate = !txIso || normalizeDate(pData.date, "") === txIso;
            if (matchesDoc && matchesAmount && matchesDate) {
              cancelledSum += toNumber(pData.amount, 0);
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

      const subtractAmt = cancelledSum > 0 ? roundMoney(cancelledSum) : absAmount;

      for (const mId of matchedIds) {
        const remRef = companyRef.collection("remisiones").doc(mId);
        const remSnap = await remRef.get();
        if (remSnap.exists) {
          const remData = remSnap.data() || {};
          if (remData.bankReconciled || remData.isTpvSale || type === "tpv_batch") {
            await remRef.update({
              bankReconciled: false,
              reconciledBankTxId: null,
              reconciledBankAccountId: null,
              reconciledAt: null,
            });
          } else {
            const remTotal = roundMoney(toNumber(remData.totalAmount ?? remData.total, 0));
            const currentPaid = toNumber(remData.paidAmount, 0);
            const newPaid = roundMoney(Math.max(0, currentPaid - subtractAmt));
            await remRef.update({
              paidAmount: newPaid,
              status: newPaid >= remTotal - 0.01 && remTotal > 0 ? "pagada" : "activa",
            });
            if (remData.orderId) {
              const orderRef = companyRef.collection("pedidos").doc(String(remData.orderId));
              const orderSnap = await orderRef.get();
              if (orderSnap.exists) {
                const oData = orderSnap.data() || {};
                const orderPaid = roundMoney(Math.max(0, toNumber(oData.paidAmount, 0) - subtractAmt));
                const orderTotal = toNumber(oData.totalAmount, 0);
                // Preserve 'remisionado' if any active/paid remision still links to this order
                const siblingRems = await companyRef
                  .collection("remisiones")
                  .where("orderId", "==", String(remData.orderId))
                  .get();
                const hasActiveRem = siblingRems.docs.some((s) => !isCancelledStatus(s.data()?.status));
                const nextOrderStatus = hasActiveRem
                  ? "remisionado"
                  : orderPaid >= orderTotal - 0.01 && orderTotal > 0
                  ? "pagado"
                  : "por_surtir";
                await orderRef.update({
                  paidAmount: orderPaid,
                  status: nextOrderStatus,
                  updatedAt: nowIso,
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
          const fData = fSnap.data() || {};
          const fTotal = roundMoney(toNumber(fData.totalAmount ?? fData.total, 0));
          const newPaid = roundMoney(Math.max(0, toNumber(fData.paidAmount, 0) - subtractAmt));
          await fRef.update({
            paidAmount: newPaid,
            status: newPaid >= fTotal - 0.01 && fTotal > 0 ? "cobrada" : "por_cobrar",
          });
          revertedDocumentIds.push(docId);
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
    matchedAnticipoId: null,
    matchedDocumentId: null,
    matchedDocumentIds: null,
    matchedDocumentNumbers: null,
    matchedDocumentType: null,
    createdAnticipoApplication: null,
    createdPaymentIds: null,
    linkedPaymentIds: null,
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

import type { Firestore } from "firebase-admin/firestore";
import { isCreditAccount } from "../../types/bank";
import {
  MONTH_SHORT_ES,
  isISODateInRange,
  normalizeDateToMexicoISO,
  parseISODateParts,
  resolvePeriodRange,
} from "./dateUtils";
import {
  type RawRecord,
  fetchBankAccountTransactions,
  fetchCompanyCollection,
} from "./firestoreLoader";
import { normalizeText, roundMoney, roundPct, toNumber } from "./normalize";
import type { IntelligenceResult, PeriodFilter } from "./types";

export interface BankAccountWithTransactions {
  account: RawRecord;
  transactions: RawRecord[];
}

export interface CashFlowInputDataset {
  payments: RawRecord[];
  outflows: RawRecord[];
  bankAccounts: BankAccountWithTransactions[];
  locations: RawRecord[];
}

export interface CashFlowQueryOptions {
  period?: PeriodFilter;
  locationId?: string;
  method?: string;
  inflowDocumentType?: string;
  outflowDocumentType?: "orden_compra" | "gasto" | "recepcion" | "gasto_manual" | "all";
  bankAccountId?: string;
  providerSearch?: string;
  includeMonthlySeries?: boolean;
  includeBankAccounts?: boolean;
}

export interface BankAccountBalanceRow {
  id: string;
  name: string;
  type: string;
  isCredit: boolean;
  currency: string;
  currentBalance: number;
  transactionsCount: number;
}

export interface RealCashFlowData {
  totalInflows: number;
  totalOutflows: number;
  netCashFlow: number;
  inflowsCount: number;
  outflowsCount: number;
  inflowsByMethod: { method: string; amount: number; count: number; sharePct: number }[];
  inflowsByDocumentType: { documentType: string; amount: number; count: number; sharePct: number }[];
  inflowsByLocation: { locationName: string; amount: number; count: number; sharePct: number }[];
  outflowsByDocumentType: { documentType: string; amount: number; count: number; sharePct: number }[];
  outflowsByBankAccount: { bankAccountName: string; amount: number; count: number; sharePct: number }[];
  topOutflowProviders: { providerName: string; amount: number; count: number; sharePct: number }[];
  monthlySeries?: { monthKey: string; label: string; inflows: number; outflows: number; net: number }[];
  bankBalances?: {
    liquidCashBalance: number;
    creditAccountsBalance: number;
    netConsolidatedBalance: number;
    accounts: BankAccountBalanceRow[];
  };
}

function mapMethodMatches(paymentMethod: unknown, origMethod: unknown, ref: unknown, filter: string): boolean {
  const f = normalizeText(filter);
  const m = normalizeText(paymentMethod);
  const om = normalizeText(origMethod);
  const r = normalizeText(ref);

  const check = (val: string) => (f === "tarjeta" ? val.includes("tarjeta") : val === f || val.includes(f));
  if (check(m)) return true;
  if (m === "anticipo" || om === "anticipo") {
    if (om && om !== "anticipo" && check(om)) return true;
    if (r.includes(f)) return true;
  }
  return false;
}

export function computeRealCashFlow(
  companyId: string,
  dataset: CashFlowInputDataset,
  options?: CashFlowQueryOptions,
  referenceDate: Date = new Date()
): IntelligenceResult<RealCashFlowData> {
  const range = resolvePeriodRange(options?.period, "this_month", referenceDate);
  const warnings: string[] = [];

  const locationMap: Record<string, string> = {};
  for (const loc of dataset.locations) {
    locationMap[loc.id] = String(loc.name || loc.Name || "Sucursal General").trim();
  }

  const bankNameMap: Record<string, string> = {};
  for (const { account } of dataset.bankAccounts) {
    bankNameMap[account.id] = String(account.name || account.Name || "Cuenta sin nombre").trim();
  }

  // 1. Inflows from `payments`
  let totalInflows = 0;
  let inflowsCount = 0;
  const inflowMethodMap = new Map<string, { amount: number; count: number }>();
  const inflowDocTypeMap = new Map<string, { amount: number; count: number }>();
  const inflowLocMap = new Map<string, { amount: number; count: number }>();
  const monthlyMap = new Map<string, { label: string; inflows: number; outflows: number }>();

  const ensureMonth = (dateISO: string) => {
    const p = parseISODateParts(dateISO);
    if (!p) return null;
    const key = `${p.year}-${String(p.monthOne).padStart(2, "0")}`;
    let entry = monthlyMap.get(key);
    if (!entry) {
      entry = { label: `${MONTH_SHORT_ES[p.monthZero]} ${p.year}`, inflows: 0, outflows: 0 };
      monthlyMap.set(key, entry);
    }
    return entry;
  };

  for (const pm of dataset.payments) {
    if (String(pm.status || "").toLowerCase() === "cancelado") continue;
    if (options?.locationId && options.locationId !== "all" && pm.locationId !== options.locationId) {
      continue;
    }
    if (
      options?.inflowDocumentType &&
      options.inflowDocumentType !== "all" &&
      String(pm.documentType || "").toLowerCase() !== options.inflowDocumentType.toLowerCase()
    ) {
      continue;
    }
    if (
      options?.method &&
      options.method !== "all" &&
      !mapMethodMatches(pm.method, pm.originalMethod, pm.reference, options.method)
    ) {
      continue;
    }

    const dateISO = normalizeDateToMexicoISO(pm.date || pm.createdAt);
    if (!dateISO || !isISODateInRange(dateISO, range)) continue;

    const amt = toNumber(pm.amount, 0);
    if (amt <= 0) continue;

    totalInflows += amt;
    inflowsCount++;

    const methodLabel = String(pm.method || "Sin especificar").trim();
    const mEntry = inflowMethodMap.get(methodLabel) || { amount: 0, count: 0 };
    mEntry.amount += amt;
    mEntry.count++;
    inflowMethodMap.set(methodLabel, mEntry);

    const docTypeLabel = String(pm.documentType || "otro").trim();
    const dtEntry = inflowDocTypeMap.get(docTypeLabel) || { amount: 0, count: 0 };
    dtEntry.amount += amt;
    dtEntry.count++;
    inflowDocTypeMap.set(docTypeLabel, dtEntry);

    const locName =
      (typeof pm.locationId === "string" && locationMap[pm.locationId]) ||
      String(pm.locationName || "General");
    const lEntry = inflowLocMap.get(locName) || { amount: 0, count: 0 };
    lEntry.amount += amt;
    lEntry.count++;
    inflowLocMap.set(locName, lEntry);

    const mon = ensureMonth(dateISO);
    if (mon) mon.inflows += amt;
  }

  // 2. Outflows from `outflows`
  let totalOutflows = 0;
  let outflowsCount = 0;
  const outflowDocTypeMap = new Map<string, { amount: number; count: number }>();
  const outflowBankMap = new Map<string, { amount: number; count: number }>();
  const outflowProviderMap = new Map<string, { amount: number; count: number }>();

  for (const out of dataset.outflows) {
    if (String(out.status || "").toLowerCase() === "cancelado") continue;
    if (
      options?.outflowDocumentType &&
      options.outflowDocumentType !== "all" &&
      String(out.documentType || "").toLowerCase() !== options.outflowDocumentType.toLowerCase()
    ) {
      continue;
    }
    if (options?.bankAccountId && options.bankAccountId !== "all" && out.bankAccountId !== options.bankAccountId) {
      continue;
    }
    if (
      options?.method &&
      options.method !== "all" &&
      !normalizeText(out.method).includes(normalizeText(options.method))
    ) {
      continue;
    }
    if (options?.providerSearch) {
      const q = normalizeText(options.providerSearch);
      if (!normalizeText(out.providerName || "").includes(q)) continue;
    }

    const dateISO = normalizeDateToMexicoISO(out.date || out.createdAt);
    if (!dateISO || !isISODateInRange(dateISO, range)) continue;

    const amt = toNumber(out.amount, 0);
    if (amt <= 0) continue;

    totalOutflows += amt;
    outflowsCount++;

    const docTypeLabel = String(out.documentType || "otro").trim();
    const dtEntry = outflowDocTypeMap.get(docTypeLabel) || { amount: 0, count: 0 };
    dtEntry.amount += amt;
    dtEntry.count++;
    outflowDocTypeMap.set(docTypeLabel, dtEntry);

    const bankName =
      (typeof out.bankAccountId === "string" && bankNameMap[out.bankAccountId]) ||
      String(out.bankAccountName || "Cuenta no especificada");
    const bEntry = outflowBankMap.get(bankName) || { amount: 0, count: 0 };
    bEntry.amount += amt;
    bEntry.count++;
    outflowBankMap.set(bankName, bEntry);

    const provName = String(out.providerName || "Proveedor General").trim();
    const pEntry = outflowProviderMap.get(provName) || { amount: 0, count: 0 };
    pEntry.amount += amt;
    pEntry.count++;
    outflowProviderMap.set(provName, pEntry);

    const mon = ensureMonth(dateISO);
    if (mon) mon.outflows += amt;
  }

  const mapToSortedRows = <K extends string>(
    map: Map<string, { amount: number; count: number }>,
    total: number,
    keyName: K
  ) =>
    Array.from(map.entries())
      .map(([name, val]) => ({
        [keyName]: name,
        amount: roundMoney(val.amount),
        count: val.count,
        sharePct: total > 0 ? roundPct((val.amount / total) * 100) : 0,
      }))
      .sort((a, b) => b.amount - a.amount) as (Record<K, string> & {
      amount: number;
      count: number;
      sharePct: number;
    })[];

  const data: RealCashFlowData = {
    totalInflows: roundMoney(totalInflows),
    totalOutflows: roundMoney(totalOutflows),
    netCashFlow: roundMoney(totalInflows - totalOutflows),
    inflowsCount,
    outflowsCount,
    inflowsByMethod: mapToSortedRows(inflowMethodMap, totalInflows, "method"),
    inflowsByDocumentType: mapToSortedRows(inflowDocTypeMap, totalInflows, "documentType"),
    inflowsByLocation: mapToSortedRows(inflowLocMap, totalInflows, "locationName"),
    outflowsByDocumentType: mapToSortedRows(outflowDocTypeMap, totalOutflows, "documentType"),
    outflowsByBankAccount: mapToSortedRows(outflowBankMap, totalOutflows, "bankAccountName"),
    topOutflowProviders: mapToSortedRows(outflowProviderMap, totalOutflows, "providerName").slice(0, 15),
  };

  if (options?.includeMonthlySeries !== false) {
    data.monthlySeries = Array.from(monthlyMap.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([monthKey, v]) => ({
        monthKey,
        label: v.label,
        inflows: roundMoney(v.inflows),
        outflows: roundMoney(v.outflows),
        net: roundMoney(v.inflows - v.outflows),
      }));
  }

  // 3. Bank balances
  if (options?.includeBankAccounts !== false) {
    let liquidCashBalance = 0;
    let creditAccountsBalance = 0;
    const accounts: BankAccountBalanceRow[] = [];
    const nonMxnCurrencies = new Set<string>();

    for (const { account, transactions } of dataset.bankAccounts) {
      const hasInitial = account.initialBalance !== undefined && account.initialBalance !== null;
      const currentBalance =
        transactions.length > 0 || hasInitial
          ? toNumber(account.initialBalance, 0) +
            transactions.reduce((sum, tx) => sum + toNumber(tx.amount, 0), 0)
          : toNumber(account.balance ?? account.Balance, 0);

      const currency = String(account.currency || account.CurrencyCode || "MXN").toUpperCase().trim();
      if (currency && currency !== "MXN") {
        nonMxnCurrencies.add(currency);
      }

      const isCredit = isCreditAccount(account);
      if (isCredit) {
        creditAccountsBalance += currentBalance;
      } else {
        liquidCashBalance += currentBalance;
      }

      accounts.push({
        id: account.id,
        name: String(account.name || account.Name || "Cuenta sin nombre").trim(),
        type: String(account.type || account.TypeText || "bank"),
        isCredit,
        currency,
        currentBalance: roundMoney(currentBalance),
        transactionsCount: transactions.length,
      });
    }

    if (nonMxnCurrencies.size > 0) {
      warnings.push(
        `Se detectaron cuentas bancarias en moneda distinta a MXN (${Array.from(nonMxnCurrencies).join(", ")}); sus saldos se reportan nominalmente sin conversión cambiaria.`
      );
    }

    accounts.sort((a, b) => b.currentBalance - a.currentBalance);
    data.bankBalances = {
      liquidCashBalance: roundMoney(liquidCashBalance),
      creditAccountsBalance: roundMoney(creditAccountsBalance),
      netConsolidatedBalance: roundMoney(liquidCashBalance + creditAccountsBalance),
      accounts,
    };
  }

  const txScanned = dataset.bankAccounts.reduce((s, b) => s + b.transactions.length, 0);

  return {
    data,
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Flujo de efectivo histórico real con importes totales (con IVA): Entradas de colección `payments` (status != cancelado) menos Salidas de colección `outflows` (status != cancelado). Saldos bancarios calculados como initialBalance + sum(transactions).",
      warnings,
      scannedDocsCount:
        dataset.payments.length + dataset.outflows.length + dataset.bankAccounts.length + txScanned,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export async function loadCashFlowDataset(
  db: Firestore,
  companyId: string,
  includeBankAccounts: boolean = true
): Promise<CashFlowInputDataset> {
  const [payments, outflows, bankAccDocs, locations] = await Promise.all([
    fetchCompanyCollection(db, companyId, "payments"),
    fetchCompanyCollection(db, companyId, "outflows"),
    includeBankAccounts ? fetchCompanyCollection(db, companyId, "bankAccounts") : Promise.resolve([]),
    fetchCompanyCollection(db, companyId, "locations"),
  ]);

  const bankAccounts: BankAccountWithTransactions[] = includeBankAccounts
    ? await Promise.all(
        bankAccDocs.map(async (account) => {
          const transactions = await fetchBankAccountTransactions(db, companyId, account.id);
          return { account, transactions };
        })
      )
    : [];

  return { payments, outflows, bankAccounts, locations };
}

export async function getRealCashFlow(
  db: Firestore,
  companyId: string,
  options?: CashFlowQueryOptions
): Promise<IntelligenceResult<RealCashFlowData>> {
  const dataset = await loadCashFlowDataset(
    db,
    companyId,
    options?.includeBankAccounts !== false
  );
  return computeRealCashFlow(companyId, dataset, options);
}

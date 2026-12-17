import { cleanText, normalizeDate } from "./bankTransactionMatcher";

export type ChargeGroupCategory =
  | "tpv_commissions"
  | "bank_fees"
  | "repetitive_small_charges";

export interface BankTxForGrouping {
  id: string;
  date?: unknown;
  createdAt?: unknown;
  amount: number;
  concept?: string;
  reference?: string;
  reconciled?: boolean;
}

export interface CandidateDocForGrouping {
  id: string;
  date?: string;
  total: number;
  emitterName?: string;
  emitterRfc?: string;
  vendorName?: string;
  concept?: string;
  invoiceNumber?: string;
  documentNumber?: string;
  uuid?: string;
  _type?: "gasto" | "gasto_manual";
  [key: string]: any;
}

export interface RepetitiveChargeClassification {
  category: ChargeGroupCategory;
  groupKey: string;
  label: string;
  isBankCharge: boolean;
  isVatLine: boolean;
}

export interface RepetitiveChargeGroup {
  groupId: string;
  category: ChargeGroupCategory;
  groupKey: string;
  label: string;
  monthKey: string; // YYYY-MM
  isBankCharge: boolean;
  txs: BankTxForGrouping[];
  txIds: string[];
  totalAmount: number;
  feeSubtotal: number;
  vatSubtotal: number;
  firstDate: string;
  lastDate: string;
  matchedConsolidatedCandidate: CandidateDocForGrouping | null;
}

export interface GroupBuildOptions {
  feeMaxAmount?: number; // Default 1500 MXN
  smallChargeMaxAmount?: number; // Default 500 MXN
  minFeeCount?: number; // Default 2
  minRepetitiveCount?: number; // Default 3
  bankAccountName?: string;
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function isExcludedFromGrouping(conceptUpper: string): boolean {
  return (
    conceptUpper.includes("RETIRO CAJERO") ||
    conceptUpper.includes("DISPOSICION") ||
    conceptUpper.includes("TRASPAS") ||
    conceptUpper.includes("SPEI ENVIADO") ||
    conceptUpper.includes("SPEI RECIB") ||
    conceptUpper.includes("PAGO TARJETA") ||
    conceptUpper.includes("PAGO DE TARJETA") ||
    conceptUpper.includes("PAGO A TARJETA") ||
    conceptUpper.includes("PAGO TC") ||
    conceptUpper.includes("PAGO TDC") ||
    conceptUpper.includes("TARJETA DE CREDITO")
  );
}

/**
 * Normalizes a repetitive non-bank concept by removing volatile references,
 * authorization numbers, dates, timestamps and numeric folios.
 */
export function buildStableConceptKey(rawConcept: string): { key: string; label: string } {
  const cleaned = String(rawConcept || "")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/RFC:\s*[A-Z&]{3,4}\s*\d{6}\s*[A-Z0-9]{3}/g, " ")
    .replace(/\b(AUT|REF|FOLIO|ID|OPER|OP|NUM|NO)[:.\s#-]*[A-Z0-9-]+\b/g, " ")
    .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, " ")
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, " ")
    .replace(/\*{2,}[A-Z0-9]*/g, " ")
    .replace(/\b\d{3,}\b/g, " ")
    .replace(/[^A-Z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const words = cleaned.split(" ").filter((w) => w.length >= 2);
  const stableWords = words.slice(0, 4);
  const label = stableWords.join(" ");
  const key = label.replace(/\s+/g, "_");
  return { key, label };
}

/**
 * Classifies whether an outflow transaction is eligible for grouped reconciliation.
 */
export function classifyRepetitiveCharge(
  rawConcept: string,
  absAmount: number,
  options?: Pick<GroupBuildOptions, "feeMaxAmount" | "smallChargeMaxAmount">
): RepetitiveChargeClassification | null {
  if (!Number.isFinite(absAmount) || absAmount <= 0) return null;

  const feeMax = options?.feeMaxAmount ?? 1500;
  const smallMax = options?.smallChargeMaxAmount ?? 500;
  const upper = String(rawConcept || "")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();

  if (!upper || isExcludedFromGrouping(upper)) {
    return null;
  }

  // 1. TPV / terminal commissions & their VAT
  const isTpvVat =
    upper.includes("IVA TASA") ||
    upper.includes("IVA COM. VTA") ||
    upper.includes("IVA COM VTA") ||
    upper.includes("IVA TPV") ||
    upper.includes("IVA TERMINAL") ||
    upper.includes("IVA COM.");

  const isTpvFee =
    upper.includes("TASA DE DES") ||
    upper.includes("TASA DESCUENTO") ||
    upper.includes("COM. VTA") ||
    upper.includes("COM VTA") ||
    upper.includes("COMISION TPV") ||
    upper.includes("SERVICIO TPV") ||
    upper.includes("RENTA TPV") ||
    upper.includes("TERMINALES PUNTO DE VENTA") ||
    upper.includes("TERMINAL PUNTO DE VENTA") ||
    upper.includes("CUOTA ADQUIRENTE");

  if ((isTpvFee || isTpvVat) && absAmount <= feeMax) {
    return {
      category: "tpv_commissions",
      groupKey: "tpv_commissions",
      label: "Comisiones e IVA por Terminal Punto de Venta (TPV)",
      isBankCharge: true,
      isVatLine: isTpvVat,
    };
  }

  // 2. General bank commissions & VAT / financing fees
  const isGeneralBankVat = upper.includes("IVA COMISION") || upper.includes("IVA INTERES");
  const isGeneralBankFee =
    upper.includes("COMISION") ||
    upper.includes("MANEJO DE CUENTA") ||
    upper.includes("CUOTA MENSUAL") ||
    upper.includes("MEMBRESIA") ||
    upper.includes("ANUALIDAD") ||
    upper.includes("INTERES") ||
    upper.includes("SEGURO");

  if ((isGeneralBankFee || isGeneralBankVat) && absAmount <= feeMax) {
    return {
      category: "bank_fees",
      groupKey: "bank_fees",
      label: "Comisiones e IVA Bancarios",
      isBankCharge: true,
      isVatLine: isGeneralBankVat,
    };
  }

  // 3. Other small repetitive charges (e.g. repeated small platform/parcel charges without XML)
  if (absAmount <= smallMax) {
    const { key, label } = buildStableConceptKey(upper);
    if (key.replace(/_/g, "").length >= 4) {
      return {
        category: "repetitive_small_charges",
        groupKey: key,
        label: `Cargos repetitivos: ${label}`,
        isBankCharge: false,
        isVatLine: false,
      };
    }
  }

  return null;
}

function getMonthKey(isoDate: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(isoDate) ? isoDate.slice(0, 7) : "sin-fecha";
}

function isSameOrCloseMonth(candDate: string, monthKey: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(candDate) || monthKey === "sin-fecha") return true;
  if (candDate.slice(0, 7) === monthKey) return true;
  // Banks frequently stamp the monthly commission CFDI in the first 7 days of the next month
  const [y, m] = monthKey.split("-").map(Number);
  const nextMonthDate = new Date(Date.UTC(y, m, 1)); // month is 1-based, so m is next month 0-based
  const nextMonthKey = `${nextMonthDate.getUTCFullYear()}-${String(nextMonthDate.getUTCMonth() + 1).padStart(2, "0")}`;
  const day = Number(candDate.slice(8, 10));
  return candDate.slice(0, 7) === nextMonthKey && day <= 10;
}

function bankMatchesEmitter(bankName: string, emitterName: string): boolean {
  const b = cleanText(bankName);
  const e = cleanText(emitterName);
  if (!b || !e) return false;
  const tokens = ["BBVA", "BANCOMER", "BANREGIO", "REGIONAL", "BAJIO", "BANBAJIO", "INBURSA", "SANTANDER", "BANORTE", "BANAMEX", "CITIBANAMEX", "AMEX", "AMERICANEXPRESS"];
  for (const tk of tokens) {
    if (b.includes(tk) && e.includes(tk)) return true;
  }
  return b.includes(e) || e.includes(b);
}

/**
 * Groups pending small repetitive charges (especially TPV commissions + VAT and
 * general bank fees) by month and normalized concept, skipping transactions that
 * already have a 1-to-1 exact invoice candidate and optionally linking each batch
 * to a matching monthly consolidated CFDI in expenses_inbox.
 */
export function buildRepetitiveChargeGroups(
  pendingOutflows: BankTxForGrouping[],
  candidates: CandidateDocForGrouping[],
  options?: GroupBuildOptions
): RepetitiveChargeGroup[] {
  const minFeeCount = options?.minFeeCount ?? 2;
  const minRepetitiveCount = options?.minRepetitiveCount ?? 3;

  const buckets = new Map<
    string,
    {
      classification: RepetitiveChargeClassification;
      monthKey: string;
      items: { tx: BankTxForGrouping; isoDate: string; absAmount: number; isVatLine: boolean }[];
    }
  >();

  for (const tx of pendingOutflows) {
    if (tx.reconciled) continue;
    const amt = Number(tx.amount) || 0;
    if (amt >= 0) continue;
    const absAmount = round2(Math.abs(amt));

    // Preserve 1-to-1 exact matches for individual CFDIs/expenses
    const hasExactSingleMatch = candidates.some(
      (c) => Math.abs((Number(c.total) || 0) - absAmount) < 0.05
    );
    if (hasExactSingleMatch) continue;

    const classification = classifyRepetitiveCharge(String(tx.concept || ""), absAmount, options);
    if (!classification) continue;

    const isoDate = normalizeDate(tx.date ?? tx.createdAt, "");
    const monthKey = getMonthKey(isoDate);
    const bucketId = `${monthKey}::${classification.category}::${classification.groupKey}`;

    let bucket = buckets.get(bucketId);
    if (!bucket) {
      bucket = { classification, monthKey, items: [] };
      buckets.set(bucketId, bucket);
    }
    bucket.items.push({
      tx,
      isoDate,
      absAmount,
      isVatLine: classification.isVatLine,
    });
  }

  const groups: RepetitiveChargeGroup[] = [];
  const usedConsolidatedCandidateIds = new Set<string>();

  for (const [bucketId, bucket] of buckets.entries()) {
    const requiredCount =
      bucket.classification.category === "repetitive_small_charges"
        ? minRepetitiveCount
        : minFeeCount;
    if (bucket.items.length < requiredCount) continue;

    bucket.items.sort((a, b) => a.isoDate.localeCompare(b.isoDate));

    let totalAmount = 0;
    let feeSubtotal = 0;
    let vatSubtotal = 0;
    for (const item of bucket.items) {
      totalAmount += item.absAmount;
      if (item.isVatLine) vatSubtotal += item.absAmount;
      else feeSubtotal += item.absAmount;
    }
    totalAmount = round2(totalAmount);
    feeSubtotal = round2(feeSubtotal);
    vatSubtotal = round2(vatSubtotal);

    const validDates = bucket.items.map((i) => i.isoDate).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    const firstDate = validDates[0] || "";
    const lastDate = validDates[validDates.length - 1] || firstDate;

    // Look for a single consolidated monthly CFDI in inbox matching the group sum (±$1.00)
    const matchingCands = candidates.filter((c) => {
      if (c._type !== "gasto" || usedConsolidatedCandidateIds.has(c.id)) return false;
      const diff = Math.abs((Number(c.total) || 0) - totalAmount);
      if (diff > 1.0) return false;
      const candDate = normalizeDate(c.date, "");
      if (!isSameOrCloseMonth(candDate, bucket.monthKey)) return false;
      if (bucket.classification.isBankCharge && options?.bankAccountName) {
        const emitter = String(c.emitterName || c.vendorName || "");
        if (emitter && !bankMatchesEmitter(options.bankAccountName, emitter)) {
          // If diff is tiny (< 0.05) still allow if bank name wasn't matched, otherwise prefer emitter match
          return diff < 0.05;
        }
      }
      return true;
    });

    let matchedConsolidatedCandidate: CandidateDocForGrouping | null = null;
    if (matchingCands.length > 0) {
      matchingCands.sort(
        (a, b) =>
          Math.abs((Number(a.total) || 0) - totalAmount) -
          Math.abs((Number(b.total) || 0) - totalAmount)
      );
      matchedConsolidatedCandidate = matchingCands[0];
      usedConsolidatedCandidateIds.add(matchedConsolidatedCandidate.id);
    }

    groups.push({
      groupId: bucketId,
      category: bucket.classification.category,
      groupKey: bucket.classification.groupKey,
      label: `${bucket.classification.label} (${bucket.monthKey})`,
      monthKey: bucket.monthKey,
      isBankCharge: bucket.classification.isBankCharge,
      txs: bucket.items.map((i) => i.tx),
      txIds: bucket.items.map((i) => i.tx.id),
      totalAmount,
      feeSubtotal,
      vatSubtotal,
      firstDate,
      lastDate,
      matchedConsolidatedCandidate,
    });
  }

  return groups;
}

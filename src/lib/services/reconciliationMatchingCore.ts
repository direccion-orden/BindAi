import { cleanText, normalizeDate } from "./bankTransactionMatcher";

const CORPORATE_AND_BANK_STOPWORDS = new Set([
  "SA",
  "CV",
  "SACV",
  "SAB",
  "SAPI",
  "SAPIB",
  "SAPICV",
  "SOFOM",
  "SOFIPO",
  "SOFOL",
  "SC",
  "SCL",
  "SRL",
  "RL",
  "ER",
  "EN",
  "DE",
  "DEL",
  "LA",
  "LAS",
  "EL",
  "LOS",
  "POR",
  "PARA",
  "CON",
  "SIN",
  "IAP",
  "AC",
  "BANCO",
  "BANCARIA",
  "BANCARIO",
  "INSTITUCION",
  "INSTITUCIÓN",
  "BANCA",
  "MULTIPLE",
  "GRUPO",
  "FINANCIERO",
  "FINANCIERA",
  "MEXICO",
  "MEXICANA",
  "SERVICIOS",
  "COMERCIAL",
  "EMPRESA",
  "OPERADORA",
  "SOCIEDAD",
  "ANONIMA",
  "CAPITAL",
  "VARIABLE",
  "RESPONSABILIDAD",
  "LIMITADA",
  "PAGOS",
  "PAGO",
  "VENTA",
  "VENTAS",
  "CLIENTE",
  "PROVEEDOR",
]);

export function roundMoney2(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

export function normalizeAlphaWords(input: unknown): string {
  if (!input) return "";
  return String(input)
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Detects Mexican banking institutions from account names, bank transaction concepts,
 * or vendor/issuer names to prevent cross-bank false positives (e.g. BBVA vs Banregio).
 */
export function detectBankInstitution(text: unknown): string | null {
  const words = normalizeAlphaWords(text);
  if (!words) return null;
  if (/\b(BANREGIO|BANCO REGIONAL)\b/.test(words)) return "banregio";
  if (/\b(BBVA|BANCOMER)\b/.test(words)) return "bbva";
  if (/\b(BAJIO|BANBAJIO)\b/.test(words)) return "bajio";
  if (/\bSANTANDER\b/.test(words)) return "santander";
  if (/\bBANORTE\b/.test(words)) return "banorte";
  if (/\b(CITIBANAMEX|BANAMEX)\b/.test(words)) return "citibanamex";
  if (/\bINBURSA\b/.test(words)) return "inbursa";
  if (/\bSCOTIABANK\b/.test(words)) return "scotiabank";
  if (/\bCOMPARTAMOS\b/.test(words)) return "compartamos";
  if (/\bHSBC\b/.test(words)) return "hsbc";
  if (/\bAZTECA\b/.test(words)) return "azteca";
  if (/\b(AMEX|AMERICAN EXPRESS)\b/.test(words)) return "amex";
  return null;
}

/**
 * Detects payment-aggregator / gateway batch deposits (Shopify Payments, Stripe, Mercado Pago, etc.)
 * which arrive as consolidated net settlements rather than single-order transfers.
 */
export function detectGatewaySettlement(concept: unknown, reference?: unknown): {
  isGateway: boolean;
  gatewayName: string | null;
} {
  const combined = normalizeAlphaWords(`${concept || ""} ${reference || ""}`);
  if (!combined) return { isGateway: false, gatewayName: null };

  const patterns: [RegExp, string][] = [
    [/\bSHOPIFY\b/, "Shopify Payments"],
    [/\bSTRIPE\b/, "Stripe"],
    [/\bPAYPAL\b/, "PayPal"],
    [/\b(MERCADO PAGO|MERCADOPAGO)\b/, "Mercado Pago"],
    [/\bCONEKTA\b/, "Conekta"],
    [/\bOPENPAY\b/, "Openpay"],
    [/\bCLIP\b/, "Clip"],
    [/\bKUESKI\b/, "Kueski"],
    [/\bAPLAZO\b/, "Aplazo"],
    [/\b(VENTAS DEBITO|VENTAS CREDITO|LIQUIDACION TPV|TERMINALES PUNTO DE VENTA)\b/, "Liquidación TPV"],
  ];

  for (const [rx, label] of patterns) {
    if (rx.test(combined)) {
      return { isGateway: true, gatewayName: label };
    }
  }
  return { isGateway: false, gatewayName: null };
}

/**
 * Tokenizes a counterparty name AFTER stripping punctuation per token, enforcing >= 4
 * alphanumeric characters and filtering corporate/bank stopwords such as "S.A.", "E.R.", "S.A.P.I.".
 */
export function tokenizeCounterpartyName(partyName: unknown): string[] {
  const normalized = normalizeAlphaWords(partyName);
  if (!normalized) return [];

  const tokens = normalized
    .split(" ")
    .map((t) => cleanText(t))
    .filter((t) => t.length >= 4 && !CORPORATE_AND_BANK_STOPWORDS.has(t) && !/^\d+$/.test(t));

  return Array.from(new Set(tokens));
}

/**
 * Checks if meaningful counterparty tokens appear in bank concept/reference.
 * Matches whole words in the bank description (or >= 5-char compact tokens in cleanText).
 */
export function findMatchedCounterpartyTokens(
  partyName: unknown,
  bankConcept: unknown,
  bankReference?: unknown
): string[] {
  const tokens = tokenizeCounterpartyName(partyName);
  if (tokens.length === 0) return [];

  const bankWords = new Set(normalizeAlphaWords(`${bankConcept || ""} ${bankReference || ""}`).split(" "));
  const bankCompact = cleanText(`${bankConcept || ""} ${bankReference || ""}`);

  const matched: string[] = [];
  for (const tok of tokens) {
    if (bankWords.has(tok) || (tok.length >= 5 && bankCompact.includes(tok))) {
      matched.push(tok);
    }
  }
  return matched;
}

export interface ScoreCandidateInput {
  txAbsAmount: number;
  txIsoDate: string;
  txConcept: string;
  txReference: string;
  bankAccountName?: string;
  candAmount: number;
  candIsoDate: string;
  candPartyName: string;
  candDocNum: string;
  candExtraRfc?: string;
  isTpvSale?: boolean;
}

export interface ScoreCandidateOutput {
  score: number;
  reasons: string[];
  mismatchWarnings: string[];
  hasNonDateEvidence: boolean;
  isStrongMatch: boolean;
  hasBankConflict: boolean;
  amountDiff: number;
  daysDiff: number | null;
}

function isoDaysDiff(d1: string, d2: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d1) || !/^\d{4}-\d{2}-\d{2}$/.test(d2)) return null;
  const t1 = Date.parse(`${d1}T00:00:00Z`);
  const t2 = Date.parse(`${d2}T00:00:00Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null;
  return Math.round(Math.abs(t1 - t2) / 86_400_000);
}

/**
 * Deterministic scoring between a bank transaction and an ERP invoice/remission/expense.
 * Never awards standalone points for date proximity alone and penalizes cross-bank conflicts.
 */
export function scoreDocumentCandidate(input: ScoreCandidateInput): ScoreCandidateOutput {
  let score = 0;
  const reasons: string[] = [];
  const mismatchWarnings: string[] = [];

  const diff = roundMoney2(Math.abs(input.candAmount - input.txAbsAmount));
  let hasAmountEvidence = false;

  if (diff < 0.01) {
    score += 55;
    reasons.push("Importe exacto");
    hasAmountEvidence = true;
  } else if (diff <= 0.05) {
    score += 40;
    reasons.push(`Importe cercano (dif. $${diff.toFixed(2)})`);
    mismatchWarnings.push(`Diferencia de $${diff.toFixed(2)}`);
    hasAmountEvidence = true;
  } else if (diff <= 1.0) {
    score += 28;
    reasons.push(`Importe casi exacto (dif. $${diff.toFixed(2)})`);
    mismatchWarnings.push(`Diferencia de $${diff.toFixed(2)}`);
    hasAmountEvidence = true;
  } else if (input.txAbsAmount > 0 && diff / input.txAbsAmount <= 0.05) {
    score += 18;
    reasons.push("Diferencia de importe <= 5%");
    mismatchWarnings.push(`Diferencia de $${diff.toFixed(2)} (${((diff / input.txAbsAmount) * 100).toFixed(1)}%)`);
    hasAmountEvidence = true;
  } else if (
    input.isTpvSale &&
    input.candAmount > 0 &&
    input.txAbsAmount > 0 &&
    input.txAbsAmount < input.candAmount &&
    input.txAbsAmount >= input.candAmount * 0.93
  ) {
    score += 15;
    reasons.push("Posible liquidación TPV neta de comisión");
    hasAmountEvidence = true;
  }

  const bankCompact = cleanText(`${input.txConcept} ${input.txReference}`);
  const docClean = cleanText(input.candDocNum);
  const hasFolioMatch = docClean.length >= 4 && bankCompact.includes(docClean);
  if (hasFolioMatch) {
    score += 35;
    reasons.push(`Folio '${input.candDocNum}' coincide con concepto/referencia`);
  }

  const matchedPartyTokens = findMatchedCounterpartyTokens(
    input.candPartyName,
    input.txConcept,
    input.txReference
  );
  const hasPartyMatch = matchedPartyTokens.length > 0;
  if (hasPartyMatch) {
    score += Math.min(30, matchedPartyTokens.length * 15);
    reasons.push(`Contraparte coincide (${matchedPartyTokens.slice(0, 2).join(", ")})`);
  }

  const rfcClean = cleanText(input.candExtraRfc || "");
  const hasRfcMatch = rfcClean.length >= 8 && bankCompact.includes(rfcClean);
  if (hasRfcMatch) {
    score += 25;
    reasons.push("RFC coincide");
  }

  // Bank institution cross-check: penalize explicit mismatch (e.g. BBVA tx vs Banregio expense)
  const txBankInst =
    detectBankInstitution(`${input.txConcept} ${input.txReference}`) ||
    detectBankInstitution(input.bankAccountName || "");
  const candBankInst = detectBankInstitution(input.candPartyName);
  const hasBankConflict = Boolean(txBankInst && candBankInst && txBankInst !== candBankInst);
  if (hasBankConflict) {
    score -= 35;
    mismatchWarnings.push(
      `Institución bancaria distinta (${txBankInst?.toUpperCase()} vs ${candBankInst?.toUpperCase()})`
    );
  }

  const daysDiff = isoDaysDiff(input.candIsoDate, input.txIsoDate);
  if (daysDiff !== null) {
    if (daysDiff <= 3) {
      score += 15;
      reasons.push(`Fecha cercana (${daysDiff} días)`);
    } else if (daysDiff <= 10) {
      score += 8;
      reasons.push(`Fecha en ventana (${daysDiff} días)`);
    } else if (daysDiff > 30) {
      score -= 15;
      mismatchWarnings.push(`Fecha lejana (${daysDiff} días de diferencia)`);
    } else {
      mismatchWarnings.push(`Fecha distinta (${daysDiff} días de diferencia)`);
    }
  }

  const hasIdentityMatch = hasFolioMatch || hasPartyMatch || hasRfcMatch;
  const hasNonDateEvidence = hasAmountEvidence || hasIdentityMatch;

  if (!hasIdentityMatch) {
    mismatchWarnings.push("Sin coincidencia de folio, RFC ni contraparte");
  }

  const isStrongMatch =
    hasNonDateEvidence &&
    !hasBankConflict &&
    (diff < 0.01 || hasIdentityMatch || (diff <= 0.05 && daysDiff !== null && daysDiff <= 7));

  return {
    score: Math.max(0, Math.min(100, score)),
    reasons,
    mismatchWarnings,
    hasNonDateEvidence,
    isStrongMatch,
    hasBankConflict,
    amountDiff: diff,
    daysDiff,
  };
}

export interface BatchCandidateDoc {
  id: string;
  documentNumber: string;
  date: string;
  amount: number;
  clientName: string;
  isTpvSale?: boolean;
  channelHint?: string;
}

export interface GatewayBatchSuggestion {
  matchType: "exact_single" | "exact_combo" | "gateway_net_window";
  documentIds: string[];
  documentNumbers: string[];
  grossTotal: number;
  difference: number;
  estimatedFeePct: number | null;
  diffDaysMax: number;
}

/**
 * Finds exact or net-settled batches of unpaid TPV / ecommerce remisiones matching
 * a bank deposit (such as Shopify Payments, Stripe or card terminal settlements).
 */
export function findGatewayOrTpvBatchMatch(
  targetAmount: number,
  txIsoDate: string,
  candidates: BatchCandidateDoc[],
  options?: { isGateway?: boolean }
): GatewayBatchSuggestion | null {
  if (targetAmount <= 0 || candidates.length === 0) return null;

  const isGateway = options?.isGateway === true;
  const maxDaysBefore = isGateway ? 10 : 7;
  const maxDaysAfter = isGateway ? 2 : 1;

  const pool = candidates
    .map((c) => {
      const cDate = normalizeDate(c.date, "");
      let daysBefore: number | null = null;
      if (/^\d{4}-\d{2}-\d{2}$/.test(txIsoDate) && /^\d{4}-\d{2}-\d{2}$/.test(cDate)) {
        const txMs = Date.parse(`${txIsoDate}T00:00:00Z`);
        const cMs = Date.parse(`${cDate}T00:00:00Z`);
        daysBefore = Math.round((txMs - cMs) / 86_400_000);
      }
      return { doc: c, daysBefore };
    })
    .filter(({ daysBefore }) => daysBefore === null || (daysBefore >= -maxDaysAfter && daysBefore <= maxDaysBefore))
    .slice(0, 30);

  if (pool.length === 0) return null;

  // 1. Single exact match (< $0.02)
  const single = pool.find((p) => Math.abs(p.doc.amount - targetAmount) < 0.02);
  if (single) {
    return {
      matchType: "exact_single",
      documentIds: [single.doc.id],
      documentNumbers: [single.doc.documentNumber],
      grossTotal: roundMoney2(single.doc.amount),
      difference: roundMoney2(single.doc.amount - targetAmount),
      estimatedFeePct: null,
      diffDaysMax: Math.abs(single.daysBefore ?? 0),
    };
  }

  // 2. Exact pairs / triplets (within $0.02)
  for (let i = 0; i < pool.length; i++) {
    const a = pool[i].doc.amount;
    if (a > targetAmount + 0.05) continue;
    for (let j = i + 1; j < pool.length; j++) {
      const b = pool[j].doc.amount;
      if (Math.abs(a + b - targetAmount) < 0.02) {
        return {
          matchType: "exact_combo",
          documentIds: [pool[i].doc.id, pool[j].doc.id],
          documentNumbers: [pool[i].doc.documentNumber, pool[j].doc.documentNumber],
          grossTotal: roundMoney2(a + b),
          difference: roundMoney2(a + b - targetAmount),
          estimatedFeePct: null,
          diffDaysMax: Math.max(Math.abs(pool[i].daysBefore ?? 0), Math.abs(pool[j].daysBefore ?? 0)),
        };
      }
      for (let k = j + 1; k < pool.length; k++) {
        const c = pool[k].doc.amount;
        if (Math.abs(a + b + c - targetAmount) < 0.02) {
          return {
            matchType: "exact_combo",
            documentIds: [pool[i].doc.id, pool[j].doc.id, pool[k].doc.id],
            documentNumbers: [pool[i].doc.documentNumber, pool[j].doc.documentNumber, pool[k].doc.documentNumber],
            grossTotal: roundMoney2(a + b + c),
            difference: roundMoney2(a + b + c - targetAmount),
            estimatedFeePct: null,
            diffDaysMax: Math.max(
              Math.abs(pool[i].daysBefore ?? 0),
              Math.abs(pool[j].daysBefore ?? 0),
              Math.abs(pool[k].daysBefore ?? 0)
            ),
          };
        }
      }
    }
  }

  // 3. Gateway / TPV net batch window (e.g. Shopify net deposit after ~1-6% processing fee)
  if (isGateway && pool.length >= 2) {
    const sortByRecency = (arr: typeof pool) =>
      [...arr].sort((x, y) => Math.abs(x.daysBefore ?? 99) - Math.abs(y.daysBefore ?? 99));

    const nonTpv = sortByRecency(pool.filter((p) => !p.doc.isTpvSale));
    const allSorted = sortByRecency(pool);
    const candidateLists = nonTpv.length >= 2 && nonTpv.length < pool.length ? [nonTpv, allSorted] : [allSorted];

    let bestGatewayMatch: GatewayBatchSuggestion | null = null;
    let bestScoreDiff = Number.POSITIVE_INFINITY;

    for (const list of candidateLists) {
      // Evaluate recent contiguous prefixes (2..N) and prefer standard ~3.4% gateway fee match
      for (let len = 2; len <= list.length; len++) {
        const sub = list.slice(0, len);
        const windowGross = roundMoney2(sub.reduce((s, p) => s + p.doc.amount, 0));
        if (windowGross >= targetAmount && windowGross <= targetAmount * 1.07) {
          const feeDiff = roundMoney2(windowGross - targetAmount);
          const feePct = windowGross > 0 ? roundMoney2((feeDiff / windowGross) * 100) : 0;
          const scoreDiff = Math.abs(feePct - 3.4);
          if (scoreDiff < bestScoreDiff) {
            bestScoreDiff = scoreDiff;
            bestGatewayMatch = {
              matchType: "gateway_net_window",
              documentIds: sub.map((p) => p.doc.id),
              documentNumbers: sub.map((p) => p.doc.documentNumber),
              grossTotal: windowGross,
              difference: feeDiff,
              estimatedFeePct: feePct,
              diffDaysMax: Math.max(...sub.map((p) => Math.abs(p.daysBefore ?? 0))),
            };
          }
        }
      }
      if (bestGatewayMatch) return bestGatewayMatch;
    }
  }

  return null;
}

/**
 * Computes real subtotal & VAT amounts from a CFDI / expense document instead of
 * blindly dividing by 1.16 (handles 0%-rated, exempt, and partial-IVA CFDIs).
 */
export function computeRealCfdiVatSplit(
  doc: Record<string, unknown> & {
    total?: unknown;
    amount?: unknown;
    subtotal?: unknown;
    tax?: unknown;
    iva?: unknown;
    vatAmount?: unknown;
    vatRate?: unknown;
  },
  paidAmount: number
): { subtotal: number; vatAmount: number; effectiveVatRate: number } {
  const paid = roundMoney2(paidAmount);
  if (paid <= 0) return { subtotal: 0, vatAmount: 0, effectiveVatRate: 0 };

  const docTotal = Number(doc.total ?? doc.amount ?? 0);
  const rawTax = doc.tax ?? doc.iva ?? doc.vatAmount;
  const rawSubtotal = doc.subtotal;

  if (docTotal > 0 && rawTax !== undefined && rawTax !== null && Number.isFinite(Number(rawTax))) {
    const docTax = Math.max(0, Number(rawTax));
    const ratio = docTax / docTotal;
    const vatAmount = roundMoney2(paid * ratio);
    const subtotal = roundMoney2(paid - vatAmount);
    const effectiveVatRate = subtotal > 0 ? roundMoney2(vatAmount / subtotal) : 0;
    return { subtotal, vatAmount, effectiveVatRate };
  }

  if (docTotal > 0 && rawSubtotal !== undefined && rawSubtotal !== null && Number(rawSubtotal) > 0) {
    const docSub = Number(rawSubtotal);
    const docTax = Math.max(0, docTotal - docSub);
    const ratio = docTax / docTotal;
    const vatAmount = roundMoney2(paid * ratio);
    const subtotal = roundMoney2(paid - vatAmount);
    const effectiveVatRate = subtotal > 0 ? roundMoney2(vatAmount / subtotal) : 0;
    return { subtotal, vatAmount, effectiveVatRate };
  }

  if (doc.vatRate !== undefined && doc.vatRate !== null && Number.isFinite(Number(doc.vatRate))) {
    const rate = Math.max(0, Number(doc.vatRate));
    if (rate === 0) return { subtotal: paid, vatAmount: 0, effectiveVatRate: 0 };
    const subtotal = roundMoney2(paid / (1 + rate));
    const vatAmount = roundMoney2(paid - subtotal);
    return { subtotal, vatAmount, effectiveVatRate: rate };
  }

  // Fallback standard 16% when no fiscal breakdown is stored
  const subtotal = roundMoney2(paid / 1.16);
  const vatAmount = roundMoney2(paid - subtotal);
  return { subtotal, vatAmount, effectiveVatRate: 0.16 };
}

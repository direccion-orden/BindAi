import crypto from "node:crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { findBankAccountingAccount, isCreditAccount } from "../../types/bank";
import { parseCfdiItems } from "../cfdi/parseInvoiceItems";
import { cleanText, normalizeDate } from "../services/bankTransactionMatcher";
import {
  computeRealCfdiVatSplit,
  detectBankInstitution,
  findMatchedCounterpartyTokens,
  normalizeAlphaWords,
} from "../services/reconciliationMatchingCore";
import { daysBetweenISO, getMexicoTodayISO, normalizeDateToMexicoISO } from "./dateUtils";
import {
  adjustDocNumericField,
  allocateNextAdminSequence,
  findVatInputAccount,
} from "./expenseLedgerHelpers";
import {
  resolveOptionalUploadedBinary,
  saveUploadedFileToStorage,
  type EvidenceStorageLike,
  type McpUploadedFileInput,
} from "./fileUpload";
import {
  clearIntelligenceCache,
  fetchBankAccountTransactions,
  fetchCompanyCollection,
  type RawRecord,
} from "./firestoreLoader";
import { normalizeText, roundMoney, toNumber } from "./normalize";
import type { IntelligenceResult } from "./types";

export interface RegisterExpenseFromTransferInput {
  amount: number;
  date?: string;
  beneficiaryName?: string;
  concept?: string;
  reference?: string;
  operationFolio?: string;
  trackingKey?: string;
  sourceBankName?: string;
  sourceAccountLast4?: string;
  destinationAccountLast4?: string;
  transferCommission?: number;
  notes?: string;
  file?: McpUploadedFileInput;
  fileUrl?: string;
  fileBase64?: string;
  fileName?: string;
  mimeType?: string;
  satInvoiceId?: string;
  invoiceUuid?: string;
  autoMatchFiscalInvoice?: boolean;
  bankAccountId?: string;
  transactionId?: string;
  autoReconcileBank?: boolean;
  vendorId?: string;
  createVendorIfMissing?: boolean;
  accountingAccountId?: string;
  accountingAccountCode?: string;
  costCenterId?: string | null;
  locationId?: string;
  locationName?: string;
  vatRate?: number;
  markAsNonDeductible?: boolean;
  dryRun?: boolean;
  idempotencyKey?: string;
}

export interface TransferActor {
  uid: string;
  email: string;
}

export interface RegisterExpenseFromTransferRuntimeOptions {
  storageBucket?: string;
  fetcher?: typeof fetch;
}

export interface FiscalInvoiceCandidateSummary {
  id: string;
  uuid: string | null;
  folio: string;
  emisorName: string;
  emisorRfc: string;
  date: string;
  total: number;
  score: number;
  reasons: string[];
}

export interface BankTransactionCandidateSummary {
  bankAccountId: string;
  bankAccountName: string;
  transactionId: string;
  date: string;
  amount: number;
  concept: string;
  reference: string;
  score: number;
  reasons: string[];
}

export interface RegisterExpenseFromTransferData {
  dryRun: boolean;
  deduplicated: boolean;
  expense: {
    id: string;
    documentNumber: string;
    date: string;
    vendorId: string | null;
    vendorName: string;
    vendorRfc: string | null;
    vendorCreated: boolean;
    concept: string;
    subtotal: number;
    tax: number;
    amount: number;
    vatRate: number;
    accountId: string;
    accountCode: string;
    accountName: string;
    classificationSource: string;
    costCenterId: string | null;
    locationId: string;
    locationName: string;
    status: "paid" | "pending";
    paidAmount: number;
    receiptUrl: string | null;
  };
  fiscalInvoice: {
    status: "linked" | "pending_invoice" | "non_deductible" | "ambiguous";
    satInvoiceId: string | null;
    uuid: string | null;
    folio: string | null;
    emisorName: string | null;
    emisorRfc: string | null;
    total: number | null;
    candidates: FiscalInvoiceCandidateSummary[];
  };
  bankReconciliation: {
    status: "reconciled" | "not_found_pending_import" | "ambiguous_candidates" | "skipped";
    bankAccountId: string | null;
    bankAccountName: string | null;
    transactionId: string | null;
    outflowId: string | null;
    journalEntryId: string | null;
    commissionBankCandidate: BankTransactionCandidateSummary | null;
    candidates: BankTransactionCandidateSummary[];
  };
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
        label: "Gasto desde Comprobante de Transferencia",
        timezone: "America/Mexico_City",
      },
      taxCriteria:
        "Registro de gasto operativo en MXN con enlace opcional de CFDI SAT y conciliación bancaria automática en servidor.",
      warnings,
      scannedDocsCount,
      generatedAt: new Date().toISOString(),
    },
  };
}

function normalizeTransferDate(rawDate: string | undefined): string {
  if (!rawDate?.trim()) {
    return getMexicoTodayISO();
  }
  const normalized = normalizeDate(rawDate.trim(), "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    return normalized;
  }
  const mexIso = normalizeDateToMexicoISO(rawDate.trim());
  if (mexIso && /^\d{4}-\d{2}-\d{2}$/.test(mexIso)) {
    return mexIso;
  }
  throw new Error(
    `La fecha '${rawDate}' no tiene un formato válido. Usa YYYY-MM-DD (ej. 2026-12-21).`
  );
}

function extractLastDigits(value: unknown, length = 4): string {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length >= length ? digits.slice(-length) : digits;
}

function isExpenseOrCostAccount(acc: RawRecord): boolean {
  const code = String(acc.code || "").trim();
  const type = String(acc.type || "").trim().toUpperCase();
  if (!code || ["100", "200", "300", "400", "500", "600", "700"].includes(code)) {
    return false;
  }
  return (
    type === "GASTOS" ||
    type === "COSTOS" ||
    code.startsWith("6") ||
    code.startsWith("5") ||
    code.startsWith("7")
  );
}

function isOperativeAccount(acc: RawRecord): boolean {
  const code = String(acc.code || "").trim();
  return (
    toNumber(acc.level, 0) >= 1 &&
    !["100", "200", "300", "400", "500", "600", "700"].includes(code)
  );
}

function resolveExpenseAccount(
  accounts: RawRecord[],
  vendors: RawRecord[],
  rules: RawRecord[],
  recentExpenses: RawRecord[],
  opts: {
    accountingAccountId?: string;
    accountingAccountCode?: string;
    vendorId: string | null;
    beneficiaryName: string;
    concept: string;
    costCenterId?: string | null;
    locationId?: string;
    locationName?: string;
  }
): {
  account: RawRecord;
  costCenterId: string | null;
  source: string;
  vendorDefaultLocationId?: string;
} {
  const operative = accounts.filter(isOperativeAccount);
  if (operative.length === 0) {
    throw new Error("No hay cuentas contables operativas configuradas en la empresa.");
  }

  if (opts.accountingAccountId?.trim()) {
    const acc = operative.find((a) => a.id === opts.accountingAccountId!.trim());
    if (!acc) {
      throw new Error(`No se encontró la cuenta contable '${opts.accountingAccountId}'.`);
    }
    return {
      account: acc,
      costCenterId: opts.costCenterId !== undefined ? opts.costCenterId : null,
      source: "explicit_account_id",
    };
  }

  if (opts.accountingAccountCode?.trim()) {
    const codeTarget = opts.accountingAccountCode.trim();
    const acc = operative.find((a) => String(a.code || "").trim() === codeTarget);
    if (!acc) {
      throw new Error(`No se encontró ninguna cuenta contable con código '${codeTarget}'.`);
    }
    return {
      account: acc,
      costCenterId: opts.costCenterId !== undefined ? opts.costCenterId : null,
      source: "explicit_account_code",
    };
  }

  const vendorDoc = opts.vendorId ? vendors.find((v) => v.id === opts.vendorId) : undefined;
  const vendorDefaultLoc = vendorDoc?.defaultLocationId
    ? String(vendorDoc.defaultLocationId)
    : undefined;

  if (vendorDoc?.defaultAccountId) {
    const acc = operative.find((a) => a.id === String(vendorDoc.defaultAccountId));
    if (acc) {
      return {
        account: acc,
        costCenterId:
          opts.costCenterId !== undefined
            ? opts.costCenterId
            : vendorDoc.defaultCostCenterId
            ? String(vendorDoc.defaultCostCenterId)
            : null,
        source: "vendor_default",
        vendorDefaultLocationId: vendorDefaultLoc,
      };
    }
  }

  // Check persisted classification rules by vendor or item/concept keywords
  const searchTokens = new Set(
    normalizeAlphaWords(`${opts.concept} ${opts.beneficiaryName}`)
      .split(" ")
      .filter((t) => t.length >= 4)
  );
  if (opts.vendorId) {
    const vendorRule = rules.find(
      (r) =>
        (r.targetType === "vendor_default" || r.targetType === "vendor_item") &&
        r.vendorId === opts.vendorId &&
        r.accountId
    );
    if (vendorRule) {
      const acc = operative.find((a) => a.id === String(vendorRule.accountId));
      if (acc) {
        return {
          account: acc,
          costCenterId:
            opts.costCenterId !== undefined
              ? opts.costCenterId
              : vendorRule.costCenterId
              ? String(vendorRule.costCenterId)
              : null,
          source: "classification_rule_vendor",
          vendorDefaultLocationId: vendorDefaultLoc,
        };
      }
    }
  }

  for (const r of rules) {
    if (r.targetType !== "item_name" || !r.accountId || !r.productName) continue;
    const ruleWords = normalizeAlphaWords(r.productName).split(" ").filter((w) => w.length >= 4);
    if (ruleWords.some((w) => searchTokens.has(w))) {
      const acc = operative.find((a) => a.id === String(r.accountId));
      if (acc) {
        return {
          account: acc,
          costCenterId:
            opts.costCenterId !== undefined
              ? opts.costCenterId
              : r.costCenterId
              ? String(r.costCenterId)
              : null,
          source: "classification_rule_keyword",
          vendorDefaultLocationId: vendorDefaultLoc,
        };
      }
    }
  }

  // Check recent historical expenses from the same vendor
  if (opts.vendorId) {
    const vendorExps = recentExpenses
      .filter(
        (e) =>
          e.vendorId === opts.vendorId &&
          String(e.status || "").toLowerCase() !== "cancelado" &&
          e.accountId
      )
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    for (const hist of vendorExps) {
      const acc = operative.find((a) => a.id === String(hist.accountId));
      if (acc) {
        return {
          account: acc,
          costCenterId:
            opts.costCenterId !== undefined
              ? opts.costCenterId
              : hist.costCenterId
              ? String(hist.costCenterId)
              : null,
          source: "vendor_recent_expense",
          vendorDefaultLocationId: hist.locationId ? String(hist.locationId) : vendorDefaultLoc,
        };
      }
    }
  }

  // Deterministic semantic keyword scoring against company expense accounts
  const expenseAccounts = operative.filter(isExpenseOrCostAccount);
  const candidatePool = expenseAccounts.length > 0 ? expenseAccounts : operative;

  const semanticHints: Array<{ trigger: RegExp; accountHints: RegExp }> = [
    {
      trigger: /\b(NOTARIO|NOTARIA|LEGAL|ABOGAD|JURIDIC|CONSULTORIA|HONORARIOS|CONTADOR|FISCAL)\b/,
      accountHints: /\b(HONORARIOS|LEGAL|JURIDIC|ASESOR|PROFESIONAL|CONSULTOR)\b/,
    },
    {
      trigger: /\b(RENTA|ARRENDAMIENTO|INMUEBLE|LOCAL|BODEGA)\b/,
      accountHints: /\b(RENTA|ARRENDAMIENTO)\b/,
    },
    {
      trigger: /\b(FLETE|PAQUETERIA|ENVIO|DHL|FEDEX|ESTAFETA|MENSAJERIA|TRANSPORTE)\b/,
      accountHints: /\b(FLETE|ENVIO|PAQUETERIA|TRANSPORTE|LOGISTICA)\b/,
    },
    {
      trigger: /\b(LUZ|CFE|AGUA|TELMEX|INTERNET|TELEFONO|GAS|ELECTRICIDAD|SERVICIO)\b/,
      accountHints: /\b(SERVICIO|ENERGIA|ELECTRIC|INTERNET|TELEFON|AGUA)\b/,
    },
    {
      trigger: /\b(PUBLICIDAD|MARKETING|META|FACEBOOK|GOOGLE|TIKTOK|ADS)\b/,
      accountHints: /\b(PUBLICIDAD|MERCADOTECNIA|MARKETING|PROPAGANDA)\b/,
    },
    {
      trigger: /\b(SOFTWARE|NUBE|AWS|GCP|HOSTING|LICENCIA|SUSCRIPCION|SAAS)\b/,
      accountHints: /\b(SOFTWARE|SISTEMA|LICENCIA|COMPUTO|TECNOLOGIA|SUSCRIPCION)\b/,
    },
  ];

  const contextWords = normalizeAlphaWords(`${opts.concept} ${opts.beneficiaryName}`);
  for (const hint of semanticHints) {
    if (!hint.trigger.test(contextWords)) continue;
    const semanticMatch = candidatePool.find((acc) =>
      hint.accountHints.test(normalizeAlphaWords(acc.name || ""))
    );
    if (semanticMatch) {
      return {
        account: semanticMatch,
        costCenterId: opts.costCenterId !== undefined ? opts.costCenterId : null,
        source: "semantic_account_match",
        vendorDefaultLocationId: vendorDefaultLoc,
      };
    }
  }

  const fallback601 =
    candidatePool.find((a) => String(a.code || "").trim() === "601.01") ||
    candidatePool.find((a) => String(a.code || "").trim().startsWith("601.")) ||
    candidatePool.find((a) => String(a.code || "").trim().startsWith("60")) ||
    candidatePool[0];

  return {
    account: fallback601,
    costCenterId: opts.costCenterId !== undefined ? opts.costCenterId : null,
    source: "fallback_general_expense",
    vendorDefaultLocationId: vendorDefaultLoc,
  };
}

function resolveExpenseLocation(
  locations: RawRecord[],
  opts: {
    locationId?: string;
    locationName?: string;
    preferredLocationId?: string;
  }
): { location: RawRecord; usedFallback: boolean } {
  if (locations.length === 0) {
    throw new Error("No hay sucursales configuradas en la empresa.");
  }

  if (opts.locationId?.trim()) {
    const found = locations.find((l) => l.id === opts.locationId!.trim());
    if (!found) {
      throw new Error(`No se encontró la sucursal '${opts.locationId}'.`);
    }
    return { location: found, usedFallback: false };
  }

  if (opts.locationName?.trim()) {
    const target = normalizeText(opts.locationName);
    const matches = locations.filter((l) =>
      normalizeText(String(l.name || l.Name || "")).includes(target)
    );
    if (matches.length === 1) {
      return { location: matches[0], usedFallback: false };
    }
    const exact = matches.find((l) => normalizeText(String(l.name || l.Name || "")) === target);
    if (exact) {
      return { location: exact, usedFallback: false };
    }
    if (matches.length > 1) {
      throw new Error(
        `Múltiples sucursales coinciden con '${opts.locationName}': ${matches.map((m) => String(m.name || m.Name || m.id)).join(", ")}. Especifica locationId.`
      );
    }
    throw new Error(`No se encontró ninguna sucursal coincidente con '${opts.locationName}'.`);
  }

  if (opts.preferredLocationId) {
    const preferred = locations.find((l) => l.id === opts.preferredLocationId);
    if (preferred) {
      return { location: preferred, usedFallback: false };
    }
  }

  if (locations.length === 1) {
    return { location: locations[0], usedFallback: false };
  }

  const defaultLoc =
    locations.find((l) => /\b(matriz|general|principal|corporativo|administracion)\b/i.test(String(l.name || l.Name || ""))) ||
    locations[0];
  return { location: defaultLoc, usedFallback: true };
}

function findMatchingFiscalInvoices(
  inbox: RawRecord[],
  expenses: RawRecord[],
  params: {
    satInvoiceId?: string;
    invoiceUuid?: string;
    amount: number;
    transferDate: string;
    beneficiaryName: string;
    concept: string;
  }
): {
  mode: "explicit" | "matched" | "ambiguous" | "none";
  selected: RawRecord | null;
  candidates: FiscalInvoiceCandidateSummary[];
  warnings: string[];
} {
  const warnings: string[] = [];

  const paidLinkedInboxIds = new Set<string>();
  for (const exp of expenses) {
    const st = String(exp.status || "").trim().toLowerCase();
    if (st === "cancelado" || st === "cancelada" || st === "cancelled") continue;
    if (exp.satInvoiceId) paidLinkedInboxIds.add(String(exp.satInvoiceId).toLowerCase());
    if (exp.uuid) paidLinkedInboxIds.add(String(exp.uuid).toLowerCase());
  }

  const resolveXmlFallback = (doc: RawRecord): RawRecord => {
    if (doc.xmlBase64 || !doc.uuid) return doc;
    const upper = String(doc.uuid).toLowerCase();
    const sibling = inbox.find(
      (i) => i.xmlBase64 && String(i.uuid || i.id || "").toLowerCase() === upper
    );
    return sibling ? { ...doc, xmlBase64: sibling.xmlBase64 } : doc;
  };

  if (params.satInvoiceId?.trim() || params.invoiceUuid?.trim()) {
    const lookup = (params.satInvoiceId || params.invoiceUuid || "").trim().toLowerCase();
    const found = inbox.find(
      (i) =>
        i.id.toLowerCase() === lookup ||
        String(i.uuid || "").trim().toLowerCase() === lookup
    );
    if (!found) {
      throw new Error(
        `No se encontró la factura fiscal '${params.satInvoiceId || params.invoiceUuid}' en expenses_inbox.`
      );
    }
    const st = String(found.status || "").trim().toLowerCase();
    if (st === "cancelado" || st === "cancelada" || st === "cancelled") {
      throw new Error(`La factura fiscal '${found.id}' está cancelada.`);
    }
    if (st === "paid" || found.linkedExpenseId || found.expenseId) {
      const existingExpId = String(found.linkedExpenseId || found.expenseId || "");
      throw new Error(
        `La factura fiscal '${found.id}' ya se encuentra pagada o vinculada${existingExpId ? ` al gasto '${existingExpId}'` : ""}.`
      );
    }
    return {
      mode: "explicit",
      selected: resolveXmlFallback(found),
      candidates: [],
      warnings,
    };
  }

  // Deduplicate inbox by UUID keeping docs with xmlBase64 first
  const dedupedInbox = new Map<string, RawRecord>();
  for (const inv of inbox) {
    const key = String(inv.uuid || inv.id).trim().toLowerCase();
    const existing = dedupedInbox.get(key);
    if (!existing || (!existing.xmlBase64 && inv.xmlBase64)) {
      dedupedInbox.set(key, inv);
    }
  }

  const scoredCandidates: Array<{ doc: RawRecord; summary: FiscalInvoiceCandidateSummary }> = [];
  for (const rawInv of dedupedInbox.values()) {
    const inv = resolveXmlFallback(rawInv);
    const st = String(inv.status || "").trim().toLowerCase();
    if (st === "cancelado" || st === "cancelada" || st === "cancelled" || st === "paid") continue;
    if (inv.reconciled === true) continue;
    const invKey = String(inv.uuid || inv.id).trim().toLowerCase();
    if (inv.linkedExpenseId || inv.expenseId || paidLinkedInboxIds.has(inv.id.toLowerCase()) || paidLinkedInboxIds.has(invKey)) {
      continue;
    }

    const total = roundMoney(toNumber(inv.total ?? inv.totalAmount ?? inv.amount, 0));
    const paid = roundMoney(toNumber(inv.paidAmount, 0));
    const outstanding = roundMoney(total - paid);
    if (outstanding < 0.01) continue;

    const diff = roundMoney(Math.abs(outstanding - params.amount));
    if (diff > 1.0) continue;

    const emisorName = String(inv.emisorName || inv.vendorName || "Proveedor").trim();
    const emisorRfc = String(inv.emisorRfc || inv.vendorRfc || "").trim();
    const invConcept = String(inv.concept || "").trim();
    const matchedTokens = findMatchedCounterpartyTokens(
      emisorName,
      `${params.beneficiaryName} ${params.concept}`,
      invConcept
    );
    const rfcMatch =
      emisorRfc.length >= 9 &&
      cleanText(`${params.beneficiaryName} ${params.concept}`).includes(cleanText(emisorRfc));
    const hasIdentity = matchedTokens.length > 0 || rfcMatch;

    if (diff > 0.05 && !hasIdentity) continue;

    const invDate = normalizeDate(inv.date ?? inv.createdAt, "");
    const daysDiff =
      /^\d{4}-\d{2}-\d{2}$/.test(invDate) && /^\d{4}-\d{2}-\d{2}$/.test(params.transferDate)
        ? Math.abs(daysBetweenISO(invDate, params.transferDate))
        : null;
    if (daysDiff !== null && daysDiff > 45 && !hasIdentity) continue;

    let score = 0;
    const reasons: string[] = [];
    if (diff < 0.01) {
      score += 55;
      reasons.push("Importe exacto");
    } else if (diff <= 0.05) {
      score += 42;
      reasons.push(`Importe casi exacto (dif. $${diff.toFixed(2)})`);
    } else {
      score += 25;
      reasons.push(`Importe cercano (dif. $${diff.toFixed(2)})`);
    }

    if (matchedTokens.length > 0) {
      score += Math.min(40, matchedTokens.length * 20);
      reasons.push(`Emisor coincide (${matchedTokens.slice(0, 2).join(", ")})`);
    }
    if (rfcMatch) {
      score += 25;
      reasons.push("RFC coincide");
    }

    if (daysDiff !== null) {
      if (daysDiff <= 3) {
        score += 15;
        reasons.push(`Fecha cercana (${daysDiff} días)`);
      } else if (daysDiff <= 15) {
        score += 10;
        reasons.push(`Fecha en ventana (${daysDiff} días)`);
      } else if (daysDiff <= 45) {
        score += 4;
        reasons.push(`Fecha dentro de 45 días (${daysDiff} días)`);
      } else {
        score -= 20;
      }
    }

    scoredCandidates.push({
      doc: inv,
      summary: {
        id: inv.id,
        uuid: inv.uuid ? String(inv.uuid) : null,
        folio: String(inv.folio || inv.invoiceNumber || inv.id.slice(0, 8)),
        emisorName,
        emisorRfc,
        date: invDate,
        total,
        score,
        reasons,
      },
    });
  }

  scoredCandidates.sort((a, b) => b.summary.score - a.summary.score);
  const candidateSummaries = scoredCandidates.slice(0, 10).map((c) => c.summary);

  if (scoredCandidates.length === 0) {
    return { mode: "none", selected: null, candidates: [], warnings };
  }

  const top = scoredCandidates[0];
  const second = scoredCandidates[1];
  const topHasIdentity = top.summary.reasons.some(
    (r) => r.startsWith("Emisor coincide") || r.startsWith("RFC coincide")
  );
  const scoreLead = second ? top.summary.score - second.summary.score : 999;

  if (
    scoredCandidates.length === 1 ||
    (topHasIdentity && scoreLead >= 15) ||
    scoreLead >= 25
  ) {
    return {
      mode: "matched",
      selected: top.doc,
      candidates: candidateSummaries,
      warnings,
    };
  }

  warnings.push(
    `Se encontraron ${scoredCandidates.length} facturas fiscales posibles en expenses_inbox por $${params.amount.toFixed(2)}. Especifica 'satInvoiceId' si deseas vincular una en específico.`
  );
  return {
    mode: "ambiguous",
    selected: null,
    candidates: candidateSummaries,
    warnings,
  };
}

function findVendorMatch(
  vendors: RawRecord[],
  opts: { vendorId?: string; rfc?: string; name?: string }
): RawRecord | null {
  if (opts.vendorId?.trim()) {
    const byId = vendors.find((v) => v.id === opts.vendorId!.trim());
    if (!byId) {
      throw new Error(`No se encontró el proveedor '${opts.vendorId}'.`);
    }
    return byId;
  }

  const cleanRfc = (opts.rfc || "").trim().toUpperCase();
  if (
    cleanRfc &&
    cleanRfc !== "XAXX010101000" &&
    cleanRfc !== "XEXX010101000" &&
    cleanRfc !== "DESCONOCIDO"
  ) {
    const byRfc = vendors.find((v) => String(v.rfc || "").trim().toUpperCase() === cleanRfc);
    if (byRfc) return byRfc;
  }

  const targetName = normalizeText(opts.name || "");
  if (!targetName) return null;

  const exact = vendors.find(
    (v) => normalizeText(String(v.name || v.LegalName || v.legalName || "")) === targetName
  );
  if (exact) return exact;

  // Token overlap matching for informal receipt names vs legal entity names
  let bestVendor: RawRecord | null = null;
  let bestScore = 0;
  for (const v of vendors) {
    const vName = String(v.name || v.LegalName || v.legalName || "");
    const tokens = findMatchedCounterpartyTokens(vName, opts.name || "", "");
    if (tokens.length > 0) {
      const score = tokens.length;
      if (score > bestScore) {
        bestScore = score;
        bestVendor = v;
      }
    }
  }
  return bestScore >= 1 ? bestVendor : null;
}

async function findMatchingBankTransactions(
  db: Firestore,
  companyId: string,
  bankAccounts: RawRecord[],
  params: {
    bankAccountId?: string;
    transactionId?: string;
    amount: number;
    transferDate: string;
    sourceBankName?: string;
    sourceAccountLast4?: string;
    trackingKey?: string;
    operationFolio?: string;
    reference?: string;
    beneficiaryName?: string;
    concept?: string;
    transferCommission?: number;
  }
): Promise<{
  mode: "explicit" | "matched" | "ambiguous" | "none";
  selected: {
    bankAccount: RawRecord;
    tx: RawRecord;
    summary: BankTransactionCandidateSummary;
  } | null;
  candidates: BankTransactionCandidateSummary[];
  commissionCandidate: BankTransactionCandidateSummary | null;
  scannedCount: number;
  warnings: string[];
}> {
  const warnings: string[] = [];
  let scannedCount = 0;

  if (params.bankAccountId?.trim() || params.transactionId?.trim()) {
    if (!params.bankAccountId?.trim() || !params.transactionId?.trim()) {
      throw new Error("Si especificas movimiento bancario manual, debes enviar tanto 'bankAccountId' como 'transactionId'.");
    }
    const bankAcc = bankAccounts.find((b) => b.id === params.bankAccountId!.trim());
    if (!bankAcc) {
      throw new Error(`No se encontró la cuenta bancaria '${params.bankAccountId}'.`);
    }
    const txSnap = await db
      .collection("companies")
      .doc(companyId)
      .collection("bankAccounts")
      .doc(bankAcc.id)
      .collection("transactions")
      .doc(params.transactionId.trim())
      .get();
    scannedCount++;
    if (!txSnap.exists) {
      throw new Error(`No se encontró el movimiento bancario '${params.transactionId}' en la cuenta '${bankAcc.id}'.`);
    }
    const tx = { id: txSnap.id, ...(txSnap.data() || {}) } as RawRecord;
    if (tx.reconciled === true) {
      throw new Error(`El movimiento bancario '${tx.id}' ya se encuentra conciliado.`);
    }
    const rawAmt = toNumber(tx.amount, 0);
    const credit = isCreditAccount(bankAcc);
    const isCharge = credit
      ? rawAmt > 0 || String(tx.type || "").toUpperCase() === "EXPENSE"
      : rawAmt < 0 || String(tx.type || "").toUpperCase() === "EXPENSE";
    if (!isCharge) {
      throw new Error(`El movimiento bancario '${tx.id}' corresponde a un abono, no a un cargo por transferencia.`);
    }
    const absAmt = roundMoney(Math.abs(rawAmt));
    if (Math.abs(absAmt - params.amount) > 1.0) {
      throw new Error(
        `El monto del movimiento bancario ($${absAmt.toFixed(2)}) no coincide con el comprobante ($${params.amount.toFixed(2)}).`
      );
    }
    const summary: BankTransactionCandidateSummary = {
      bankAccountId: bankAcc.id,
      bankAccountName: String(bankAcc.name || bankAcc.Name || bankAcc.id),
      transactionId: tx.id,
      date: normalizeDate(tx.date ?? tx.createdAt, ""),
      amount: absAmt,
      concept: String(tx.concept || ""),
      reference: String(tx.reference || ""),
      score: 100,
      reasons: ["Seleccionado explícitamente"],
    };
    return {
      mode: "explicit",
      selected: { bankAccount: bankAcc, tx, summary },
      candidates: [summary],
      commissionCandidate: null,
      scannedCount,
      warnings,
    };
  }

  const txEntries = await Promise.all(
    bankAccounts.map(async (acc) => ({
      acc,
      txs: await fetchBankAccountTransactions(db, companyId, acc.id, 0),
    }))
  );

  const sourceInst = detectBankInstitution(params.sourceBankName || "");
  const sourceLast4 = extractLastDigits(params.sourceAccountLast4, 4);
  const trackingClean = cleanText(params.trackingKey || "");
  const folioClean = cleanText(params.operationFolio || "");
  const folioTrimmed = folioClean.replace(/^0+/, "");
  const refClean = cleanText(params.reference || "");

  const scored: Array<{
    bankAccount: RawRecord;
    tx: RawRecord;
    summary: BankTransactionCandidateSummary;
  }> = [];

  for (const { acc, txs } of txEntries) {
    scannedCount += txs.length;
    const credit = isCreditAccount(acc);
    const accName = String(acc.name || acc.Name || acc.id);
    const accInst = detectBankInstitution(accName);
    const accLast4 =
      extractLastDigits(acc.last4 || acc.accountNumber || acc.clabe || accName, 4);

    if (sourceInst && accInst && sourceInst !== accInst) {
      continue;
    }

    for (const tx of txs) {
      if (tx.reconciled === true) continue;
      const rawAmt = toNumber(tx.amount, 0);
      const isCharge = credit
        ? rawAmt > 0 || String(tx.type || "").toUpperCase() === "EXPENSE"
        : rawAmt < 0 || String(tx.type || "").toUpperCase() === "EXPENSE";
      if (!isCharge) continue;

      const absAmt = roundMoney(Math.abs(rawAmt));
      const diff = roundMoney(Math.abs(absAmt - params.amount));
      if (diff > 0.05) continue;

      const txConcept = String(tx.concept || "");
      const txReference = String(tx.reference || "");
      const txIsoDate = normalizeDate(tx.date ?? tx.createdAt, "");
      const daysDiff =
        /^\d{4}-\d{2}-\d{2}$/.test(txIsoDate) && /^\d{4}-\d{2}-\d{2}$/.test(params.transferDate)
          ? Math.abs(daysBetweenISO(txIsoDate, params.transferDate))
          : null;
      if (daysDiff !== null && daysDiff > 10) continue;

      const bankText = cleanText(`${txConcept} ${txReference}`);
      const txInst = detectBankInstitution(`${txConcept} ${txReference}`);
      if (sourceInst && txInst && sourceInst !== txInst) continue;

      let score = diff < 0.01 ? 55 : 40;
      const reasons: string[] = [
        diff < 0.01 ? "Importe exacto" : `Importe cercano (dif. $${diff.toFixed(2)})`,
      ];

      if (sourceInst && (accInst === sourceInst || txInst === sourceInst)) {
        score += 15;
        reasons.push(`Banco coincide (${sourceInst.toUpperCase()})`);
      }
      if (sourceLast4 && accLast4 && sourceLast4 === accLast4) {
        score += 25;
        reasons.push(`Terminación de cuenta coincide (*${sourceLast4})`);
      }
      if (trackingClean.length >= 10 && bankText.includes(trackingClean)) {
        score += 45;
        reasons.push("Clave de rastreo coincide");
      }
      if (
        (folioClean.length >= 6 && bankText.includes(folioClean)) ||
        (folioTrimmed.length >= 6 && bankText.includes(folioTrimmed))
      ) {
        score += 35;
        reasons.push("Folio de operación coincide");
      }
      if (refClean.length >= 4 && bankText.includes(refClean)) {
        score += 25;
        reasons.push("Referencia coincide");
      }

      const partyTokens = findMatchedCounterpartyTokens(
        `${params.beneficiaryName || ""} ${params.concept || ""}`,
        txConcept,
        txReference
      );
      if (partyTokens.length > 0) {
        score += Math.min(20, partyTokens.length * 10);
        reasons.push(`Concepto/beneficiario coincide (${partyTokens.slice(0, 2).join(", ")})`);
      }

      if (daysDiff !== null) {
        if (daysDiff <= 1) {
          score += 15;
          reasons.push(`Fecha coincide (${daysDiff} día(s))`);
        } else if (daysDiff <= 3) {
          score += 10;
          reasons.push(`Fecha cercana (${daysDiff} días)`);
        } else if (daysDiff <= 7) {
          score += 3;
          reasons.push(`Fecha en ventana (${daysDiff} días)`);
        } else {
          score -= 10;
        }
      }

      scored.push({
        bankAccount: acc,
        tx,
        summary: {
          bankAccountId: acc.id,
          bankAccountName: accName,
          transactionId: tx.id,
          date: txIsoDate,
          amount: absAmt,
          concept: txConcept,
          reference: txReference,
          score,
          reasons,
        },
      });
    }
  }

  scored.sort((a, b) => b.summary.score - a.summary.score);
  const candidates = scored.slice(0, 10).map((s) => s.summary);

  let selected: {
    bankAccount: RawRecord;
    tx: RawRecord;
    summary: BankTransactionCandidateSummary;
  } | null = null;
  let mode: "matched" | "ambiguous" | "none" = "none";

  if (scored.length > 0) {
    const top = scored[0];
    const second = scored[1];
    const lead = second ? top.summary.score - second.summary.score : 999;
    if (top.summary.score >= 65 && (scored.length === 1 || lead >= 15)) {
      selected = top;
      mode = "matched";
    } else if (top.summary.score >= 50) {
      mode = "ambiguous";
      warnings.push(
        `Hay ${scored.length} movimientos bancarios posibles por ~$${params.amount.toFixed(2)}. Se registró el gasto como pendiente para evitar conciliar el movimiento equivocado.`
      );
    }
  }

  // Optional informational check for a separate commission charge on the same account
  let commissionCandidate: BankTransactionCandidateSummary | null = null;
  if (
    selected &&
    typeof params.transferCommission === "number" &&
    params.transferCommission > 0
  ) {
    const entry = txEntries.find((e) => e.acc.id === selected!.bankAccount.id);
    if (entry) {
      const credit = isCreditAccount(entry.acc);
      for (const tx of entry.txs) {
        if (tx.reconciled === true || tx.id === selected.tx.id) continue;
        const rawAmt = toNumber(tx.amount, 0);
        const isCharge = credit
          ? rawAmt > 0 || String(tx.type || "").toUpperCase() === "EXPENSE"
          : rawAmt < 0 || String(tx.type || "").toUpperCase() === "EXPENSE";
        if (!isCharge) continue;
        const absAmt = roundMoney(Math.abs(rawAmt));
        if (Math.abs(absAmt - params.transferCommission) > 0.05) continue;
        const txIsoDate = normalizeDate(tx.date ?? tx.createdAt, "");
        const daysDiff =
          /^\d{4}-\d{2}-\d{2}$/.test(txIsoDate)
            ? Math.abs(daysBetweenISO(txIsoDate, params.transferDate))
            : 0;
        if (daysDiff > 3) continue;
        commissionCandidate = {
          bankAccountId: entry.acc.id,
          bankAccountName: selected.summary.bankAccountName,
          transactionId: tx.id,
          date: txIsoDate,
          amount: absAmt,
          concept: String(tx.concept || ""),
          reference: String(tx.reference || ""),
          score: 80,
          reasons: ["Comisión de transferencia cercana en fecha e importe exacto"],
        };
        break;
      }
    }
  }

  return {
    mode,
    selected,
    candidates,
    commissionCandidate,
    scannedCount,
    warnings,
  };
}

function buildDeduplicatedResponse(
  companyId: string,
  existing: RawRecord,
  scannedCount: number,
  reason: string
): IntelligenceResult<RegisterExpenseFromTransferData> {
  const amount = roundMoney(toNumber(existing.amount ?? existing.total, 0));
  const paidAmount = roundMoney(toNumber(existing.paidAmount, 0));
  const vatRate = existing.vatRate !== undefined ? toNumber(existing.vatRate, 0.16) : 0.16;
  const subtotal = roundMoney(
    toNumber(existing.subtotal, vatRate > 0 ? amount / (1 + vatRate) : amount)
  );
  const tax = roundMoney(toNumber(existing.tax, amount - subtotal));
  const isReconciled =
    String(existing.status || "").toLowerCase() === "paid" || existing.reconciled === true;

  return buildResult(
    companyId,
    {
      dryRun: false,
      deduplicated: true,
      expense: {
        id: existing.id,
        documentNumber: String(existing.documentNumber || existing.id),
        date: String(existing.date || ""),
        vendorId: existing.vendorId ? String(existing.vendorId) : null,
        vendorName: String(existing.vendorName || "Proveedor General"),
        vendorRfc: existing.vendorRfc ? String(existing.vendorRfc) : null,
        vendorCreated: false,
        concept: String(existing.concept || ""),
        subtotal,
        tax,
        amount,
        vatRate,
        accountId: String(existing.accountId || ""),
        accountCode: String(existing.accountCode || ""),
        accountName: String(existing.accountName || ""),
        classificationSource: "existing_expense",
        costCenterId: existing.costCenterId ? String(existing.costCenterId) : null,
        locationId: String(existing.locationId || ""),
        locationName: String(existing.locationName || ""),
        status: isReconciled ? "paid" : "pending",
        paidAmount,
        receiptUrl: existing.receiptUrl ? String(existing.receiptUrl) : null,
      },
      fiscalInvoice: {
        status: existing.satInvoiceId
          ? "linked"
          : existing.isNonDeductible
          ? "non_deductible"
          : "pending_invoice",
        satInvoiceId: existing.satInvoiceId ? String(existing.satInvoiceId) : null,
        uuid: existing.uuid ? String(existing.uuid) : null,
        folio: existing.folio ? String(existing.folio) : null,
        emisorName: existing.vendorName ? String(existing.vendorName) : null,
        emisorRfc: existing.vendorRfc ? String(existing.vendorRfc) : null,
        total: existing.satInvoiceId ? amount : null,
        candidates: [],
      },
      bankReconciliation: {
        status: isReconciled ? "reconciled" : "not_found_pending_import",
        bankAccountId: existing.reconciledBankAccountId
          ? String(existing.reconciledBankAccountId)
          : null,
        bankAccountName: null,
        transactionId: existing.linkedBankTransactionId
          ? String(existing.linkedBankTransactionId)
          : null,
        outflowId: existing.outflowId ? String(existing.outflowId) : null,
        journalEntryId: existing.journalEntryId ? String(existing.journalEntryId) : null,
        commissionBankCandidate: null,
        candidates: [],
      },
    },
    scannedCount,
    [reason]
  );
}

/**
 * Registers an operating expense in the ERP from a bank transfer receipt,
 * automatically linking a matching SAT CFDI in `expenses_inbox` when present
 * and reconciling the corresponding bank movement when already imported.
 */
export async function registerExpenseFromTransfer(
  db: Firestore,
  storage: EvidenceStorageLike | undefined,
  companyId: string,
  input: RegisterExpenseFromTransferInput,
  actor: TransferActor,
  runtime: RegisterExpenseFromTransferRuntimeOptions = {}
): Promise<IntelligenceResult<RegisterExpenseFromTransferData>> {
  const numericAmount = Number(input.amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error("'amount' debe ser un monto numérico mayor a 0.");
  }
  const amount = roundMoney(numericAmount);
  const resolvedDate = normalizeTransferDate(input.date);

  if (input.vatRate !== undefined && (!Number.isFinite(input.vatRate) || input.vatRate < 0 || input.vatRate > 1)) {
    throw new Error("'vatRate' debe estar entre 0 y 1 (ej. 0.16).");
  }
  if (
    input.transferCommission !== undefined &&
    (!Number.isFinite(input.transferCommission) || input.transferCommission < 0)
  ) {
    throw new Error("'transferCommission' debe ser mayor o igual a 0.");
  }

  const beneficiaryName = (input.beneficiaryName || "").trim();
  const conceptRaw = (input.concept || "").trim();
  const reference = (input.reference || input.operationFolio || input.trackingKey || "").trim();
  const trackingKey = (input.trackingKey || "").trim();
  const operationFolio = (input.operationFolio || "").trim();
  const trackingClean = cleanText(trackingKey);
  const folioClean = cleanText(operationFolio);

  // Download optional binary attachment early so SHA-256 can participate in idempotency
  const uploadedBinary = await resolveOptionalUploadedBinary(
    {
      file: input.file,
      fileUrl: input.fileUrl,
      fileBase64: input.fileBase64,
      fileName: input.fileName,
      idempotencyKey: input.idempotencyKey,
    },
    runtime.fetcher || fetch,
    "comprobante_transferencia"
  );

  const resolvedIdempotencyKey = (input.idempotencyKey || "").trim();
  const resolvedMcpFileId = (input.file?.file_id || "").trim();
  const receiptSha256 = uploadedBinary?.sha256 || "";

  const [inbox, expenses, vendors, accounts, locations, bankAccounts, rules] = await Promise.all([
    fetchCompanyCollection(db, companyId, "expenses_inbox", 0),
    fetchCompanyCollection(db, companyId, "expenses", 0),
    fetchCompanyCollection(db, companyId, "vendors"),
    fetchCompanyCollection(db, companyId, "accounts"),
    fetchCompanyCollection(db, companyId, "locations"),
    fetchCompanyCollection(db, companyId, "bankAccounts"),
    fetchCompanyCollection(db, companyId, "expense_classification_rules"),
  ]);

  let scannedCount =
    inbox.length +
    expenses.length +
    vendors.length +
    accounts.length +
    locations.length +
    bankAccounts.length +
    rules.length;

  const activeExpenses = expenses.filter((e) => {
    const st = String(e.status || "").trim().toLowerCase();
    return st !== "cancelado" && st !== "cancelada" && st !== "cancelled";
  });

  // Deduplication check before creating anything
  const duplicate = activeExpenses.find((e) => {
    if (resolvedIdempotencyKey && e.mcpIdempotencyKey === resolvedIdempotencyKey) return true;
    if (resolvedMcpFileId && e.mcpFileId === resolvedMcpFileId) return true;
    if (receiptSha256 && e.receiptSha256 === receiptSha256) return true;
    const td = (e.transferDetails || {}) as Record<string, unknown>;
    if (trackingClean.length >= 10 && cleanText(td.trackingKey || "") === trackingClean) return true;
    if (
      folioClean.length >= 6 &&
      cleanText(td.operationFolio || "") === folioClean &&
      String(e.date || "") === resolvedDate &&
      Math.abs(toNumber(e.amount, 0) - amount) < 0.01
    ) {
      return true;
    }
    return false;
  });

  if (duplicate) {
    return buildDeduplicatedResponse(
      companyId,
      duplicate,
      scannedCount,
      "Gasto ya registrado previamente con este mismo comprobante / clave de rastreo (sin duplicar)."
    );
  }

  const warnings: string[] = [];
  const companyRef = db.collection("companies").doc(companyId);

  // 1. Resolve matching fiscal CFDI in expenses_inbox (unless explicitly disabled)
  const satMatch =
    input.autoMatchFiscalInvoice === false && !input.satInvoiceId && !input.invoiceUuid
      ? { mode: "none" as const, selected: null, candidates: [], warnings: [] }
      : findMatchingFiscalInvoices(inbox, expenses, {
          satInvoiceId: input.satInvoiceId,
          invoiceUuid: input.invoiceUuid,
          amount,
          transferDate: resolvedDate,
          beneficiaryName,
          concept: conceptRaw,
        });
  warnings.push(...satMatch.warnings);
  const matchedSat = satMatch.selected;

  // 2. Resolve Vendor (explicit vendorId -> CFDI emitter -> transfer beneficiary)
  const emisorRfc = matchedSat
    ? String(matchedSat.emisorRfc || matchedSat.vendorRfc || "").trim()
    : "";
  const emisorName = matchedSat
    ? String(matchedSat.emisorName || matchedSat.vendorName || "").trim()
    : "";

  let resolvedVendor = findVendorMatch(vendors, {
    vendorId: input.vendorId,
    rfc: emisorRfc,
    name: emisorName || beneficiaryName,
  });
  let vendorCreated = false;
  let vendorId: string | null = resolvedVendor ? resolvedVendor.id : null;
  let vendorName = resolvedVendor
    ? String(resolvedVendor.name || resolvedVendor.LegalName || resolvedVendor.legalName || "")
    : emisorName || beneficiaryName || "Proveedor General";
  let vendorRfc: string | null =
    (resolvedVendor?.rfc ? String(resolvedVendor.rfc).trim() : emisorRfc) || null;

  if (
    !resolvedVendor &&
    input.createVendorIfMissing !== false &&
    !input.dryRun &&
    (emisorName || beneficiaryName)
  ) {
    const vendorSeq = await allocateNextAdminSequence(db, companyId, "vendors");
    const newVendorId = crypto.randomUUID();
    const nowVendorIso = new Date().toISOString();
    const newVendorName = emisorName || beneficiaryName;
    const newVendorPayload = {
      id: newVendorId,
      name: newVendorName,
      rfc: emisorRfc || "",
      number: vendorSeq.formatted,
      vendorNumber: vendorSeq.number,
      createdAt: nowVendorIso,
      updatedAt: nowVendorIso,
      createdVia: "mcp",
      createdBy: actor.email,
    };
    await companyRef.collection("vendors").doc(newVendorId).set(newVendorPayload);
    vendorId = newVendorId;
    vendorName = newVendorName;
    vendorRfc = emisorRfc || null;
    vendorCreated = true;
    resolvedVendor = newVendorPayload;
  }

  // 3. Resolve Accounting Account, Cost Center & Location
  const accountResolution = resolveExpenseAccount(accounts, vendors, rules, activeExpenses, {
    accountingAccountId: input.accountingAccountId,
    accountingAccountCode: input.accountingAccountCode,
    vendorId,
    beneficiaryName: vendorName,
    concept: conceptRaw || String(matchedSat?.concept || ""),
    costCenterId: input.costCenterId,
  });
  const selectedAccount = accountResolution.account;
  const effectiveCostCenterId = accountResolution.costCenterId;
  if (accountResolution.source === "fallback_general_expense") {
    warnings.push(
      `No había regla previa; se asignó la cuenta contable de respaldo '${String(selectedAccount.code || "")} - ${String(selectedAccount.name || "")}'. Puedes reclasificarla si corresponde a otra cuenta.`
    );
  }

  const locationResolution = resolveExpenseLocation(locations, {
    locationId: input.locationId,
    locationName: input.locationName,
    preferredLocationId: accountResolution.vendorDefaultLocationId,
  });
  const selectedLocation = locationResolution.location;
  const locationName = String(selectedLocation.name || selectedLocation.Name || selectedLocation.id);
  if (locationResolution.usedFallback) {
    warnings.push(`Se asignó por defecto la sucursal '${locationName}'.`);
  }

  // 4. Resolve Matching Bank Transaction
  const bankMatch =
    input.autoReconcileBank === false && !input.bankAccountId && !input.transactionId
      ? {
          mode: "none" as const,
          selected: null,
          candidates: [],
          commissionCandidate: null,
          scannedCount: 0,
          warnings: [],
        }
      : await findMatchingBankTransactions(db, companyId, bankAccounts, {
          bankAccountId: input.bankAccountId,
          transactionId: input.transactionId,
          amount,
          transferDate: resolvedDate,
          sourceBankName: input.sourceBankName,
          sourceAccountLast4: input.sourceAccountLast4,
          trackingKey,
          operationFolio,
          reference: input.reference,
          beneficiaryName: vendorName,
          concept: conceptRaw,
          transferCommission: input.transferCommission,
        });
  scannedCount += bankMatch.scannedCount;
  warnings.push(...bankMatch.warnings);

  if (bankMatch.commissionCandidate) {
    warnings.push(
      `También existe un cargo pendiente en '${bankMatch.commissionCandidate.bankAccountName}' por $${bankMatch.commissionCandidate.amount.toFixed(2)} (${bankMatch.commissionCandidate.date}) que coincide con la comisión por transferencia.`
    );
  } else if (typeof input.transferCommission === "number" && input.transferCommission > 0) {
    warnings.push(
      `El comprobante reporta comisión bancaria de $${input.transferCommission.toFixed(2)}; se registró en metadatos del gasto sin crear un cargo adicional.`
    );
  }

  // 5. Compute Taxes & Items
  let subtotal: number;
  let tax: number;
  let vatRate: number;
  if (matchedSat && input.vatRate === undefined) {
    const split = computeRealCfdiVatSplit(matchedSat, amount);
    subtotal = split.subtotal;
    tax = split.vatAmount;
    vatRate = split.effectiveVatRate;
  } else {
    vatRate = input.vatRate !== undefined ? input.vatRate : 0.16;
    subtotal = vatRate > 0 ? roundMoney(amount / (1 + vatRate)) : amount;
    tax = roundMoney(amount - subtotal);
  }

  const resolvedConcept =
    conceptRaw ||
    (matchedSat?.concept ? String(matchedSat.concept).trim() : "") ||
    (beneficiaryName ? `Transferencia a ${beneficiaryName}` : "Gasto pagado por transferencia");

  const cfdiFolio = matchedSat
    ? String(matchedSat.folio || matchedSat.invoiceNumber || "").trim()
    : "";

  const isNonDeductible = !matchedSat && Boolean(input.markAsNonDeductible);
  const fiscalStatus: RegisterExpenseFromTransferData["fiscalInvoice"]["status"] = matchedSat
    ? "linked"
    : satMatch.mode === "ambiguous"
    ? "ambiguous"
    : isNonDeductible
    ? "non_deductible"
    : "pending_invoice";

  const reconciledSelection = bankMatch.selected;
  const bankStatus: RegisterExpenseFromTransferData["bankReconciliation"]["status"] =
    reconciledSelection
      ? "reconciled"
      : input.autoReconcileBank === false && !input.transactionId
      ? "skipped"
      : bankMatch.mode === "ambiguous"
      ? "ambiguous_candidates"
      : "not_found_pending_import";

  if (input.dryRun) {
    return buildResult(
      companyId,
      {
        dryRun: true,
        deduplicated: false,
        expense: {
          id: "(preview)",
          documentNumber: "(preview)",
          date: resolvedDate,
          vendorId,
          vendorName,
          vendorRfc,
          vendorCreated: !resolvedVendor && Boolean(emisorName || beneficiaryName),
          concept: resolvedConcept,
          subtotal,
          tax,
          amount,
          vatRate,
          accountId: selectedAccount.id,
          accountCode: String(selectedAccount.code || ""),
          accountName: String(selectedAccount.name || ""),
          classificationSource: accountResolution.source,
          costCenterId: effectiveCostCenterId,
          locationId: selectedLocation.id,
          locationName,
          status: reconciledSelection ? "paid" : "pending",
          paidAmount: reconciledSelection ? amount : 0,
          receiptUrl: null,
        },
        fiscalInvoice: {
          status: fiscalStatus,
          satInvoiceId: matchedSat ? matchedSat.id : null,
          uuid: matchedSat?.uuid ? String(matchedSat.uuid) : null,
          folio: cfdiFolio || null,
          emisorName: matchedSat ? emisorName : null,
          emisorRfc: matchedSat ? emisorRfc : null,
          total: matchedSat
            ? roundMoney(toNumber(matchedSat.total ?? matchedSat.totalAmount, 0))
            : null,
          candidates: satMatch.candidates,
        },
        bankReconciliation: {
          status: bankStatus,
          bankAccountId: reconciledSelection ? reconciledSelection.bankAccount.id : null,
          bankAccountName: reconciledSelection ? reconciledSelection.summary.bankAccountName : null,
          transactionId: reconciledSelection ? reconciledSelection.tx.id : null,
          outflowId: null,
          journalEntryId: null,
          commissionBankCandidate: bankMatch.commissionCandidate,
          candidates: bankMatch.candidates,
        },
      },
      scannedCount,
      warnings
    );
  }

  // 6. Persist Receipt Binary (if provided) to Firebase Storage
  let receiptUrl: string | null = null;
  if (uploadedBinary) {
    if (!storage) {
      warnings.push(
        "Se recibió archivo comprobante pero Firebase Storage no está configurado; se guardaron los datos del comprobante sin adjunto binario."
      );
    } else {
      const storagePath = `companies/${companyId}/gastos_receipts/${Date.now()}_${uploadedBinary.cleanFileName}`;
      receiptUrl = await saveUploadedFileToStorage(
        storage,
        runtime.storageBucket,
        storagePath,
        uploadedBinary.buffer,
        uploadedBinary.detected.mimeType,
        actor.email
      );
    }
  }

  // 7. Build Line Items (from CFDI XML if available, else single subtotal item)
  let rawParsedItems: Record<string, unknown>[] = [];
  if (matchedSat) {
    if (Array.isArray(matchedSat.items) && matchedSat.items.length > 0) {
      rawParsedItems = matchedSat.items as Record<string, unknown>[];
    } else if (matchedSat.xmlBase64) {
      rawParsedItems = parseCfdiItems(String(matchedSat.xmlBase64)) as unknown as Record<string, unknown>[];
    }
  }

  const mappedItems =
    rawParsedItems.length > 0
      ? rawParsedItems.map((item) => ({
          ...item,
          productId: item.productId || "custom",
          variantId: item.variantId || crypto.randomUUID(),
          productName: String(item.productName || item.descripcion || resolvedConcept),
          quantity: toNumber(item.quantity ?? item.cantidad, 1),
          unitCost: toNumber(item.unitCost ?? item.valorUnitario, subtotal),
          lineKey: String(item.lineKey || crypto.randomUUID()),
          costCenterId: effectiveCostCenterId,
          accountId: selectedAccount.id,
          locationId: selectedLocation.id,
        }))
      : [
          {
            lineKey: crypto.randomUUID(),
            productId: "custom",
            variantId: crypto.randomUUID(),
            productName: resolvedConcept,
            variantTitle: "",
            quantity: 1,
            unitCost: subtotal,
            costCenterId: effectiveCostCenterId,
            accountId: selectedAccount.id,
            locationId: selectedLocation.id,
          },
        ];

  // 8. Allocate GAS-XXXXX sequence and create Expense Document
  const seq = await allocateNextAdminSequence(db, companyId, "gastos");
  const expenseId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const isPaidNow = Boolean(reconciledSelection);

  let createdOutflowId: string | null = null;
  let createdJournalEntryId: string | null = null;

  if (reconciledSelection) {
    const bankAcc = reconciledSelection.bankAccount;
    const tx = reconciledSelection.tx;
    const txDate = normalizeDate(tx.date ?? tx.createdAt, resolvedDate) || resolvedDate;
    const txAbs = roundMoney(Math.abs(toNumber(tx.amount, amount)));
    const methodLabel = isCreditAccount(bankAcc) ? "Tarjeta de Crédito" : "Transferencia";

    createdOutflowId = crypto.randomUUID();
    await companyRef.collection("outflows").doc(createdOutflowId).set({
      amount: txAbs,
      date: txDate,
      method: methodLabel,
      reference: reference || String(tx.reference || "TRANSFERENCIA"),
      documentId: expenseId,
      documentType: "gasto_manual",
      documentNumber: seq.formatted,
      providerName: vendorName,
      bankAccountId: bankAcc.id,
      bankTransactionId: tx.id,
      expenseAccountId: selectedAccount.id,
      createdAt: nowIso,
      createdBy: actor.email,
    });

    const bankAccountingAccount = findBankAccountingAccount(bankAcc, accounts);
    const vatAccount = findVatInputAccount(accounts);

    if (bankAccountingAccount) {
      const jeSubtotal = matchedSat ? subtotal : vatRate > 0 ? roundMoney(txAbs / (1 + vatRate)) : txAbs;
      const jeVat = matchedSat ? tax : vatRate > 0 ? roundMoney(txAbs - jeSubtotal) : 0;

      const entries: Record<string, unknown>[] = [
        {
          accountId: selectedAccount.id,
          accountCode: String(selectedAccount.code || ""),
          accountName: String(selectedAccount.name || ""),
          costCenterId: effectiveCostCenterId,
          debit: jeSubtotal,
          credit: 0,
        },
        {
          accountId: bankAccountingAccount.id,
          accountCode: String(bankAccountingAccount.code || ""),
          accountName: String(bankAccountingAccount.name || ""),
          debit: 0,
          credit: txAbs,
        },
      ];
      if (jeVat > 0 && vatAccount) {
        entries.push({
          accountId: vatAccount.id,
          accountCode: String(vatAccount.code || ""),
          accountName: String(vatAccount.name || ""),
          debit: jeVat,
          credit: 0,
        });
      }

      createdJournalEntryId = crypto.randomUUID();
      await companyRef.collection("journal_entries").doc(createdJournalEntryId).set({
        type: "egreso",
        date: txDate,
        description: `Gasto por transferencia (${seq.formatted}): ${resolvedConcept}`,
        documentId: expenseId,
        referenceId: tx.id,
        referenceType: "bank_transaction_reconciliation",
        createdAt: nowIso,
        createdBy: actor.email,
        status: "activa",
        entries,
      });

      await adjustDocNumericField(companyRef.collection("accounts").doc(selectedAccount.id), "balance", jeSubtotal);
      await adjustDocNumericField(companyRef.collection("accounts").doc(bankAccountingAccount.id), "balance", -txAbs);
      await adjustDocNumericField(companyRef.collection("bankAccounts").doc(bankAcc.id), "balance", -txAbs);
      if (jeVat > 0 && vatAccount) {
        await adjustDocNumericField(companyRef.collection("accounts").doc(vatAccount.id), "balance", jeVat);
      }
    }

    await companyRef
      .collection("bankAccounts")
      .doc(bankAcc.id)
      .collection("transactions")
      .doc(tx.id)
      .update({
        reconciled: true,
        matchedAt: nowIso,
        reconcileType: "match",
        matchedDocumentId: expenseId,
        matchedDocumentIds: [expenseId],
        matchedDocumentNumbers: [seq.formatted],
        matchedDocumentType: "gasto_manual",
        accountingAccountId: selectedAccount.id,
        reconciledBy: actor.email,
        reconciledVia: "mcp",
        ...(resolvedIdempotencyKey ? { idempotencyKey: resolvedIdempotencyKey } : {}),
      });
  }

  const expensePayload: Record<string, unknown> = {
    id: expenseId,
    number: seq.number,
    documentNumber: seq.formatted,
    date: resolvedDate,
    vendorId,
    vendorName,
    vendorRfc: vendorRfc || "",
    concept: resolvedConcept,
    subtotal,
    tax,
    amount,
    vatRate,
    locationId: selectedLocation.id,
    locationName,
    accountId: selectedAccount.id,
    accountCode: String(selectedAccount.code || ""),
    accountName: String(selectedAccount.name || ""),
    costCenterId: effectiveCostCenterId,
    paidAmount: isPaidNow ? amount : 0,
    status: isPaidNow ? "paid" : "pending",
    reconciled: isPaidNow,
    formalizedWithSat: Boolean(matchedSat),
    satInvoiceId: matchedSat ? matchedSat.id : null,
    uuid: matchedSat?.uuid ? String(matchedSat.uuid) : null,
    invoiceNumber: cfdiFolio || null,
    folio: cfdiFolio || null,
    xmlBase64: matchedSat?.xmlBase64 || null,
    isProvisional: !matchedSat && !isNonDeductible,
    isPendingFiscalInvoice: !matchedSat && !isNonDeductible,
    isNonDeductible,
    paymentMethod: "Transferencia",
    reference,
    notes: input.notes?.trim() || "",
    receiptUrl,
    receiptFileName: uploadedBinary?.cleanFileName || null,
    receiptMimeType: uploadedBinary?.detected.mimeType || null,
    receiptSha256: receiptSha256 || null,
    linkedBankTransactionId: reconciledSelection ? reconciledSelection.tx.id : null,
    reconciledBankAccountId: reconciledSelection ? reconciledSelection.bankAccount.id : null,
    outflowId: createdOutflowId,
    journalEntryId: createdJournalEntryId,
    transferDetails: {
      sourceBankName: input.sourceBankName?.trim() || null,
      sourceAccountLast4: extractLastDigits(input.sourceAccountLast4, 5) || null,
      destinationAccountLast4: extractLastDigits(input.destinationAccountLast4, 5) || null,
      beneficiaryName: beneficiaryName || vendorName,
      reference: input.reference?.trim() || null,
      operationFolio: operationFolio || null,
      trackingKey: trackingKey || null,
      transferDate: resolvedDate,
      commissionAmount:
        input.transferCommission !== undefined ? roundMoney(input.transferCommission) : null,
    },
    items: mappedItems,
    createdFromTransferReceipt: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: actor.email,
    createdByUid: actor.uid,
    createdVia: "mcp",
    mcpIdempotencyKey: resolvedIdempotencyKey || null,
    mcpFileId: resolvedMcpFileId || null,
    updatedAtServer: FieldValue.serverTimestamp(),
    _type: "gasto_manual",
  };

  await companyRef.collection("expenses").doc(expenseId).set(expensePayload);

  if (matchedSat) {
    const satUpdate: Record<string, unknown> = {
      status: isPaidNow ? "paid" : "processed",
      paidAmount: isPaidNow ? amount : 0,
      reconciled: isPaidNow,
      expenseId,
      linkedExpenseId: expenseId,
      updatedAt: nowIso,
    };
    if (isPaidNow) {
      satUpdate.reconciledAt = nowIso;
      satUpdate.accountId = selectedAccount.id;
      satUpdate.accountCode = String(selectedAccount.code || "");
      satUpdate.accountName = String(selectedAccount.name || "");
      satUpdate.locationId = selectedLocation.id;
      satUpdate.locationName = locationName;
      satUpdate.costCenterId = effectiveCostCenterId;
      satUpdate.vatRate = vatRate;
    }
    await companyRef.collection("expenses_inbox").doc(matchedSat.id).update(satUpdate);
  }

  clearIntelligenceCache(companyId);

  return buildResult(
    companyId,
    {
      dryRun: false,
      deduplicated: false,
      expense: {
        id: expenseId,
        documentNumber: seq.formatted,
        date: resolvedDate,
        vendorId,
        vendorName,
        vendorRfc,
        vendorCreated,
        concept: resolvedConcept,
        subtotal,
        tax,
        amount,
        vatRate,
        accountId: selectedAccount.id,
        accountCode: String(selectedAccount.code || ""),
        accountName: String(selectedAccount.name || ""),
        classificationSource: accountResolution.source,
        costCenterId: effectiveCostCenterId,
        locationId: selectedLocation.id,
        locationName,
        status: isPaidNow ? "paid" : "pending",
        paidAmount: isPaidNow ? amount : 0,
        receiptUrl,
      },
      fiscalInvoice: {
        status: fiscalStatus,
        satInvoiceId: matchedSat ? matchedSat.id : null,
        uuid: matchedSat?.uuid ? String(matchedSat.uuid) : null,
        folio: cfdiFolio || null,
        emisorName: matchedSat ? emisorName : null,
        emisorRfc: matchedSat ? emisorRfc : null,
        total: matchedSat
          ? roundMoney(toNumber(matchedSat.total ?? matchedSat.totalAmount, 0))
          : null,
        candidates: satMatch.candidates,
      },
      bankReconciliation: {
        status: bankStatus,
        bankAccountId: reconciledSelection ? reconciledSelection.bankAccount.id : null,
        bankAccountName: reconciledSelection ? reconciledSelection.summary.bankAccountName : null,
        transactionId: reconciledSelection ? reconciledSelection.tx.id : null,
        outflowId: createdOutflowId,
        journalEntryId: createdJournalEntryId,
        commissionBankCandidate: bankMatch.commissionCandidate,
        candidates: bankMatch.candidates,
      },
    },
    scannedCount,
    warnings
  );
}

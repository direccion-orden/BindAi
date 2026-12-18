import { roundMoney2, scoreDocumentCandidate } from "@/lib/services/reconciliationMatchingCore";
import { normalizeDate } from "@/lib/services/bankTransactionMatcher";

export interface PreexistingAnticipoCandidate {
  id: string;
  folioStr: string;
  folio?: number | string | null;
  clientId?: string | null;
  clientName: string;
  amount: number;
  balance: number;
  status: string;
  date: string;
  bankAccountId?: string | null;
  paymentTermName?: string | null;
  paymentEvidenceId?: string | null;
  applications: any[];
  score: number;
  isExactAmount: boolean;
  reasons: string[];
}

export interface PreexistingPaymentCandidate {
  id: string;
  clientId?: string | null;
  clientName: string;
  amount: number;
  date: string;
  method: string;
  reference: string;
  documentId?: string | null;
  documentType?: string | null;
  documentNumber: string;
  anticipoId?: string | null;
  bankAccountId?: string | null;
  score: number;
  isExactAmount: boolean;
  reasons: string[];
}

export interface PreexistingEvidenceCandidate {
  id: string;
  clientId?: string | null;
  clientName: string;
  amount: number;
  date: string;
  status: "available" | "linked" | string;
  paymentMethod?: string | null;
  reference?: string | null;
  linkedTo?: {
    anticipoId?: string;
    anticipoFolio?: string;
  } | null;
  /** Regla de negocio: una evidencia nunca puede aplicarse directamente como pago; debe convertirse primero en anticipo. */
  canApplyDirectly: false;
  score: number;
  isExactAmount: boolean;
  reasons: string[];
}

export interface InflowPreexistences {
  anticipos: PreexistingAnticipoCandidate[];
  payments: PreexistingPaymentCandidate[];
  evidences: PreexistingEvidenceCandidate[];
}

export interface PreexistenceBlockingFinding {
  kind: "already_settled" | "anticipo" | "payment" | "evidence";
  title: string;
  message: string;
  targetId?: string;
  folioStr?: string;
}

export function isCancelledPreexistenceStatus(rawStatus: unknown): boolean {
  const s = String(rawStatus || "").trim().toLowerCase();
  return s === "cancelled" || s === "cancelado" || s === "cancelada" || s === "rejected";
}

export function formatAnticipoFolio(rawFolio: unknown, fallbackId: string): string {
  if (rawFolio !== undefined && rawFolio !== null && String(rawFolio).trim() !== "") {
    const str = String(rawFolio).trim();
    if (str.toUpperCase().startsWith("ANT-")) return str;
    const num = Number(str);
    if (Number.isFinite(num)) return `ANT-${String(Math.trunc(num)).padStart(4, "0")}`;
    return `ANT-${str}`;
  }
  return fallbackId;
}

function isoDaysBetween(d1: string, d2: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d1) || !/^\d{4}-\d{2}-\d{2}$/.test(d2)) return null;
  const t1 = Date.parse(`${d1}T00:00:00Z`);
  const t2 = Date.parse(`${d2}T00:00:00Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null;
  return Math.round(Math.abs(t1 - t2) / 86_400_000);
}

/**
 * Filtra y ordena anticipos, cobros (`payments`) y evidencias (`payment_evidences`)
 * preexistentes relevantes para un depósito bancario sin conciliar.
 */
export function scoreAndFilterInflowPreexistences(params: {
  txAbsAmount: number;
  txIsoDate: string;
  txConcept: string;
  txReference: string;
  bankAccountId?: string;
  anticipos: Array<Record<string, any>>;
  payments: Array<Record<string, any>>;
  evidences: Array<Record<string, any>>;
}): InflowPreexistences {
  const txAbs = roundMoney2(Math.abs(params.txAbsAmount || 0));
  const txIso = normalizeDate(params.txIsoDate, "");

  const anticipos: PreexistingAnticipoCandidate[] = [];
  for (const raw of params.anticipos) {
    if (isCancelledPreexistenceStatus(raw.status) || raw.bankTransactionId) continue;
    const amt = roundMoney2(Number(raw.amount || 0));
    if (amt <= 0) continue;
    const candIso = normalizeDate(raw.receivedAt ?? raw.date ?? raw.createdAt, "");
    const folioStr = formatAnticipoFolio(raw.folio, raw.id);
    const scoring = scoreDocumentCandidate({
      txAbsAmount: txAbs,
      txIsoDate: txIso,
      txConcept: params.txConcept || "",
      txReference: params.txReference || "",
      candAmount: amt,
      candIsoDate: candIso,
      candPartyName: String(raw.clientName || "Cliente"),
      candDocNum: folioStr,
    });
    const isExactAmount = Math.abs(amt - txAbs) <= 0.05;
    if (!isExactAmount && scoring.score < 25) continue;
    anticipos.push({
      id: raw.id,
      folioStr,
      folio: raw.folio,
      clientId: raw.clientId || null,
      clientName: String(raw.clientName || "Cliente"),
      amount: amt,
      balance: roundMoney2(Number(raw.balance ?? amt)),
      status: String(raw.status || "pending"),
      date: candIso,
      bankAccountId: raw.bankAccountId || null,
      paymentTermName: raw.paymentTermName || null,
      paymentEvidenceId: raw.paymentEvidenceId || null,
      applications: Array.isArray(raw.applications) ? raw.applications : [],
      score: scoring.score + (isExactAmount ? 30 : 0),
      isExactAmount,
      reasons: scoring.reasons,
    });
  }

  const payments: PreexistingPaymentCandidate[] = [];
  for (const raw of params.payments) {
    if (isCancelledPreexistenceStatus(raw.status) || raw.bankTransactionId) continue;
    if (String(raw.documentType || "") === "ingreso_directo") continue;
    const amt = roundMoney2(Number(raw.amount || 0));
    if (amt <= 0) continue;
    const candIso = normalizeDate(raw.date ?? raw.createdAt, "");
    const docNum = String(raw.documentNumber || raw.id);
    const scoring = scoreDocumentCandidate({
      txAbsAmount: txAbs,
      txIsoDate: txIso,
      txConcept: params.txConcept || "",
      txReference: params.txReference || "",
      candAmount: amt,
      candIsoDate: candIso,
      candPartyName: String(raw.clientName || "Cliente"),
      candDocNum: docNum,
    });
    const isExactAmount = Math.abs(amt - txAbs) <= 0.05;
    if (!isExactAmount && scoring.score < 25) continue;
    payments.push({
      id: raw.id,
      clientId: raw.clientId || null,
      clientName: String(raw.clientName || "Cliente"),
      amount: amt,
      date: candIso,
      method: String(raw.method || "Transferencia"),
      reference: String(raw.reference || ""),
      documentId: raw.documentId || null,
      documentType: raw.documentType || null,
      documentNumber: docNum,
      anticipoId: raw.anticipoId || null,
      bankAccountId: raw.bankAccountId || null,
      score: scoring.score + (isExactAmount ? 30 : 0),
      isExactAmount,
      reasons: scoring.reasons,
    });
  }

  const evidences: PreexistingEvidenceCandidate[] = [];
  for (const raw of params.evidences) {
    const st = String(raw.status || "").trim().toLowerCase();
    if ((st !== "available" && st !== "linked") || raw.bankTransactionId) continue;
    const amt = roundMoney2(Number(raw.amount || 0));
    if (amt <= 0) continue;
    const candIso = normalizeDate(raw.date ?? raw.createdAt, "");
    const scoring = scoreDocumentCandidate({
      txAbsAmount: txAbs,
      txIsoDate: txIso,
      txConcept: params.txConcept || "",
      txReference: params.txReference || "",
      candAmount: amt,
      candIsoDate: candIso,
      candPartyName: String(raw.clientName || "Cliente"),
      candDocNum: String(raw.reference || raw.id),
    });
    const isExactAmount = Math.abs(amt - txAbs) <= 0.05;
    if (!isExactAmount && scoring.score < 25) continue;
    evidences.push({
      id: raw.id,
      clientId: raw.clientId || null,
      clientName: String(raw.clientName || "Cliente"),
      amount: amt,
      date: candIso,
      status: st,
      paymentMethod: raw.paymentMethod || null,
      reference: raw.reference || null,
      linkedTo: raw.linkedTo || null,
      canApplyDirectly: false,
      score: scoring.score + (isExactAmount ? 30 : 0),
      isExactAmount,
      reasons: scoring.reasons,
    });
  }

  const sortByRelevance = <T extends { isExactAmount: boolean; score: number }>(arr: T[]) =>
    arr.sort((a, b) => {
      if (a.isExactAmount !== b.isExactAmount) return a.isExactAmount ? -1 : 1;
      return b.score - a.score;
    });

  return {
    anticipos: sortByRelevance(anticipos),
    payments: sortByRelevance(payments),
    evidences: sortByRelevance(evidences),
  };
}

/**
 * Valida si crear un pago nuevo o ingreso directo duplicaría un anticipo, pago preexistente,
 * evidencia pendiente o liquidaría dos veces un documento ya pagado.
 */
export function findPreexistenceConflict(params: {
  preexistences: InflowPreexistences;
  txAbsAmount: number;
  txIsoDate: string;
  bankAccountId: string;
  selectedDocs?: Array<Record<string, any>>;
  mode: "match" | "direct";
}): PreexistenceBlockingFinding | null {
  const txAbs = roundMoney2(Math.abs(params.txAbsAmount || 0));
  const txIso = normalizeDate(params.txIsoDate, "");
  const docs = params.selectedDocs || [];

  // 1. Validar si algún documento seleccionado en modo 'match' ya fue cobrado (sin ser venta TPV)
  if (params.mode === "match") {
    for (const d of docs) {
      if (d._type !== "remision" && d._type !== "factura") continue;
      if (d.isTpvSale) continue;
      const total = roundMoney2(Number(d.totalAmount ?? d.total ?? 0));
      const paid = roundMoney2(Number(d.paidAmount || 0));
      const docNum = String(d.remissionNumber || d.invoiceNumber || d.folio || d.id);
      if (total > 0 && paid >= total - 0.01) {
        return {
          kind: "already_settled",
          title: `El documento ${docNum} ya está cubierto en el ERP`,
          message:
            `El documento '${docNum}' ya tiene $${paid.toFixed(2)} cobrados de un total de $${total.toFixed(2)}. ` +
            `Si registras otro cobro aquí se duplicará el pago. Verifica si existe un anticipo o cobro preexistente para solo vincularlo con el banco.`,
          targetId: d.id,
        };
      }
    }
  }

  const targetClientIds = new Set(
    docs.map((d) => String(d.clientId || "").trim()).filter(Boolean)
  );
  const inWindow = (candIso: string) => {
    if (!txIso || !/^\d{4}-\d{2}-\d{2}$/.test(candIso)) return true;
    const days = isoDaysBetween(candIso, txIso);
    return days === null || days <= 15;
  };
  const matchesClientOrBank = (cid?: string | null, bid?: string | null) => {
    if (targetClientIds.size > 0) {
      return !cid || targetClientIds.has(String(cid)) || String(bid || "") === params.bankAccountId;
    }
    return true;
  };

  // 2. Anticipo preexistente sin conciliar
  const ant = params.preexistences.anticipos.find(
    (a) =>
      Math.abs(a.amount - txAbs) <= 0.05 &&
      inWindow(a.date) &&
      matchesClientOrBank(a.clientId, a.bankAccountId)
  );
  if (ant) {
    return {
      kind: "anticipo",
      title: `Anticipo preexistente ${ant.folioStr} sin conciliar`,
      message:
        `Ya existe el anticipo '${ant.folioStr}' de ${ant.clientName} por $${ant.amount.toFixed(2)} (saldo disponible: $${ant.balance.toFixed(2)}, estatus: ${ant.status}) sin conciliar con el banco.\n\n` +
        `Usa la opción "Vincular Anticipo Preexistente" para ligarlo al banco sin duplicar el cobro.`,
      targetId: ant.id,
      folioStr: ant.folioStr,
    };
  }

  // 3. Pago preexistente en `payments` sin conciliar
  const pay = params.preexistences.payments.find(
    (p) =>
      Math.abs(p.amount - txAbs) <= 0.05 &&
      inWindow(p.date) &&
      matchesClientOrBank(p.clientId, p.bankAccountId)
  );
  if (pay) {
    return {
      kind: "payment",
      title: `Cobro preexistente #${pay.documentNumber} sin conciliar`,
      message:
        `Ya existe un cobro registrado en el ERP para ${pay.clientName} (doc: ${pay.documentNumber}, monto: $${pay.amount.toFixed(2)}) sin vincular al banco.\n\n` +
        `Usa "Vincular Cobro Preexistente" en lugar de crear un pago duplicado.`,
      targetId: pay.id,
    };
  }

  // 4. Evidencia de pago disponible aún no convertida en anticipo
  const ev = params.preexistences.evidences.find(
    (e) =>
      String(e.status).toLowerCase() === "available" &&
      Math.abs(e.amount - txAbs) <= 0.05 &&
      inWindow(e.date) &&
      (targetClientIds.size === 0 || !e.clientId || targetClientIds.has(String(e.clientId)))
  );
  if (ev) {
    return {
      kind: "evidence",
      title: `Evidencia de pago disponible pendiente de convertir a anticipo`,
      message:
        `Existe la evidencia de pago de ${ev.clientName} por $${ev.amount.toFixed(2)} con estatus 'available'.\n\n` +
        `Regla del ERP: una evidencia NO puede aplicarse directamente como pago; debe convertirse primero en Anticipo antes de conciliar este movimiento.`,
      targetId: ev.id,
    };
  }

  return null;
}

export interface PaymentLike {
  amount?: unknown;
  status?: unknown;
}

export interface AnticipoApplicationLike {
  erpDocumentId?: unknown;
  erpDocumentNumber?: unknown;
  erpDocumentType?: unknown;
  amount?: unknown;
  appliedAt?: unknown;
  [key: string]: unknown;
}

const CANCELLED_STATUSES = new Set([
  "cancelado",
  "cancelada",
  "cancelled",
  "anulado",
  "anulada",
]);

/**
 * Rounds a numeric-like input to 2 decimal places using epsilon-safe rounding.
 */
export function roundMoney2(val: unknown): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Normalizes and checks whether a document or payment status represents a cancelled state.
 */
export function isCancelledStatus(status: unknown): boolean {
  return CANCELLED_STATUSES.has(String(status || "").trim().toLowerCase());
}

/**
 * Returns true when a payment record is active (exists and not cancelled).
 */
export function isPaymentActive(payment: PaymentLike | null | undefined): boolean {
  if (!payment) return false;
  return !isCancelledStatus(payment.status);
}

/**
 * Sums amounts across active (non-cancelled) payments rounded to 2 decimal places.
 */
export function sumActivePayments(payments: PaymentLike[]): number {
  let sum = 0;
  for (const pm of payments) {
    if (!isPaymentActive(pm)) continue;
    sum += Number(pm.amount) || 0;
  }
  return roundMoney2(sum);
}

/**
 * Computes the effective paid amount for a document using the `payments` collection
 * as source of truth whenever at least one payment record exists for that document.
 */
export function computeEffectivePaidAmount(params: {
  paymentsForDocument: PaymentLike[];
  storedPaidAmount?: unknown;
}): number {
  if (params.paymentsForDocument.length > 0) {
    return sumActivePayments(params.paymentsForDocument);
  }
  return Math.max(0, roundMoney2(params.storedPaidAmount));
}

export type PaymentCapValidationResult =
  | { valid: true; outstanding: number; projectedPaid: number }
  | { valid: false; error: string; outstanding: number };

/**
 * Enforces document-level payment caps: rejects cancelled documents, non-positive amounts,
 * and payments whose total with existing active payments exceeds the document total.
 */
export function validatePaymentCap(params: {
  totalAmount: unknown;
  activePaidSum: unknown;
  newAmount: unknown;
  documentStatus?: unknown;
  documentLabel?: string;
  tolerance?: number;
}): PaymentCapValidationResult {
  const tolerance = params.tolerance ?? 0.01;
  const label = params.documentLabel || "el documento";
  const total = roundMoney2(params.totalAmount);
  const paid = Math.max(0, roundMoney2(params.activePaidSum));
  const amount = roundMoney2(params.newAmount);
  const outstanding = roundMoney2(Math.max(0, total - paid));

  if (isCancelledStatus(params.documentStatus)) {
    return {
      valid: false,
      outstanding,
      error: `No se puede registrar un pago sobre ${label} porque está cancelado.`,
    };
  }

  if (amount <= 0) {
    return {
      valid: false,
      outstanding,
      error: `El monto del pago para ${label} debe ser mayor a $0.00.`,
    };
  }

  if (amount > roundMoney2(outstanding + tolerance)) {
    return {
      valid: false,
      outstanding,
      error: `El monto ($${amount.toFixed(2)}) excede el saldo pendiente real de ${label} ($${outstanding.toFixed(2)} de $${total.toFixed(2)}; ya cobrado: $${paid.toFixed(2)}).`,
    };
  }

  return {
    valid: true,
    outstanding,
    projectedPaid: roundMoney2(paid + amount),
  };
}

/**
 * Blocks order edits that would reduce `totalAmount` below already collected active payments.
 */
export function validateOrderTotalReduction(params: {
  newTotalAmount: unknown;
  activePaidSum: unknown;
  orderNumber?: string;
  tolerance?: number;
}): { valid: true } | { valid: false; error: string } {
  const tolerance = params.tolerance ?? 0.01;
  const newTotal = roundMoney2(params.newTotalAmount);
  const paid = Math.max(0, roundMoney2(params.activePaidSum));
  const label = params.orderNumber ? `el pedido ${params.orderNumber}` : "este pedido";

  if (paid > 0.01 && newTotal < roundMoney2(paid - tolerance)) {
    return {
      valid: false,
      error: `No puedes reducir el total de ${label} a $${newTotal.toFixed(2)} porque ya tiene pagos activos por $${paid.toFixed(2)}. Cancela o ajusta primero el pago excedente para evitar un sobrepago.`,
    };
  }

  return { valid: true };
}

function stripDocPrefix(val: unknown): string {
  return String(val || "")
    .trim()
    .toUpperCase()
    .replace(/^(PED|REM|FAC|ORD)-/, "");
}

/**
 * Locates the index of an entry inside `anticipo.applications` matching a payment
 * by documentId first, then normalized documentNumber, then amount within 1 cent.
 */
export function matchAnticipoApplicationIndex(
  applications: AnticipoApplicationLike[],
  criteria: { documentId?: unknown; documentNumber?: unknown; amount?: unknown }
): number {
  if (!Array.isArray(applications) || applications.length === 0) return -1;
  const targetId = String(criteria.documentId || "").trim();
  const targetAmt = Number(criteria.amount);
  const hasAmt = Number.isFinite(targetAmt) && targetAmt > 0;

  if (targetId) {
    if (hasAmt) {
      const exactBoth = applications.findIndex(
        (app) =>
          String(app.erpDocumentId || "").trim() === targetId &&
          Math.abs((Number(app.amount) || 0) - targetAmt) <= 0.01
      );
      if (exactBoth !== -1) return exactBoth;
    }
    const byId = applications.findIndex(
      (app) => String(app.erpDocumentId || "").trim() === targetId
    );
    if (byId !== -1) return byId;
  }

  const targetNum = stripDocPrefix(criteria.documentNumber);
  if (targetNum) {
    const byNum = applications.findIndex(
      (app) => stripDocPrefix(app.erpDocumentNumber) === targetNum
    );
    if (byNum !== -1) return byNum;
  }

  if (hasAmt) {
    return applications.findIndex(
      (app) => Math.abs((Number(app.amount) || 0) - targetAmt) <= 0.01
    );
  }

  return -1;
}

/**
 * Remaps an anticipo application entry when its linked payment moves between a parent
 * order and a child remision/factura (migration or child cancellation).
 */
export function remapAnticipoApplicationsForTarget(
  applications: AnticipoApplicationLike[],
  criteria: {
    fromDocumentId: string;
    fromDocumentNumber?: string;
    toDocumentId: string;
    toDocumentNumber: string;
    toDocumentType: "Order" | "Remission" | "Invoice";
    amount?: number;
  }
): { changed: boolean; applications: AnticipoApplicationLike[] } {
  if (!Array.isArray(applications) || applications.length === 0) {
    return { changed: false, applications: [] };
  }

  const idx = matchAnticipoApplicationIndex(applications, {
    documentId: criteria.fromDocumentId,
    documentNumber: criteria.fromDocumentNumber,
    amount: criteria.amount,
  });

  if (idx === -1) {
    return { changed: false, applications };
  }

  const next = applications.map((app, i) =>
    i === idx
      ? {
          ...app,
          erpDocumentId: criteria.toDocumentId,
          erpDocumentNumber: criteria.toDocumentNumber,
          erpDocumentType: criteria.toDocumentType,
        }
      : app
  );
  return { changed: true, applications: next };
}

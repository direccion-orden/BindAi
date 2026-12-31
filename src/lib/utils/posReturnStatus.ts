function roundMoney2(value: unknown): number {
  const n = typeof value === "number" ? value : parseFloat(String(value ?? "0"));
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Computes the remission status after applying a POS return, keeping paid/invoiced
 * remissions in their settled status on partial refunds instead of reverting to `activa`.
 */
export function resolveRemissionStatusAfterRefund(params: {
  totalAmount: unknown;
  paidAmount?: unknown;
  currentRefundedAmount?: unknown;
  newRefundAmount: unknown;
  currentStatus?: unknown;
}): "cancelada" | "facturada" | "pagada" | "activa" {
  const total = Math.max(0, roundMoney2(params.totalAmount));
  const paid = Math.max(0, roundMoney2(params.paidAmount));
  const alreadyRefunded = Math.max(0, roundMoney2(params.currentRefundedAmount));
  const addingRefund = Math.max(0, roundMoney2(params.newRefundAmount));
  const nextRefunded = roundMoney2(alreadyRefunded + addingRefund);

  if (total > 0 && nextRefunded >= total - 0.01) {
    return "cancelada";
  }

  const normalizedStatus = String(params.currentStatus || "").trim().toLowerCase();
  if (normalizedStatus === "facturada") {
    return "facturada";
  }
  if (normalizedStatus === "pagada" || (total > 0 && paid >= total - 0.01)) {
    return "pagada";
  }
  return "activa";
}

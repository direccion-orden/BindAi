export interface UnlinkExpenseInput {
  rawExpense: Record<string, unknown>;
  realPaymentsTotal: number;
  actorEmail?: string | null;
  nowIso?: string;
}

export interface UnlinkExpensePatchResult {
  updates: Record<string, unknown>;
  restoredDocumentNumber: string | null;
  revertedStatus: "paid" | "pending";
  revertedPaidAmount: number;
}

function roundMoney2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

/**
 * Computes the Firestore patch needed to unlink a SAT CFDI XML from an `expenses` document,
 * returning the expense to provisional/pending-fiscal status while preserving real bank payments.
 */
export function buildExpenseUnlinkUpdates(
  params: UnlinkExpenseInput
): UnlinkExpensePatchResult {
  const { rawExpense, realPaymentsTotal, actorEmail, nowIso = new Date().toISOString() } = params;

  const totalAmount = roundMoney2(Number(rawExpense.amount ?? rawExpense.total ?? 0) || 0);
  const storedPaid = roundMoney2(Number(rawExpense.paidAmount ?? 0) || 0);
  const hasBankLink = Boolean(
    rawExpense.linkedBankTransactionId ||
      rawExpense.reconciledBankAccountId ||
      (Array.isArray(rawExpense.linkedBankTransactionIds) &&
        rawExpense.linkedBankTransactionIds.length > 0) ||
      rawExpense.outflowId
  );

  // Use outflows sum when outflows exist; if linked to a bank movement without an outflow doc,
  // preserve stored paidAmount; otherwise formalization had forced paid without payment -> revert to 0.
  const effectivePaid =
    realPaymentsTotal > 0.01
      ? roundMoney2(realPaymentsTotal)
      : hasBankLink
      ? storedPaid
      : 0;

  const revertedStatus: "paid" | "pending" =
    totalAmount > 0 && effectivePaid >= totalAmount - 0.01 ? "paid" : "pending";

  const currentDocNum = String(rawExpense.documentNumber || "").trim();
  const numericSeq = Number(rawExpense.number || 0);
  let restoredDocumentNumber: string | null = null;
  if (
    Number.isFinite(numericSeq) &&
    numericSeq > 0 &&
    !currentDocNum.startsWith("GAS-") &&
    !currentDocNum.startsWith("PROV-")
  ) {
    restoredDocumentNumber = `GAS-${String(Math.trunc(numericSeq)).padStart(5, "0")}`;
  }

  const rawItems = Array.isArray(rawExpense.items)
    ? (rawExpense.items as Array<Record<string, unknown>>)
    : [];
  const cleanedItems = rawItems.map((item) => {
    const copy: Record<string, unknown> = { ...item };
    if (copy.variantTitle === "CFDI-XML") {
      copy.variantTitle = "";
    }
    delete copy.claveProdServ;
    delete copy.claveUnidad;
    return copy;
  });

  const updates: Record<string, unknown> = {
    formalizedWithSat: false,
    isProvisional: true,
    isPendingFiscalInvoice: true,
    isNonDeductible: false,
    satInvoiceId: null,
    uuid: null,
    xmlBase64: null,
    invoiceNumber: null,
    folio: null,
    paidAmount: effectivePaid,
    status: revertedStatus,
    reviewedBy: actorEmail || "Desvinculación XML",
    reviewedAt: nowIso,
    reviewNotes: "XML CFDI desvinculado; gasto devuelto a pendiente de comprobante fiscal.",
    updatedAt: nowIso,
  };

  if (restoredDocumentNumber) {
    updates.documentNumber = restoredDocumentNumber;
  }
  if (cleanedItems.length > 0) {
    updates.items = cleanedItems;
  }

  return {
    updates,
    restoredDocumentNumber,
    revertedStatus,
    revertedPaidAmount: effectivePaid,
  };
}

/**
 * Computes the Firestore patch to restore an `expenses_inbox` SAT invoice to pending state
 * once it has been unlinked from an expense.
 */
export function buildInboxUnlinkUpdates(nowIso: string = new Date().toISOString()): Record<string, unknown> {
  return {
    status: "pending",
    paidAmount: 0,
    reconciled: false,
    reconciledAt: null,
    linkedExpenseId: null,
    expenseId: null,
    updatedAt: nowIso,
  };
}

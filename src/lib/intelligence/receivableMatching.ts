import { roundMoney, toNumber } from "./normalize";

export interface ReceivablePaymentRecord {
  id: string;
  amount?: unknown;
  status?: unknown;
  documentId?: unknown;
  documentNumber?: unknown;
  documentType?: unknown;
  clientId?: unknown;
  date?: unknown;
  createdAt?: unknown;
  method?: unknown;
  reference?: unknown;
}

export interface ReceivableMatchedSummary {
  paidAmount: number;
  payments: ReceivablePaymentRecord[];
}

function normalizeStatus(status: unknown): string {
  return String(status || "").trim().toLowerCase();
}

function isCancelledStatus(status: unknown): boolean {
  const s = normalizeStatus(status);
  return s === "cancelado" || s === "cancelada" || s === "cancelled";
}

function normalizeDocFolio(raw: unknown): string {
  return String(raw || "")
    .trim()
    .replace(/^hist-doc-/i, "")
    .replace(/^invoice-/i, "")
    .replace(/^remission-/i, "")
    .replace(/^pedido-/i, "")
    .replace(/^order-/i, "")
    .replace(/^(?:[A-Z]+-)+/i, "")
    .replace(/^[A-Z]+(?=\d)/i, "")
    .split(" ")[0]
    .trim();
}

function extractSortableDate(raw: unknown): string {
  if (!raw) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw === "object" && raw !== null) {
    const obj = raw as { toDate?: () => Date; seconds?: number };
    if (typeof obj.toDate === "function") return obj.toDate().toISOString();
    if (typeof obj.seconds === "number") return new Date(obj.seconds * 1000).toISOString();
  }
  return "";
}

/**
 * Matches a payment record against a receivable document (`pedido`, `remision`, or `factura`).
 * Exact `documentId` matches unconditionally; fallback folio normalization enforces matching `clientId`
 * (when present on both records) to prevent cross-client folio collisions on legacy/POS sequences.
 */
export function isDocumentPaymentMatch(
  docId: string,
  docNumber: string,
  docType: string,
  pm: ReceivablePaymentRecord,
  docClientId?: string
): boolean {
  if (String(pm.documentType || "") !== docType) return false;
  if (String(pm.documentId || "") === docId) return true;

  if (docClientId && pm.clientId && String(pm.clientId).trim() !== String(docClientId).trim()) {
    return false;
  }

  const cleanDocNum = normalizeDocFolio(docNumber);
  const cleanPmDocId = normalizeDocFolio(pm.documentId);
  const cleanPmDocNum = normalizeDocFolio(pm.documentNumber);

  return Boolean(cleanDocNum && (cleanDocNum === cleanPmDocId || cleanDocNum === cleanPmDocNum));
}

interface PoolPaymentEntry {
  payment: ReceivablePaymentRecord;
  remaining: number;
}

const CONVERTED_ORDER_STATUSES = new Set([
  "surtido",
  "remisionado",
  "facturado",
  "pre_facturado",
  "completado",
]);

/**
 * Resolves effective paid amounts and matched payment lists for all active orders, remissions, and invoices,
 * including inherited payments from remisioned origin orders (`orderId`) and invoiced remissions (`facturada` / `posSaleId`).
 */
export function buildReceivablePaymentIndex<
  TPedido extends Record<string, unknown> & { id: string },
  TRemision extends Record<string, unknown> & { id: string },
  TFactura extends Record<string, unknown> & { id: string },
  TPayment extends ReceivablePaymentRecord
>(dataset: {
  pedidos: TPedido[];
  remisiones: TRemision[];
  facturas: TFactura[];
  payments: TPayment[];
}) {
  const activePayments = dataset.payments.filter((pm) => !isCancelledStatus(pm.status));

  const pedidoById = new Map<string, TPedido>();
  const pedidoPaymentsMap = new Map<string, ReceivablePaymentRecord[]>();

  for (const p of dataset.pedidos) {
    pedidoById.set(p.id, p);
    if (isCancelledStatus(p.status)) continue;
    const pNum = String(p.orderNumber || p.number || "");
    const clientId = String(p.clientId || "");
    const direct = activePayments.filter((pm) =>
      isDocumentPaymentMatch(p.id, pNum, "pedido", pm, clientId)
    );
    pedidoPaymentsMap.set(p.id, direct);
  }

  // Order payment pools for converted orders (excluded from AR as orders, consumed by child remisiones/facturas)
  const orderPoolMap = new Map<string, PoolPaymentEntry[]>();
  const ensureOrderPool = (orderId: string, fallbackClientId: string): PoolPaymentEntry[] => {
    if (orderPoolMap.has(orderId)) return orderPoolMap.get(orderId)!;
    const ord = pedidoById.get(orderId);
    const ordStatus = normalizeStatus(ord?.status);
    // Only inherit from an order if the order itself is converted/excluded from AR (or missing from pedidos)
    if (ord && !CONVERTED_ORDER_STATUSES.has(ordStatus)) {
      orderPoolMap.set(orderId, []);
      return [];
    }
    const directOrdPayments = ord
      ? pedidoPaymentsMap.get(ord.id) || []
      : activePayments.filter((pm) =>
          isDocumentPaymentMatch(orderId, "", "pedido", pm, fallbackClientId)
        );
    const pool = directOrdPayments.map((payment) => ({
      payment,
      remaining: Math.max(0, toNumber(payment.amount, 0)),
    }));
    orderPoolMap.set(orderId, pool);
    return pool;
  };

  // Match direct payments per remision first (including `facturada` remisiones for factura inheritance)
  const remDirectPaymentsMap = new Map<string, ReceivablePaymentRecord[]>();
  const remById = new Map<string, TRemision>();
  const remsByInvoiceId = new Map<string, TRemision[]>();
  const remsByPosSaleId = new Map<string, TRemision[]>();

  for (const r of dataset.remisiones) {
    remById.set(r.id, r);
    if (isCancelledStatus(r.status)) continue;

    const rNum = String(r.remissionNumber || r.number || "");
    const clientId = String(r.clientId || "");
    const direct = activePayments.filter((pm) =>
      isDocumentPaymentMatch(r.id, rNum, "remision", pm, clientId)
    );
    remDirectPaymentsMap.set(r.id, direct);

    if (normalizeStatus(r.status) === "facturada") {
      if (r.invoiceId) {
        const key = String(r.invoiceId);
        const arr = remsByInvoiceId.get(key) || [];
        arr.push(r);
        remsByInvoiceId.set(key, arr);
      }
      if (r.posSaleId) {
        const key = String(r.posSaleId);
        const arr = remsByPosSaleId.get(key) || [];
        arr.push(r);
        remsByPosSaleId.set(key, arr);
      }
    }
  }

  // Deterministic order allocation for active remisiones sharing an origin orderId
  const activeRemsSorted = dataset.remisiones
    .filter((r) => !isCancelledStatus(r.status) && normalizeStatus(r.status) !== "facturada")
    .slice()
    .sort((a, b) => {
      const da = extractSortableDate(a.createdAt);
      const db = extractSortableDate(b.createdAt);
      if (da !== db) return da.localeCompare(db);
      return a.id.localeCompare(b.id);
    });

  const remSummaryMap = new Map<string, ReceivableMatchedSummary>();
  for (const r of activeRemsSorted) {
    const direct = remDirectPaymentsMap.get(r.id) || [];
    const seenIds = new Set(direct.map((pm) => pm.id));
    let paidAmount = direct.reduce((s, pm) => s + toNumber(pm.amount, 0), 0);
    const matchedList: ReceivablePaymentRecord[] = [...direct];

    const total = toNumber(r.totalAmount, 0);
    let need = Math.max(0, total - paidAmount);

    if (need > 0 && r.orderId) {
      const pool = ensureOrderPool(String(r.orderId), String(r.clientId || ""));
      for (const entry of pool) {
        if (need <= 0.0001) break;
        if (entry.remaining <= 0.0001 || seenIds.has(entry.payment.id)) continue;
        const take = Math.min(need, entry.remaining);
        entry.remaining = roundMoney(entry.remaining - take);
        paidAmount += take;
        need = Math.max(0, need - take);
        seenIds.add(entry.payment.id);
        matchedList.push(entry.payment);
      }
    }

    remSummaryMap.set(r.id, { paidAmount: roundMoney(paidAmount), payments: matchedList });
  }

  // Facturas: direct payments + payments from linked `facturada` remisiones (and their origin orderId pools)
  const remPoolUsedIds = new Set<string>();
  const facturaSummaryMap = new Map<string, ReceivableMatchedSummary>();

  const activeFacturasSorted = dataset.facturas
    .filter((f) => !isCancelledStatus(f.status))
    .slice()
    .sort((a, b) => {
      const da = extractSortableDate(a.createdAt);
      const db = extractSortableDate(b.createdAt);
      if (da !== db) return da.localeCompare(db);
      return a.id.localeCompare(b.id);
    });

  for (const f of activeFacturasSorted) {
    const fNum = String(f.invoiceNumber || "");
    const clientId = String(f.clientId || "");
    const direct = activePayments.filter((pm) =>
      isDocumentPaymentMatch(f.id, fNum, "factura", pm, clientId)
    );
    const seenIds = new Set(direct.map((pm) => pm.id));
    let paidAmount = direct.reduce((s, pm) => s + toNumber(pm.amount, 0), 0);
    const matchedList: ReceivablePaymentRecord[] = [...direct];

    const total = toNumber(f.totalAmount, 0);
    let need = Math.max(0, total - paidAmount);

    if (need > 0) {
      const linkedRems = new Map<string, TRemision>();
      const collectRem = (rem: TRemision | undefined) => {
        if (rem && !isCancelledStatus(rem.status)) linkedRems.set(rem.id, rem);
      };
      if (f.remissionId) collectRem(remById.get(String(f.remissionId)));
      if (Array.isArray(f.remissionIds)) {
        for (const rid of f.remissionIds) collectRem(remById.get(String(rid)));
      }
      for (const rem of remsByInvoiceId.get(f.id) || []) collectRem(rem);
      if (f.posSaleId) {
        for (const rem of remsByPosSaleId.get(String(f.posSaleId)) || []) collectRem(rem);
      }

      // Inherit from linked `facturada` remisiones first
      for (const rem of linkedRems.values()) {
        if (need <= 0.0001) break;
        const remPays = remDirectPaymentsMap.get(rem.id) || [];
        for (const pm of remPays) {
          if (need <= 0.0001) break;
          if (seenIds.has(pm.id) || remPoolUsedIds.has(pm.id)) continue;
          const pmAmt = Math.max(0, toNumber(pm.amount, 0));
          const take = Math.min(need, pmAmt);
          paidAmount += take;
          need = Math.max(0, need - take);
          seenIds.add(pm.id);
          remPoolUsedIds.add(pm.id);
          matchedList.push(pm);
        }
      }

      // Also check origin orderId on factura or linked remisiones if still needing balance
      const orderIdsToCheck = new Set<string>();
      if (f.orderId) orderIdsToCheck.add(String(f.orderId));
      for (const rem of linkedRems.values()) {
        if (rem.orderId) orderIdsToCheck.add(String(rem.orderId));
      }
      for (const orderId of orderIdsToCheck) {
        if (need <= 0.0001) break;
        const pool = ensureOrderPool(orderId, clientId);
        for (const entry of pool) {
          if (need <= 0.0001) break;
          if (entry.remaining <= 0.0001 || seenIds.has(entry.payment.id)) continue;
          const take = Math.min(need, entry.remaining);
          entry.remaining = roundMoney(entry.remaining - take);
          paidAmount += take;
          need = Math.max(0, need - take);
          seenIds.add(entry.payment.id);
          matchedList.push(entry.payment);
        }
      }
    }

    facturaSummaryMap.set(f.id, { paidAmount: roundMoney(paidAmount), payments: matchedList });
  }

  return {
    getPedidoPayments(pedidoId: string): ReceivableMatchedSummary {
      const list = pedidoPaymentsMap.get(pedidoId) || [];
      return {
        paidAmount: roundMoney(list.reduce((s, pm) => s + toNumber(pm.amount, 0), 0)),
        payments: list,
      };
    },
    getRemisionPayments(remisionId: string): ReceivableMatchedSummary {
      return remSummaryMap.get(remisionId) || { paidAmount: 0, payments: [] };
    },
    getFacturaPayments(facturaId: string): ReceivableMatchedSummary {
      return facturaSummaryMap.get(facturaId) || { paidAmount: 0, payments: [] };
    },
  };
}

export interface ClientPaymentAnomaly {
  clientId: string;
  orphanPaymentsCount: number;
  orphanPaymentsTotal: number;
  overpaidDocsCount: number;
  overpaidTotal: number;
  details: string[];
}

/**
 * Detects per-client payment anomalies that cause Estado de Cuenta and Cuentas por Cobrar to diverge:
 * 1) Active payments pointing to cancelled or missing documents (orphan credits in Estado de Cuenta),
 * 2) Documents whose direct payments exceed totalAmount (duplicates / overpayments hidden by CxC floor).
 */
export function detectClientPaymentAnomalies<
  TPedido extends Record<string, unknown> & { id: string },
  TRemision extends Record<string, unknown> & { id: string },
  TFactura extends Record<string, unknown> & { id: string },
  TPayment extends ReceivablePaymentRecord
>(dataset: {
  pedidos: TPedido[];
  remisiones: TRemision[];
  facturas: TFactura[];
  payments: TPayment[];
}): Map<string, ClientPaymentAnomaly> {
  const anomalies = new Map<string, ClientPaymentAnomaly>();
  const ensure = (clientId: string): ClientPaymentAnomaly => {
    if (!anomalies.has(clientId)) {
      anomalies.set(clientId, {
        clientId,
        orphanPaymentsCount: 0,
        orphanPaymentsTotal: 0,
        overpaidDocsCount: 0,
        overpaidTotal: 0,
        details: [],
      });
    }
    return anomalies.get(clientId)!;
  };

  const activePayments = dataset.payments.filter((pm) => !isCancelledStatus(pm.status));
  const matchedActivePaymentIds = new Set<string>();

  // 1. Check direct matches across all non-cancelled docs (including converted orders & facturada remisiones)
  for (const p of dataset.pedidos) {
    if (isCancelledStatus(p.status)) continue;
    const pNum = String(p.orderNumber || p.number || "");
    const cid = String(p.clientId || "");
    const matched = activePayments.filter((pm) =>
      isDocumentPaymentMatch(p.id, pNum, "pedido", pm, cid)
    );
    matched.forEach((pm) => matchedActivePaymentIds.add(pm.id));

    const paid = roundMoney(matched.reduce((s, pm) => s + toNumber(pm.amount, 0), 0));
    const total = toNumber(p.totalAmount, 0);
    if (cid && paid > total + 1.0) {
      const entry = ensure(cid);
      const excess = roundMoney(paid - total);
      entry.overpaidDocsCount++;
      entry.overpaidTotal = roundMoney(entry.overpaidTotal + excess);
      entry.details.push(`Sobrepago en Pedido ${pNum || p.id}: +$${excess.toFixed(2)}`);
    }
  }

  for (const r of dataset.remisiones) {
    if (isCancelledStatus(r.status)) continue;
    const rNum = String(r.remissionNumber || r.number || "");
    const cid = String(r.clientId || "");
    const matched = activePayments.filter((pm) =>
      isDocumentPaymentMatch(r.id, rNum, "remision", pm, cid)
    );
    matched.forEach((pm) => matchedActivePaymentIds.add(pm.id));

    const paid = roundMoney(matched.reduce((s, pm) => s + toNumber(pm.amount, 0), 0));
    const total = toNumber(r.totalAmount, 0);
    if (cid && paid > total + 1.0) {
      const entry = ensure(cid);
      const excess = roundMoney(paid - total);
      entry.overpaidDocsCount++;
      entry.overpaidTotal = roundMoney(entry.overpaidTotal + excess);
      entry.details.push(`Sobrepago en Remisión ${rNum || r.id}: +$${excess.toFixed(2)}`);
    }
  }

  for (const f of dataset.facturas) {
    if (isCancelledStatus(f.status)) continue;
    const fNum = String(f.invoiceNumber || "");
    const cid = String(f.clientId || "");
    const matched = activePayments.filter((pm) =>
      isDocumentPaymentMatch(f.id, fNum, "factura", pm, cid)
    );
    matched.forEach((pm) => matchedActivePaymentIds.add(pm.id));

    const paid = roundMoney(matched.reduce((s, pm) => s + toNumber(pm.amount, 0), 0));
    const total = toNumber(f.totalAmount, 0);
    if (cid && paid > total + 1.0) {
      const entry = ensure(cid);
      const excess = roundMoney(paid - total);
      entry.overpaidDocsCount++;
      entry.overpaidTotal = roundMoney(entry.overpaidTotal + excess);
      entry.details.push(`Sobrepago en Factura ${fNum || f.id}: +$${excess.toFixed(2)}`);
    }
  }

  // 2. Any active payment not matched to a non-cancelled doc is orphan (cancelled or missing doc)
  for (const pm of activePayments) {
    if (matchedActivePaymentIds.has(pm.id)) continue;
    const cid = String(pm.clientId || "");
    const amt = roundMoney(toNumber(pm.amount, 0));
    if (!cid || amt < 1.0) continue;
    const entry = ensure(cid);
    entry.orphanPaymentsCount++;
    entry.orphanPaymentsTotal = roundMoney(entry.orphanPaymentsTotal + amt);
    entry.details.push(
      `Pago huérfano $${amt.toFixed(2)} (${String(pm.documentType || "doc")} ${String(pm.documentNumber || pm.documentId || "")})`
    );
  }

  return anomalies;
}

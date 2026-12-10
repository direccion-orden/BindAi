import type { Firestore } from "firebase-admin/firestore";
import {
  addDaysISO,
  addToAgingBuckets,
  classifyAgingBucket,
  createEmptyAgingBuckets,
  daysBetweenISO,
  getMexicoTodayISO,
  isISODateInRange,
  normalizeDateToMexicoISO,
  resolvePeriodRange,
} from "./dateUtils";
import { type RawRecord, fetchCompanyCollection } from "./firestoreLoader";
import { normalizeText, roundMoney, toNumber } from "./normalize";
import type { AgingBuckets, IntelligenceResult, PeriodFilter } from "./types";

export interface AccountsReceivableInputDataset {
  clients: RawRecord[];
  locations: RawRecord[];
  pedidos: RawRecord[];
  remisiones: RawRecord[];
  facturas: RawRecord[];
  payments: RawRecord[];
  anticipos: RawRecord[];
}

export interface ReceivableDocRow {
  id: string;
  clientId: string;
  type: "pedido" | "remision" | "factura" | "anticipo";
  number: string;
  date: string;
  dueDate: string;
  daysOverdue: number;
  agingBucket: keyof AgingBuckets["counts"] | "anticipo";
  montoOriginal: number;
  pagosAplicados: number;
  saldoPendiente: number;
  status: string;
  locationId: string;
  locationName: string;
}

export interface ClientReceivableGroup {
  clientId: string;
  clientName: string;
  rfc?: string;
  totalMonto: number;
  totalPagos: number;
  totalSaldo: number;
  aging: AgingBuckets;
  documentsCount: number;
  documents: ReceivableDocRow[];
}

export interface AccountsReceivableSummaryData {
  totalNetoPorCobrar: number;
  grossPorCobrar: number;
  facturasPendientes: number;
  remisionesPedidosPendientes: number;
  anticiposAFavor: number;
  clientsCount: number;
  documentsCount: number;
  aging: AgingBuckets;
  byLocation: { locationName: string; saldoNeto: number; documentsCount: number }[];
  clients: {
    clientId: string;
    clientName: string;
    totalMonto: number;
    totalPagos: number;
    totalSaldo: number;
    overdueSaldo: number;
    documentsCount: number;
  }[];
}

export interface ClientReceivableDetailData {
  matchedClients: ClientReceivableGroup[];
  appliedPayments: {
    id: string;
    date: string;
    documentType: string;
    documentNumber: string;
    amount: number;
    method: string;
    reference?: string;
  }[];
}

export interface AccountsReceivableFilterOptions {
  period?: PeriodFilter;
  locationId?: string;
  clientSearch?: string;
  onlyOverdue?: boolean;
  limit?: number;
}

export function isDocumentPaymentMatch(
  docId: string,
  docNumber: string,
  docType: string,
  pm: RawRecord
): boolean {
  if (pm.documentType !== docType) return false;
  if (pm.documentId === docId) return true;

  const cleanDocNum = String(docNumber || "")
    .replace(/^[A-Z]+-/, "")
    .split(" ")[0]
    .trim();

  const cleanPmDocId = String(pm.documentId || "")
    .replace(/^hist-doc-/, "")
    .replace(/^invoice-/, "")
    .replace(/^remission-/, "")
    .replace(/^pedido-/, "")
    .replace(/^order-/, "")
    .replace(/^[A-Z]+-/, "")
    .split(" ")[0]
    .trim();

  const cleanPmDocNum = String(pm.documentNumber || "")
    .replace(/^[A-Z]+-/, "")
    .trim();

  if (cleanDocNum && (cleanDocNum === cleanPmDocId || cleanDocNum === cleanPmDocNum)) {
    return true;
  }
  return false;
}

function buildConsolidatedReceivableDocs(
  dataset: AccountsReceivableInputDataset,
  filters: AccountsReceivableFilterOptions | undefined,
  referenceDate: Date
) {
  const todayISO = getMexicoTodayISO(referenceDate);
  const range = resolvePeriodRange(filters?.period, "all", referenceDate);

  const locationMap = new Map<string, string>();
  for (const loc of dataset.locations) {
    locationMap.set(loc.id, String(loc.name || loc.Name || "Sucursal sin nombre").trim());
  }

  const clientMap = new Map<string, { name: string; rfc?: string }>();
  for (const c of dataset.clients) {
    const name = String(
      c.LegalName || c.CommercialName || c.ClientName || c.legalName || c.name || c.razonSocial || "Cliente sin nombre"
    ).trim();
    const rfc = String(c.rfc || c.RFC || c.taxId || "").trim() || undefined;
    clientMap.set(c.id, { name, rfc });
  }

  const activePayments = dataset.payments.filter(
    (pm) => String(pm.status || "").toLowerCase() !== "cancelado"
  );

  const docs: ReceivableDocRow[] = [];
  let docsMissingDueDate = 0;

  // 1. Pedidos activos
  for (const p of dataset.pedidos) {
    const status = String(p.status || "").trim().toLowerCase();
    if (
      status === "cancelado" ||
      status === "cancelada" ||
      status === "surtido" ||
      status === "remisionado" ||
      status === "facturado" ||
      status === "pre_facturado" ||
      status === "completado"
    ) {
      continue;
    }
    const number = String(p.orderNumber || p.number || `PED-${p.id.slice(0, 6)}`);
    const matchedPayments = activePayments.filter((pm) =>
      isDocumentPaymentMatch(p.id, number, "pedido", pm)
    );
    const paidAmount = matchedPayments.reduce((s, pm) => s + toNumber(pm.amount, 0), 0);
    const total = toNumber(p.totalAmount, 0);
    const saldo = Math.max(0, total - paidAmount);
    if (saldo < 1.0) continue;

    const dateISO = normalizeDateToMexicoISO(p.date || p.createdAt);
    const explicitDue = normalizeDateToMexicoISO(p.dueDate);
    if (!explicitDue && dateISO) docsMissingDueDate++;
    const dueDate = explicitDue || (dateISO ? addDaysISO(dateISO, 30) : "");
    const agingBucket = classifyAgingBucket(dueDate, todayISO);
    const daysOverdue = dueDate ? Math.max(0, daysBetweenISO(dueDate, todayISO)) : 0;

    docs.push({
      id: p.id,
      clientId: String(p.clientId || ""),
      type: "pedido",
      number,
      date: dateISO,
      dueDate,
      daysOverdue,
      agingBucket,
      montoOriginal: roundMoney(total),
      pagosAplicados: roundMoney(paidAmount),
      saldoPendiente: roundMoney(saldo),
      status: String(p.status || "por_surtir"),
      locationId: String(p.locationId || ""),
      locationName: String(p.locationName || locationMap.get(String(p.locationId || "")) || "N/A"),
    });
  }

  // 2. Remisiones activas
  for (const r of dataset.remisiones) {
    const status = String(r.status || "").trim().toLowerCase();
    if (status === "cancelada" || status === "cancelado" || status === "facturada") continue;

    const number = String(r.remissionNumber || r.number || `REM-${r.id.slice(0, 6)}`);
    const matchedPayments = activePayments.filter((pm) =>
      isDocumentPaymentMatch(r.id, number, "remision", pm)
    );
    const paidAmount = matchedPayments.reduce((s, pm) => s + toNumber(pm.amount, 0), 0);
    const total = toNumber(r.totalAmount, 0);
    const saldo = Math.max(0, total - paidAmount);
    if (saldo < 1.0) continue;

    const dateISO = normalizeDateToMexicoISO(r.date || r.createdAt);
    const explicitDue = normalizeDateToMexicoISO(r.dueDate);
    if (!explicitDue && dateISO) docsMissingDueDate++;
    const dueDate = explicitDue || (dateISO ? addDaysISO(dateISO, 30) : "");
    const agingBucket = classifyAgingBucket(dueDate, todayISO);
    const daysOverdue = dueDate ? Math.max(0, daysBetweenISO(dueDate, todayISO)) : 0;

    docs.push({
      id: r.id,
      clientId: String(r.clientId || ""),
      type: "remision",
      number,
      date: dateISO,
      dueDate,
      daysOverdue,
      agingBucket,
      montoOriginal: roundMoney(total),
      pagosAplicados: roundMoney(paidAmount),
      saldoPendiente: roundMoney(saldo),
      status: String(r.status || "activo"),
      locationId: String(r.locationId || ""),
      locationName: String(r.locationName || locationMap.get(String(r.locationId || "")) || "N/A"),
    });
  }

  // 3. Facturas activas
  for (const f of dataset.facturas) {
    const status = String(f.status || "").trim().toLowerCase();
    if (status === "cancelada" || status === "cancelado") continue;

    const number = f.invoiceNumber ? `FAC-${f.invoiceNumber}` : `FAC-${f.id.slice(0, 6)}`;
    const matchedPayments = activePayments.filter((pm) =>
      isDocumentPaymentMatch(f.id, String(f.invoiceNumber || ""), "factura", pm)
    );
    const paidAmount = matchedPayments.reduce((s, pm) => s + toNumber(pm.amount, 0), 0);
    const total = toNumber(f.totalAmount, 0);
    const saldo = Math.max(0, total - paidAmount);
    if (saldo < 1.0) continue;

    const dateISO = normalizeDateToMexicoISO(f.date || f.emissionDate || f.createdAt);
    const explicitDue = normalizeDateToMexicoISO(f.dueDate);
    if (!explicitDue && dateISO) docsMissingDueDate++;
    const dueDate = explicitDue || (dateISO ? addDaysISO(dateISO, 30) : "");
    const agingBucket = classifyAgingBucket(dueDate, todayISO);
    const daysOverdue = dueDate ? Math.max(0, daysBetweenISO(dueDate, todayISO)) : 0;

    docs.push({
      id: f.id,
      clientId: String(f.clientId || ""),
      type: "factura",
      number,
      date: dateISO,
      dueDate,
      daysOverdue,
      agingBucket,
      montoOriginal: roundMoney(total),
      pagosAplicados: roundMoney(paidAmount),
      saldoPendiente: roundMoney(saldo),
      status: String(f.status || "timbrada"),
      locationId: String(f.locationId || ""),
      locationName: String(f.locationName || locationMap.get(String(f.locationId || "")) || "N/A"),
    });
  }

  // 4. Anticipos activos (saldo a favor negativo)
  for (const a of dataset.anticipos) {
    const status = String(a.status || "").trim().toLowerCase();
    if (status === "cancelado" || status === "cancelada") continue;

    const apps = Array.isArray(a.applications) ? (a.applications as Record<string, unknown>[]) : [];
    const totalApplied = apps.reduce((s, app) => s + toNumber(app.amount, 0), 0);
    const totalAmount = toNumber(a.amount, 0);
    const remaining = Math.max(0, totalAmount - totalApplied);
    if (remaining < 1.0) continue;

    const dateISO = normalizeDateToMexicoISO(a.receivedAt || a.createdAt);
    const numberStr = a.folio
      ? `ANT-${String(a.folio).padStart(4, "0")}`
      : `ANT-${a.id.slice(0, 5).toUpperCase()}`;

    docs.push({
      id: a.id,
      clientId: String(a.clientId || ""),
      type: "anticipo",
      number: numberStr,
      date: dateISO,
      dueDate: dateISO,
      daysOverdue: 0,
      agingBucket: "anticipo",
      montoOriginal: 0,
      pagosAplicados: roundMoney(remaining),
      saldoPendiente: roundMoney(-remaining),
      status: String(a.status || "recibido"),
      locationId: String(a.locationId || ""),
      locationName: String(a.locationName || locationMap.get(String(a.locationId || "")) || "N/A"),
    });
  }

  const filteredDocs = docs.filter((doc) => {
    if (filters?.locationId && filters.locationId !== "all" && doc.locationId !== filters.locationId) {
      return false;
    }
    if (!isISODateInRange(doc.date, range)) return false;
    if (filters?.onlyOverdue && (doc.type === "anticipo" || doc.daysOverdue <= 0)) return false;
    return true;
  });

  // Group by clientId
  const byClient = new Map<string, ReceivableDocRow[]>();
  for (const doc of filteredDocs) {
    if (!doc.clientId) continue;
    const arr = byClient.get(doc.clientId) || [];
    arr.push(doc);
    byClient.set(doc.clientId, arr);
  }

  const searchNorm = filters?.clientSearch ? normalizeText(filters.clientSearch) : "";
  const clientGroups: ClientReceivableGroup[] = [];

  for (const [clientId, cDocs] of byClient.entries()) {
    const cInfo = clientMap.get(clientId);
    const clientName = cInfo?.name || "Cliente sin nombre registrado";
    if (searchNorm) {
      const nameMatch = normalizeText(clientName).includes(searchNorm);
      const rfcMatch = cInfo?.rfc ? normalizeText(cInfo.rfc).includes(searchNorm) : false;
      if (!nameMatch && !rfcMatch) continue;
    }

    const totalMonto = cDocs.reduce((s, d) => s + (d.type === "anticipo" ? 0 : d.montoOriginal), 0);
    const totalPagos = cDocs.reduce((s, d) => s + d.pagosAplicados, 0);
    const totalSaldo = cDocs.reduce((s, d) => s + d.saldoPendiente, 0);
    if (Math.abs(totalSaldo) < 1.0) continue;

    const aging = createEmptyAgingBuckets();
    for (const d of cDocs) {
      if (d.agingBucket !== "anticipo") {
        addToAgingBuckets(aging, d.agingBucket, d.saldoPendiente);
      }
    }

    clientGroups.push({
      clientId,
      clientName,
      rfc: cInfo?.rfc,
      totalMonto: roundMoney(totalMonto),
      totalPagos: roundMoney(totalPagos),
      totalSaldo: roundMoney(totalSaldo),
      aging,
      documentsCount: cDocs.length,
      documents: [...cDocs].sort((a, b) => b.date.localeCompare(a.date)),
    });
  }

  clientGroups.sort((a, b) => b.totalSaldo - a.totalSaldo);

  return {
    filteredDocs,
    clientGroups,
    range,
    docsMissingDueDate,
    activePayments,
  };
}

export function computeAccountsReceivableSummary(
  companyId: string,
  dataset: AccountsReceivableInputDataset,
  filters?: AccountsReceivableFilterOptions,
  referenceDate: Date = new Date()
): IntelligenceResult<AccountsReceivableSummaryData> {
  const { clientGroups, range, docsMissingDueDate } = buildConsolidatedReceivableDocs(
    dataset,
    filters,
    referenceDate
  );

  let totalNetoPorCobrar = 0;
  let grossPorCobrar = 0;
  let facturasPendientes = 0;
  let remisionesPedidosPendientes = 0;
  let anticiposAFavor = 0;
  let documentsCount = 0;

  const totalAging = createEmptyAgingBuckets();
  const byLocationMap = new Map<string, { saldoNeto: number; documentsCount: number }>();

  for (const cg of clientGroups) {
    totalNetoPorCobrar += cg.totalSaldo;
    documentsCount += cg.documentsCount;

    for (const d of cg.documents) {
      if (d.type === "factura") {
        facturasPendientes += d.saldoPendiente;
        grossPorCobrar += d.saldoPendiente;
      } else if (d.type === "remision" || d.type === "pedido") {
        remisionesPedidosPendientes += d.saldoPendiente;
        grossPorCobrar += d.saldoPendiente;
      } else if (d.type === "anticipo") {
        anticiposAFavor += d.pagosAplicados;
      }

      if (d.agingBucket !== "anticipo") {
        addToAgingBuckets(totalAging, d.agingBucket, d.saldoPendiente);
      }

      const locEntry = byLocationMap.get(d.locationName) || { saldoNeto: 0, documentsCount: 0 };
      locEntry.saldoNeto += d.saldoPendiente;
      locEntry.documentsCount++;
      byLocationMap.set(d.locationName, locEntry);
    }
  }

  const limit = Math.min(Math.max(filters?.limit ?? 30, 1), 200);
  const warnings: string[] = [];
  if (docsMissingDueDate > 0) {
    warnings.push(
      `${docsMissingDueDate} documentos sin campo dueDate explícito calcularon su antigüedad usando un plazo estándar de 30 días desde la fecha de emisión.`
    );
  }

  return {
    data: {
      totalNetoPorCobrar: roundMoney(totalNetoPorCobrar),
      grossPorCobrar: roundMoney(grossPorCobrar),
      facturasPendientes: roundMoney(facturasPendientes),
      remisionesPedidosPendientes: roundMoney(remisionesPedidosPendientes),
      anticiposAFavor: roundMoney(anticiposAFavor),
      clientsCount: clientGroups.length,
      documentsCount,
      aging: totalAging,
      byLocation: Array.from(byLocationMap.entries())
        .map(([locationName, v]) => ({
          locationName,
          saldoNeto: roundMoney(v.saldoNeto),
          documentsCount: v.documentsCount,
        }))
        .sort((a, b) => b.saldoNeto - a.saldoNeto),
      clients: clientGroups.slice(0, limit).map((cg) => ({
        clientId: cg.clientId,
        clientName: cg.clientName,
        totalMonto: cg.totalMonto,
        totalPagos: cg.totalPagos,
        totalSaldo: cg.totalSaldo,
        overdueSaldo: roundMoney(
          cg.aging.days_1_30 + cg.aging.days_31_60 + cg.aging.days_61_90 + cg.aging.over_90
        ),
        documentsCount: cg.documentsCount,
      })),
    },
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Cuentas por Cobrar con IVA (totalAmount - payments aplicados, menos anticipos activos con remanente >= $1.00). Clientes con |saldo neto| >= $1.00.",
      warnings,
      scannedDocsCount:
        dataset.clients.length +
        dataset.pedidos.length +
        dataset.remisiones.length +
        dataset.facturas.length +
        dataset.payments.length +
        dataset.anticipos.length,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export function computeClientReceivableDetail(
  companyId: string,
  dataset: AccountsReceivableInputDataset,
  query: { clientId?: string; clientSearch?: string; onlyOverdue?: boolean },
  referenceDate: Date = new Date()
): IntelligenceResult<ClientReceivableDetailData> {
  const { clientGroups, range, docsMissingDueDate, activePayments } =
    buildConsolidatedReceivableDocs(
      dataset,
      { clientSearch: query.clientSearch, onlyOverdue: query.onlyOverdue },
      referenceDate
    );

  const matchedClients = query.clientId
    ? clientGroups.filter((c) => c.clientId === query.clientId)
    : clientGroups;

  const matchedDocs = matchedClients.flatMap((c) =>
    c.documents.filter((d) => d.type !== "anticipo")
  );

  const appliedPayments = activePayments
    .filter((pm) =>
      matchedDocs.some((d) => isDocumentPaymentMatch(d.id, d.number, d.type, pm))
    )
    .map((pm) => ({
      id: pm.id,
      date: normalizeDateToMexicoISO(pm.date || pm.createdAt),
      documentType: String(pm.documentType || ""),
      documentNumber: String(pm.documentNumber || pm.documentId || ""),
      amount: roundMoney(toNumber(pm.amount, 0)),
      method: String(pm.method || ""),
      reference: pm.reference ? String(pm.reference) : undefined,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));

  const warnings: string[] = [];
  if (docsMissingDueDate > 0) {
    warnings.push(
      `${docsMissingDueDate} documentos sin dueDate usaron plazo estándar de 30 días para antigüedad.`
    );
  }

  return {
    data: {
      matchedClients: matchedClients.slice(0, 10),
      appliedPayments,
    },
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: range,
      taxCriteria:
        "Estado de cuenta de CxC en MXN con IVA, neteado contra payments aplicados y anticipos vigentes.",
      warnings,
      scannedDocsCount:
        dataset.clients.length +
        dataset.pedidos.length +
        dataset.remisiones.length +
        dataset.facturas.length +
        dataset.payments.length +
        dataset.anticipos.length,
      generatedAt: referenceDate.toISOString(),
    },
  };
}

export async function loadAccountsReceivableDataset(
  db: Firestore,
  companyId: string
): Promise<AccountsReceivableInputDataset> {
  const [clients, locations, pedidos, remisiones, facturas, payments, anticipos] =
    await Promise.all([
      fetchCompanyCollection(db, companyId, "clients"),
      fetchCompanyCollection(db, companyId, "locations"),
      fetchCompanyCollection(db, companyId, "pedidos"),
      fetchCompanyCollection(db, companyId, "remisiones"),
      fetchCompanyCollection(db, companyId, "facturas"),
      fetchCompanyCollection(db, companyId, "payments"),
      fetchCompanyCollection(db, companyId, "anticipos"),
    ]);

  return { clients, locations, pedidos, remisiones, facturas, payments, anticipos };
}

export interface AccountsReceivableReportOptions extends AccountsReceivableFilterOptions {
  locationName?: string;
  clientId?: string;
}

export interface AccountsReceivableReportData {
  kpis: {
    totalCuentasCobrar: number;
    facturasPendientes: number;
    remisionesPedidos: number;
    anticiposCreditos: number;
  };
  clientGroups: ClientReceivableGroup[];
  filterSummary: string;
  appliedRange: IntelligenceResult<AccountsReceivableSummaryData>["metadata"]["appliedRange"];
  warnings: string[];
  scannedDocsCount: number;
}

export async function getAccountsReceivableReportData(
  db: Firestore,
  companyId: string,
  options: AccountsReceivableReportOptions = {}
): Promise<AccountsReceivableReportData> {
  const dataset = await loadAccountsReceivableDataset(db, companyId);

  let resolvedLocationId = options.locationId;
  let resolvedLocationLabel: string | undefined;
  if (resolvedLocationId && resolvedLocationId !== "all") {
    const loc = dataset.locations.find((l) => l.id === resolvedLocationId);
    resolvedLocationLabel = loc
      ? String(loc.name || loc.Name || resolvedLocationId)
      : resolvedLocationId;
  } else if (options.locationName?.trim()) {
    const target = normalizeText(options.locationName);
    const loc = dataset.locations.find((l) =>
      normalizeText(String(l.name || l.Name || "")).includes(target)
    );
    if (!loc) {
      throw new Error(`No se encontró ninguna sucursal coincidente con '${options.locationName}'.`);
    }
    resolvedLocationId = loc.id;
    resolvedLocationLabel = String(loc.name || loc.Name || loc.id);
  }

  const referenceDate = new Date();
  const { clientGroups: rawGroups, range, docsMissingDueDate } = buildConsolidatedReceivableDocs(
    dataset,
    {
      period: options.period,
      locationId: resolvedLocationId,
      clientSearch: options.clientSearch,
      onlyOverdue: options.onlyOverdue,
    },
    referenceDate
  );

  const clientGroups = options.clientId
    ? rawGroups.filter((c) => c.clientId === options.clientId)
    : rawGroups;

  let totalCuentasCobrar = 0;
  let facturasPendientes = 0;
  let remisionesPedidos = 0;
  let anticiposCreditos = 0;

  for (const cg of clientGroups) {
    totalCuentasCobrar += cg.totalSaldo;
    for (const d of cg.documents) {
      if (d.type === "factura") facturasPendientes += d.saldoPendiente;
      else if (d.type === "remision" || d.type === "pedido") remisionesPedidos += d.saldoPendiente;
      else if (d.type === "anticipo") anticiposCreditos += d.pagosAplicados;
    }
  }

  const activeFilters: string[] = [];
  if (options.clientSearch?.trim()) activeFilters.push(`Cliente: "${options.clientSearch.trim()}"`);
  if (options.clientId?.trim()) activeFilters.push(`Cliente ID: ${options.clientId.trim()}`);
  if (resolvedLocationLabel) activeFilters.push(`Sucursal: ${resolvedLocationLabel}`);
  if (range.startDate || range.endDate) {
    activeFilters.push(`Periodo: ${range.label}`);
  }
  if (options.onlyOverdue) activeFilters.push("Solo vencidos");

  const warnings: string[] = [];
  if (docsMissingDueDate > 0) {
    warnings.push(
      `${docsMissingDueDate} documentos sin campo dueDate explícito calcularon su antigüedad usando un plazo estándar de 30 días desde la fecha de emisión.`
    );
  }

  return {
    kpis: {
      totalCuentasCobrar: roundMoney(totalCuentasCobrar),
      facturasPendientes: roundMoney(facturasPendientes),
      remisionesPedidos: roundMoney(remisionesPedidos),
      anticiposCreditos: roundMoney(anticiposCreditos),
    },
    clientGroups,
    filterSummary: activeFilters.length > 0 ? activeFilters.join(" | ") : "Ninguno",
    appliedRange: range,
    warnings,
    scannedDocsCount:
      dataset.clients.length +
      dataset.pedidos.length +
      dataset.remisiones.length +
      dataset.facturas.length +
      dataset.payments.length +
      dataset.anticipos.length,
  };
}

export async function getAccountsReceivableSummary(
  db: Firestore,
  companyId: string,
  filters?: AccountsReceivableFilterOptions
): Promise<IntelligenceResult<AccountsReceivableSummaryData>> {
  const dataset = await loadAccountsReceivableDataset(db, companyId);
  return computeAccountsReceivableSummary(companyId, dataset, filters);
}

export async function getClientReceivableDetail(
  db: Firestore,
  companyId: string,
  query: { clientId?: string; clientSearch?: string; onlyOverdue?: boolean }
): Promise<IntelligenceResult<ClientReceivableDetailData>> {
  const dataset = await loadAccountsReceivableDataset(db, companyId);
  return computeClientReceivableDetail(companyId, dataset, query);
}

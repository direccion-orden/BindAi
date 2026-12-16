import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyAgingBucket,
  computeAccountsPayableSummary,
  computeAccountsReceivableSummary,
  computeClientReceivableDetail,
  computeExpensesAndCostsList,
  computePnlStatement,
  computeProviderPayableDetail,
  computeRealCashFlow,
  computeSalesBreakdown,
  computeSalesDocumentsList,
  computeSalesSummary,
  normalizeDateToMexicoISO,
  resolvePeriodRange,
} from "../index";
import {
  computeSalesDocumentDisplayTotals,
  getSafeItemDiscountPercentage,
  getSafeItemLineTotal,
} from "../../utils/discountEngine";
import { isAnticipoApplicationPayment } from "../../utils/paymentFilters";
import { detectClientPaymentAnomalies } from "../receivableMatching";

const REF_DATE = new Date("2026-06-15T18:00:00Z"); // 2026-06-15 12:00 America/Mexico_City
const COMPANY_ID = "0cb93750-138e-4b7d-832e-3a37b95c5093";

describe("dateUtils", () => {
  it("normalizes UTC timestamps into America/Mexico_City local dates", () => {
    // 2026-06-16T03:00:00Z is 2026-06-15 21:00 in America/Mexico_City (UTC-6)
    assert.equal(normalizeDateToMexicoISO("2026-06-16T03:00:00Z"), "2026-06-15");
    // Calendar date-only strings must never shift
    assert.equal(normalizeDateToMexicoISO("2026-06-01"), "2026-06-01");
    // Firestore Timestamp-like object
    assert.equal(
      normalizeDateToMexicoISO({ seconds: Math.floor(new Date("2026-06-16T03:00:00Z").getTime() / 1000) }),
      "2026-06-15"
    );
  });

  it("resolves period presets and aging buckets accurately", () => {
    const range = resolvePeriodRange({ preset: "last_month" }, "this_month", REF_DATE);
    assert.equal(range.startDate, "2026-05-01");
    assert.equal(range.endDate, "2026-05-31");

    assert.equal(classifyAgingBucket("2026-06-20", "2026-06-15"), "vigente");
    assert.equal(classifyAgingBucket("2026-06-10", "2026-06-15"), "days_1_30");
    assert.equal(classifyAgingBucket("2026-05-01", "2026-06-15"), "days_31_60");
    assert.equal(classifyAgingBucket("2026-04-01", "2026-06-15"), "days_61_90");
    assert.equal(classifyAgingBucket("2026-01-01", "2026-06-15"), "over_90");
  });
});

describe("Sales Intelligence (Módulo A)", () => {
  const dataset = {
    locations: [
      { id: "loc-mty", name: "Proyectos Monterrey", channelType: "traditional", businessLineId: "bl-proj" },
      { id: "loc-ecom", name: "Shopify Ecommerce", channelType: "digital", businessLineId: "bl-ret" },
    ],
    businessLines: [
      { id: "bl-proj", name: "Proyectos" },
      { id: "bl-ret", name: "Retail" },
    ],
    categories: [
      { id: "cat-1", name: "Organizadores" },
      { id: "cat-2", name: "Servicios" },
    ],
    products: [
      { id: "prod-1", name: "Caja Modular", sku: "SKU-1", Category1ID: "cat-1" },
    ],
    remisiones: [
      {
        id: "rem-1",
        remissionNumber: "REM-101",
        date: "2026-06-05",
        locationId: "loc-mty",
        clientId: "cli-1",
        clientName: "Cliente Alfa",
        status: "activo",
        totalAmount: 11600,
        subtotal: 10000,
        paidAmount: 5000,
        items: [{ productId: "prod-1", quantity: 10, unitPrice: 1000 }],
      },
      {
        id: "rem-cancel",
        remissionNumber: "REM-999",
        date: "2026-06-06",
        locationId: "loc-mty",
        status: "cancelada",
        totalAmount: 99999,
      },
    ],
    facturas: [
      {
        id: "fac-1",
        invoiceNumber: "F-201",
        emissionDate: "2026-06-10",
        locationId: "loc-ecom",
        clientId: "cli-2",
        clientName: "Cliente Beta",
        status: "timbrada",
        totalAmount: 5800, // sin subtotal -> estimará 5000
        items: [{ productId: "SER-ENVIO", productName: "Envío", quantity: 1, unitPrice: 5000 }],
      },
      {
        id: "fac-linked",
        invoiceNumber: "F-202",
        date: "2026-06-10",
        locationId: "loc-mty",
        remisionId: "rem-1",
        status: "timbrada",
        totalAmount: 11600,
        subtotal: 10000,
      },
    ],
    pedidos: [
      {
        id: "ped-1",
        orderNumber: "PED-50",
        createdAt: "2026-06-12",
        locationId: "loc-mty",
        clientId: "cli-1",
        clientName: "Cliente Alfa",
        status: "por_surtir",
        totalAmount: 4640,
        paidAmount: 1000,
      },
    ],
    goals: [
      { id: "g-1", locationId: "loc-mty", year: 2026, month: 6, amount: 30000 }, // 15/30 days = 15,000
    ],
  };

  it("computes sales summary with IVA primary, subtotalSinIva, prorated goal and backlog", () => {
    const res = computeSalesSummary(COMPANY_ID, dataset, { period: { preset: "this_month" } }, REF_DATE);
    assert.equal(res.data.totalConIva, 17400);
    assert.equal(res.data.subtotalSinIva, 15000);
    assert.equal(res.data.documentCount, 2);
    assert.equal(res.data.totalUnits, 11);
    assert.equal(res.data.goals.fullPeriodGoalAmount, 30000);
    assert.equal(res.data.goals.targetAmount, 15000);
    assert.equal(res.data.goals.attainmentPct, 116);
    assert.equal(res.data.backlog.pendingOrdersCount, 1);
    assert.equal(res.data.backlog.backlogAmountConIva, 4640);
    assert.equal(res.data.backlog.backlogBalanceConIva, 3640);
  });

  it("computes breakdowns for channel and proyectos_vs_independiente", () => {
    const ch = computeSalesBreakdown(
      COMPANY_ID,
      dataset,
      "canal",
      { period: { preset: "this_month" } },
      10,
      REF_DATE
    );
    assert.equal(ch.data.rows.length, 2);
    assert.equal(ch.data.rows[0].key, "traditional");
    assert.equal(ch.data.rows[0].totalConIva, 11600);
    assert.equal(ch.data.rows[1].key, "digital");
    assert.equal(ch.data.rows[1].totalConIva, 5800);

    const seg = computeSalesBreakdown(
      COMPANY_ID,
      dataset,
      "proyectos_vs_independiente",
      { period: { preset: "this_month" } },
      10,
      REF_DATE
    );
    assert.equal(seg.data.rows.find((r) => r.key === "proyectos")?.totalConIva, 11600);
    assert.equal(seg.data.rows.find((r) => r.key === "independiente")?.totalConIva, 5800);
  });

  it("lists sales documents excluding linked facturas when docType=all", () => {
    const list = computeSalesDocumentsList(
      COMPANY_ID,
      dataset,
      { period: { preset: "this_month" }, includeItems: true },
      REF_DATE
    );
    assert.equal(list.data.totalMatched, 2);
    assert.equal(list.data.documents[0].number, "FAC-F-201");
    assert.equal(list.data.documents[1].items?.[0].category, "Organizadores");
  });
});

describe("P&L and Expenses Intelligence (Módulo B)", () => {
  const dataset = {
    locations: [{ id: "loc-1", name: "Tienda Centro" }],
    costCenters: [
      { id: "cc-mat", name: "Materia Prima", classification: "costo" },
      { id: "cc-nom", name: "Nómina", classification: "gasto" },
      { id: "cc-fin", name: "Intereses Bancarios", classification: "financiero" },
      { id: "cc-bal", name: "Pago Tarjeta de Crédito", classification: "balance" },
    ],
    remisiones: [
      { id: "r1", date: "2026-06-03", locationId: "loc-1", status: "activo", subtotal: 20000, totalAmount: 23200 },
      { id: "r-prev", date: "2026-05-10", locationId: "loc-1", status: "activo", subtotal: 10000, totalAmount: 11600 },
    ],
    facturas: [],
    expenses: [
      {
        id: "exp-split",
        date: "2026-06-04",
        locationId: "loc-1",
        vendorName: "Proveedor Mixto",
        satInvoiceId: "uuid-1",
        subtotal: 8000,
        amount: 9280,
        paidAmount: 9280,
        status: "paid",
        items: [
          { costCenterId: "cc-mat", subtotal: 5000 },
          { costCenterId: "cc-nom", subtotal: 3000 },
        ],
      },
      {
        id: "exp-prov-1",
        date: "2026-06-05",
        locationId: "loc-1",
        vendorName: "Banco",
        concept: "Comisión",
        costCenterId: "cc-fin",
        subtotal: 500,
        amount: 580,
        createdBy: "Agente IA (Provisional)",
      },
      {
        id: "exp-prov-dup",
        date: "2026-06-05",
        locationId: "loc-1",
        vendorName: "Banco",
        concept: "Comisión",
        costCenterId: "cc-fin",
        subtotal: 500,
        amount: 580,
        createdBy: "Agente IA (Provisional)",
      },
      {
        id: "exp-bal",
        date: "2026-06-06",
        locationId: "loc-1",
        costCenterId: "cc-bal",
        subtotal: 4000,
        amount: 4000,
      },
    ],
    expensesInbox: [
      {
        id: "uuid-1",
        uuid: "UUID-1",
        date: "2026-06-04",
        emisorName: "Proveedor Mixto",
        costCenterId: "cc-mat",
        subtotal: 8000,
        total: 9280,
        status: "pending",
      },
      {
        id: "inbox-2",
        uuid: "UUID-2",
        date: "2026-06-07",
        emisorName: "Inmobiliaria",
        concept: "Renta oficina",
        subtotal: 2000,
        total: 2320,
        paidAmount: 0,
        status: "pending",
      },
    ],
  };

  it("computes P&L without IVA, handles split items, deduplicates inbox/provisional, and excludes balance pass-throughs", () => {
    const res = computePnlStatement(
      COMPANY_ID,
      dataset,
      { mode: "mom", period: { year: 2026, month: 6 } },
      REF_DATE
    );
    assert.equal(res.data.summary.revenue, 20000);
    assert.equal(res.data.summary.costOfSales, 5000);
    assert.equal(res.data.summary.grossProfit, 15000);
    assert.equal(res.data.summary.grossMarginPct, 75);
    assert.equal(res.data.summary.opex, 5000); // 3000 nomina + 2000 renta
    assert.equal(res.data.summary.opexBuckets.nomina, 3000);
    assert.equal(res.data.summary.opexBuckets.renta, 2000);
    assert.equal(res.data.summary.ebitda, 10000);
    assert.equal(res.data.summary.gastosFinancieros, 500);
    assert.equal(res.data.summary.netProfit, 9500);
    assert.equal(res.data.comparison?.revenueDelta, 10000);
    assert.equal(res.data.comparison?.revenueDeltaPct, 100);
  });

  it("lists deduplicated expenses with fiscal and payment filters", () => {
    const list = computeExpensesAndCostsList(
      COMPANY_ID,
      dataset,
      { period: { preset: "this_month" }, paymentStatus: "pending" },
      REF_DATE
    );
    // exp-prov-1 (pending, 580), exp-bal (pending, 4000), inbox-2 (pending, 2320) -> 3 pending unique items
    assert.equal(list.data.totalMatched, 3);
    assert.equal(list.data.summary.totalPending, 6900);
  });
});

describe("Real Cash Flow (Módulo B - outflows)", () => {
  it("calculates inflows from payments, outflows from outflows, and bank balances with credit card separation", () => {
    const res = computeRealCashFlow(
      COMPANY_ID,
      {
        locations: [{ id: "loc-1", name: "Tienda" }],
        payments: [
          { id: "p1", date: "2026-06-02", amount: 15000, method: "Transferencia", documentType: "factura", locationId: "loc-1", status: "activo" },
          { id: "p2", date: "2026-06-03", amount: 9999, method: "Efectivo", documentType: "remision", status: "cancelado" },
        ],
        outflows: [
          { id: "o1", date: "2026-06-04", amount: 4500, documentType: "orden_compra", providerName: "Aceros MX", bankAccountId: "b1" },
          { id: "o2", date: "2026-06-05", amount: 1200, documentType: "gasto", providerName: "CFE", bankAccountId: "b1", status: "cancelado" },
        ],
        bankAccounts: [
          {
            account: { id: "b1", name: "BBVA MXN", type: "bank", currency: "MXN", initialBalance: 10000 },
            transactions: [
              { id: "t1", amount: 5000 },
              { id: "t2", amount: -2000 },
            ],
          },
          {
            account: { id: "b2", name: "TC Amex", type: "credit", currency: "MXN", initialBalance: 0, isCredit: true },
            transactions: [{ id: "t3", amount: -3500 }],
          },
        ],
      },
      { period: { preset: "this_month" } },
      REF_DATE
    );

    assert.equal(res.data.totalInflows, 15000);
    assert.equal(res.data.totalOutflows, 4500);
    assert.equal(res.data.netCashFlow, 10500);
    assert.equal(res.data.bankBalances?.liquidCashBalance, 13000);
    assert.equal(res.data.bankBalances?.creditAccountsBalance, -3500);
    assert.equal(res.data.bankBalances?.netConsolidatedBalance, 9500);
  });
});

describe("Accounts Receivable (Módulo C)", () => {
  const dataset = {
    clients: [{ id: "c1", legalName: "Comercializadora Norte", rfc: "CNO010101AAA" }],
    locations: [{ id: "l1", name: "CDMX" }],
    pedidos: [
      { id: "p1", orderNumber: "PED-10", clientId: "c1", locationId: "l1", status: "por_surtir", totalAmount: 2000, createdAt: "2026-06-01" },
      { id: "p2", orderNumber: "PED-11", clientId: "c1", locationId: "l1", status: "remisionado", totalAmount: 5000, createdAt: "2026-06-01" },
    ],
    remisiones: [
      { id: "r1", remissionNumber: "REM-20", clientId: "c1", locationId: "l1", status: "activo", totalAmount: 5000, createdAt: "2026-05-01" },
      { id: "r2", remissionNumber: "REM-21", clientId: "c1", locationId: "l1", status: "facturada", totalAmount: 3000, createdAt: "2026-05-01" },
    ],
    facturas: [
      { id: "f1", invoiceNumber: "100", clientId: "c1", locationId: "l1", status: "timbrada", totalAmount: 3000, createdAt: "2026-04-01" },
    ],
    payments: [
      { id: "pm1", documentType: "remision", documentId: "hist-doc-20", amount: 1000, date: "2026-05-10", method: "Transferencia" },
    ],
    anticipos: [
      { id: "a1", folio: 7, clientId: "c1", locationId: "l1", status: "recibido", amount: 1500, applications: [{ amount: 500 }], receivedAt: "2026-06-02" },
    ],
  };

  it("matches payments by prefix normalization, subtracts anticipos, and computes aging", () => {
    const summary = computeAccountsReceivableSummary(COMPANY_ID, dataset, {}, REF_DATE);
    // Pedidos: 2000 (due 2026-07-01 -> vigente)
    // Remisiones: 5000 - 1000 = 4000 (due 2026-05-31 -> 15 days -> 1_30)
    // Facturas: 3000 (due 2026-05-01 -> 45 days -> 31_60)
    // Anticipos: -1000
    assert.equal(summary.data.grossPorCobrar, 9000);
    assert.equal(summary.data.anticiposAFavor, 1000);
    assert.equal(summary.data.totalNetoPorCobrar, 8000);
    assert.equal(summary.data.aging.vigente, 2000);
    assert.equal(summary.data.aging.days_1_30, 4000);
    assert.equal(summary.data.aging.days_31_60, 3000);

    const detail = computeClientReceivableDetail(COMPANY_ID, dataset, { clientSearch: "Norte" }, REF_DATE);
    assert.equal(detail.data.matchedClients.length, 1);
    assert.equal(detail.data.matchedClients[0].documentsCount, 4);
    assert.equal(detail.data.appliedPayments.length, 1);
  });

  it("prevents cross-client folio collisions, resolves F-series invoices, and inherits orderId / facturada remision payments safely", () => {
    const edgeDataset = {
      clients: [
        { id: "cA", legalName: "Cliente Alfa" },
        { id: "cB", legalName: "Cliente Beta" },
      ],
      locations: [{ id: "l1", name: "Sucursal" }],
      pedidos: [
        { id: "ord-1", orderNumber: "2777", clientId: "cA", locationId: "l1", status: "remisionado", totalAmount: 790, createdAt: "2026-06-01" },
      ],
      remisiones: [
        // Child remision whose order already holds the payment
        { id: "rem-A1", remissionNumber: "REM-35959", orderId: "ord-1", clientId: "cA", locationId: "l1", status: "activa", totalAmount: 790, createdAt: "2026-06-02" },
        // Same numeric folio 35959 on another client must NOT collide with cB
        { id: "rem-A2", remissionNumber: "REM-35923", clientId: "cA", locationId: "l1", status: "activa", totalAmount: 2768.92, createdAt: "2026-06-03" },
        { id: "rem-B2", remissionNumber: "35923", clientId: "cB", locationId: "l1", status: "pagada", totalAmount: 2480, createdAt: "2026-06-03" },
        // Facturada POS remision carrying payment for fac-A1
        { id: "rem-A-fac", remissionNumber: "REM-36528", posSaleId: "pos-1", invoiceId: "fac-A1", clientId: "cA", locationId: "l1", status: "facturada", totalAmount: 7779, createdAt: "2026-06-04" },
      ],
      facturas: [
        { id: "fac-A1", invoiceNumber: "30184", posSaleId: "pos-1", clientId: "cA", locationId: "l1", status: "timbrada", totalAmount: 7779, createdAt: "2026-06-05" },
        { id: "fac-B1", invoiceNumber: "F1276", clientId: "cB", locationId: "l1", status: "timbrada", totalAmount: 4176, createdAt: "2026-06-06" },
      ],
      payments: [
        { id: "pm-ord", clientId: "cA", documentType: "pedido", documentId: "ord-1", documentNumber: "2777", amount: 790, date: "2026-06-01" },
        { id: "pm-b2", clientId: "cB", documentType: "remision", documentId: "rem-B2", documentNumber: "35923", amount: 2480, date: "2026-06-03" },
        { id: "pm-rem-fac", clientId: "cA", documentType: "remision", documentId: "rem-A-fac", documentNumber: "REM-36528", amount: 7779, date: "2026-06-04" },
        { id: "pm-fac-b1", clientId: "cB", documentType: "factura", documentId: "hist-doc-1276", documentNumber: "1276", amount: 4176, date: "2026-06-06" },
      ],
      anticipos: [],
    };

    const summary = computeAccountsReceivableSummary(COMPANY_ID, edgeDataset, {}, REF_DATE);
    // Only rem-A2 (2768.92) should remain unpaid! rem-A1 covered by ord-1, fac-A1 covered by rem-A-fac, fac-B1 covered by hist-doc-1276, rem-B2 covered by pm-b2 without paying rem-A2.
    assert.equal(summary.data.clients.length, 1);
    assert.equal(summary.data.clients[0].clientId, "cA");
    assert.equal(summary.data.clients[0].totalSaldo, 2768.92);
  });
});

describe("Accounts Payable (Módulo D)", () => {
  const dataset = {
    vendors: [{ id: "v1", name: "Aceros del Norte", rfc: "ADN900101XXX" }],
    purchaseOrders: [
      { id: "po-1", orderNumber: "OC-01", vendorId: "v1", vendorName: "Aceros del Norte", status: "SENT", totalAmount: 5000, paidAmount: 1000, createdAt: "2026-06-01" },
      { id: "po-rec", orderNumber: "OC-02", vendorId: "v1", vendorName: "Aceros del Norte", status: "PARTIAL", totalAmount: 8000, createdAt: "2026-06-01" },
      { id: "po-canc", orderNumber: "OC-03", vendorId: "v1", status: "CANCELLED", totalAmount: 9000, createdAt: "2026-06-01" },
    ],
    purchases: [
      { id: "pur-1", purchaseOrderId: "po-rec", invoiceNumber: "REC-80", vendorId: "v1", vendorName: "Aceros del Norte", status: "COMPLETED", totalCost: 8000, paidAmount: 2000, createdAt: "2026-06-05" },
    ],
    expensesInbox: [
      { id: "inb-1", uuid: "ABC-123", emisorName: "Aceros del Norte", emisorRfc: "ADN900101XXX", total: 2320, paidAmount: 0, date: "2026-04-01", status: "pending" },
      { id: "inb-dup", uuid: "abc-123", emisorName: "Aceros del Norte", emisorRfc: "ADN900101XXX", total: 2320, paidAmount: 0, date: "2026-04-01", status: "pending" },
    ],
    expenses: [
      { id: "exp-linked", satInvoiceId: "ABC-123", vendorName: "Aceros del Norte", amount: 2320, date: "2026-04-01", status: "pending" },
      { id: "exp-man", vendorName: "Aceros del Norte", vendorRfc: "ADN900101XXX", amount: 1000, paidAmount: 200, date: "2026-06-10", status: "pending" },
    ],
  };

  it("consolidates POs, receptions, expenses_inbox, and expenses without double counting", () => {
    const summary = computeAccountsPayableSummary(COMPANY_ID, dataset, {}, REF_DATE);
    // po-1: 4000 (po-rec excluded because pur-1 references it!)
    // pur-1: 6000
    // inb-1: 2320 (inb-dup and exp-linked excluded!)
    // exp-man: 800
    assert.equal(summary.data.byDocType.purchase_order, 4000);
    assert.equal(summary.data.byDocType.purchase, 6000);
    assert.equal(summary.data.byDocType.expense_inbox, 2320);
    assert.equal(summary.data.byDocType.expense, 800);
    assert.equal(summary.data.totalPorPagar, 13120);
    assert.equal(summary.data.providersCount, 1);

    const detail = computeProviderPayableDetail(COMPANY_ID, dataset, { vendorSearch: "ADN900101XXX" }, REF_DATE);
    assert.equal(detail.data.matchedProviders.length, 1);
    assert.equal(detail.data.matchedProviders[0].documentsCount, 4);
  });
});

describe("Sales Document Display Totals", () => {
  it("ignores corrupted legacy discountPercentage > 100 and net-stored subtotal mismatches", () => {
    const legacyRemision = {
      subtotal: 15645.477499,
      tax: 2503.276399,
      totalAmount: 18148.76,
      items: [
        { quantity: 1, unitPrice: 802, discountPercentage: 23670 },
        { quantity: 1, unitPrice: 1800, discountPercentage: 27000 },
        { quantity: 1, unitPrice: 802, discountPercentage: 15 },
      ],
    };

    const res = computeSalesDocumentDisplayTotals(legacyRemision);
    assert.equal(res.displayDiscount, 0);
    assert.equal(res.displaySubtotal, 15645.477499);
    assert.equal(res.displayTotal, 18148.76);
    assert.equal(getSafeItemDiscountPercentage(27000), 0);
    assert.equal(getSafeItemDiscountPercentage(15), 15);
    assert.equal(getSafeItemLineTotal({ quantity: 1, unitPrice: 1800, discountPercentage: 27000 }), 1800);
    assert.equal(getSafeItemLineTotal({ quantity: 1, unitPrice: 802, discountPercentage: 15 }), 681.7);
  });

  it("preserves valid explicit discounts on non-migrated documents", () => {
    const res = computeSalesDocumentDisplayTotals({
      subtotal: 1000,
      totalDiscount: 200,
      tax: 128,
      totalAmount: 928,
      items: [{ quantity: 1, unitPrice: 1000, discountPercentage: 20 }],
    });
    assert.equal(res.displayDiscount, 200);
    assert.equal(res.displayTax, 128);
    assert.equal(res.displayTotal, 928);
  });
});

describe("Anticipo Application Filter & Client Payment Anomalies", () => {
  it("identifies anticipo application payments reliably regardless of reference string", () => {
    assert.equal(
      isAnticipoApplicationPayment({ anticipoId: "ant-1", method: "Transferencia", reference: "Abono manual" }),
      true
    );
    assert.equal(
      isAnticipoApplicationPayment({ method: "Anticipo", reference: "Factura 123" }),
      true
    );
    assert.equal(
      isAnticipoApplicationPayment({ method: "Efectivo", originalMethod: "Anticipo", reference: "Nota 45" }),
      true
    );
    assert.equal(
      isAnticipoApplicationPayment({ method: "Transferencia", reference: "Aplicacion de Anticipo ANT-001" }),
      true
    );
    assert.equal(
      isAnticipoApplicationPayment({ method: "Transferencia", originalMethod: "Transferencia", reference: "SPEI 98765" }),
      false
    );
    assert.equal(isAnticipoApplicationPayment(null), false);
  });

  it("detects orphan payments on cancelled/missing docs and overpayments > $1", () => {
    const anomalies = detectClientPaymentAnomalies({
      pedidos: [
        { id: "ped-ok", clientId: "cli-clean", orderNumber: "PED-100", status: "pagado", totalAmount: 500 },
        { id: "ped-cancel", clientId: "cli-orphan", orderNumber: "PED-200", status: "cancelado", totalAmount: 800 },
      ],
      remisiones: [
        { id: "rem-over", clientId: "cli-over", remissionNumber: "REM-300", status: "pagada", totalAmount: 1000 },
      ],
      facturas: [],
      payments: [
        { id: "pm-1", clientId: "cli-clean", documentId: "ped-ok", documentType: "pedido", amount: 500, status: "completado" },
        { id: "pm-cancel-ignored", clientId: "cli-clean", documentId: "ped-ok", documentType: "pedido", amount: 500, status: "cancelado" },
        { id: "pm-orphan-cancelled", clientId: "cli-orphan", documentId: "ped-cancel", documentType: "pedido", documentNumber: "PED-200", amount: 800, status: "completado" },
        { id: "pm-orphan-missing", clientId: "cli-orphan", documentId: "ped-deleted", documentType: "pedido", documentNumber: "PED-999", amount: 250, status: "completado" },
        { id: "pm-over-1", clientId: "cli-over", documentId: "rem-over", documentType: "remision", amount: 700, status: "completado" },
        { id: "pm-over-2", clientId: "cli-over", documentId: "rem-over", documentType: "remision", amount: 550, status: "completado" },
      ],
    });

    assert.equal(anomalies.has("cli-clean"), false);

    const orphanEntry = anomalies.get("cli-orphan");
    assert.ok(orphanEntry);
    assert.equal(orphanEntry.orphanPaymentsCount, 2);
    assert.equal(orphanEntry.orphanPaymentsTotal, 1050);
    assert.equal(orphanEntry.overpaidDocsCount, 0);

    const overEntry = anomalies.get("cli-over");
    assert.ok(overEntry);
    assert.equal(overEntry.orphanPaymentsCount, 0);
    assert.equal(overEntry.overpaidDocsCount, 1);
    assert.equal(overEntry.overpaidTotal, 250);
  });
});

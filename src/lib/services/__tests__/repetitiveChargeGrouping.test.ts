import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRepetitiveChargeGroups,
  classifyRepetitiveCharge,
} from "../repetitiveChargeGrouping";

describe("Repetitive Charge Grouping (Auto-Reconciliation)", () => {
  it("groups TPV commissions and their VAT lines by month into one group with fee & VAT subtotals", () => {
    const txs = [
      { id: "tx-1", date: "2026-12-03", amount: -145.5, concept: "TASA DE DESCUENTO TPV 0312" },
      { id: "tx-2", date: "2026-12-03", amount: -23.28, concept: "IVA TASA DE DESCUENTO 0312" },
      { id: "tx-3", date: "2026-12-10", amount: -88.0, concept: "COM. VTA. TERMINAL PUNTO DE VENTA" },
      { id: "tx-4", date: "2026-12-10", amount: -14.08, concept: "IVA COM. VTA. TPV" },
      { id: "tx-5", date: "2026-11-28", amount: -50.0, concept: "TASA DE DESCUENTO TPV 2811" }, // only 1 in Nov -> not grouped
    ];

    const groups = buildRepetitiveChargeGroups(txs, [], { bankAccountName: "BBVA MXN" });
    assert.equal(groups.length, 1);
    const g = groups[0];
    assert.equal(g.category, "tpv_commissions");
    assert.equal(g.monthKey, "2026-12");
    assert.deepEqual(g.txIds, ["tx-1", "tx-2", "tx-3", "tx-4"]);
    assert.equal(g.feeSubtotal, 233.5);
    assert.equal(g.vatSubtotal, 37.36);
    assert.equal(g.totalAmount, 270.86);
    assert.equal(g.matchedConsolidatedCandidate, null);
  });

  it("links a monthly commission batch to a consolidated bank CFDI when totals match", () => {
    const txs = [
      { id: "tx-1", date: "2026-12-04", amount: -200.0, concept: "TASA DE DESCUENTO TPV" },
      { id: "tx-2", date: "2026-12-04", amount: -32.0, concept: "IVA TASA TPV" },
      { id: "tx-3", date: "2026-12-18", amount: -100.0, concept: "COM. VTA. TPV" },
      { id: "tx-4", date: "2026-12-18", amount: -16.0, concept: "IVA COM. TPV" },
    ];
    const candidates = [
      {
        id: "cfdi-bbva-dic",
        date: "2027-01-02", // stamped first days of next month
        total: 348.0,
        emitterName: "BBVA MEXICO SA",
        concept: "Comisiones Terminal Punto de Venta Diciembre",
        _type: "gasto" as const,
      },
    ];

    const groups = buildRepetitiveChargeGroups(txs, candidates, { bankAccountName: "BBVA MXN" });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].matchedConsolidatedCandidate?.id, "cfdi-bbva-dic");
  });

  it("excludes transactions that already match an individual CFDI, ATM withdrawals, transfers and oversized charges", () => {
    const txs = [
      { id: "tx-exact", date: "2026-12-05", amount: -116.0, concept: "COMISION POR ENVIO" },
      { id: "tx-c1", date: "2026-12-06", amount: -50.0, concept: "COMISION MANEJO DE CUENTA" },
      { id: "tx-c2", date: "2026-12-12", amount: -8.0, concept: "IVA COMISION BANCARIA" },
      { id: "tx-atm", date: "2026-12-12", amount: -400.0, concept: "RETIRO CAJERO AUTOMATICO" },
      { id: "tx-big", date: "2026-12-14", amount: -2500.0, concept: "COMISION ANUAL ESPECIAL" },
    ];
    const candidates = [
      { id: "cfdi-116", date: "2026-12-05", total: 116.0, _type: "gasto" as const },
    ];

    const groups = buildRepetitiveChargeGroups(txs, candidates);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].txIds, ["tx-c1", "tx-c2"]);
    assert.equal(classifyRepetitiveCharge("SPEI ENVIADO A BANREGIO", 300), null);
  });

  it("groups generic small repetitive non-bank charges (>= 3 in same month and <= $500)", () => {
    const txs = [
      { id: "u-1", date: "2026-12-02", amount: -89.5, concept: "PAQUETERIA EXPRESS GUIA 100234 AUT: 4411" },
      { id: "u-2", date: "2026-12-08", amount: -112.0, concept: "PAQUETERIA EXPRESS GUIA 100891 AUT: 9921" },
      { id: "u-3", date: "2026-12-19", amount: -95.0, concept: "PAQUETERIA EXPRESS GUIA 101440 AUT: 1155" },
    ];
    const groups = buildRepetitiveChargeGroups(txs, []);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].category, "repetitive_small_charges");
    assert.equal(groups[0].totalAmount, 296.5);
  });
});

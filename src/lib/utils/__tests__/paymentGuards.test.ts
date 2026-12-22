import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeEffectivePaidAmount,
  matchAnticipoApplicationIndex,
  remapAnticipoApplicationsForTarget,
  sumActivePayments,
  validateOrderTotalReduction,
  validatePaymentCap,
} from "../paymentGuards";

describe("paymentGuards", () => {
  it("sums only active payments and ignores cancelled statuses", () => {
    const sum = sumActivePayments([
      { amount: 5224.72, status: "cancelado" },
      { amount: 5085.2, status: "activo" },
      { amount: 100, status: "CANCELADA" },
      { amount: 40.1 },
    ]);
    assert.equal(sum, 5125.3);
  });

  it("uses live payments as source of truth when payment records exist (fixes stale paidAmount)", () => {
    const paid = computeEffectivePaidAmount({
      paymentsForDocument: [
        { amount: 120000, status: "cancelado" },
        { amount: 56207.94, status: "activo" },
      ],
      storedPaidAmount: 176207.94,
    });
    assert.equal(paid, 56207.94);

    const legacyPaid = computeEffectivePaidAmount({
      paymentsForDocument: [],
      storedPaidAmount: 1500,
    });
    assert.equal(legacyPaid, 1500);
  });

  it("rejects overpayment when applying anticipos or payments exceeding document balance", () => {
    const res = validatePaymentCap({
      totalAmount: 5085.2,
      activePaidSum: 5085.2,
      newAmount: 40.1,
      documentStatus: "activa",
      documentLabel: "REM-37372",
    });
    assert.equal(res.valid, false);
    assert.equal(res.outstanding, 0);
    if (!res.valid) {
      assert.match(res.error, /excede el saldo pendiente real/i);
    }

    const resPartial = validatePaymentCap({
      totalAmount: 5085.2,
      activePaidSum: 0,
      newAmount: 5224.72,
      documentStatus: "activa",
      documentLabel: "REM-37372",
    });
    assert.equal(resPartial.valid, false);
    assert.equal(resPartial.outstanding, 5085.2);

    const resValid = validatePaymentCap({
      totalAmount: 5085.2,
      activePaidSum: 40.1,
      newAmount: 5045.1,
      documentStatus: "activa",
      documentLabel: "REM-37372",
    });
    assert.equal(resValid.valid, true);
    if (resValid.valid) {
      assert.equal(resValid.projectedPaid, 5085.2);
    }
  });

  it("rejects payments against cancelled documents", () => {
    const res = validatePaymentCap({
      totalAmount: 5224.72,
      activePaidSum: 0,
      newAmount: 100,
      documentStatus: "cancelada",
      documentLabel: "REM-37277",
    });
    assert.equal(res.valid, false);
    if (!res.valid) {
      assert.match(res.error, /cancelado/i);
    }
  });

  it("blocks reducing an order total below existing active payments", () => {
    const blocked = validateOrderTotalReduction({
      newTotalAmount: 5085.2,
      activePaidSum: 5224.72,
      orderNumber: "PED-03060",
    });
    assert.equal(blocked.valid, false);
    if (!blocked.valid) {
      assert.match(blocked.error, /5224\.72/);
    }

    const allowed = validateOrderTotalReduction({
      newTotalAmount: 5085.2,
      activePaidSum: 5085.2,
      orderNumber: "PED-03060",
    });
    assert.equal(allowed.valid, true);
  });

  it("remaps and matches anticipo applications between child remision and origin order", () => {
    const apps = [
      {
        erpDocumentId: "rem-old",
        erpDocumentNumber: "REM-37277",
        erpDocumentType: "Remission",
        amount: 5085.2,
      },
    ];
    const remapped = remapAnticipoApplicationsForTarget(apps, {
      fromDocumentId: "rem-old",
      fromDocumentNumber: "REM-37277",
      toDocumentId: "ped-1",
      toDocumentNumber: "PED-03060",
      toDocumentType: "Order",
      amount: 5085.2,
    });
    assert.equal(remapped.changed, true);
    assert.equal(remapped.applications[0].erpDocumentId, "ped-1");
    assert.equal(remapped.applications[0].erpDocumentNumber, "PED-03060");
    assert.equal(remapped.applications[0].erpDocumentType, "Order");

    const idx = matchAnticipoApplicationIndex(remapped.applications, {
      documentId: "ped-1",
      amount: 5085.2,
    });
    assert.equal(idx, 0);
  });
});

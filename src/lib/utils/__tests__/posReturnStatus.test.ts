import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveRemissionStatusAfterRefund } from "../posReturnStatus";

describe("resolveRemissionStatusAfterRefund", () => {
  it("preserves pagada on partial return when remission was already paid", () => {
    assert.equal(
      resolveRemissionStatusAfterRefund({
        totalAmount: 4769,
        paidAmount: 4769,
        currentRefundedAmount: 0,
        newRefundAmount: 898,
        currentStatus: "pagada",
      }),
      "pagada"
    );
  });

  it("sets pagada on partial return even if legacy POS sale had stale status activa", () => {
    assert.equal(
      resolveRemissionStatusAfterRefund({
        totalAmount: 9594,
        paidAmount: 9594,
        currentRefundedAmount: 0,
        newRefundAmount: 1599,
        currentStatus: "activa",
      }),
      "pagada"
    );
  });

  it("preserves facturada on partial return when remission was invoiced", () => {
    assert.equal(
      resolveRemissionStatusAfterRefund({
        totalAmount: 3000,
        paidAmount: 3000,
        currentRefundedAmount: 0,
        newRefundAmount: 500,
        currentStatus: "facturada",
      }),
      "facturada"
    );
  });

  it("marks cancelada on full refund (single or cumulative)", () => {
    assert.equal(
      resolveRemissionStatusAfterRefund({
        totalAmount: 3707,
        paidAmount: 3707,
        currentRefundedAmount: 3290,
        newRefundAmount: 417,
        currentStatus: "pagada",
      }),
      "cancelada"
    );
  });

  it("keeps activa on partial return of an unpaid credit remission", () => {
    assert.equal(
      resolveRemissionStatusAfterRefund({
        totalAmount: 5000,
        paidAmount: 0,
        currentRefundedAmount: 0,
        newRefundAmount: 1000,
        currentStatus: "activa",
      }),
      "activa"
    );
  });
});

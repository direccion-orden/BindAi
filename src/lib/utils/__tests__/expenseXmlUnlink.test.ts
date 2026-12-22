import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildExpenseUnlinkUpdates, buildInboxUnlinkUpdates } from "../expenseXmlUnlink";

describe("expenseXmlUnlink helpers", () => {
  it("reverts unpaid formalized expense back to pending + provisional and restores GAS sequence number", () => {
    const res = buildExpenseUnlinkUpdates({
      rawExpense: {
        id: "exp-1",
        number: 42,
        documentNumber: "F-9012",
        amount: 2320,
        paidAmount: 2320, // stale forced paidAmount without real outflow/bank link
        status: "paid",
        formalizedWithSat: true,
        satInvoiceId: "cfdi-1",
        uuid: "11111111-2222-3333-4444-555555555555",
        xmlBase64: "PFhNTC8+",
        items: [
          {
            productName: "Honorarios",
            variantTitle: "CFDI-XML",
            claveProdServ: "80121600",
            claveUnidad: "E48",
            quantity: 1,
            unitCost: 2000,
            accountId: "acc-602-1",
          },
        ],
      },
      realPaymentsTotal: 0,
      actorEmail: "direccion@ordendelascosas.com",
      nowIso: "2026-12-22T20:00:00.000Z",
    });

    assert.equal(res.revertedStatus, "pending");
    assert.equal(res.revertedPaidAmount, 0);
    assert.equal(res.restoredDocumentNumber, "GAS-00042");
    assert.equal(res.updates.documentNumber, "GAS-00042");
    assert.equal(res.updates.formalizedWithSat, false);
    assert.equal(res.updates.isProvisional, true);
    assert.equal(res.updates.isPendingFiscalInvoice, true);
    assert.equal(res.updates.isNonDeductible, false);
    assert.equal(res.updates.satInvoiceId, null);
    assert.equal(res.updates.uuid, null);
    assert.equal(res.updates.xmlBase64, null);
    assert.equal(res.updates.paidAmount, 0);
    assert.equal(res.updates.status, "pending");
    const items = res.updates.items as Array<Record<string, unknown>>;
    assert.equal(items[0].variantTitle, "");
    assert.equal("claveProdServ" in items[0], false);
    assert.equal(items[0].accountId, "acc-602-1");
  });

  it("preserves real bank payment status while reverting fiscal flags on paid bank expense", () => {
    const res = buildExpenseUnlinkUpdates({
      rawExpense: {
        id: "exp-2",
        number: 55,
        documentNumber: "GAS-00055",
        amount: 2784,
        paidAmount: 2784,
        status: "paid",
        linkedBankTransactionId: "tx-bbva-1",
        satInvoiceId: "cfdi-wrong",
        uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        xmlBase64: "PFhNTC8+",
      },
      realPaymentsTotal: 2784,
      actorEmail: "direccion@ordendelascosas.com",
      nowIso: "2026-12-22T20:00:00.000Z",
    });

    assert.equal(res.revertedStatus, "paid");
    assert.equal(res.revertedPaidAmount, 2784);
    assert.equal(res.restoredDocumentNumber, null);
    assert.equal(res.updates.status, "paid");
    assert.equal(res.updates.paidAmount, 2784);
    assert.equal(res.updates.formalizedWithSat, false);
    assert.equal(res.updates.isProvisional, true);
    assert.equal(res.updates.isPendingFiscalInvoice, true);
    assert.equal(res.updates.satInvoiceId, null);
    assert.equal(res.updates.uuid, null);
    assert.equal(res.updates.xmlBase64, null);
  });

  it("builds inbox reset payload clearing paidAmount, reconciled, and expense links", () => {
    const inboxPatch = buildInboxUnlinkUpdates("2026-12-22T20:00:00.000Z");
    assert.deepEqual(inboxPatch, {
      status: "pending",
      paidAmount: 0,
      reconciled: false,
      reconciledAt: null,
      linkedExpenseId: null,
      expenseId: null,
      updatedAt: "2026-12-22T20:00:00.000Z",
    });
  });
});

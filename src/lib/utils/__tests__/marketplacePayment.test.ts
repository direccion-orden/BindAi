import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAmazonRemissionPayload,
  buildMarketplacePaymentPayload,
} from "../marketplacePayment";

describe("marketplacePayment", () => {
  it("maps confirmed Amazon orders to pagada and generates idempotent payment payload", () => {
    const rem = buildAmazonRemissionPayload({
      companyId: "comp-1",
      order: {
        AmazonOrderId: "701-1234567-8901234",
        OrderStatus: "Shipped",
        OrderTotal: { Amount: "1726.04" },
        PurchaseDate: "2026-06-15T12:00:00Z",
        BuyerInfo: { BuyerName: "Luz Durán O." },
      },
      items: [],
      locationId: "amazon-location",
      locationName: "Amazon",
    });

    assert.equal(rem.status, "pagada");
    assert.equal(rem.paymentStatus, "paid");
    assert.equal(rem.paidAmount, 1726.04);

    const pay = buildMarketplacePaymentPayload({
      channel: "amazon",
      orderId: rem.id,
      remissionData: rem,
    });
    assert.ok(pay);
    assert.equal(pay.paymentId, "pay_amazon_701-1234567-8901234");
    assert.equal(pay.data.amount, 1726.04);
    assert.equal(pay.data.date, "2026-06-15");
    assert.equal(pay.data.documentType, "remision");
    assert.equal(pay.data.documentNumber, "Amz-701-1234567-8901234");
  });

  it("maps cancelled Amazon orders to cancelada with zero payment and returns null payment payload", () => {
    const rem = buildAmazonRemissionPayload({
      companyId: "comp-1",
      order: {
        AmazonOrderId: "701-999",
        OrderStatus: "Canceled",
        OrderTotal: { Amount: "849.00" },
      },
      items: [],
      locationId: "amazon-location",
      locationName: "Amazon",
    });

    assert.equal(rem.status, "cancelada");
    assert.equal(rem.paidAmount, 0);
    assert.equal(
      buildMarketplacePaymentPayload({ channel: "amazon", orderId: rem.id, remissionData: rem }),
      null
    );
  });
});

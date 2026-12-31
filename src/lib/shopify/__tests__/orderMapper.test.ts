import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildShopifyPaymentPayload,
  buildShopifyRemissionPayload,
  computeShopifyOrderPaymentState,
  mapShopifyPaymentMethod,
  resolveShopifyLocation,
} from "../orderMapper";

describe("Shopify orderMapper", () => {
  it("marks paid orders as pagada even when total_outstanding is omitted in webhook payload", () => {
    const state = computeShopifyOrderPaymentState({
      id: 19054640234627,
      total_price: "3870.00",
      financial_status: "paid",
      payment_gateway_names: ["shopify_payments"],
    });
    assert.equal(state.totalAmount, 3870);
    assert.equal(state.paidAmount, 3870);
    assert.equal(state.status, "pagada");
    assert.equal(state.paymentStatus, "paid");
    assert.equal(state.paymentMethod, "Tarjeta de Crédito");
  });

  it("marks zero-total gift/free orders as pagada without emitting a payment doc", () => {
    const rem = buildShopifyRemissionPayload(
      {
        id: 19016283521155,
        order_number: 4227,
        total_price: "0.00",
        subtotal_price: "0.00",
        total_tax: "0.00",
        financial_status: "paid",
        created_at: "2026-11-15T10:00:00-06:00",
        line_items: [],
      },
      { locationId: "loc-ecom", locationName: "eCOMMERCE", createdBy: "Shopify Webhook" }
    );
    assert.equal(rem.status, "pagada");
    assert.equal(rem.paidAmount, 0);
    assert.equal(buildShopifyPaymentPayload(rem), null);
  });

  it("leaves unpaid/pending orders as activa until orders/paid arrives", () => {
    const rem = buildShopifyRemissionPayload(
      {
        id: 7144498495619,
        order_number: 3889,
        total_price: "4740.30",
        total_outstanding: "4740.30",
        financial_status: "pending",
        payment_gateway_names: ["OXXO"],
        line_items: [],
      },
      { locationId: "loc-ecom", locationName: "eCOMMERCE", createdBy: "Shopify Webhook" }
    );
    assert.equal(rem.status, "activa");
    assert.equal(rem.paidAmount, 0);
    assert.equal(rem.paymentStatus, "pending");
    assert.equal(rem.paymentMethod, "Efectivo");
    assert.equal(buildShopifyPaymentPayload(rem), null);
  });

  it("marks cancelled Shopify orders as cancelada with zero paidAmount", () => {
    const rem = buildShopifyRemissionPayload(
      {
        id: 99999,
        order_number: 5000,
        total_price: "1500.00",
        financial_status: "refunded",
        cancelled_at: "2026-12-20T12:00:00Z",
        cancel_reason: "customer",
        line_items: [],
      },
      { locationId: "loc-ecom", locationName: "eCOMMERCE", createdBy: "Shopify Webhook" }
    );
    assert.equal(rem.status, "cancelada");
    assert.equal(rem.paidAmount, 0);
    assert.equal(rem.paymentStatus, "cancelled");
    assert.equal(buildShopifyPaymentPayload(rem), null);
  });

  it("builds idempotent payment payload tied to remission ID and Ecom-number", () => {
    const rem = buildShopifyRemissionPayload(
      {
        id: 18898881872003,
        order_number: 3998,
        total_price: "1859.00",
        subtotal_price: "1859.00",
        total_tax: "256.41",
        financial_status: "paid",
        created_at: "2026-09-26T10:46:52-06:00",
        customer: { first_name: "Carlos", last_name: "Sandoval" },
        payment_gateway_names: ["shopify_payments"],
        line_items: [],
      },
      { locationId: "8671227a", locationName: "eCOMMERCE", createdBy: "Shopify Webhook" }
    );
    assert.equal(rem.status, "pagada");
    const pay = buildShopifyPaymentPayload(rem);
    assert.ok(pay);
    assert.equal(pay.paymentId, "pay_shopify_18898881872003");
    assert.equal(pay.data.amount, 1859);
    assert.equal(pay.data.date, "2026-09-26");
    assert.equal(pay.data.documentType, "remision");
    assert.equal(pay.data.documentId, "18898881872003");
    assert.equal(pay.data.documentNumber, "Ecom-3998");
    assert.equal(pay.data.method, "Tarjeta de Crédito");
  });

  it("resolves location mappings and gateway methods cleanly", () => {
    assert.deepEqual(resolveShopifyLocation({ "111": "loc-1" }, 111), {
      locationId: "loc-1",
      locationName: "eCOMMERCE",
    });
    assert.equal(mapShopifyPaymentMethod(["spei"]), "Transferencia");
    assert.equal(mapShopifyPaymentMethod(["cash_on_delivery"]), "Efectivo");
  });
});

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  generateTikTokSignature,
  verifyTikTokWebhookSignature,
} from "../client";
import { mapTikTokOrderToRemision } from "../mapper";

describe("TikTok Shop Client Signing & Order Mapping", () => {
  it("computes official HMAC-SHA256 signature sorting params and excluding sign/access_token", () => {
    const appSecret = "secret_xyz_123";
    const path = "/order/202309/orders/search";
    const body = '{"create_time_ge":1700000000}';

    const sign = generateTikTokSignature({
      appSecret,
      path,
      method: "POST",
      queryParams: {
        timestamp: 1700000100,
        app_key: "app_abc",
        shop_cipher: "GCP_SHOP_1",
        sign: "should_be_ignored",
        access_token: "should_also_be_ignored",
      },
      rawBody: body,
    });

    // Expected sorted order: app_key, shop_cipher, timestamp
    const expectedBase = `${appSecret}${path}app_keyapp_abcshop_cipherGCP_SHOP_1timestamp1700000100${body}${appSecret}`;
    const expectedHex = crypto
      .createHmac("sha256", appSecret)
      .update(expectedBase, "utf8")
      .digest("hex");

    assert.equal(sign, expectedHex);
  });

  it("verifies inbound TikTok Shop webhook HMAC-SHA256 signatures safely", () => {
    const appKey = "app_key_mx";
    const appSecret = "secret_mx_001";
    const rawBody = '{"type":1,"tts_notification_id":"notif-1","data":{"order_id":"576812345"}}';

    const validSig = crypto
      .createHmac("sha256", appSecret)
      .update(`${appKey}${rawBody}`, "utf8")
      .digest("hex");

    assert.equal(
      verifyTikTokWebhookSignature({
        appKey,
        appSecret,
        rawBody,
        signatureHeader: validSig,
      }),
      true
    );

    assert.equal(
      verifyTikTokWebhookSignature({
        appKey,
        appSecret,
        rawBody,
        signatureHeader: `sha256=${validSig.toUpperCase()}`,
      }),
      true
    );

    assert.equal(
      verifyTikTokWebhookSignature({
        appKey,
        appSecret,
        rawBody: '{"tampered":true}',
        signatureHeader: validSig,
      }),
      false
    );
  });

  it("maps TikTok order line items (grouped by SKU), IVA breakdown, and skips UNPAID orders", () => {
    const unpaid = mapTikTokOrderToRemision({
      companyId: "comp-1",
      order: { id: "9001", status: "UNPAID" },
      locationId: "tiktok-location",
      locationName: "TikTok",
    });
    assert.equal(unpaid.shouldSkip, true);

    const paid = mapTikTokOrderToRemision({
      companyId: "comp-1",
      order: {
        id: "5771234567890123",
        status: "AWAITING_SHIPMENT",
        create_time: 1766400000,
        recipient_address: { name: "Mariana López" },
        payment: { total_amount: "1160.00", tax: "160.00" },
        line_items: [
          {
            seller_sku: "ORG-101",
            sku_id: "sku-1",
            product_name: "Organizador Modular",
            sku_name: "Blanco",
            sale_price: "580.00",
          },
          {
            seller_sku: "ORG-101",
            sku_id: "sku-1",
            product_name: "Organizador Modular",
            sku_name: "Blanco",
            sale_price: "580.00",
          },
        ],
      },
      locationId: "tiktok-location",
      locationName: "TikTok",
      resolvedProductsBySku: { "ORG-101": "prod-org-101" },
    });

    assert.equal(paid.shouldSkip, false);
    assert.equal(paid.isCancelled, false);
    assert.equal(paid.remissionData.locationId, "tiktok-location");
    assert.equal(paid.remissionData.locationName, "TikTok");
    assert.equal(paid.remissionData.channelHint, "ecommerce");
    assert.equal(paid.remissionData.totalAmount, 1160);
    assert.equal(paid.remissionData.subtotal, 1000);
    assert.equal(paid.remissionData.tax, 160);
    assert.equal(paid.remissionData.paidAmount, 1160);
    assert.equal(paid.remissionData.status, "activa");
    assert.equal(paid.remissionData.items.length, 1);
    assert.equal(paid.remissionData.items[0].quantity, 2);
    assert.equal(paid.remissionData.items[0].productId, "prod-org-101");
  });

  it("maps CANCELLED TikTok orders to status 'cancelada' with zero paidAmount", () => {
    const cancelled = mapTikTokOrderToRemision({
      companyId: "comp-1",
      order: {
        id: "577999999999",
        status: "CANCELLED",
        payment: { total_amount: "580.00" },
        line_items: [{ seller_sku: "SKU-1", product_name: "Caja", sale_price: "580" }],
      },
      locationId: "tiktok-location",
      locationName: "TikTok",
    });

    assert.equal(cancelled.shouldSkip, false);
    assert.equal(cancelled.isCancelled, true);
    assert.equal(cancelled.remissionData.status, "cancelada");
    assert.equal(cancelled.remissionData.paymentStatus, "canceled");
    assert.equal(cancelled.remissionData.paidAmount, 0);
  });
});

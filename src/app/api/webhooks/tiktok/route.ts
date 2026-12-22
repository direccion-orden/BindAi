import { NextRequest, NextResponse } from "next/server";
import { adminDb } from "@/lib/firebase/admin";
import { verifyTikTokWebhookSignature } from "@/lib/tiktok/client";
import {
  buildTikTokClientForCompany,
  ensureTikTokLocation,
  getTikTokCredentials,
  upsertTikTokOrder,
} from "@/lib/tiktok/syncService";

export const dynamic = "force-dynamic";

/**
 * Inbound TikTok Shop Webhook handler (e.g. `ORDER_STATUS_CHANGE`).
 * Verifies HMAC-SHA256 signature (`app_key + rawBody`) and syncs updated orders idempotently.
 */
export async function POST(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const companyId = searchParams.get("companyId")?.trim();

  if (!companyId) {
    return NextResponse.json({ error: "Missing companyId parameter" }, { status: 400 });
  }
  if (!adminDb) {
    return NextResponse.json({ error: "Firebase Admin not initialized" }, { status: 500 });
  }

  try {
    const settings = await getTikTokCredentials(companyId);
    if (!settings) {
      return NextResponse.json({ error: "TikTok settings not found" }, { status: 404 });
    }
    if (!settings.isActive) {
      return NextResponse.json({ message: "TikTok integration is disabled" }, { status: 200 });
    }

    const rawBody = await req.text();
    const signatureHeader =
      req.headers.get("authorization") || req.headers.get("tiktok-signature");

    if (settings.appKey && settings.appSecret && signatureHeader) {
      const valid = verifyTikTokWebhookSignature({
        appKey: settings.appKey,
        appSecret: settings.appSecret,
        rawBody,
        signatureHeader,
      });
      if (!valid) {
        await adminDb.collection("server_errors").add({
          actionName: "tiktok_webhook_hmac_failure",
          companyId,
          message: "Invalid TikTok Shop webhook HMAC signature.",
          timestamp: new Date().toISOString(),
        });
        return NextResponse.json({ error: "Invalid webhook signature" }, { status: 401 });
      }
    }

    const payload = JSON.parse(rawBody || "{}") as Record<string, any>;
    const notificationId = String(payload.tts_notification_id || "").trim();

    // Idempotency guard against TikTok webhook retries
    if (notificationId) {
      const evtRef = adminDb
        .collection("companies")
        .doc(companyId)
        .collection("tiktok_webhook_events")
        .doc(notificationId);
      const evtSnap = await evtRef.get();
      if (evtSnap.exists) {
        return NextResponse.json({ success: true, deduplicated: true }, { status: 200 });
      }
      await evtRef.set({
        id: notificationId,
        type: payload.type ?? null,
        receivedAt: new Date().toISOString(),
      });
    }

    const orderId = String(payload.data?.order_id || "").trim();
    if (orderId && settings.syncOrders) {
      const client = buildTikTokClientForCompany(companyId, settings);
      if (!settings.shopCipher) {
        const shops = await client.getAuthorizedShops();
        const chosen = shops.find((s) => String(s.region || "").toUpperCase() === "MX") || shops[0];
        if (chosen) client.setShopCipher(chosen.cipher);
      }
      const orders = await client.getOrderDetails([orderId]);
      if (orders.length > 0) {
        const location = await ensureTikTokLocation(companyId);
        await upsertTikTokOrder({
          companyId,
          order: orders[0],
          location,
          syncInventory: Boolean(settings.syncInventory),
        });
      }
    }

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error: any) {
    console.error("[TikTok Webhook] Error:", error);
    return NextResponse.json(
      { error: error.message || "Failed to process TikTok webhook" },
      { status: 500 }
    );
  }
}

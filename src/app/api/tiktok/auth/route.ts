import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { adminDb } from "@/lib/firebase/admin";

export const dynamic = "force-dynamic";

/**
 * TikTok Shop OAuth Step 1: Stores a CSRF nonce and redirects the seller
 * to TikTok Shop Partner Center authorization URL.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const companyId = searchParams.get("companyId")?.trim() || "";
    const appKey = searchParams.get("appKey")?.trim() || "";
    const serviceId = searchParams.get("serviceId")?.trim() || appKey;

    if (!companyId || !appKey || !serviceId) {
      return NextResponse.json(
        { error: "Faltan parámetros requeridos: companyId y appKey/serviceId." },
        { status: 400 }
      );
    }

    if (!adminDb) {
      return NextResponse.json(
        { error: "Firebase Admin no inicializado en el servidor." },
        { status: 500 }
      );
    }

    const nonce = crypto.randomBytes(16).toString("hex");
    const statePayload = JSON.stringify({ nonce, companyId, appKey });
    const stateEncoded = Buffer.from(statePayload, "utf8").toString("base64url");

    await adminDb.collection("_oauth_states").doc(nonce).set({
      provider: "tiktok",
      companyId,
      appKey,
      createdAt: new Date().toISOString(),
    });

    const authUrl = new URL("https://services.tiktokshop.com/open/authorize");
    authUrl.searchParams.set("service_id", serviceId);
    authUrl.searchParams.set("state", stateEncoded);

    return NextResponse.redirect(authUrl.toString());
  } catch (error: any) {
    console.error("TikTok OAuth initiation error:", error);
    return NextResponse.json(
      { error: error.message || "Error al iniciar autorización OAuth con TikTok Shop" },
      { status: 500 }
    );
  }
}

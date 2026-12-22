import { NextRequest, NextResponse } from "next/server";
import { adminDb } from "@/lib/firebase/admin";
import { exchangeTikTokAuthCode } from "@/lib/tiktok/client";
import {
  buildTikTokClientForCompany,
  ensureTikTokLocation,
  getTikTokCredentials,
  saveTikTokCredentials,
} from "@/lib/tiktok/syncService";

export const dynamic = "force-dynamic";

function getOrigin(request: NextRequest): string {
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (forwardedHost) {
    return `https://${forwardedHost}`;
  }
  return new URL(request.url).origin;
}

function buildErrorRedirect(request: NextRequest, message: string): NextResponse {
  const redirectUrl = new URL(`${getOrigin(request)}/configuracion/tiktok`);
  redirectUrl.searchParams.set("oauth", "error");
  redirectUrl.searchParams.set("oauth_error", message);
  return NextResponse.redirect(redirectUrl.toString());
}

/**
 * TikTok Shop OAuth Step 2: Validates CSRF state, exchanges `auth_code` for tokens,
 * caches authorized shop metadata (`shopCipher`), and provisions the `"TikTok"` location.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const authCode = searchParams.get("code") || searchParams.get("auth_code");
    const stateParam = searchParams.get("state");

    if (!authCode || !stateParam) {
      return buildErrorRedirect(
        request,
        "Faltan parámetros en la respuesta de TikTok Shop (code/auth_code o state)."
      );
    }

    if (!adminDb) {
      return buildErrorRedirect(request, "Firebase Admin no inicializado en el servidor.");
    }

    let stateData: { nonce: string; companyId: string; appKey: string };
    try {
      const decoded = Buffer.from(stateParam, "base64url").toString("utf8");
      stateData = JSON.parse(decoded);
    } catch {
      return buildErrorRedirect(request, "Parámetro state OAuth inválido.");
    }

    if (!stateData.nonce || !stateData.companyId || !stateData.appKey) {
      return buildErrorRedirect(request, "Datos de estado OAuth incompletos.");
    }

    const stateDocRef = adminDb.collection("_oauth_states").doc(stateData.nonce);
    const stateDoc = await stateDocRef.get();
    if (!stateDoc.exists) {
      return buildErrorRedirect(
        request,
        "Sesión OAuth expirada o no encontrada. Intenta conectar de nuevo."
      );
    }

    const storedState = stateDoc.data() || {};
    if (
      storedState.provider !== "tiktok" ||
      storedState.companyId !== stateData.companyId ||
      storedState.appKey !== stateData.appKey
    ) {
      return buildErrorRedirect(request, "Los datos de sesión OAuth no coinciden.");
    }

    await stateDocRef.delete();

    const savedCreds = await getTikTokCredentials(stateData.companyId);
    if (!savedCreds?.appSecret || !savedCreds?.appKey) {
      return buildErrorRedirect(
        request,
        "Falta App Key o App Secret en el ERP. Guarda la configuración antes de conectar."
      );
    }

    const bundle = await exchangeTikTokAuthCode({
      appKey: savedCreds.appKey,
      appSecret: savedCreds.appSecret,
      authCode,
    });

    const client = buildTikTokClientForCompany(stateData.companyId, {
      ...savedCreds,
      accessToken: bundle.accessToken,
      refreshToken: bundle.refreshToken,
      accessTokenExpiresAt: bundle.accessTokenExpiresAt,
    });

    const shops = await client.getAuthorizedShops();
    const chosen = shops.find((s) => String(s.region || "").toUpperCase() === "MX") || shops[0];

    await saveTikTokCredentials(stateData.companyId, {
      accessToken: bundle.accessToken,
      refreshToken: bundle.refreshToken,
      accessTokenExpiresAt: bundle.accessTokenExpiresAt,
      ...(bundle.refreshTokenExpiresAt ? { refreshTokenExpiresAt: bundle.refreshTokenExpiresAt } : {}),
      ...(bundle.sellerName ? { sellerName: bundle.sellerName } : {}),
      ...(chosen
        ? {
            shopId: chosen.id,
            shopCipher: chosen.cipher,
            shopName: chosen.name,
          }
        : {}),
      oauthConnectedAt: new Date().toISOString(),
    });

    await ensureTikTokLocation(stateData.companyId);

    const redirectUrl = new URL(`${getOrigin(request)}/configuracion/tiktok`);
    redirectUrl.searchParams.set("oauth", "success");
    return NextResponse.redirect(redirectUrl.toString());
  } catch (error: any) {
    console.error("TikTok OAuth callback error:", error);
    return buildErrorRedirect(request, error.message || "Error en el callback OAuth de TikTok Shop");
  }
}

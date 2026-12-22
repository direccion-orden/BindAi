"use server";

import { adminDb } from "@/lib/firebase/admin";
import { exchangeTikTokAuthCode } from "@/lib/tiktok/client";
import {
  buildTikTokClientForCompany,
  ensureTikTokLocation,
  getTikTokCredentials,
  saveTikTokCredentials,
  syncTikTokOrdersCore,
  type TikTokLocationResult,
  type TikTokSettings,
} from "@/lib/tiktok/syncService";

async function logServerInvocation(actionName: string, companyId: string, details?: unknown) {
  try {
    if (adminDb) {
      await adminDb.collection("server_invocations").add({
        actionName,
        companyId,
        details: details ? JSON.stringify(details) : null,
        timestamp: new Date().toISOString(),
      });
    }
  } catch (e) {
    console.error("Failed to log server invocation:", e);
  }
}

async function logServerError(actionName: string, error: unknown, companyId?: string) {
  try {
    if (adminDb) {
      const err = error as { message?: string; stack?: string };
      await adminDb.collection("server_errors").add({
        actionName,
        companyId: companyId || "unknown",
        message: err?.message || String(error),
        stack: err?.stack || "",
        timestamp: new Date().toISOString(),
      });
    }
  } catch (e) {
    console.error("Failed to log server error:", e);
  }
}

export async function getTikTokSettings(companyId: string): Promise<TikTokSettings | null> {
  await logServerInvocation("getTikTokSettings", companyId);
  if (!adminDb) return null;
  try {
    return await getTikTokCredentials(companyId);
  } catch (error) {
    await logServerError("getTikTokSettings", error, companyId);
    return null;
  }
}

export async function saveTikTokSettings(
  companyId: string,
  settings: TikTokSettings
): Promise<{ success: boolean; error?: string }> {
  await logServerInvocation("saveTikTokSettings", companyId, { appKey: settings.appKey });
  if (!adminDb) {
    return { success: false, error: "Firebase Admin is not configured" };
  }
  try {
    const cleanPayload: Record<string, unknown> = {
      appKey: settings.appKey.trim(),
      appSecret: settings.appSecret.trim(),
      serviceId: (settings.serviceId || "").trim(),
      isActive: Boolean(settings.isActive),
      syncOrders: Boolean(settings.syncOrders),
      syncInventory: Boolean(settings.syncInventory),
      syncSettlements: Boolean(settings.syncSettlements),
      updatedAt: new Date().toISOString(),
    };

    if (settings.accessToken?.trim()) {
      cleanPayload.accessToken = settings.accessToken.trim();
    }
    if (settings.refreshToken?.trim()) {
      cleanPayload.refreshToken = settings.refreshToken.trim();
    }
    if (settings.shopId?.trim()) {
      cleanPayload.shopId = settings.shopId.trim();
    }
    if (settings.shopCipher?.trim()) {
      cleanPayload.shopCipher = settings.shopCipher.trim();
    }
    if (settings.shopName?.trim()) {
      cleanPayload.shopName = settings.shopName.trim();
    }

    await saveTikTokCredentials(companyId, cleanPayload as Partial<TikTokSettings>);
    return { success: true };
  } catch (error: any) {
    await logServerError("saveTikTokSettings", error, companyId);
    return { success: false, error: error.message || "Error al guardar configuración de TikTok Shop" };
  }
}

export async function exchangeTikTokManualAuthCode(
  companyId: string,
  authCode: string
): Promise<{
  success: boolean;
  shopName?: string;
  shopId?: string;
  shopCipher?: string;
  location?: TikTokLocationResult;
  error?: string;
}> {
  await logServerInvocation("exchangeTikTokManualAuthCode", companyId);
  if (!adminDb) {
    return { success: false, error: "Firebase Admin is not configured" };
  }

  try {
    const settings = await getTikTokCredentials(companyId);
    if (!settings?.appKey || !settings?.appSecret) {
      return { success: false, error: "Guarda primero App Key y App Secret." };
    }

    const bundle = await exchangeTikTokAuthCode({
      appKey: settings.appKey,
      appSecret: settings.appSecret,
      authCode: authCode.trim(),
    });

    const client = buildTikTokClientForCompany(companyId, {
      ...settings,
      accessToken: bundle.accessToken,
      refreshToken: bundle.refreshToken,
      accessTokenExpiresAt: bundle.accessTokenExpiresAt,
    });

    const shops = await client.getAuthorizedShops();
    const chosen = shops.find((s) => String(s.region || "").toUpperCase() === "MX") || shops[0];

    await saveTikTokCredentials(companyId, {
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

    const location = await ensureTikTokLocation(companyId);

    return {
      success: true,
      shopName: chosen?.name,
      shopId: chosen?.id,
      shopCipher: chosen?.cipher,
      location,
    };
  } catch (error: any) {
    await logServerError("exchangeTikTokManualAuthCode", error, companyId);
    return { success: false, error: error.message || "Error al intercambiar auth_code" };
  }
}

export async function ensureTikTokLocationAction(
  companyId: string
): Promise<{ success: boolean; location?: TikTokLocationResult; error?: string }> {
  await logServerInvocation("ensureTikTokLocationAction", companyId);
  if (!adminDb) {
    return { success: false, error: "Firebase Admin is not configured" };
  }
  try {
    const location = await ensureTikTokLocation(companyId);
    return { success: true, location };
  } catch (error: any) {
    await logServerError("ensureTikTokLocationAction", error, companyId);
    return { success: false, error: error.message || "Error al crear/verificar sucursal TikTok" };
  }
}

export async function testTikTokConnection(
  companyId: string,
  overrideSettings?: TikTokSettings
): Promise<{
  success: boolean;
  shops?: Array<{ id: string; name: string; region?: string; cipher: string }>;
  error?: string;
}> {
  await logServerInvocation("testTikTokConnection", companyId);
  if (!adminDb) {
    return { success: false, error: "Firebase Admin is not configured" };
  }

  try {
    const stored = await getTikTokCredentials(companyId);
    const settings: TikTokSettings = {
      ...(stored || ({} as TikTokSettings)),
      ...(overrideSettings || {}),
    };

    if (!settings.appKey || !settings.appSecret || (!settings.accessToken && !settings.refreshToken)) {
      return {
        success: false,
        error: "Faltan credenciales (App Key, App Secret y Access/Refresh Token). Conecta vía OAuth primero.",
      };
    }

    const client = buildTikTokClientForCompany(companyId, settings);
    const shops = await client.getAuthorizedShops();
    if (shops.length > 0 && !settings.shopCipher) {
      const chosen = shops.find((s) => String(s.region || "").toUpperCase() === "MX") || shops[0];
      await saveTikTokCredentials(companyId, {
        shopCipher: chosen.cipher,
        shopId: chosen.id,
        shopName: chosen.name,
      });
    }

    return {
      success: true,
      shops: shops.map((s) => ({
        id: s.id,
        name: s.name,
        region: s.region,
        cipher: s.cipher,
      })),
    };
  } catch (error: any) {
    await logServerError("testTikTokConnection", error, companyId);
    return { success: false, error: error.message || "Error al probar conexión con TikTok Shop" };
  }
}

export async function syncOrdersFromTikTok(
  companyId: string,
  daysBack: number = 7
): Promise<{
  success: boolean;
  count?: number;
  imported?: number;
  updated?: number;
  settlementsSynced?: number;
  error?: string;
}> {
  await logServerInvocation("syncOrdersFromTikTok", companyId, { daysBack });
  if (!adminDb) {
    return { success: false, error: "Firebase Admin is not configured" };
  }
  try {
    const res = await syncTikTokOrdersCore(companyId, daysBack);
    return {
      success: true,
      count: res.imported + res.updated,
      imported: res.imported,
      updated: res.updated,
      settlementsSynced: res.settlementsSynced,
    };
  } catch (error: any) {
    await logServerError("syncOrdersFromTikTok", error, companyId);
    return { success: false, error: error.message || "Error al sincronizar órdenes de TikTok Shop" };
  }
}

"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { collection, onSnapshot, query } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CheckCircle2,
  Copy,
  Info,
  KeyRound,
  Link2,
  Loader2,
  MapPin,
  RefreshCw,
  Settings,
  ShieldAlert,
  Store,
} from "lucide-react";
import {
  ensureTikTokLocationAction,
  exchangeTikTokManualAuthCode,
  getTikTokSettings,
  saveTikTokSettings,
  syncOrdersFromTikTok,
  testTikTokConnection,
} from "@/actions/tiktok";
import type { TikTokSettings } from "@/lib/tiktok/syncService";

function TikTokIntegrationContent() {
  const { companyId } = useAuth();
  const searchParams = useSearchParams();

  // Credentials & settings
  const [appKey, setAppKey] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [refreshToken, setRefreshToken] = useState("");
  const [shopId, setShopId] = useState("");
  const [shopCipher, setShopCipher] = useState("");
  const [shopName, setShopName] = useState("");
  const [isActive, setIsActive] = useState(false);
  const [syncOrders, setSyncOrders] = useState(true);
  const [syncInventory, setSyncInventory] = useState(false);
  const [syncSettlements, setSyncSettlements] = useState(true);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [oauthConnectedAt, setOauthConnectedAt] = useState<string | null>(null);

  // Manual fallback auth_code
  const [manualAuthCode, setManualAuthCode] = useState("");
  const [exchangingCode, setExchangingCode] = useState(false);

  // ERP Location status
  const [tiktokLocation, setTiktokLocation] = useState<{
    id: string;
    name: string;
    channelType?: string;
  } | null>(null);
  const [ensuringLocation, setEnsuringLocation] = useState(false);

  // UI state
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncingOrders, setSyncingOrders] = useState(false);
  const [syncDays, setSyncDays] = useState<number>(7);
  const [originUrl, setOriginUrl] = useState("");
  const [copiedField, setCopiedField] = useState<string | null>(null);

  // Feedback
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<"idle" | "success" | "error">("idle");
  const [connectionError, setConnectionError] = useState("");
  const [oauthBanner, setOauthBanner] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [syncResult, setSyncResult] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOriginUrl(window.location.origin);
    }
  }, []);

  useEffect(() => {
    const oauthResult = searchParams.get("oauth");
    if (oauthResult === "success") {
      setOauthBanner({
        type: "success",
        message: "Autorización con TikTok Shop completada y sucursal 'TikTok' verificada.",
      });
      window.history.replaceState({}, "", window.location.pathname);
    } else if (oauthResult === "error") {
      setOauthBanner({
        type: "error",
        message: searchParams.get("oauth_error") || "Error desconocido en OAuth de TikTok Shop.",
      });
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, [searchParams]);

  // Listen to ERP locations to show status of `"TikTok"`
  useEffect(() => {
    if (!companyId) return;
    const q = query(collection(db, "companies", companyId, "locations"));
    const unsub = onSnapshot(q, (snap) => {
      const found = snap.docs.find((d) => {
        const name = String(d.data().name || d.data().Name || "")
          .toLowerCase()
          .trim();
        return name === "tiktok" || name === "tiktok shop";
      });
      if (found) {
        const d = found.data();
        setTiktokLocation({
          id: found.id,
          name: String(d.name || d.Name || "TikTok"),
          channelType: d.channelType ? String(d.channelType) : undefined,
        });
      } else {
        setTiktokLocation(null);
      }
    });
    return () => unsub();
  }, [companyId]);

  const loadSettings = async (cid: string) => {
    try {
      const saved = await getTikTokSettings(cid);
      if (saved) {
        setAppKey(saved.appKey || "");
        setAppSecret(saved.appSecret || "");
        setServiceId(saved.serviceId || "");
        setAccessToken(saved.accessToken || "");
        setRefreshToken(saved.refreshToken || "");
        setShopId(saved.shopId || "");
        setShopCipher(saved.shopCipher || "");
        setShopName(saved.shopName || "");
        setIsActive(Boolean(saved.isActive));
        setSyncOrders(saved.syncOrders !== undefined ? Boolean(saved.syncOrders) : true);
        setSyncInventory(Boolean(saved.syncInventory));
        setSyncSettlements(saved.syncSettlements !== undefined ? Boolean(saved.syncSettlements) : true);
        setLastSyncAt(saved.lastSyncAt || null);
        setOauthConnectedAt(saved.oauthConnectedAt || null);
      }
    } catch (err) {
      console.error("Error loading TikTok settings:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!companyId) return;
    loadSettings(companyId);
  }, [companyId]);

  const handleCopy = (label: string, value: string) => {
    if (!value) return;
    navigator.clipboard?.writeText(value);
    setCopiedField(label);
    setTimeout(() => setCopiedField(null), 2000);
  };

  const buildPayload = (): TikTokSettings => ({
    appKey: appKey.trim(),
    appSecret: appSecret.trim(),
    serviceId: serviceId.trim(),
    accessToken: accessToken.trim() || undefined,
    refreshToken: refreshToken.trim() || undefined,
    shopId: shopId.trim() || undefined,
    shopCipher: shopCipher.trim() || undefined,
    shopName: shopName.trim() || undefined,
    isActive,
    syncOrders,
    syncInventory,
    syncSettlements,
  });

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!companyId) return;

    setSaving(true);
    setSaveMessage(null);
    try {
      const res = await saveTikTokSettings(companyId, buildPayload());
      if (res.success) {
        setSaveMessage("Configuración guardada exitosamente.");
        setTimeout(() => setSaveMessage(null), 3500);
      } else {
        alert(res.error || "Error al guardar configuración.");
      }
    } catch (err: any) {
      alert(err.message || "Error al guardar configuración.");
    } finally {
      setSaving(false);
    }
  };

  const handleConnectOAuth = async () => {
    if (!companyId) return;
    if (!appKey.trim() || !appSecret.trim()) {
      alert("Ingresa y guarda primero tu App Key y App Secret.");
      return;
    }
    await saveTikTokSettings(companyId, buildPayload());
    const url = `/api/tiktok/auth?companyId=${encodeURIComponent(companyId)}&appKey=${encodeURIComponent(appKey.trim())}&serviceId=${encodeURIComponent((serviceId || appKey).trim())}`;
    window.location.href = url;
  };

  const handleExchangeManualCode = async () => {
    if (!companyId || !manualAuthCode.trim()) return;
    setExchangingCode(true);
    try {
      await saveTikTokSettings(companyId, buildPayload());
      const res = await exchangeTikTokManualAuthCode(companyId, manualAuthCode.trim());
      if (res.success) {
        setManualAuthCode("");
        await loadSettings(companyId);
        setConnectionStatus("success");
        setOauthBanner({
          type: "success",
          message: `Tienda conectada: ${res.shopName || res.shopId || "TikTok Shop"} y sucursal 'TikTok' lista.`,
        });
      } else {
        alert(res.error || "No se pudo intercambiar el código.");
      }
    } catch (err: any) {
      alert(err.message || "Error al intercambiar código.");
    } finally {
      setExchangingCode(false);
    }
  };

  const handleEnsureLocation = async () => {
    if (!companyId) return;
    setEnsuringLocation(true);
    try {
      const res = await ensureTikTokLocationAction(companyId);
      if (!res.success) {
        alert(res.error || "No se pudo crear la sucursal TikTok.");
      }
    } finally {
      setEnsuringLocation(false);
    }
  };

  const handleTestConnection = async () => {
    if (!companyId) return;
    setTesting(true);
    setConnectionStatus("idle");
    setConnectionError("");
    try {
      const res = await testTikTokConnection(companyId, buildPayload());
      if (res.success) {
        setConnectionStatus("success");
        if (res.shops && res.shops.length > 0) {
          const first = res.shops[0];
          setShopId(first.id);
          setShopName(first.name);
          setShopCipher(first.cipher);
        }
      } else {
        setConnectionStatus("error");
        setConnectionError(res.error || "Fallo en la conexión.");
      }
    } catch (err: any) {
      setConnectionStatus("error");
      setConnectionError(err.message || "Error al probar conexión.");
    } finally {
      setTesting(false);
    }
  };

  const handleSyncNow = async () => {
    if (!companyId) return;
    setSyncingOrders(true);
    setSyncResult(null);
    try {
      const res = await syncOrdersFromTikTok(companyId, syncDays);
      if (res.success) {
        setSyncResult(
          `Sincronización finalizada: ${res.imported || 0} ventas nuevas, ${res.updated || 0} actualizadas${res.settlementsSynced ? `, ${res.settlementsSynced} estados financieros` : ""}.`
        );
        setLastSyncAt(new Date().toISOString());
      } else {
        setSyncResult(`Error en sincronización: ${res.error}`);
      }
    } catch (err: any) {
      setSyncResult(`Error en sincronización: ${err.message}`);
    } finally {
      setSyncingOrders(false);
    }
  };

  const callbackUrl = originUrl ? `${originUrl}/api/tiktok/callback` : "/api/tiktok/callback";
  const webhookUrl =
    originUrl && companyId
      ? `${originUrl}/api/webhooks/tiktok?companyId=${companyId}`
      : `/api/webhooks/tiktok?companyId=${companyId || "..."}`;

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />
        <span className="ml-2 text-sm text-slate-500 font-bold">Cargando integración TikTok Shop...</span>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto space-y-6 pb-12">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b pb-5">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-slate-800 flex items-center gap-2">
            <Store className="w-7 h-7 text-indigo-600" />
            Integración con TikTok Shop Seller Center
          </h1>
          <p className="text-xs text-muted-foreground mt-1">
            Conecta tu Custom App de TikTok Shop Partner Center (México) para sincronizar ventas, inventario y liquidaciones directamente a BusinessFlow.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={handleTestConnection}
            disabled={testing}
            className="font-bold text-xs"
          >
            {testing ? (
              <>
                <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
                Probando...
              </>
            ) : (
              "Probar Conexión"
            )}
          </Button>
          <Button
            type="button"
            onClick={handleConnectOAuth}
            className="bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs"
          >
            Conectar con TikTok Shop
          </Button>
        </div>
      </div>

      {oauthBanner && (
        <div
          className={`border rounded-xl p-4 flex gap-3 text-xs font-semibold ${
            oauthBanner.type === "success"
              ? "bg-emerald-50 border-emerald-200 text-emerald-900"
              : "bg-rose-50 border-rose-200 text-rose-900"
          }`}
        >
          {oauthBanner.type === "success" ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
          ) : (
            <ShieldAlert className="w-5 h-5 text-rose-600 shrink-0" />
          )}
          <span>{oauthBanner.message}</span>
        </div>
      )}

      {/* Sucursal TikTok status card */}
      <div className="bg-indigo-50/50 border border-indigo-100 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs text-indigo-900 shadow-sm">
        <div className="flex gap-3">
          <MapPin className="w-5 h-5 text-indigo-600 shrink-0 mt-0.5" />
          <div>
            <span className="font-bold block mb-0.5">
              Sucursal en ERP: {tiktokLocation ? `"${tiktokLocation.name}" Activa` : '"TikTok" pendiente de crear'}
            </span>
            {tiktokLocation ? (
              <span>
                Las ventas de TikTok Shop se registrarán en <strong className="font-mono">{tiktokLocation.id}</strong> (canal{" "}
                <strong>{tiktokLocation.channelType || "digital"}</strong>) para reflejarse en ventas digitales y MCP.
              </span>
            ) : (
              <span>
                Se creará automáticamente la sucursal <strong>&quot;TikTok&quot;</strong> (canal <strong>digital</strong>) con su almacén principal al autorizar o al pulsar el botón.
              </span>
            )}
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleEnsureLocation}
          disabled={ensuringLocation || Boolean(tiktokLocation)}
          className="font-bold text-xs shrink-0 bg-white"
        >
          {ensuringLocation ? (
            <>
              <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
              Creando...
            </>
          ) : tiktokLocation ? (
            "Sucursal Lista"
          ) : (
            'Crear Sucursal "TikTok"'
          )}
        </Button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Main form */}
        <form onSubmit={handleSave} className="lg:col-span-2 space-y-6 bg-white border rounded-xl p-6 shadow-sm">
          <h3 className="font-bold text-slate-800 border-b pb-2 flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-indigo-600" />
            Credenciales de TikTok Shop Partner Center
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-600">App Key *</label>
              <Input
                value={appKey}
                onChange={(e) => setAppKey(e.target.value)}
                placeholder="Ej. 6d8f9g..."
                required
                className="rounded-xl border-slate-200 h-10 text-sm font-mono"
              />
            </div>

            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-600">Service ID (opcional)</label>
              <Input
                value={serviceId}
                onChange={(e) => setServiceId(e.target.value)}
                placeholder="Por defecto usa App Key"
                className="rounded-xl border-slate-200 h-10 text-sm font-mono"
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-bold text-slate-600">App Secret *</label>
            <Input
              type="password"
              value={appSecret}
              onChange={(e) => setAppSecret(e.target.value)}
              placeholder="••••••••••••••••••••••••••••••••"
              required
              className="rounded-xl border-slate-200 h-10 text-sm font-mono"
            />
          </div>

          {/* URLs for Partner Center */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
              <Info className="w-4 h-4 text-indigo-600" />
              URLs para configurar en partner.tiktokshop.com
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-slate-500">Redirect URI (Callback OAuth)</label>
              <div className="flex gap-2">
                <Input readOnly value={callbackUrl} className="h-8 text-xs font-mono bg-white" />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleCopy("callback", callbackUrl)}
                  className="h-8 px-2.5 text-xs"
                >
                  <Copy className="w-3.5 h-3.5 mr-1" />
                  {copiedField === "callback" ? "Copiada" : "Copiar"}
                </Button>
              </div>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-slate-500">Webhook URL (Notificaciones de órdenes)</label>
              <div className="flex gap-2">
                <Input readOnly value={webhookUrl} className="h-8 text-xs font-mono bg-white" />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleCopy("webhook", webhookUrl)}
                  className="h-8 px-2.5 text-xs"
                >
                  <Copy className="w-3.5 h-3.5 mr-1" />
                  {copiedField === "webhook" ? "Copiada" : "Copiar"}
                </Button>
              </div>
            </div>
          </div>

          {/* Tokens & Shop metadata */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-600">Tienda Autorizada (Shop Name)</label>
              <Input
                value={shopName}
                onChange={(e) => setShopName(e.target.value)}
                placeholder="Se llena al conectar vía OAuth"
                className="rounded-xl border-slate-200 h-9 text-xs"
              />
            </div>
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-600">Shop Cipher</label>
              <Input
                value={shopCipher}
                onChange={(e) => setShopCipher(e.target.value)}
                placeholder="Se obtiene automáticamente vía OAuth"
                className="rounded-xl border-slate-200 h-9 text-xs font-mono"
              />
            </div>
          </div>

          {/* Fallback auth_code exchange */}
          <div className="border-t pt-4 space-y-2">
            <label className="text-xs font-bold text-slate-600 block">
              Intercambio manual de <span className="font-mono">auth_code</span> (opcional)
            </label>
            <div className="flex gap-2">
              <Input
                value={manualAuthCode}
                onChange={(e) => setManualAuthCode(e.target.value)}
                placeholder="Pega aquí un auth_code si autorizaste manualmente desde Partner Center"
                className="h-9 text-xs font-mono"
              />
              <Button
                type="button"
                variant="outline"
                disabled={exchangingCode || !manualAuthCode.trim()}
                onClick={handleExchangeManualCode}
                className="h-9 text-xs font-bold shrink-0"
              >
                {exchangingCode ? "Canjeando..." : "Canjear Código"}
              </Button>
            </div>
          </div>

          {/* Sync switches */}
          <div className="border-t pt-4 space-y-3">
            <h3 className="font-bold text-slate-800 flex items-center gap-2">
              <Settings className="w-4 h-4 text-indigo-600" />
              Parámetros de Sincronización
            </h3>

            <div className="flex items-center justify-between p-3 border rounded-xl hover:bg-slate-50">
              <div>
                <label className="text-xs font-bold text-slate-700 block">Activar Integración</label>
                <span className="text-[10px] text-slate-400">Habilita sincronización manual, API y webhooks de TikTok Shop.</span>
              </div>
              <Switch checked={isActive} onCheckedChange={setIsActive} />
            </div>

            <div className="flex items-center justify-between p-3 border rounded-xl hover:bg-slate-50">
              <div>
                <label className="text-xs font-bold text-slate-700 block">Sincronizar Pedidos / Ventas</label>
                <span className="text-[10px] text-slate-400">Importa pedidos confirmados a remisiones bajo la sucursal TikTok.</span>
              </div>
              <Switch checked={syncOrders} onCheckedChange={setSyncOrders} />
            </div>

            <div className="flex items-center justify-between p-3 border rounded-xl hover:bg-slate-50">
              <div>
                <label className="text-xs font-bold text-slate-700 block">Descontar Inventario local</label>
                <span className="text-[10px] text-slate-400">Descuenta unidades del SKU coincidente al importar ventas nuevas.</span>
              </div>
              <Switch checked={syncInventory} onCheckedChange={setSyncInventory} />
            </div>

            <div className="flex items-center justify-between p-3 border rounded-xl hover:bg-slate-50">
              <div>
                <label className="text-xs font-bold text-slate-700 block">Sincronizar Liquidaciones Financieras</label>
                <span className="text-[10px] text-slate-400">Descarga statements de Finance API (requiere scope seller.finance.info).</span>
              </div>
              <Switch checked={syncSettlements} onCheckedChange={setSyncSettlements} />
            </div>
          </div>

          <div className="flex justify-between items-center border-t pt-4">
            {saveMessage && (
              <span className="text-xs font-bold text-emerald-600 flex items-center gap-1">
                <CheckCircle2 className="w-4 h-4" /> {saveMessage}
              </span>
            )}
            <Button type="submit" disabled={saving} className="ml-auto bg-indigo-600 hover:bg-indigo-700 font-bold">
              {saving ? "Guardando..." : "Guardar Configuración"}
            </Button>
          </div>
        </form>

        {/* Right column: Status & Manual Sync */}
        <div className="space-y-6">
          <div className="bg-white border rounded-xl p-5 shadow-sm space-y-4">
            <h3 className="font-bold text-slate-800 text-sm">Estado de la Conexión</h3>

            {connectionStatus === "success" || (accessToken && shopCipher) ? (
              <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-3 space-y-1 text-xs text-emerald-900">
                <div className="flex gap-2 items-center font-bold">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>TikTok Shop conectado</span>
                </div>
                {shopName && <p className="text-[11px] text-emerald-800">Tienda: {shopName}</p>}
                {shopId && <p className="text-[10px] font-mono text-emerald-700">ID: {shopId}</p>}
              </div>
            ) : connectionStatus === "error" ? (
              <div className="bg-rose-50 border border-rose-100 rounded-xl p-3 space-y-1 text-xs text-rose-800 font-semibold">
                <div className="flex gap-2 items-center">
                  <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>Error de conexión</span>
                </div>
                <p className="text-[10px] font-mono text-rose-600">{connectionError}</p>
              </div>
            ) : (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex gap-2 text-xs text-slate-500 font-semibold items-center">
                <Link2 className="w-4 h-4 text-slate-400 shrink-0" />
                <span>Pendiente de autorización OAuth</span>
              </div>
            )}

            {oauthConnectedAt && (
              <div className="text-[10px] text-slate-400 font-semibold flex justify-between border-t pt-2">
                <span>OAuth conectado:</span>
                <span className="font-mono">{new Date(oauthConnectedAt).toLocaleString()}</span>
              </div>
            )}
            {lastSyncAt && (
              <div className="text-[10px] text-slate-400 font-semibold flex justify-between border-t pt-2">
                <span>Último sync:</span>
                <span className="font-mono">{new Date(lastSyncAt).toLocaleString()}</span>
              </div>
            )}
          </div>

          <div className="bg-white border rounded-xl p-5 shadow-sm space-y-4">
            <h3 className="font-bold text-slate-800 text-sm flex items-center gap-2">
              <RefreshCw className="w-4 h-4 text-indigo-600" />
              Sincronización Manual
            </h3>

            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">Ventana de días a importar</label>
                <Select value={syncDays.toString()} onValueChange={(v) => setSyncDays(parseInt(v, 10))}>
                  <SelectTrigger className="rounded-xl border-slate-200 h-9 text-xs bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="z-[110]">
                    <SelectItem value="1">Último día</SelectItem>
                    <SelectItem value="7">Últimos 7 días</SelectItem>
                    <SelectItem value="15">Últimos 15 días</SelectItem>
                    <SelectItem value="30">Últimos 30 días</SelectItem>
                    <SelectItem value="90">Últimos 90 días</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <Button
                type="button"
                onClick={handleSyncNow}
                disabled={syncingOrders || !isActive}
                className="w-full bg-slate-800 hover:bg-slate-900 text-white font-bold text-xs gap-1.5 h-9"
              >
                {syncingOrders ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Sincronizando...
                  </>
                ) : (
                  <>
                    <RefreshCw className="w-3.5 h-3.5" />
                    Importar Ventas Ahora
                  </>
                )}
              </Button>

              {syncResult && (
                <div className="bg-indigo-50/50 border border-indigo-100 rounded-xl p-3 flex gap-2 text-xs text-indigo-900 font-semibold">
                  <Info className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                  <span>{syncResult}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function TikTokIntegrationPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center min-h-[400px]">
          <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />
        </div>
      }
    >
      <TikTokIntegrationContent />
    </Suspense>
  );
}

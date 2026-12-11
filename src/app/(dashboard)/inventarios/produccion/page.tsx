"use client";

import React, { useState, useEffect, useMemo } from "react";
import { collection, query, orderBy, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { useAuth } from "@/context/AuthContext";
import {
  Loader2,
  Plus,
  Factory,
  Search,
  Eye,
  X,
  Kanban,
  Layers,
  CheckCircle2,
  Clock,
  PlayCircle,
  ClipboardList,
  Warehouse,
  FileCode2,
  FileText,
  ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import Link from "next/link";
import { formatMoney, getLocalDateString } from "@/lib/utils";
import type { ProductionStage } from "@/app/(dashboard)/catalogos/etapas-produccion/page";

interface ProductionMaterial {
  productId: string;
  variantId: string;
  productName: string;
  quantity: number;
  baseQuantityPerUnit?: number;
  consumptionUnit?: string;
  sheetWidthCm?: number;
  sheetHeightCm?: number;
  sheetAreaCm2?: number;
  designAreaCm2?: number;
  sheetPercentagePerPiece?: number;
  unitCost: number;
  dxfFileName?: string;
  dxfUrl?: string;
  dxfAnalysis?: {
    appliedUnit?: string;
    areaMode?: string;
    netAreaM2?: number;
    boundingAreaM2?: number;
    boundingWidthM?: number;
    boundingHeightM?: number;
  } | null;
}

interface ProductionOrder {
  id: string;
  orderNumber: string;
  orderType?: "catalog" | "custom";
  clientName?: string;
  locationName?: string;
  designName?: string;
  designDescription?: string;
  designImageUrl?: string | null;
  designPdfUrl?: string | null;
  designPdfName?: string | null;
  originWarehouseId: string;
  originWarehouseName?: string;
  destinationWarehouseId: string;
  destinationWarehouseName?: string;
  warehouseName?: string;
  finishedProduct: string;
  finishedProductId: string;
  finishedVariantId: string;
  finishedSku?: string;
  finishedQuantity: number;
  unitCostProduced?: number;
  costPerProducedUnit?: number;
  totalCost: number;
  totalMaterialsCost?: number;
  createdAt: string;
  createdBy: string;
  notes?: string;
  stageId?: string | null;
  status: string;
  materialsDeducted?: boolean;
  finishedProductAdded?: boolean;
  materials: ProductionMaterial[];
}

interface WarehouseItem {
  id: string;
  name: string;
}

export default function OrdenesProduccionPage() {
  const { companyId } = useAuth();
  const [orders, setOrders] = useState<ProductionOrder[]>([]);
  const [stages, setStages] = useState<ProductionStage[]>([]);
  const [warehouses, setWarehouses] = useState<WarehouseItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters
  const [searchQuery, setSearchQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [stageFilter, setStageFilter] = useState("all");
  const [warehouseFilter, setWarehouseFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState("all");

  // Detail modal
  const [selectedOrder, setSelectedOrder] = useState<ProductionOrder | null>(null);

  useEffect(() => {
    if (!companyId) return;

    const unsubStages = onSnapshot(
      query(collection(db, "companies", companyId, "production_stages"), orderBy("order", "asc")),
      (snap) => {
        setStages(snap.docs.map((d) => ({ id: d.id, ...d.data() } as ProductionStage)));
      }
    );

    const unsubWarehouses = onSnapshot(
      query(collection(db, "companies", companyId, "warehouses")),
      (snap) => {
        setWarehouses(
          snap.docs.map((d) => ({
            id: d.id,
            name: String(d.data().name || "Almacén"),
          }))
        );
      }
    );

    const unsubOrders = onSnapshot(
      query(collection(db, "companies", companyId, "production_orders"), orderBy("createdAt", "desc")),
      (snap) => {
        setOrders(snap.docs.map((d) => ({ id: d.id, ...d.data() } as ProductionOrder)));
        setLoading(false);
      }
    );

    return () => {
      unsubStages();
      unsubWarehouses();
      unsubOrders();
    };
  }, [companyId]);

  const stageMap = useMemo(() => {
    const map = new Map<string, ProductionStage>();
    for (const s of stages) map.set(s.id, s);
    return map;
  }, [stages]);

  const warehouseMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of warehouses) map.set(w.id, w.name);
    return map;
  }, [warehouses]);

  const getOrderOriginName = (order: ProductionOrder) =>
    order.originWarehouseName || warehouseMap.get(order.originWarehouseId) || "N/A";

  const getOrderDestinationName = (order: ProductionOrder) =>
    order.destinationWarehouseName ||
    order.warehouseName ||
    warehouseMap.get(order.destinationWarehouseId) ||
    "N/A";

  const filteredOrders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const todayStr = getLocalDateString(new Date());
    const now = new Date();
    const monthPrefix = todayStr.slice(0, 7);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgoStr = getLocalDateString(thirtyDaysAgo);

    return orders.filter((order) => {
      if (q) {
        const matchesText =
          (order.orderNumber || "").toLowerCase().includes(q) ||
          (order.finishedProduct || "").toLowerCase().includes(q) ||
          (order.clientName || "").toLowerCase().includes(q) ||
          (order.finishedSku || "").toLowerCase().includes(q) ||
          (order.notes || "").toLowerCase().includes(q) ||
          (order.createdBy || "").toLowerCase().includes(q);
        if (!matchesText) return false;
      }

      if (typeFilter !== "all") {
        const effectiveType = order.orderType || "catalog";
        if (effectiveType !== typeFilter) return false;
      }

      if (statusFilter !== "all" && order.status !== statusFilter) {
        return false;
      }

      if (stageFilter !== "all") {
        if (stageFilter === "backlog") {
          if (order.stageId) return false;
        } else if (order.stageId !== stageFilter) {
          return false;
        }
      }

      if (warehouseFilter !== "all") {
        if (
          order.originWarehouseId !== warehouseFilter &&
          order.destinationWarehouseId !== warehouseFilter
        ) {
          return false;
        }
      }

      if (dateFilter !== "all") {
        const orderDate = order.createdAt ? getLocalDateString(new Date(order.createdAt)) : "";
        if (dateFilter === "today" && orderDate !== todayStr) return false;
        if (dateFilter === "this_month" && !orderDate.startsWith(monthPrefix)) return false;
        if (dateFilter === "last_30_days" && orderDate < thirtyDaysAgoStr) return false;
      }

      return true;
    });
  }, [orders, searchQuery, typeFilter, statusFilter, stageFilter, warehouseFilter, dateFilter]);

  const stats = useMemo(() => {
    const total = orders.length;
    const porIniciar = orders.filter((o) => o.status === "Por Iniciar").length;
    const enProceso = orders.filter((o) => o.status === "En Proceso").length;
    const completadas = orders.filter((o) => o.status === "Completado").length;
    return { total, porIniciar, enProceso, completadas };
  }, [orders]);

  const hasActiveFilters =
    searchQuery.trim() !== "" ||
    typeFilter !== "all" ||
    statusFilter !== "all" ||
    stageFilter !== "all" ||
    warehouseFilter !== "all" ||
    dateFilter !== "all";

  const clearFilters = () => {
    setSearchQuery("");
    setTypeFilter("all");
    setStatusFilter("all");
    setStageFilter("all");
    setWarehouseFilter("all");
    setDateFilter("all");
  };

  const renderStatusBadge = (status: string) => {
    if (status === "Completado") {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
          <CheckCircle2 className="w-3 h-3" />
          Completado
        </span>
      );
    }
    if (status === "En Proceso") {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
          <PlayCircle className="w-3 h-3" />
          En Proceso
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-slate-100 text-slate-700 border border-slate-200">
        <Clock className="w-3 h-3" />
        {status || "Por Iniciar"}
      </span>
    );
  };

  const renderStageBadge = (stageId?: string | null) => {
    if (!stageId) {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600">
          <span className="w-2 h-2 rounded-full bg-slate-400" />
          Por Iniciar
        </span>
      );
    }
    const stage = stageMap.get(stageId);
    if (!stage) {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600">
          Etapa eliminada
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-white text-slate-800 border border-slate-200 shadow-xs">
        <span
          className="w-2 h-2 rounded-full shrink-0"
          style={{ backgroundColor: stage.color || "#6366f1" }}
        />
        {stage.name}
      </span>
    );
  };

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-16">
      {/* Cabecera */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight flex items-center gap-2.5">
            <Factory className="w-7 h-7 text-indigo-600" />
            Órdenes de Producción
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Listado general de órdenes de manufactura, materias primas, costos y avance por etapa.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link href="/inventarios/produccion/factoryflow">
            <Button variant="outline" className="gap-2">
              <Kanban className="w-4 h-4 text-indigo-600" />
              FactoryFlow
            </Button>
          </Link>
          <Link href="/inventarios/produccion/formulas">
            <Button variant="outline" className="gap-2">
              <Layers className="w-4 h-4" />
              Fórmulas (BOM)
            </Button>
          </Link>
          <Link href="/inventarios/produccion/nueva">
            <Button className="gap-2 bg-indigo-600 hover:bg-indigo-700">
              <Plus className="w-4 h-4" />
              Nueva Orden
            </Button>
          </Link>
        </div>
      </div>

      {/* Tarjetas KPI */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
              Total Órdenes
            </p>
            <p className="text-2xl font-black text-slate-900 mt-0.5">{stats.total}</p>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-100 text-slate-700">
            <ClipboardList className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
              Por Iniciar
            </p>
            <p className="text-2xl font-black text-slate-700 mt-0.5">{stats.porIniciar}</p>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-100 text-slate-600">
            <Clock className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white p-4 rounded-xl border border-indigo-100 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-indigo-600">
              En Proceso
            </p>
            <p className="text-2xl font-black text-indigo-700 mt-0.5">{stats.enProceso}</p>
          </div>
          <div className="p-2.5 rounded-xl bg-indigo-50 text-indigo-600">
            <PlayCircle className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white p-4 rounded-xl border border-emerald-100 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-emerald-600">
              Completadas
            </p>
            <p className="text-2xl font-black text-emerald-700 mt-0.5">{stats.completadas}</p>
          </div>
          <div className="p-2.5 rounded-xl bg-emerald-50 text-emerald-600">
            <CheckCircle2 className="w-5 h-5" />
          </div>
        </div>
      </div>

      {/* Barra de Filtros */}
      <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="relative lg:col-span-2">
            <Search className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
            <Input
              placeholder="Buscar folio, producto terminado, notas o usuario..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-9 h-9 text-sm"
            />
          </div>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-indigo-500"
          >
            <option value="all">Tipo: Todos</option>
            <option value="catalog">Catálogo (BOM)</option>
            <option value="custom">Personalizado (DXF)</option>
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-indigo-500"
          >
            <option value="all">Estatus: Todos</option>
            <option value="Por Iniciar">Por Iniciar</option>
            <option value="En Proceso">En Proceso</option>
            <option value="Completado">Completado</option>
          </select>

          <select
            value={stageFilter}
            onChange={(e) => setStageFilter(e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-indigo-500"
          >
            <option value="all">Etapa: Todas</option>
            <option value="backlog">Por Iniciar (Sin etapa)</option>
            {stages.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>

          <select
            value={warehouseFilter}
            onChange={(e) => setWarehouseFilter(e.target.value)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-indigo-500"
          >
            <option value="all">Almacén: Todos</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: "all", label: "Todas las fechas" },
              { id: "today", label: "Hoy" },
              { id: "this_month", label: "Este mes" },
              { id: "last_30_days", label: "Últimos 30 días" },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setDateFilter(opt.id)}
                className={`px-2.5 py-1 rounded-full text-xs font-semibold transition ${
                  dateFilter === opt.id
                    ? "bg-indigo-600 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span>
              Mostrando <strong>{filteredOrders.length}</strong> de{" "}
              <strong>{orders.length}</strong> órdenes
            </span>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex items-center gap-1 text-indigo-600 hover:text-indigo-800 font-semibold"
              >
                <X className="w-3.5 h-3.5" />
                Limpiar filtros
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Tabla de Órdenes */}
      {filteredOrders.length === 0 ? (
        <div className="bg-white border border-dashed rounded-xl p-10 text-center space-y-3">
          <Factory className="w-10 h-10 text-slate-300 mx-auto" />
          <p className="text-sm font-semibold text-slate-700">
            {orders.length === 0
              ? "Aún no hay órdenes de producción registradas."
              : "No hay órdenes que coincidan con los filtros seleccionados."}
          </p>
          {orders.length === 0 ? (
            <Link href="/inventarios/produccion/nueva">
              <Button className="gap-2 bg-indigo-600 hover:bg-indigo-700 mt-2">
                <Plus className="w-4 h-4" />
                Crear Primera Orden
              </Button>
            </Link>
          ) : (
            <Button variant="outline" size="sm" onClick={clearFilters}>
              Restablecer filtros
            </Button>
          )}
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow className="bg-slate-50/80">
                <TableHead className="font-bold">Folio</TableHead>
                <TableHead className="font-bold">Fecha</TableHead>
                <TableHead className="font-bold">Producto Terminado</TableHead>
                <TableHead className="font-bold text-right">Cantidad</TableHead>
                <TableHead className="font-bold hidden md:table-cell">Almacenes</TableHead>
                <TableHead className="font-bold">Etapa</TableHead>
                <TableHead className="font-bold">Estatus</TableHead>
                <TableHead className="font-bold text-right">Costo Total</TableHead>
                <TableHead className="text-right font-bold">Detalle</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredOrders.map((order) => (
                <TableRow
                  key={order.id}
                  onClick={() => setSelectedOrder(order)}
                  className="cursor-pointer hover:bg-slate-50/90 transition-colors"
                >
                  <TableCell className="font-bold text-indigo-700 whitespace-nowrap">
                    {order.orderNumber}
                  </TableCell>
                  <TableCell className="text-xs text-slate-600 whitespace-nowrap">
                    {order.createdAt
                      ? new Date(order.createdAt).toLocaleDateString("es-MX", {
                          day: "2-digit",
                          month: "short",
                          year: "numeric",
                        })
                      : "—"}
                  </TableCell>
                  <TableCell className="font-medium text-slate-900 max-w-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="truncate">{order.finishedProduct}</span>
                      {order.orderType === "custom" && (
                        <Badge className="text-[10px] px-1.5 py-0 bg-indigo-100 text-indigo-700 hover:bg-indigo-100 border-indigo-200 shrink-0">
                          Personalizado
                        </Badge>
                      )}
                    </div>
                    {order.orderType === "custom" && (
                      <div className="flex items-center gap-2 text-[11px] text-slate-500 truncate mt-0.5">
                        <span className="truncate">
                          {order.clientName ? `${order.clientName}` : ""}
                          {order.finishedSku ? ` • ${order.finishedSku}` : ""}
                        </span>
                        {order.designPdfUrl && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded bg-red-50 text-red-700 border border-red-200 text-[10px] font-semibold shrink-0">
                            <FileText className="w-2.5 h-2.5" /> PDF
                          </span>
                        )}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-right font-bold text-slate-800 whitespace-nowrap">
                    {order.finishedQuantity} uds
                  </TableCell>
                  <TableCell className="hidden md:table-cell text-xs text-slate-600">
                    <span className="inline-flex items-center gap-1">
                      <Warehouse className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      {getOrderOriginName(order)} → {getOrderDestinationName(order)}
                    </span>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {renderStageBadge(order.stageId)}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {renderStatusBadge(order.status)}
                  </TableCell>
                  <TableCell className="text-right font-bold text-slate-900 whitespace-nowrap">
                    {formatMoney(order.totalCost ?? order.totalMaterialsCost ?? 0)}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedOrder(order);
                      }}
                      className="h-8 px-2 text-indigo-600 hover:text-indigo-800 hover:bg-indigo-50"
                      title="Ver detalle de orden"
                    >
                      <Eye className="w-4 h-4" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {/* Modal de Detalle de Orden */}
      <Dialog
        open={Boolean(selectedOrder)}
        onOpenChange={(open) => {
          if (!open) setSelectedOrder(null);
        }}
      >
        <DialogContent className="max-w-2xl w-[95vw] max-h-[90vh] overflow-y-auto rounded-2xl">
          {selectedOrder && (
            <>
              <DialogHeader>
                <div className="flex items-center justify-between gap-2 pr-6">
                  <DialogTitle className="text-lg font-bold flex items-center gap-2">
                    <Factory className="w-5 h-5 text-indigo-600" />
                    Orden {selectedOrder.orderNumber}
                    {selectedOrder.orderType === "custom" ? (
                      <Badge className="text-[10px] bg-indigo-100 text-indigo-700 hover:bg-indigo-100">
                        Personalizado (DXF)
                      </Badge>
                    ) : (
                      <Badge variant="secondary" className="text-[10px]">
                        Catálogo (BOM)
                      </Badge>
                    )}
                  </DialogTitle>
                  {renderStatusBadge(selectedOrder.status)}
                </div>
                <DialogDescription className="text-xs">
                  Creada el{" "}
                  {selectedOrder.createdAt
                    ? new Date(selectedOrder.createdAt).toLocaleString("es-MX")
                    : "—"}{" "}
                  por {selectedOrder.createdBy || "Usuario"}
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-4 text-xs">
                {selectedOrder.orderType === "custom" && (
                  <div className="flex flex-col sm:flex-row gap-3 p-3.5 rounded-xl border border-indigo-200 bg-indigo-50/40">
                    {selectedOrder.designImageUrl && (
                      <img
                        src={selectedOrder.designImageUrl}
                        alt={selectedOrder.finishedProduct}
                        className="w-20 h-20 rounded-lg object-cover border bg-white shrink-0"
                      />
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 flex-1">
                      <div>
                        <span className="text-[10px] uppercase font-bold text-slate-400">
                          Cliente
                        </span>
                        <p className="font-bold text-slate-900 mt-0.5">
                          {selectedOrder.clientName || "—"}
                        </p>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase font-bold text-slate-400">
                          Sucursal
                        </span>
                        <p className="font-semibold text-slate-800 mt-0.5">
                          {selectedOrder.locationName || "—"}
                        </p>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase font-bold text-slate-400">
                          SKU Generado
                        </span>
                        <p className="font-mono font-bold text-indigo-700 mt-0.5">
                          {selectedOrder.finishedSku || "—"}
                        </p>
                      </div>
                      {selectedOrder.designDescription && (
                        <div className="sm:col-span-3">
                          <span className="text-[10px] uppercase font-bold text-slate-400">
                            Descripción del Diseño
                          </span>
                          <p className="text-slate-700 mt-0.5">
                            {selectedOrder.designDescription}
                          </p>
                        </div>
                      )}
                      {selectedOrder.designPdfUrl && (
                        <div className="sm:col-span-3 pt-1">
                          <a
                            href={selectedOrder.designPdfUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-red-200 text-red-700 hover:bg-red-50 text-xs font-semibold transition-colors"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            Consultar PDF del diseño
                            {selectedOrder.designPdfName
                              ? ` (${selectedOrder.designPdfName})`
                              : ""}
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 p-3.5 rounded-xl border border-slate-100">
                  <div>
                    <span className="text-[10px] uppercase font-bold text-slate-400">
                      Producto Terminado
                    </span>
                    <p className="font-bold text-slate-900 text-sm mt-0.5">
                      {selectedOrder.finishedProduct}
                    </p>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase font-bold text-slate-400">
                      Cantidad / Etapa
                    </span>
                    <div className="flex items-center gap-2 mt-1">
                      <span className="font-bold text-indigo-700 text-sm">
                        {selectedOrder.finishedQuantity} uds
                      </span>
                      {renderStageBadge(selectedOrder.stageId)}
                    </div>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase font-bold text-slate-400">
                      Almacén Origen → Destino
                    </span>
                    <p className="font-semibold text-slate-700 mt-0.5">
                      {getOrderOriginName(selectedOrder)} → {getOrderDestinationName(selectedOrder)}
                    </p>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase font-bold text-slate-400">
                      Costo Total / Unitario
                    </span>
                    <p className="font-bold text-slate-900 mt-0.5">
                      {formatMoney(selectedOrder.totalCost ?? selectedOrder.totalMaterialsCost ?? 0)}{" "}
                      <span className="text-slate-500 font-normal">
                        ({formatMoney(selectedOrder.unitCostProduced ?? selectedOrder.costPerProducedUnit ?? 0)} / ud)
                      </span>
                    </p>
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">
                    Materias Primas ({selectedOrder.materials?.length || 0})
                  </h4>
                  <div className="border rounded-xl overflow-hidden">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-slate-50">
                          <TableHead className="text-xs font-bold">Material</TableHead>
                          <TableHead className="text-xs font-bold text-right">Cantidad</TableHead>
                          <TableHead className="text-xs font-bold text-right">Costo Unit.</TableHead>
                          <TableHead className="text-xs font-bold text-right">Subtotal</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(selectedOrder.materials || []).map((m, idx) => (
                          <TableRow key={`${m.variantId}-${idx}`}>
                            <TableCell className="text-xs font-medium text-slate-800">
                              <div>{m.productName}</div>
                              {m.dxfFileName && (
                                <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-indigo-700">
                                  <FileCode2 className="w-3.5 h-3.5 shrink-0" />
                                  {m.dxfUrl ? (
                                    <a
                                      href={m.dxfUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1 hover:underline font-medium"
                                    >
                                      {m.dxfFileName}
                                      <ExternalLink className="w-3 h-3" />
                                    </a>
                                  ) : (
                                    <span>{m.dxfFileName}</span>
                                  )}
                                  {m.baseQuantityPerUnit !== undefined && (
                                    <span className="text-slate-500">
                                      ({Number(m.baseQuantityPerUnit).toFixed(4)}{" "}
                                      {m.consumptionUnit === "hojas" || m.sheetAreaCm2
                                        ? "hojas/pza"
                                        : "m²/pza"}
                                      {m.sheetPercentagePerPiece
                                        ? ` · ${m.sheetPercentagePerPiece}%`
                                        : ""}
                                      )
                                    </span>
                                  )}
                                  {m.designAreaCm2 && m.sheetAreaCm2 ? (
                                    <span className="text-slate-500">
                                      [{Number(m.designAreaCm2).toLocaleString("es-MX")} cm² / hoja{" "}
                                      {m.sheetWidthCm}×{m.sheetHeightCm} cm]
                                    </span>
                                  ) : null}
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="text-xs text-right font-semibold">
                              {m.quantity}
                              {m.consumptionUnit === "hojas" || m.sheetAreaCm2
                                ? " hojas"
                                : ""}
                            </TableCell>
                            <TableCell className="text-xs text-right text-slate-600">
                              {formatMoney(m.unitCost || 0)}
                            </TableCell>
                            <TableCell className="text-xs text-right font-bold">
                              {formatMoney((m.quantity || 0) * (m.unitCost || 0))}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>

                {selectedOrder.notes && (
                  <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-3">
                    <span className="text-[10px] uppercase font-bold text-amber-700">Notas</span>
                    <p className="text-slate-800 mt-0.5 whitespace-pre-wrap">
                      {selectedOrder.notes}
                    </p>
                  </div>
                )}
              </div>

              <DialogFooter className="gap-2 sm:gap-2">
                <Link href="/inventarios/produccion/factoryflow">
                  <Button variant="outline" className="gap-2">
                    <Kanban className="w-4 h-4 text-indigo-600" />
                    Abrir en FactoryFlow
                  </Button>
                </Link>
                <Button variant="ghost" onClick={() => setSelectedOrder(null)}>
                  Cerrar
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

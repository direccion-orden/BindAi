"use client";

import { useState, useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  collection,
  query,
  orderBy,
  onSnapshot,
  doc,
  getDoc,
  writeBatch,
} from "firebase/firestore";
import { ref, uploadBytes, getDownloadURL } from "firebase/storage";
import { db, storage } from "@/lib/firebase/client";
import { useAuth } from "@/context/AuthContext";
import { getNextSequence } from "@/lib/firebase/counters";
import { ShopifyProduct } from "@/types/product";
import {
  analyzeParsedDxf,
  parseDxfDocument,
  ParsedDxfDocument,
  DxfAnalysisResult,
  DxfUnit,
  DXF_UNIT_LABELS,
  DEFAULT_SHEET_WIDTH_CM,
  DEFAULT_SHEET_HEIGHT_CM,
  m2ToCm2,
  calculateSheetConsumption,
  snapNearWholeQuantity,
} from "@/lib/production/dxfAnalyzer";
import {
  extractClientInitials,
  generateCustomProductSku,
} from "@/lib/production/customSku";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  CardDescription,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  ArrowLeft,
  Save,
  Package,
  Search,
  Trash2,
  Warehouse,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Sparkles,
  FileCode2,
  ImagePlus,
  Ruler,
  Layers,
  X,
  Building2,
  User,
  FileText,
  ExternalLink,
} from "lucide-react";

type OrderType = "catalog" | "custom";
type DxfAreaMode = "net" | "bounding";

interface WarehouseItem {
  id: string;
  name: string;
  isMain?: boolean;
}

interface ClientItem {
  id: string;
  name: string;
  commercialName?: string;
}

interface LocationItem {
  id: string;
  name: string;
}

interface ProductionStage {
  id: string;
  name: string;
  color: string;
  order: number;
  isFinal?: boolean;
}

interface FormulaDoc {
  id: string;
  finishedProductId: string;
  finishedVariantId: string;
  finishedQuantity: number;
  materials: {
    productId: string;
    variantId: string;
    productName: string;
    variantTitle: string;
    quantity: number;
  }[];
}

interface SelectedMaterial {
  productId: string;
  variantId: string;
  productName: string;
  variantTitle: string;
  quantity: number;
  currentCost: number;
  currentStock: number;
  baseQuantityPerUnit?: number;
  // Custom DXF + Sheet consumption fields
  sheetWidthCm?: number;
  sheetHeightCm?: number;
  hasCatalogSheetDimensions?: boolean;
  exactSheetFraction?: number;
  sheetPercentagePerPiece?: number;
  designAreaCm2?: number;
  dxfFile?: File | null;
  dxfFileName?: string;
  parsedDoc?: ParsedDxfDocument | null;
  dxfAnalysis?: DxfAnalysisResult | null;
  dxfUnitOverride?: DxfUnit;
  dxfAreaMode?: DxfAreaMode;
  dxfExcludedLayers?: string[];
  dxfError?: string | null;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getDxfDesignAreaM2(
  analysis: DxfAnalysisResult,
  mode: DxfAreaMode
): number {
  return mode === "bounding" ? analysis.boundingAreaM2 : analysis.netAreaM2;
}

export default function NuevaOrdenProduccionPage() {
  const { companyId, user } = useAuth();
  const router = useRouter();

  const [orderType, setOrderType] = useState<OrderType>("catalog");

  const [warehouses, setWarehouses] = useState<WarehouseItem[]>([]);
  const [products, setProducts] = useState<ShopifyProduct[]>([]);
  const [stages, setStages] = useState<ProductionStage[]>([]);
  const [formulas, setFormulas] = useState<FormulaDoc[]>([]);
  const [clients, setClients] = useState<ClientItem[]>([]);
  const [locations, setLocations] = useState<LocationItem[]>([]);

  const [originWarehouseId, setOriginWarehouseId] = useState("");
  const [destinationWarehouseId, setDestinationWarehouseId] = useState("");

  // Catalog order state
  const [finishedSearch, setFinishedSearch] = useState("");
  const [finishedProduct, setFinishedProduct] = useState<{
    productId: string;
    variantId: string;
    productName: string;
    variantTitle: string;
    quantity: number;
    currentStock: number;
    image?: string;
  } | null>(null);
  const [activeFormulaNote, setActiveFormulaNote] = useState<string | null>(null);

  // Custom order state (single design per order)
  const [clientName, setClientName] = useState("");
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [showClientSuggestions, setShowClientSuggestions] = useState(false);

  const [locationId, setLocationId] = useState("");
  const [customLocationName, setCustomLocationName] = useState("");

  const [designName, setDesignName] = useState("");
  const [designDescription, setDesignDescription] = useState("");
  const [customQuantity, setCustomQuantity] = useState<number>(1);
  const [designImageFile, setDesignImageFile] = useState<File | null>(null);
  const [designImagePreview, setDesignImagePreview] = useState<string | null>(null);
  const [designPdfFile, setDesignPdfFile] = useState<File | null>(null);
  const [designPdfPreviewUrl, setDesignPdfPreviewUrl] = useState<string | null>(null);
  const [designPdfError, setDesignPdfError] = useState<string | null>(null);

  // Materials shared between both modes
  const [materialSearch, setMaterialSearch] = useState("");
  const [materials, setMaterials] = useState<SelectedMaterial[]>([]);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!companyId) return;

    const unsubW = onSnapshot(
      collection(db, "companies", companyId, "warehouses"),
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...d.data(),
        })) as WarehouseItem[];
        setWarehouses(list);
        const main = list.find((w) => w.isMain) || list[0];
        if (main) {
          setOriginWarehouseId((prev) => prev || main.id);
          setDestinationWarehouseId((prev) => prev || main.id);
        }
      }
    );

    const unsubP = onSnapshot(
      collection(db, "companies", companyId, "products"),
      (snap) => {
        setProducts(
          snap.docs.map((d) => ({ id: d.id, ...d.data() })) as ShopifyProduct[]
        );
      }
    );

    const unsubF = onSnapshot(
      collection(db, "companies", companyId, "production_formulas"),
      (snap) => {
        setFormulas(
          snap.docs.map((d) => ({ id: d.id, ...d.data() })) as FormulaDoc[]
        );
      }
    );

    const unsubC = onSnapshot(
      collection(db, "companies", companyId, "clients"),
      (snap) => {
        const list = snap.docs.map((d) => {
          const data = d.data() as Record<string, unknown>;
          return {
            id: d.id,
            name: String(data.name || "Cliente sin nombre"),
            commercialName: data.commercialName
              ? String(data.commercialName)
              : undefined,
          };
        });
        list.sort((a, b) => a.name.localeCompare(b.name, "es"));
        setClients(list);
      }
    );

    const unsubL = onSnapshot(
      collection(db, "companies", companyId, "locations"),
      (snap) => {
        const list = snap.docs.map((d) => {
          const data = d.data() as Record<string, unknown>;
          return {
            id: d.id,
            name: String(data.name || data.Name || "Sucursal sin nombre"),
          };
        });
        list.sort((a, b) => a.name.localeCompare(b.name, "es"));
        setLocations(list);
        if (list.length > 0) {
          setLocationId((prev) => prev || list[0].id);
        } else {
          setLocationId((prev) => prev || "__custom__");
        }
      }
    );

    let fallbackStages: ProductionStage[] = [];
    const loadLegacyStages = async () => {
      try {
        const stagesRef = doc(db, "companies", companyId, "settings", "production");
        const snap = await getDoc(stagesRef);
        if (snap.exists() && Array.isArray(snap.data().stages)) {
          fallbackStages = snap.data().stages;
        }
      } catch {
        // Ignore legacy settings read errors
      }
    };

    let unsubStages: (() => void) | undefined;
    loadLegacyStages().then(() => {
      unsubStages = onSnapshot(
        query(
          collection(db, "companies", companyId, "production_stages"),
          orderBy("order", "asc")
        ),
        (snap) => {
          const list = snap.docs.map((d) => ({
            id: d.id,
            ...d.data(),
          })) as ProductionStage[];
          setStages(list.length > 0 ? list : fallbackStages);
          setLoading(false);
        },
        () => {
          setStages(fallbackStages);
          setLoading(false);
        }
      );
    });

    return () => {
      unsubW();
      unsubP();
      unsubF();
      unsubC();
      unsubL();
      if (unsubStages) unsubStages();
    };
  }, [companyId]);

  // Revoke object URLs on unmount or file change
  useEffect(() => {
    return () => {
      if (designImagePreview) {
        URL.revokeObjectURL(designImagePreview);
      }
    };
  }, [designImagePreview]);

  useEffect(() => {
    return () => {
      if (designPdfPreviewUrl) {
        URL.revokeObjectURL(designPdfPreviewUrl);
      }
    };
  }, [designPdfPreviewUrl]);

  // Keep inventory stock synchronized with selected warehouses
  useEffect(() => {
    if (products.length === 0) return;

    if (finishedProduct && destinationWarehouseId) {
      const prod = products.find((p) => p.id === finishedProduct.productId);
      const vari = prod?.variants.find((v) => v.id === finishedProduct.variantId);
      const inv = vari?.inventoryByWarehouse || {};
      setFinishedProduct((prev) =>
        prev ? { ...prev, currentStock: inv[destinationWarehouseId] || 0 } : null
      );
    }

    if (originWarehouseId) {
      setMaterials((prev) =>
        prev.map((m) => {
          const prod = products.find((p) => p.id === m.productId);
          const vari = prod?.variants.find((v) => v.id === m.variantId);
          const inv = vari?.inventoryByWarehouse || {};
          return { ...m, currentStock: inv[originWarehouseId] || 0 };
        })
      );
    }
  }, [originWarehouseId, destinationWarehouseId, products]);

  const handleOrderTypeChange = (nextType: OrderType) => {
    if (nextType === orderType) return;
    setOrderType(nextType);
    setError(null);
    setMaterials([]);
    setMaterialSearch("");
    setActiveFormulaNote(null);
  };

  const filteredFinishedProducts = products
    .filter(
      (p) =>
        p.inventoryRole === "PRODUCTO" ||
        p.inventoryRole === "AMBOS" ||
        !p.inventoryRole
    )
    .filter(
      (p) =>
        p.title.toLowerCase().includes(finishedSearch.toLowerCase()) ||
        p.variants.some((v) =>
          v.sku?.toLowerCase().includes(finishedSearch.toLowerCase())
        )
    )
    .slice(0, 6);

  const filteredMaterials = products
    .filter(
      (p) =>
        p.inventoryRole === "MATERIA_PRIMA" ||
        p.inventoryRole === "AMBOS" ||
        !p.inventoryRole
    )
    .filter(
      (p) =>
        p.title.toLowerCase().includes(materialSearch.toLowerCase()) ||
        p.variants.some((v) =>
          v.sku?.toLowerCase().includes(materialSearch.toLowerCase())
        )
    )
    .slice(0, 8);

  const filteredClients = useMemo(() => {
    const q = clientName.trim().toLowerCase();
    if (!q) return clients.slice(0, 6);
    return clients
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.commercialName?.toLowerCase().includes(q)
      )
      .slice(0, 6);
  }, [clients, clientName]);

  const effectiveLocationName = useMemo(() => {
    if (locationId === "__custom__") return customLocationName.trim();
    return locations.find((l) => l.id === locationId)?.name || "";
  }, [locationId, locations, customLocationName]);

  const previewSku = useMemo(() => {
    if (!clientName.trim()) return "CLI-PROD-XXXXX";
    return `${extractClientInitials(clientName)}-PROD-XXXXX`;
  }, [clientName]);

  const handleSelectFinished = (
    product: ShopifyProduct,
    variant: ShopifyProduct["variants"][number]
  ) => {
    const inv = variant.inventoryByWarehouse || {};
    const stock = destinationWarehouseId ? inv[destinationWarehouseId] || 0 : 0;

    setFinishedProduct({
      productId: product.id,
      variantId: variant.id,
      productName: product.title,
      variantTitle: variant.title !== "Default Title" ? variant.title : "",
      quantity: 1,
      currentStock: stock,
      image: product.images?.[0]?.src,
    });
    setFinishedSearch("");
    setActiveFormulaNote(null);

    const matchingFormula = formulas.find(
      (f) => f.finishedProductId === product.id && f.finishedVariantId === variant.id
    );

    if (matchingFormula) {
      const fQty = matchingFormula.finishedQuantity || 1;
      const preloadedMaterials: SelectedMaterial[] = matchingFormula.materials.map(
        (m) => {
          const prod = products.find((p) => p.id === m.productId);
          const vari = prod?.variants.find((v) => v.id === m.variantId);
          const mInv = vari?.inventoryByWarehouse || {};
          const mStock = originWarehouseId ? mInv[originWarehouseId] || 0 : 0;
          const basePerUnit = m.quantity / fQty;
          return {
            productId: m.productId,
            variantId: m.variantId,
            productName: m.productName,
            variantTitle: m.variantTitle,
            quantity: snapNearWholeQuantity(basePerUnit),
            baseQuantityPerUnit: basePerUnit,
            currentCost: vari?.cost || 0,
            currentStock: mStock,
          };
        }
      );

      setMaterials(preloadedMaterials);
      setActiveFormulaNote(
        "Fórmula (BOM) cargada automáticamente. Si cambias la cantidad a producir, los insumos escalarán proporcionalmente."
      );
    }
  };

  const handleAddMaterial = (
    product: ShopifyProduct,
    variant: ShopifyProduct["variants"][number]
  ) => {
    if (!materials.some((m) => m.variantId === variant.id)) {
      const inv = variant.inventoryByWarehouse || {};
      const stock = originWarehouseId ? inv[originWarehouseId] || 0 : 0;

      if (orderType === "custom") {
        const hasCatalogDims =
          Number(product.sheetWidthCm) > 0 && Number(product.sheetHeightCm) > 0;
        const initWidthCm = hasCatalogDims
          ? Number(product.sheetWidthCm)
          : DEFAULT_SHEET_WIDTH_CM;
        const initHeightCm = hasCatalogDims
          ? Number(product.sheetHeightCm)
          : DEFAULT_SHEET_HEIGHT_CM;

        setMaterials((prev) => [
          ...prev,
          {
            productId: product.id,
            variantId: variant.id,
            productName: product.title,
            variantTitle: variant.title !== "Default Title" ? variant.title : "",
            quantity: 0,
            baseQuantityPerUnit: 0,
            exactSheetFraction: 0,
            sheetPercentagePerPiece: 0,
            designAreaCm2: 0,
            sheetWidthCm: initWidthCm,
            sheetHeightCm: initHeightCm,
            hasCatalogSheetDimensions: hasCatalogDims,
            currentCost: variant.cost || 0,
            currentStock: stock,
            dxfFile: null,
            dxfFileName: "",
            parsedDoc: null,
            dxfAnalysis: null,
            dxfAreaMode: "net",
            dxfExcludedLayers: [],
            dxfError: null,
          },
        ]);
      } else {
        const pieceQty =
          finishedProduct && finishedProduct.quantity > 0
            ? finishedProduct.quantity
            : 1;
        setMaterials((prev) => [
          ...prev,
          {
            productId: product.id,
            variantId: variant.id,
            productName: product.title,
            variantTitle: variant.title !== "Default Title" ? variant.title : "",
            quantity: 1,
            currentCost: variant.cost || 0,
            currentStock: stock,
            baseQuantityPerUnit: 1 / pieceQty,
          },
        ]);
      }
    }
    setMaterialSearch("");
  };

  const updateMaterialQuantity = (variantId: string, value: number) => {
    const pieceQty =
      orderType === "custom"
        ? Math.max(1, customQuantity)
        : finishedProduct && finishedProduct.quantity > 0
          ? finishedProduct.quantity
          : 1;

    setMaterials((prev) =>
      prev.map((m) => {
        if (m.variantId !== variantId) return m;
        const newQty = Math.max(0, round4(value));
        const newBase = round4(newQty / pieceQty);
        return { ...m, quantity: newQty, baseQuantityPerUnit: newBase };
      })
    );
  };

  const updateMaterialPerPiece = (variantId: string, perPieceValue: number) => {
    const cleanPerPiece = Math.max(0, round4(perPieceValue));
    const pieceQty = Math.max(1, customQuantity);
    setMaterials((prev) =>
      prev.map((m) =>
        m.variantId === variantId
          ? {
              ...m,
              baseQuantityPerUnit: cleanPerPiece,
              exactSheetFraction: cleanPerPiece,
              sheetPercentagePerPiece: Math.round(cleanPerPiece * 100 * 100) / 100,
              quantity: round4(cleanPerPiece * pieceQty),
            }
          : m
      )
    );
  };

  const handleFinishedQuantityChange = (val: string) => {
    const newQuantity = Math.max(1, parseInt(val, 10) || 1);
    setFinishedProduct((prev) =>
      prev ? { ...prev, quantity: newQuantity } : null
    );
    setMaterials((prev) =>
      prev.map((m) => ({
        ...m,
        quantity: m.baseQuantityPerUnit
          ? snapNearWholeQuantity(m.baseQuantityPerUnit * newQuantity)
          : m.quantity,
      }))
    );
  };

  const handleCustomQuantityChange = (val: string) => {
    const newQuantity = Math.max(1, parseInt(val, 10) || 1);
    setCustomQuantity(newQuantity);
    setMaterials((prev) =>
      prev.map((m) => {
        const perPieceRatio = m.exactSheetFraction ?? m.baseQuantityPerUnit ?? 0;
        return {
          ...m,
          quantity: snapNearWholeQuantity(perPieceRatio * newQuantity),
        };
      })
    );
  };

  const handleDxfUpload = async (variantId: string, file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".dxf")) {
      setMaterials((prev) =>
        prev.map((m) =>
          m.variantId === variantId
            ? { ...m, dxfError: "El archivo debe tener extensión .dxf" }
            : m
        )
      );
      return;
    }

    try {
      const content = await file.text();
      const parsedDoc = parseDxfDocument(content);
      const initialUnit: DxfUnit =
        parsedDoc.detectedUnit === "unitless" ? "mm" : parsedDoc.detectedUnit;
      const analysis = analyzeParsedDxf(parsedDoc, {
        unitOverride: initialUnit,
        excludedLayers: [],
      });

      const defaultAreaMode: DxfAreaMode =
        analysis.closedLoopCount > 0 ? "net" : "bounding";
      const areaM2 = getDxfDesignAreaM2(analysis, defaultAreaMode);

      setMaterials((prev) =>
        prev.map((m) => {
          if (m.variantId !== variantId) return m;
          const sheetW = m.sheetWidthCm ?? DEFAULT_SHEET_WIDTH_CM;
          const sheetH = m.sheetHeightCm ?? DEFAULT_SHEET_HEIGHT_CM;
          const sheetCalc = calculateSheetConsumption({
            designAreaM2: areaM2,
            sheetWidthCm: sheetW,
            sheetHeightCm: sheetH,
            pieceQuantity: Math.max(1, customQuantity),
          });
          const exactFrac =
            sheetCalc.sheetAreaCm2 > 0
              ? sheetCalc.designAreaCm2 / sheetCalc.sheetAreaCm2
              : 0;

          return {
            ...m,
            dxfFile: file,
            dxfFileName: file.name,
            parsedDoc,
            dxfAnalysis: analysis,
            dxfUnitOverride: initialUnit,
            dxfAreaMode: defaultAreaMode,
            dxfExcludedLayers: [],
            dxfError: null,
            designAreaCm2: sheetCalc.designAreaCm2,
            sheetPercentagePerPiece: sheetCalc.sheetPercentagePerPiece,
            exactSheetFraction: exactFrac,
            baseQuantityPerUnit: sheetCalc.sheetFractionPerPiece,
            quantity: sheetCalc.totalSheets,
          };
        })
      );
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "No se pudo analizar el archivo DXF.";
      setMaterials((prev) =>
        prev.map((m) =>
          m.variantId === variantId
            ? {
                ...m,
                dxfFile: null,
                dxfFileName: "",
                parsedDoc: null,
                dxfAnalysis: null,
                dxfError: msg,
              }
            : m
        )
      );
    }
  };

  const recomputeMaterialDxf = (
    variantId: string,
    updates: {
      unitOverride?: DxfUnit;
      areaMode?: DxfAreaMode;
      excludedLayers?: string[];
      sheetWidthCm?: number;
      sheetHeightCm?: number;
    }
  ) => {
    setMaterials((prev) =>
      prev.map((m) => {
        if (m.variantId !== variantId) return m;
        const nextSheetW = updates.sheetWidthCm ?? m.sheetWidthCm ?? DEFAULT_SHEET_WIDTH_CM;
        const nextSheetH = updates.sheetHeightCm ?? m.sheetHeightCm ?? DEFAULT_SHEET_HEIGHT_CM;

        if (!m.parsedDoc) {
          return {
            ...m,
            sheetWidthCm: nextSheetW,
            sheetHeightCm: nextSheetH,
          };
        }

        const nextUnit = updates.unitOverride ?? m.dxfUnitOverride ?? "mm";
        const nextMode = updates.areaMode ?? m.dxfAreaMode ?? "net";
        const nextExcluded = updates.excludedLayers ?? m.dxfExcludedLayers ?? [];

        const nextAnalysis = analyzeParsedDxf(m.parsedDoc, {
          unitOverride: nextUnit,
          excludedLayers: nextExcluded,
        });
        const areaM2 = getDxfDesignAreaM2(nextAnalysis, nextMode);
        const sheetCalc = calculateSheetConsumption({
          designAreaM2: areaM2,
          sheetWidthCm: nextSheetW,
          sheetHeightCm: nextSheetH,
          pieceQuantity: Math.max(1, customQuantity),
        });
        const exactFrac =
          sheetCalc.sheetAreaCm2 > 0
            ? sheetCalc.designAreaCm2 / sheetCalc.sheetAreaCm2
            : 0;

        return {
          ...m,
          sheetWidthCm: nextSheetW,
          sheetHeightCm: nextSheetH,
          dxfAnalysis: nextAnalysis,
          dxfUnitOverride: nextUnit,
          dxfAreaMode: nextMode,
          dxfExcludedLayers: nextExcluded,
          designAreaCm2: sheetCalc.designAreaCm2,
          sheetPercentagePerPiece: sheetCalc.sheetPercentagePerPiece,
          exactSheetFraction: exactFrac,
          baseQuantityPerUnit: sheetCalc.sheetFractionPerPiece,
          quantity: sheetCalc.totalSheets,
        };
      })
    );
  };

  const toggleDxfLayer = (variantId: string, layerName: string) => {
    const mat = materials.find((m) => m.variantId === variantId);
    if (!mat) return;
    const current = mat.dxfExcludedLayers ?? [];
    const next = current.includes(layerName)
      ? current.filter((l) => l !== layerName)
      : [...current, layerName];
    recomputeMaterialDxf(variantId, { excludedLayers: next });
  };

  const clearMaterialDxf = (variantId: string) => {
    setMaterials((prev) =>
      prev.map((m) =>
        m.variantId === variantId
          ? {
              ...m,
              dxfFile: null,
              dxfFileName: "",
              parsedDoc: null,
              dxfAnalysis: null,
              dxfError: null,
              baseQuantityPerUnit: 0,
              quantity: 0,
            }
          : m
      )
    );
  };

  const removeMaterial = (variantId: string) => {
    setMaterials((prev) => prev.filter((m) => m.variantId !== variantId));
  };

  const handleDesignImageChange = (file: File | null) => {
    if (designImagePreview) {
      URL.revokeObjectURL(designImagePreview);
    }
    if (!file) {
      setDesignImageFile(null);
      setDesignImagePreview(null);
      return;
    }
    setDesignImageFile(file);
    setDesignImagePreview(URL.createObjectURL(file));
  };

  const handleDesignPdfChange = (file: File | null) => {
    setDesignPdfError(null);
    if (designPdfPreviewUrl) {
      URL.revokeObjectURL(designPdfPreviewUrl);
    }
    if (!file) {
      setDesignPdfFile(null);
      setDesignPdfPreviewUrl(null);
      return;
    }
    const isPdf =
      file.type === "application/pdf" ||
      file.name.toLowerCase().endsWith(".pdf");
    if (!isPdf) {
      setDesignPdfFile(null);
      setDesignPdfPreviewUrl(null);
      setDesignPdfError("El archivo de consulta debe tener extensión .pdf");
      return;
    }
    setDesignPdfFile(file);
    setDesignPdfPreviewUrl(URL.createObjectURL(file));
  };

  // Totals & Stock check
  const producedQty =
    orderType === "custom"
      ? Math.max(1, customQuantity)
      : finishedProduct?.quantity || 0;

  const totalMaterialsCost = materials.reduce(
    (sum, m) => sum + m.quantity * m.currentCost,
    0
  );
  const costPerProducedUnit =
    producedQty > 0 ? totalMaterialsCost / producedQty : 0;

  const hasInsufficientStock = materials.some(
    (m) => m.quantity > m.currentStock + 1e-9
  );
  const missingCustomDxf =
    orderType === "custom" &&
    materials.some((m) => !m.dxfFile || !m.dxfAnalysis || m.quantity <= 0);

  const canSubmitCustom =
    orderType === "custom" &&
    Boolean(originWarehouseId) &&
    Boolean(destinationWarehouseId) &&
    Boolean(clientName.trim()) &&
    Boolean(effectiveLocationName) &&
    Boolean(designName.trim()) &&
    customQuantity >= 1 &&
    materials.length > 0 &&
    !missingCustomDxf &&
    !hasInsufficientStock &&
    stages.length > 0;

  const canSubmitCatalog =
    orderType === "catalog" &&
    Boolean(originWarehouseId) &&
    Boolean(destinationWarehouseId) &&
    Boolean(finishedProduct) &&
    materials.length > 0 &&
    !hasInsufficientStock &&
    stages.length > 0;

  const handleSave = async () => {
    if (!companyId || !user) return;
    setError(null);

    if (!originWarehouseId || !destinationWarehouseId) {
      setError("Selecciona almacén de origen y almacén de destino.");
      return;
    }
    if (materials.length === 0) {
      setError("Agrega al menos una materia prima para consumir.");
      return;
    }
    if (hasInsufficientStock) {
      setError(
        "Stock insuficiente en el almacén origen para cubrir el consumo de una o más materias primas."
      );
      return;
    }
    if (stages.length === 0) {
      setError(
        "No hay etapas de producción configuradas. Ve a Configuración -> Etapas de Producción."
      );
      return;
    }

    if (orderType === "catalog" && !finishedProduct) {
      setError("Selecciona el producto terminado del catálogo.");
      return;
    }

    if (orderType === "custom") {
      if (!clientName.trim()) {
        setError("Indica el nombre del cliente.");
        return;
      }
      if (!effectiveLocationName) {
        setError("Selecciona o escribe la sucursal.");
        return;
      }
      if (!designName.trim()) {
        setError("Indica el nombre del diseño personalizado.");
        return;
      }
      if (customQuantity < 1) {
        setError("La cantidad de piezas a producir debe ser al menos 1.");
        return;
      }
      if (missingCustomDxf) {
        setError(
          "Cada materia prima de una orden personalizada requiere su plano .dxf analizado y una cantidad mayor a 0."
        );
        return;
      }
    }

    setSaving(true);
    try {
      const sortedStages = [...stages].sort((a, b) => a.order - b.order);
      const firstStage = sortedStages[0];

      const originW = warehouses.find((w) => w.id === originWarehouseId);
      const destW = warehouses.find((w) => w.id === destinationWarehouseId);
      const now = new Date().toISOString();

      const orderRef = doc(
        collection(db, "companies", companyId, "production_orders")
      );
      const orderId = orderRef.id;
      const orderNumber = await getNextSequence(companyId, "produccion");

      const batch = writeBatch(db);

      if (orderType === "custom") {
        const customSku = generateCustomProductSku(clientName, orderNumber);

        // 1. Upload design image and optional reference PDF if attached
        let designImageUrl = "";
        if (designImageFile) {
          const imgPath = `companies/${companyId}/production_orders/${orderId}/design_${Date.now()}_${sanitizeFileName(designImageFile.name)}`;
          const imgRef = ref(storage, imgPath);
          const snap = await uploadBytes(imgRef, designImageFile, {
            contentType: designImageFile.type || "image/png",
          });
          designImageUrl = await getDownloadURL(snap.ref);
        }

        let designPdfUrl = "";
        let designPdfName = "";
        if (designPdfFile) {
          const pdfPath = `companies/${companyId}/production_orders/${orderId}/design_pdf_${Date.now()}_${sanitizeFileName(designPdfFile.name)}`;
          const pdfRef = ref(storage, pdfPath);
          const snap = await uploadBytes(pdfRef, designPdfFile, {
            contentType: "application/pdf",
          });
          designPdfUrl = await getDownloadURL(snap.ref);
          designPdfName = designPdfFile.name;
        }

        // 2. Upload DXF file for each material
        const serializedMaterials = await Promise.all(
          materials.map(async (m) => {
            let dxfUrl = "";
            if (m.dxfFile) {
              const dxfPath = `companies/${companyId}/production_orders/${orderId}/dxf/${m.variantId}_${Date.now()}_${sanitizeFileName(m.dxfFile.name)}`;
              const dxfRef = ref(storage, dxfPath);
              const snap = await uploadBytes(dxfRef, m.dxfFile, {
                contentType: "application/dxf",
              });
              dxfUrl = await getDownloadURL(snap.ref);
            }

            const sw = m.sheetWidthCm ?? DEFAULT_SHEET_WIDTH_CM;
            const sh = m.sheetHeightCm ?? DEFAULT_SHEET_HEIGHT_CM;
            const sheetAreaCm2 = Math.round(sw * sh * 100) / 100;

            return {
              productId: m.productId,
              variantId: m.variantId,
              productName: m.productName,
              variantTitle: m.variantTitle,
              quantity: m.quantity,
              baseQuantityPerUnit: m.baseQuantityPerUnit || 0,
              consumptionUnit: "hojas",
              sheetWidthCm: sw,
              sheetHeightCm: sh,
              sheetAreaCm2,
              designAreaCm2: m.designAreaCm2 || 0,
              sheetPercentagePerPiece: m.sheetPercentagePerPiece || 0,
              unitCost: m.currentCost,
              currentCost: m.currentCost,
              dxfFileName: m.dxfFileName || "",
              dxfUrl,
              dxfAnalysis: m.dxfAnalysis
                ? {
                    detectedUnit: m.dxfAnalysis.detectedUnit,
                    appliedUnit: m.dxfAnalysis.appliedUnit,
                    areaMode: m.dxfAreaMode || "net",
                    excludedLayers: m.dxfExcludedLayers || [],
                    netAreaM2: m.dxfAnalysis.netAreaM2,
                    grossAreaM2: m.dxfAnalysis.grossAreaM2,
                    boundingAreaM2: m.dxfAnalysis.boundingAreaM2,
                    boundingWidthM: m.dxfAnalysis.boundingWidthM,
                    boundingHeightM: m.dxfAnalysis.boundingHeightM,
                    closedLoopCount: m.dxfAnalysis.closedLoopCount,
                    cutoutCount: m.dxfAnalysis.cutoutCount,
                  }
                : null,
            };
          })
        );

        // 3. Create custom finished product linked to destinationWarehouseId (0 stock until final stage)
        const customProductRef = doc(
          collection(db, "companies", companyId, "products")
        );
        const customVariantId =
          typeof crypto !== "undefined" && crypto.randomUUID
            ? crypto.randomUUID()
            : `var_${Date.now()}`;
        const handleSlug = `${
          designName
            .trim()
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || "personalizado"
        }-${orderNumber.toLowerCase()}`;

        batch.set(customProductRef, {
          title: designName.trim(),
          bodyHtml: designDescription.trim(),
          vendor: clientName.trim(),
          productType: "Personalizado",
          handle: handleSlug,
          tags: ["personalizado", "dxf", orderNumber, customSku],
          status: "ACTIVE",
          inventoryRole: "PRODUCTO",
          isService: false,
          isCustomProduct: true,
          customOrderId: orderId,
          customOrderNumber: orderNumber,
          clientId: selectedClientId || null,
          clientName: clientName.trim(),
          locationId: locationId === "__custom__" ? null : locationId || null,
          locationName: effectiveLocationName,
          destinationWarehouseId,
          options: [{ name: "Title", values: ["Default Title"] }],
          variants: [
            {
              id: customVariantId,
              title: "Default Title",
              price: 0,
              cost: Number(costPerProducedUnit.toFixed(4)),
              sku: customSku,
              inventoryQuantity: 0,
              inventoryByWarehouse: {
                [destinationWarehouseId]: 0,
              },
            },
          ],
          images: designImageUrl
            ? [{ src: designImageUrl, alt: designName.trim() }]
            : [],
          designPdfUrl: designPdfUrl || null,
          designPdfName: designPdfName || null,
          createdAt: now,
          updatedAt: now,
        });

        // 4. Create Production Order record
        batch.set(orderRef, {
          id: orderId,
          orderNumber,
          orderType: "custom",
          clientId: selectedClientId || null,
          clientName: clientName.trim(),
          locationId: locationId === "__custom__" ? null : locationId || null,
          locationName: effectiveLocationName,
          designName: designName.trim(),
          designDescription: designDescription.trim(),
          designImageUrl: designImageUrl || null,
          designPdfUrl: designPdfUrl || null,
          designPdfName: designPdfName || null,
          finishedProductId: customProductRef.id,
          finishedVariantId: customVariantId,
          finishedProduct: designName.trim(),
          finishedSku: customSku,
          finishedQuantity: customQuantity,
          originWarehouseId,
          originWarehouseName: originW?.name || "",
          destinationWarehouseId,
          destinationWarehouseName: destW?.name || "",
          materials: serializedMaterials,
          totalCost: totalMaterialsCost,
          totalMaterialsCost,
          unitCostProduced: costPerProducedUnit,
          costPerProducedUnit,
          stageId: null,
          currentStageId: firstStage.id,
          currentStageName: firstStage.name,
          status: "Por Iniciar",
          notes: designDescription.trim() || null,
          materialsDeducted: false,
          productAdded: false,
          createdAt: now,
          updatedAt: now,
          createdBy: user.uid,
        });
      } else if (finishedProduct) {
        batch.set(orderRef, {
          id: orderId,
          orderNumber,
          orderType: "catalog",
          finishedProductId: finishedProduct.productId,
          finishedVariantId: finishedProduct.variantId,
          finishedProduct: `${finishedProduct.productName}${
            finishedProduct.variantTitle
              ? ` (${finishedProduct.variantTitle})`
              : ""
          }`,
          finishedQuantity: finishedProduct.quantity,
          originWarehouseId,
          originWarehouseName: originW?.name || "",
          destinationWarehouseId,
          destinationWarehouseName: destW?.name || "",
          materials: materials.map((m) => ({
            productId: m.productId,
            variantId: m.variantId,
            productName: m.productName,
            variantTitle: m.variantTitle,
            quantity: m.quantity,
            baseQuantityPerUnit:
              m.baseQuantityPerUnit ||
              m.quantity / Math.max(1, finishedProduct.quantity),
            unitCost: m.currentCost,
            currentCost: m.currentCost,
          })),
          totalCost: totalMaterialsCost,
          totalMaterialsCost,
          unitCostProduced: costPerProducedUnit,
          costPerProducedUnit,
          stageId: null,
          currentStageId: firstStage.id,
          currentStageName: firstStage.name,
          status: "Por Iniciar",
          materialsDeducted: false,
          productAdded: false,
          createdAt: now,
          updatedAt: now,
          createdBy: user.uid,
        });
      }

      await batch.commit();
      router.push("/inventarios/produccion");
    } catch (err: unknown) {
      console.error("Error creating production order:", err);
      const message =
        err instanceof Error ? err.message : "Error al crear la orden.";
      setError("Error al crear la orden: " + message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="p-8 flex items-center justify-center min-h-[400px]">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6 animate-in fade-in duration-300">
      <div className="flex items-center gap-4">
        <Button variant="outline" size="icon" asChild>
          <Link href="/inventarios/produccion">
            <ArrowLeft className="w-4 h-4" />
          </Link>
        </Button>
        <div>
          <h1 className="text-3xl font-bold tracking-tight">
            Nueva Orden de Producción
          </h1>
          <p className="text-muted-foreground">
            Elige entre producto de catálogo (BOM) o diseño personalizado con análisis determinista de planos DXF.
          </p>
        </div>
      </div>

      {error && (
        <div className="bg-destructive/15 border border-destructive/30 text-destructive px-4 py-3 rounded-lg flex items-center gap-3 text-sm font-medium">
          <AlertCircle className="w-5 h-5 shrink-0" />
          {error}
        </div>
      )}

      {/* Order Type Selector */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <button
          type="button"
          onClick={() => handleOrderTypeChange("catalog")}
          className={`text-left p-5 rounded-xl border-2 transition-all flex items-start gap-4 ${
            orderType === "catalog"
              ? "border-primary bg-primary/5 shadow-sm"
              : "border-border hover:border-primary/40 bg-card"
          }`}
        >
          <div
            className={`p-3 rounded-lg shrink-0 ${
              orderType === "catalog"
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground"
            }`}
          >
            <Package className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="font-bold text-base">
                Producto de Catálogo (BOM)
              </span>
              {orderType === "catalog" && (
                <Badge className="text-[10px]">Activo</Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Selecciona un producto terminado existente del catálogo y carga automáticamente su fórmula o lista de insumos.
            </p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => handleOrderTypeChange("custom")}
          className={`text-left p-5 rounded-xl border-2 transition-all flex items-start gap-4 ${
            orderType === "custom"
              ? "border-primary bg-primary/5 shadow-sm"
              : "border-border hover:border-primary/40 bg-card"
          }`}
        >
          <div
            className={`p-3 rounded-lg shrink-0 ${
              orderType === "custom"
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground"
            }`}
          >
            <FileCode2 className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="font-bold text-base">
                Producto Personalizado (DXF)
              </span>
              {orderType === "custom" && (
                <Badge className="text-[10px]">Activo</Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Un diseño por orden. Analiza 1 archivo DXF por materia prima de forma determinista y genera el producto con SKU automático.
            </p>
          </div>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-6">
          {/* Warehouses Selection */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Warehouse className="w-5 h-5 text-primary" />
                1. Almacenes de Movimiento
              </CardTitle>
              <CardDescription>
                Define dónde se descontará la materia prima y dónde ingresará el producto terminado.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  Almacén Origen (Insumos)
                </label>
                <select
                  value={originWarehouseId}
                  onChange={(e) => setOriginWarehouseId(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="">Selecciona almacén...</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} {w.isMain ? "(Principal)" : ""}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  Almacén Destino (Prod. Terminado)
                </label>
                <select
                  value={destinationWarehouseId}
                  onChange={(e) => setDestinationWarehouseId(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="">Selecciona almacén...</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} {w.isMain ? "(Principal)" : ""}
                    </option>
                  ))}
                </select>
              </div>
            </CardContent>
          </Card>

          {/* 2. Finished Product (Catalog) OR Custom Design Details */}
          {orderType === "catalog" ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <Package className="w-5 h-5 text-emerald-500" />
                  2. Producto Terminado a Fabricar
                </CardTitle>
                <CardDescription>
                  El producto que ingresará al inventario al completarse la última etapa.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {finishedProduct ? (
                  <div className="space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 border rounded-xl bg-emerald-500/5 border-emerald-500/20">
                      <div className="flex items-center gap-3">
                        <div className="w-12 h-12 rounded-lg bg-emerald-500/10 flex items-center justify-center border border-emerald-500/20 shrink-0 overflow-hidden">
                          {finishedProduct.image ? (
                            <img
                              src={finishedProduct.image}
                              alt=""
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <Package className="w-6 h-6 text-emerald-600" />
                          )}
                        </div>
                        <div>
                          <div className="font-bold text-base">
                            {finishedProduct.productName}
                          </div>
                          <div className="flex items-center gap-2 text-xs text-muted-foreground">
                            {finishedProduct.variantTitle && (
                              <span>Variante: {finishedProduct.variantTitle} • </span>
                            )}
                            <span>
                              Stock en destino:{" "}
                              <strong className="text-foreground">
                                {finishedProduct.currentStock}
                              </strong>
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <div className="flex flex-col gap-1">
                          <label className="text-[10px] font-bold uppercase text-muted-foreground">
                            Cantidad a producir
                          </label>
                          <Input
                            type="number"
                            min={1}
                            value={finishedProduct.quantity}
                            onChange={(e) =>
                              handleFinishedQuantityChange(e.target.value)
                            }
                            className="w-24 text-center font-bold"
                          />
                        </div>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="text-muted-foreground hover:text-destructive mt-4"
                          onClick={() => {
                            setFinishedProduct(null);
                            setActiveFormulaNote(null);
                          }}
                        >
                          <Trash2 className="w-4 h-4" />
                        </Button>
                      </div>
                    </div>

                    {activeFormulaNote && (
                      <div className="flex items-center gap-2 bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-400 px-3 py-2 rounded-lg text-xs font-medium">
                        <Sparkles className="w-4 h-4 shrink-0" />
                        {activeFormulaNote}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="relative">
                    <Search className="w-4 h-4 text-muted-foreground absolute left-3 top-3" />
                    <Input
                      placeholder="Buscar producto terminado por nombre o SKU..."
                      value={finishedSearch}
                      onChange={(e) => setFinishedSearch(e.target.value)}
                      className="pl-9"
                    />
                    {finishedSearch && (
                      <div className="mt-2 border rounded-xl divide-y max-h-60 overflow-y-auto bg-card shadow-sm">
                        {filteredFinishedProducts.length === 0 ? (
                          <div className="p-4 text-center text-sm text-muted-foreground">
                            No se encontraron productos terminados.
                          </div>
                        ) : (
                          filteredFinishedProducts.map((p) =>
                            p.variants.map((v) => {
                              const hasFormula = formulas.some(
                                (f) =>
                                  f.finishedProductId === p.id &&
                                  f.finishedVariantId === v.id
                              );
                              return (
                                <div
                                  key={v.id}
                                  onClick={() => handleSelectFinished(p, v)}
                                  className="p-3 hover:bg-muted/50 cursor-pointer flex items-center justify-between text-sm transition-colors"
                                >
                                  <div>
                                    <div className="font-semibold flex items-center gap-2">
                                      {p.title}
                                      {hasFormula && (
                                        <span className="inline-flex items-center gap-1 text-[10px] font-bold bg-amber-500/10 text-amber-600 px-2 py-0.5 rounded-full">
                                          <Sparkles className="w-3 h-3" /> Fórmula
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-xs text-muted-foreground">
                                      {v.title !== "Default Title" ? `${v.title} • ` : ""}
                                      SKU: {v.sku || "S/N"}
                                    </div>
                                  </div>
                                  <Badge variant="outline">
                                    Stock:{" "}
                                    {(v.inventoryByWarehouse || {})[
                                      destinationWarehouseId
                                    ] || 0}
                                  </Badge>
                                </div>
                              );
                            })
                          )
                        )}
                      </div>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-lg flex items-center gap-2">
                    <Sparkles className="w-5 h-5 text-primary" />
                    2. Diseño Personalizado (Pieza Única por Orden)
                  </CardTitle>
                  <Badge variant="secondary" className="text-xs font-mono">
                    SKU estimado: {previewSku}
                  </Badge>
                </div>
                <CardDescription>
                  Una orden personalizada fabrica un único diseño. Al completarse la fabricación se dará de alta en el almacén destino.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {/* Client autocomplete / free text */}
                  <div className="space-y-2 relative">
                    <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                      <User className="w-3.5 h-3.5" /> Cliente *
                    </label>
                    <Input
                      placeholder="Escribe o selecciona un cliente..."
                      value={clientName}
                      onFocus={() => setShowClientSuggestions(true)}
                      onBlur={() =>
                        setTimeout(() => setShowClientSuggestions(false), 180)
                      }
                      onChange={(e) => {
                        setClientName(e.target.value);
                        setSelectedClientId(null);
                        setShowClientSuggestions(true);
                      }}
                    />
                    {showClientSuggestions && filteredClients.length > 0 && (
                      <div className="absolute z-20 left-0 right-0 top-[68px] border rounded-lg bg-popover shadow-md divide-y max-h-48 overflow-y-auto">
                        {filteredClients.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onMouseDown={() => {
                              setClientName(c.name);
                              setSelectedClientId(c.id);
                              setShowClientSuggestions(false);
                            }}
                            className="w-full text-left px-3 py-2 text-sm hover:bg-muted/60 flex items-center justify-between"
                          >
                            <span className="font-medium truncate">{c.name}</span>
                            <span className="text-[10px] font-mono text-muted-foreground ml-2 shrink-0">
                              {extractClientInitials(c.name)}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Branch / Location */}
                  <div className="space-y-2">
                    <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                      <Building2 className="w-3.5 h-3.5" /> Sucursal *
                    </label>
                    <select
                      value={locationId}
                      onChange={(e) => setLocationId(e.target.value)}
                      className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {locations.map((loc) => (
                        <option key={loc.id} value={loc.id}>
                          {loc.name}
                        </option>
                      ))}
                      <option value="__custom__">Otra (escribir manualmente)</option>
                    </select>
                    {locationId === "__custom__" && (
                      <Input
                        placeholder="Nombre de la sucursal..."
                        value={customLocationName}
                        onChange={(e) => setCustomLocationName(e.target.value)}
                      />
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="sm:col-span-2 space-y-2">
                    <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                      Nombre del Diseño *
                    </label>
                    <Input
                      placeholder="Ej. Elevador Multiusos Medida Especial"
                      value={designName}
                      onChange={(e) => setDesignName(e.target.value)}
                    />
                  </div>

                  <div className="space-y-2">
                    <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                      Piezas a Producir *
                    </label>
                    <Input
                      type="number"
                      min={1}
                      value={customQuantity}
                      onChange={(e) => handleCustomQuantityChange(e.target.value)}
                      className="font-bold text-center"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Descripción / Especificaciones
                  </label>
                  <Textarea
                    rows={3}
                    placeholder="Detalles técnicos, acabados, calibre, tolerancias o notas de fabricación..."
                    value={designDescription}
                    onChange={(e) => setDesignDescription(e.target.value)}
                  />
                </div>

                {/* Design Image Upload */}
                <div className="space-y-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Imagen del Diseño (Referencia visual y ficha del producto)
                  </label>
                  {designImagePreview ? (
                    <div className="flex items-center gap-4 p-3 border rounded-xl bg-muted/20">
                      <img
                        src={designImagePreview}
                        alt="Vista previa del diseño"
                        className="w-20 h-20 object-cover rounded-lg border bg-background shrink-0"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-semibold truncate">
                          {designImageFile?.name}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          Se guardará como imagen principal del producto terminado.
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => handleDesignImageChange(null)}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <X className="w-4 h-4" />
                      </Button>
                    </div>
                  ) : (
                    <label className="flex items-center justify-center gap-3 p-4 border-2 border-dashed rounded-xl cursor-pointer hover:border-primary/50 hover:bg-primary/5 transition-colors text-sm text-muted-foreground">
                      <ImagePlus className="w-5 h-5 text-primary" />
                      <span>Subir imagen del diseño (PNG, JPG, WEBP)</span>
                      <input
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(e) =>
                          handleDesignImageChange(e.target.files?.[0] || null)
                        }
                      />
                    </label>
                  )}
                </div>

                {/* Design Consultation PDF Upload */}
                <div className="space-y-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    PDF del Diseño (Archivo de consulta para producción y ventas)
                  </label>
                  {designPdfError && (
                    <div className="text-xs text-destructive bg-destructive/10 border border-destructive/20 px-3 py-2 rounded-lg flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      {designPdfError}
                    </div>
                  )}
                  {designPdfFile ? (
                    <div className="flex items-center gap-4 p-3 border rounded-xl bg-muted/20">
                      <div className="w-12 h-12 rounded-lg bg-red-500/10 text-red-600 flex items-center justify-center border border-red-500/20 shrink-0">
                        <FileText className="w-6 h-6" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-semibold truncate">
                          {designPdfFile.name}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span>
                            {(designPdfFile.size / 1024).toFixed(1)} KB • Archivo de consulta PDF
                          </span>
                          {designPdfPreviewUrl && (
                            <a
                              href={designPdfPreviewUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-primary hover:underline font-medium"
                            >
                              Vista previa <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => handleDesignPdfChange(null)}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <X className="w-4 h-4" />
                      </Button>
                    </div>
                  ) : (
                    <label className="flex items-center justify-center gap-3 p-4 border-2 border-dashed rounded-xl cursor-pointer hover:border-primary/50 hover:bg-primary/5 transition-colors text-sm text-muted-foreground">
                      <FileText className="w-5 h-5 text-red-500" />
                      <span>Subir PDF del diseño (opcional, solo consulta)</span>
                      <input
                        type="file"
                        accept="application/pdf,.pdf"
                        className="hidden"
                        onChange={(e) => {
                          handleDesignPdfChange(e.target.files?.[0] || null);
                          e.target.value = "";
                        }}
                      />
                    </label>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {/* 3. Raw Materials */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                {orderType === "custom" ? (
                  <FileCode2 className="w-5 h-5 text-indigo-500" />
                ) : (
                  <Package className="w-5 h-5 text-indigo-500" />
                )}
                {orderType === "custom"
                  ? "3. Materias Primas y Planos DXF (1 DXF por material)"
                  : "3. Materias Primas e Insumos a Consumir"}
              </CardTitle>
              <CardDescription>
                {orderType === "custom"
                  ? "Sube el archivo .dxf correspondiente a 1 pieza por cada materia prima. El sistema multiplica automáticamente el área por la cantidad de piezas a producir."
                  : "Insumos que se descontarán del almacén origen."}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="relative">
                <Search className="w-4 h-4 text-muted-foreground absolute left-3 top-3" />
                <Input
                  placeholder="Agregar materia prima (buscar por nombre o SKU)..."
                  value={materialSearch}
                  onChange={(e) => setMaterialSearch(e.target.value)}
                  className="pl-9"
                />
                {materialSearch && (
                  <div className="mt-2 border rounded-xl divide-y max-h-60 overflow-y-auto bg-card shadow-sm">
                    {filteredMaterials.length === 0 ? (
                      <div className="p-4 text-center text-sm text-muted-foreground">
                        No se encontraron insumos.
                      </div>
                    ) : (
                      filteredMaterials.map((p) =>
                        p.variants.map((v) => (
                          <div
                            key={v.id}
                            onClick={() => handleAddMaterial(p, v)}
                            className="p-3 hover:bg-muted/50 cursor-pointer flex items-center justify-between text-sm transition-colors"
                          >
                            <div>
                              <div className="font-semibold">{p.title}</div>
                              <div className="text-xs text-muted-foreground">
                                {v.title !== "Default Title" ? `${v.title} • ` : ""}
                                SKU: {v.sku || "S/N"} • Costo: $
                                {(v.cost || 0).toFixed(2)}
                              </div>
                            </div>
                            <Badge variant="outline">
                              Stock:{" "}
                              {(v.inventoryByWarehouse || {})[originWarehouseId] ||
                                0}
                            </Badge>
                          </div>
                        ))
                      )
                    )}
                  </div>
                )}
              </div>

              {materials.length === 0 ? (
                <div className="text-center py-8 border border-dashed rounded-xl text-sm text-muted-foreground">
                  No se han agregado materias primas todavía.
                </div>
              ) : (
                <div className="space-y-3">
                  {materials.map((item) => {
                    const lowStock = item.quantity > item.currentStock + 1e-9;

                    if (orderType === "catalog") {
                      return (
                        <div
                          key={item.variantId}
                          className="p-4 border rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-muted/10"
                        >
                          <div className="space-y-1">
                            <div className="font-semibold text-sm">
                              {item.productName}{" "}
                              {item.variantTitle ? `(${item.variantTitle})` : ""}
                            </div>
                            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                              <span>
                                Stock disponible:{" "}
                                <strong
                                  className={
                                    lowStock ? "text-destructive" : "text-foreground"
                                  }
                                >
                                  {item.currentStock}
                                </strong>
                              </span>
                              <span>•</span>
                              <span>
                                Costo Unitario:{" "}
                                <strong className="text-foreground">
                                  ${item.currentCost.toFixed(2)}
                                </strong>
                              </span>
                              <span>•</span>
                              <span>
                                Subtotal:{" "}
                                <strong className="text-foreground">
                                  ${(item.quantity * item.currentCost).toFixed(2)}
                                </strong>
                              </span>
                            </div>
                            {lowStock && (
                              <div className="text-xs text-destructive font-medium flex items-center gap-1 mt-1">
                                <AlertCircle className="w-3.5 h-3.5" /> Stock
                                insuficiente en almacén origen.
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="flex flex-col gap-1">
                              <label className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider">
                                Cant. a consumir
                              </label>
                              <Input
                                type="number"
                                min={0.0001}
                                step="any"
                                value={item.quantity}
                                onChange={(e) =>
                                  updateMaterialQuantity(
                                    item.variantId,
                                    parseFloat(e.target.value) || 0
                                  )
                                }
                                className={`w-24 text-center font-bold ${
                                  lowStock
                                    ? "border-destructive text-destructive"
                                    : ""
                                }`}
                              />
                            </div>
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => removeMaterial(item.variantId)}
                              className="text-muted-foreground hover:text-destructive mt-4"
                            >
                              <Trash2 className="w-4 h-4" />
                            </Button>
                          </div>
                        </div>
                      );
                    }

                    // Custom DXF Material Card
                    const analysis = item.dxfAnalysis;
                    const areaMode = item.dxfAreaMode || "net";
                    const perPieceQty = item.baseQuantityPerUnit || 0;

                    return (
                      <div
                        key={item.variantId}
                        className="p-4 border rounded-xl space-y-4 bg-muted/10"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="space-y-1">
                            <div className="font-semibold text-sm flex items-center gap-2">
                              {item.productName}
                              {item.variantTitle ? ` (${item.variantTitle})` : ""}
                              {analysis ? (
                                <Badge
                                  variant="outline"
                                  className="text-[10px] border-emerald-500/40 text-emerald-600 bg-emerald-500/5"
                                >
                                  DXF Analizado
                                </Badge>
                              ) : (
                                <Badge
                                  variant="outline"
                                  className="text-[10px] border-amber-500/40 text-amber-600 bg-amber-500/5"
                                >
                                  DXF Requerido
                                </Badge>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                              <span>
                                Stock:{" "}
                                <strong
                                  className={
                                    lowStock ? "text-destructive" : "text-foreground"
                                  }
                                >
                                  {item.currentStock}
                                </strong>
                              </span>
                              <span>•</span>
                              <span>
                                Costo unitario:{" "}
                                <strong className="text-foreground">
                                  ${item.currentCost.toFixed(2)}
                                </strong>
                              </span>
                              <span>•</span>
                              <span>
                                Subtotal:{" "}
                                <strong className="text-foreground">
                                  ${(item.quantity * item.currentCost).toFixed(2)}
                                </strong>
                              </span>
                            </div>
                          </div>

                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => removeMaterial(item.variantId)}
                            className="text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>

                        {item.dxfError && (
                          <div className="text-xs text-destructive bg-destructive/10 border border-destructive/20 px-3 py-2 rounded-lg flex items-center gap-2">
                            <AlertCircle className="w-4 h-4 shrink-0" />
                            {item.dxfError}
                          </div>
                        )}

                        {!analysis ? (
                          <label className="flex items-center justify-center gap-3 p-4 border-2 border-dashed rounded-xl cursor-pointer hover:border-primary/50 hover:bg-primary/5 transition-colors text-xs text-muted-foreground">
                            <FileCode2 className="w-5 h-5 text-indigo-500" />
                            <span>
                              Cargar archivo <strong>.dxf</strong> para 1 pieza de{" "}
                              <strong>{item.productName}</strong>
                            </span>
                            <input
                              type="file"
                              accept=".dxf"
                              className="hidden"
                              onChange={(e) => {
                                handleDxfUpload(
                                  item.variantId,
                                  e.target.files?.[0] || null
                                );
                                e.target.value = "";
                              }}
                            />
                          </label>
                        ) : (
                          <div className="space-y-3 bg-background border rounded-xl p-3.5 text-xs">
                            {/* Header with filename + replace/clear */}
                            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b">
                              <div className="flex items-center gap-2 font-medium">
                                <FileCode2 className="w-4 h-4 text-indigo-500 shrink-0" />
                                <span className="truncate max-w-[240px]">
                                  {item.dxfFileName}
                                </span>
                              </div>
                              <div className="flex items-center gap-2">
                                <label className="cursor-pointer text-[11px] font-medium text-primary hover:underline">
                                  Reemplazar DXF
                                  <input
                                    type="file"
                                    accept=".dxf"
                                    className="hidden"
                                    onChange={(e) => {
                                      handleDxfUpload(
                                        item.variantId,
                                        e.target.files?.[0] || null
                                      );
                                      e.target.value = "";
                                    }}
                                  />
                                </label>
                                <button
                                  type="button"
                                  onClick={() => clearMaterialDxf(item.variantId)}
                                  className="text-[11px] text-muted-foreground hover:text-destructive"
                                >
                                  Quitar
                                </button>
                              </div>
                            </div>

                            {/* Sheet Size Configuration */}
                            <div className="bg-indigo-50/50 dark:bg-indigo-950/20 border border-indigo-200/70 dark:border-indigo-900/40 rounded-lg p-3 space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-[10px] font-bold uppercase text-indigo-700 dark:text-indigo-300">
                                  Medida de la hoja de materia prima (inventario en hojas)
                                  {item.hasCatalogSheetDimensions
                                    ? " • Desde catálogo"
                                    : " • Estándar 122×244 cm"}
                                </span>
                                <span className="text-[11px] font-semibold">
                                  Área hoja:{" "}
                                  {(
                                    (item.sheetWidthCm ?? DEFAULT_SHEET_WIDTH_CM) *
                                    (item.sheetHeightCm ?? DEFAULT_SHEET_HEIGHT_CM)
                                  ).toLocaleString("es-MX")}{" "}
                                  cm²
                                </span>
                              </div>
                              <div className="grid grid-cols-2 gap-2">
                                <div>
                                  <label className="text-[10px] text-muted-foreground block mb-0.5">
                                    Ancho hoja (cm)
                                  </label>
                                  <Input
                                    type="number"
                                    min={1}
                                    step="any"
                                    value={item.sheetWidthCm ?? DEFAULT_SHEET_WIDTH_CM}
                                    onChange={(e) =>
                                      recomputeMaterialDxf(item.variantId, {
                                        sheetWidthCm: Math.max(
                                          0,
                                          parseFloat(e.target.value) || 0
                                        ),
                                      })
                                    }
                                    className="h-7 text-xs bg-background"
                                  />
                                </div>
                                <div>
                                  <label className="text-[10px] text-muted-foreground block mb-0.5">
                                    Largo hoja (cm)
                                  </label>
                                  <Input
                                    type="number"
                                    min={1}
                                    step="any"
                                    value={item.sheetHeightCm ?? DEFAULT_SHEET_HEIGHT_CM}
                                    onChange={(e) =>
                                      recomputeMaterialDxf(item.variantId, {
                                        sheetHeightCm: Math.max(
                                          0,
                                          parseFloat(e.target.value) || 0
                                        ),
                                      })
                                    }
                                    className="h-7 text-xs bg-background"
                                  />
                                </div>
                              </div>
                            </div>

                            {/* Deterministic Controls: Unit & Area Mode */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div className="space-y-1">
                                <label className="text-[10px] font-bold uppercase text-muted-foreground flex items-center gap-1">
                                  <Ruler className="w-3 h-3" /> Unidad del plano
                                  {analysis.detectedUnit === "unitless"
                                    ? " (sin unidad → mm)"
                                    : ` (detectada: ${analysis.detectedUnit})`}
                                </label>
                                <select
                                  value={item.dxfUnitOverride || analysis.appliedUnit}
                                  onChange={(e) =>
                                    recomputeMaterialDxf(item.variantId, {
                                      unitOverride: e.target.value as DxfUnit,
                                    })
                                  }
                                  className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                                >
                                  {(Object.keys(DXF_UNIT_LABELS) as DxfUnit[]).map(
                                    (u) => (
                                      <option key={u} value={u}>
                                        {DXF_UNIT_LABELS[u]}
                                      </option>
                                    )
                                  )}
                                </select>
                              </div>

                              <div className="space-y-1">
                                <label className="text-[10px] font-bold uppercase text-muted-foreground">
                                  Método de área
                                </label>
                                <div className="grid grid-cols-2 gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      recomputeMaterialDxf(item.variantId, {
                                        areaMode: "net",
                                      })
                                    }
                                    className={`px-2 py-1.5 rounded-md border text-[11px] font-medium transition-colors ${
                                      areaMode === "net"
                                        ? "bg-primary text-primary-foreground border-primary"
                                        : "bg-muted/30 hover:bg-muted"
                                    }`}
                                  >
                                    Neta ({m2ToCm2(analysis.netAreaM2).toLocaleString("es-MX")} cm²)
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      recomputeMaterialDxf(item.variantId, {
                                        areaMode: "bounding",
                                      })
                                    }
                                    className={`px-2 py-1.5 rounded-md border text-[11px] font-medium transition-colors ${
                                      areaMode === "bounding"
                                        ? "bg-primary text-primary-foreground border-primary"
                                        : "bg-muted/30 hover:bg-muted"
                                    }`}
                                  >
                                    Placa ({m2ToCm2(analysis.boundingAreaM2).toLocaleString("es-MX")} cm²)
                                  </button>
                                </div>
                              </div>
                            </div>

                            {/* Deterministic Geometry Metrics */}
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 bg-muted/30 p-2.5 rounded-lg">
                              <div>
                                <div className="text-[10px] text-muted-foreground">
                                  Dimensiones
                                </div>
                                <div className="font-semibold">
                                  {analysis.boundingWidthM.toFixed(3)} ×{" "}
                                  {analysis.boundingHeightM.toFixed(3)} m
                                </div>
                              </div>
                              <div>
                                <div className="text-[10px] text-muted-foreground">
                                  Contornos cerrados
                                </div>
                                <div className="font-semibold">
                                  {analysis.closedLoopCount}
                                  {analysis.reconstructedLoopCount > 0
                                    ? ` (${analysis.reconstructedLoopCount} unid.)`
                                    : ""}
                                </div>
                              </div>
                              <div>
                                <div className="text-[10px] text-muted-foreground">
                                  Cortes internos
                                </div>
                                <div className="font-semibold">
                                  {analysis.cutoutCount}
                                </div>
                              </div>
                              <div>
                                <div className="text-[10px] text-muted-foreground">
                                  Entidades activas
                                </div>
                                <div className="font-semibold">
                                  {analysis.entityCount}
                                </div>
                              </div>
                            </div>

                            {/* Layer Filter Pills */}
                            {analysis.layers.length > 0 && (
                              <div className="space-y-1.5">
                                <div className="text-[10px] font-bold uppercase text-muted-foreground flex items-center gap-1">
                                  <Layers className="w-3 h-3" /> Capas incluidas
                                  (clic para excluir cotas/marcos):
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                  {analysis.layers.map((layer) => {
                                    const isExcluded = (
                                      item.dxfExcludedLayers ?? []
                                    ).includes(layer.name);
                                    return (
                                      <button
                                        key={layer.name}
                                        type="button"
                                        onClick={() =>
                                          toggleDxfLayer(item.variantId, layer.name)
                                        }
                                        className={`px-2 py-0.5 rounded-full text-[11px] border transition-colors ${
                                          isExcluded
                                            ? "bg-muted text-muted-foreground line-through opacity-60"
                                            : "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/30"
                                        }`}
                                      >
                                        {layer.name} ({layer.entityCount})
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            )}

                            {/* Warnings from deterministic analyzer */}
                            {analysis.warnings.length > 0 && (
                              <div className="text-[11px] text-amber-700 dark:text-amber-400 bg-amber-500/10 px-2.5 py-1.5 rounded-md space-y-0.5">
                                {analysis.warnings.map((w, idx) => (
                                  <div key={idx}>• {w}</div>
                                ))}
                              </div>
                            )}

                            {/* Consumption Multiplication Summary */}
                            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-2 border-t items-center">
                              <div>
                                <div className="text-[10px] font-bold uppercase text-muted-foreground">
                                  Área 1 pieza
                                </div>
                                <div className="text-xs font-semibold mt-1">
                                  {(item.designAreaCm2 ?? 0).toLocaleString("es-MX")} cm²
                                </div>
                                <div className="text-[10px] text-muted-foreground">
                                  ({((item.designAreaCm2 ?? 0) / 10000).toFixed(4)} m²)
                                </div>
                              </div>
                              <div>
                                <label className="text-[10px] font-bold uppercase text-muted-foreground block mb-1">
                                  Hojas por 1 pieza ({item.sheetPercentagePerPiece ?? 0}%)
                                </label>
                                <Input
                                  type="number"
                                  min={0}
                                  step="0.0001"
                                  value={perPieceQty}
                                  onChange={(e) =>
                                    updateMaterialPerPiece(
                                      item.variantId,
                                      parseFloat(e.target.value) || 0
                                    )
                                  }
                                  className="h-8 text-xs font-semibold"
                                />
                              </div>
                              <div className="text-center">
                                <div className="text-[10px] font-bold uppercase text-muted-foreground">
                                  Multiplicador
                                </div>
                                <div className="text-sm font-bold text-primary mt-1">
                                  × {customQuantity} pza(s)
                                </div>
                              </div>
                              <div>
                                <div className="text-[10px] font-bold uppercase text-muted-foreground">
                                  Consumo Total (almacén)
                                </div>
                                <div
                                  className={`text-base font-bold mt-0.5 ${
                                    lowStock
                                      ? "text-destructive"
                                      : "text-emerald-600 dark:text-emerald-400"
                                  }`}
                                >
                                  {item.quantity.toFixed(4)} hojas
                                </div>
                              </div>
                            </div>

                            {lowStock && (
                              <div className="text-xs text-destructive font-medium flex items-center gap-1">
                                <AlertCircle className="w-3.5 h-3.5" /> Stock
                                insuficiente en almacén origen (disponible:{" "}
                                {item.currentStock}).
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Summary Sidebar */}
        <div className="space-y-6">
          <Card className="sticky top-6 border-2">
            <CardHeader className="bg-muted/30 border-b">
              <CardTitle className="text-lg">Resumen de Orden</CardTitle>
            </CardHeader>
            <CardContent className="p-6 space-y-5">
              <div className="space-y-3 text-sm">
                <div className="flex justify-between items-center pb-2 border-b">
                  <span className="text-muted-foreground">Tipo:</span>
                  <Badge variant={orderType === "custom" ? "default" : "secondary"}>
                    {orderType === "custom"
                      ? "Personalizado (DXF)"
                      : "Catálogo (BOM)"}
                  </Badge>
                </div>

                {orderType === "custom" ? (
                  <>
                    <div className="flex justify-between items-start gap-2 pb-2 border-b">
                      <span className="text-muted-foreground">Cliente:</span>
                      <span className="font-semibold text-right">
                        {clientName.trim() || "—"}
                      </span>
                    </div>
                    <div className="flex justify-between items-start gap-2 pb-2 border-b">
                      <span className="text-muted-foreground">Sucursal:</span>
                      <span className="font-semibold text-right">
                        {effectiveLocationName || "—"}
                      </span>
                    </div>
                    <div className="flex justify-between items-start gap-2 pb-2 border-b">
                      <span className="text-muted-foreground">Diseño:</span>
                      <span className="font-bold text-right">
                        {designName.trim() || "Sin nombre"}
                      </span>
                    </div>
                    <div className="flex justify-between items-center pb-2 border-b">
                      <span className="text-muted-foreground">SKU a generar:</span>
                      <span className="font-mono text-xs font-bold text-primary">
                        {previewSku}
                      </span>
                    </div>
                    <div className="flex justify-between items-center pb-2 border-b">
                      <span className="text-muted-foreground">
                        Piezas a producir:
                      </span>
                      <Badge variant="secondary" className="text-base px-2.5">
                        {customQuantity}
                      </Badge>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex justify-between items-start gap-2 pb-2 border-b">
                      <span className="text-muted-foreground">Producto:</span>
                      <span className="font-bold text-right">
                        {finishedProduct ? finishedProduct.productName : "—"}
                      </span>
                    </div>
                    <div className="flex justify-between items-center pb-2 border-b">
                      <span className="text-muted-foreground">
                        Cantidad a producir:
                      </span>
                      <Badge variant="secondary" className="text-base px-2.5">
                        {finishedProduct?.quantity || 0}
                      </Badge>
                    </div>
                  </>
                )}

                <div className="space-y-1.5 pt-1">
                  <div className="text-xs font-bold uppercase text-muted-foreground">
                    Insumos a consumir ({materials.length})
                  </div>
                  {materials.map((m) => (
                    <div
                      key={m.variantId}
                      className="flex justify-between text-xs gap-2"
                    >
                      <span className="truncate">{m.productName}</span>
                      <span
                        className={`font-semibold shrink-0 ${
                          m.quantity > m.currentStock + 1e-9
                            ? "text-destructive"
                            : ""
                        }`}
                      >
                        {orderType === "custom"
                          ? m.quantity.toFixed(4)
                          : m.quantity}{" "}
                        {orderType === "custom" ? "hojas" : "uds."}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-4 rounded-xl bg-primary/5 border border-primary/20 space-y-2">
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>Costo Total Mat. Prima:</span>
                  <span className="font-semibold text-foreground">
                    ${totalMaterialsCost.toFixed(2)}
                  </span>
                </div>
                <div className="flex justify-between text-sm font-bold text-primary pt-1 border-t border-primary/10">
                  <span>Costo Unitario Estimado:</span>
                  <span>${costPerProducedUnit.toFixed(2)}</span>
                </div>
              </div>

              <div className="text-xs text-muted-foreground bg-muted/40 p-3 rounded-lg flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                <span>
                  {orderType === "custom"
                    ? "Se creará el producto personalizado en el catálogo con stock inicial 0 y aumentará en el almacén destino al llegar a la etapa final de FactoryFlow."
                    : "La orden iniciará en la primera etapa configurada. Los insumos se descontarán al avanzar de la etapa inicial."}
                </span>
              </div>

              <Button
                className="w-full h-11 text-base font-bold gap-2"
                onClick={handleSave}
                disabled={
                  saving ||
                  (orderType === "custom" ? !canSubmitCustom : !canSubmitCatalog)
                }
              >
                {saving ? (
                  <Loader2 className="w-5 h-5 animate-spin" />
                ) : (
                  <Save className="w-5 h-5" />
                )}
                {saving ? "Creando Orden..." : "Crear Orden de Producción"}
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

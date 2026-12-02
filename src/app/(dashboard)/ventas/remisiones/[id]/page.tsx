"use client";

import React, { useState, useEffect, use } from "react";
import { doc, getDoc, updateDoc, deleteField, collection, query, where, getDocs } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { useAuth } from "@/context/AuthContext";
import { Loader2, ArrowLeft, Truck, Package, Receipt, FileText, XCircle, DollarSign, Printer, MessageSquare, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { InvoiceModal } from "./InvoiceModal";
import { PaymentModal } from "@/components/payments/PaymentModal";
import { ThermalTicket } from "@/components/pos/ThermalTicket";
import { FolderOpen } from "lucide-react";
import { DocumentPaymentsTab } from "@/components/payments/DocumentPaymentsTab";
import { formatClientNumber } from "@/lib/utils/clientNumber";
import { ClientNameWithNumber } from "@/components/ventas/ClientNameWithNumber";

export default function RemisionDetallePage({ params: paramsPromise }: { params: Promise<{ id: string }> }) {
  const params = use(paramsPromise);
  const { companyId } = useAuth();
  const router = useRouter();
  const [resolvedClientNumber, setResolvedClientNumber] = useState<string | null>(null);
  
  const [remission, setRemission] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [canceling, setCanceling] = useState(false);
  const [isInvoiceModalOpen, setIsInvoiceModalOpen] = useState(false);
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [activeTab, setActiveTab] = useState("detalle");

  useEffect(() => {
    if (!companyId || !params.id) return;

    const fetchRemission = async () => {
      try {
        const docRef = doc(db, "companies", companyId, "remisiones", params.id);
        const snap = await getDoc(docRef);
        if (snap.exists()) {
          const data = snap.data();
          setRemission({ id: snap.id, ...data });
          const localNum = formatClientNumber(data);
          setResolvedClientNumber(localNum);
          if (!localNum && data.clientId && data.clientId !== "public") {
            getDoc(doc(db, "companies", companyId, "clients", data.clientId))
              .then((cSnap) => {
                if (cSnap.exists()) {
                  setResolvedClientNumber(formatClientNumber(cSnap.data()));
                }
              })
              .catch(() => {});
          }
        }
      } catch (e) {
        console.error(e);
      } finally {
        setLoading(false);
      }
    };
    fetchRemission();
  }, [companyId, params.id]);

  if (loading) {
    return <div className="flex justify-center py-20"><Loader2 className="w-8 h-8 animate-spin text-muted-foreground" /></div>;
  }

  if (!remission) {
    return <div className="p-10 text-center">Remisión no encontrada.</div>;
  }

  const handleCancel = async () => {
    if (!companyId) return;
    if (!window.confirm("¿Estás seguro de cancelar esta remisión? El inventario será devuelto al almacén y el pedido regresará a estatus 'Por Surtir'.")) return;
    
    setCanceling(true);
    try {
      console.log("Iniciando cancelación de remisión:", remission.id);
      
      // 1. Update Remission status
      const remRef = doc(db, "companies", companyId, "remisiones", remission.id);
      await updateDoc(remRef, {
        status: "cancelada",
        updatedAt: new Date().toISOString()
      });
      console.log("Paso 1: Remisión marcada como cancelada.");

      // 2. Update Order status and reconcile payments
      const orderId = remission.orderId || remission.idPedido;
      const orderNumber = remission.orderNumber;
      
      let targetOrderDocRef: any = null;
      let targetOrderData: any = null;

      if (orderId) {
        const orderRef = doc(db, "companies", companyId, "pedidos", orderId);
        const orderSnap = await getDoc(orderRef);
        if (orderSnap.exists()) {
          targetOrderDocRef = orderRef;
          targetOrderData = orderSnap.data();
        }
      }

      if (!targetOrderDocRef && orderNumber) {
        const q = query(collection(db, "companies", companyId, "pedidos"), where("orderNumber", "==", orderNumber));
        const qSnap = await getDocs(q);
        if (!qSnap.empty) {
          targetOrderDocRef = qSnap.docs[0].ref;
          targetOrderData = qSnap.docs[0].data();
        }
      }

      if (targetOrderDocRef && targetOrderData) {
        try {
          const finalTargetOrderId = targetOrderDocRef.id;
          
          // Reconcile payments associated with this remission or order
          const paymentsRef = collection(db, "companies", companyId, "payments");
          const [snapRemPayments, snapOrderPayments] = await Promise.all([
            getDocs(query(paymentsRef, where("documentId", "==", remission.id))),
            getDocs(query(paymentsRef, where("orderId", "==", finalTargetOrderId)))
          ]);

          const paymentDocsMap = new Map<string, any>();
          snapRemPayments.docs.forEach(d => paymentDocsMap.set(d.id, d));
          snapOrderPayments.docs.forEach(d => paymentDocsMap.set(d.id, d));

          let activePaymentsSum = 0;
          for (const pDoc of paymentDocsMap.values()) {
            const pData = pDoc.data();
            const isCancelled = pData.status === "cancelado" || pData.status === "cancelada";
            if (!isCancelled) {
              activePaymentsSum += Number(pData.amount) || 0;
              // If the payment was pointing to this remission, point it back to the order
              if (pData.documentId === remission.id) {
                await updateDoc(pDoc.ref, {
                  documentId: finalTargetOrderId,
                  documentType: "pedido",
                  updatedAt: new Date().toISOString()
                });
              }
            }
          }

          const orderTotal = Number(targetOrderData.totalAmount) || 0;
          let newOrderStatus = "por_surtir";
          if (activePaymentsSum >= orderTotal - 0.01 && orderTotal > 0) {
            newOrderStatus = "pagado";
          }

          await updateDoc(targetOrderDocRef, {
            status: newOrderStatus,
            paidAmount: activePaymentsSum,
            remissionId: deleteField(),
            updatedAt: new Date().toISOString()
          });
          console.log("Paso 2: Pedido y pagos reconciliados exitosamente. paidAmount:", activePaymentsSum);
        } catch (err) {
          console.error("Error al actualizar pedido y pagos:", err);
        }
      }

      // 3. Revert Inventory Deductions
      if (remission.items && Array.isArray(remission.items)) {
        console.log("Paso 3: Iniciando reversión de inventario para", remission.items.length, "items.");
        for (const item of remission.items) {
          try {
            const productRef = doc(db, "companies", companyId, "products", item.productId);
            const productDoc = await getDoc(productRef);
            
            if (productDoc.exists()) {
              const productData = productDoc.data();
              const targetVariantId = item.variantId || item.id;
              const targetSku = item.sku;
              
              const updatedVariants = productData.variants?.map((v: any) => {
                // Match by ID or by SKU if ID is missing (common in migrated data)
                const isMatch = targetVariantId ? v.id === targetVariantId : (targetSku && v.sku === targetSku);
                if (isMatch) {
                  return { ...v, stock: (v.stock || 0) + item.quantity };
                }
                return v;
              });
              
              await updateDoc(productRef, { 
                variants: updatedVariants,
                updatedAt: new Date().toISOString()
              });
              
              // Log the reverse movement
              const movId = crypto.randomUUID();
              const { setDoc } = await import("firebase/firestore");
              await setDoc(doc(db, "companies", companyId, "inventory_movements", movId), {
                id: movId,
                productId: item.productId,
                variantId: targetVariantId || productData.variants?.[0]?.id || "",
                type: "IN",
                quantity: item.quantity,
                reason: `Cancelación de Remisión ${remission.remissionNumber}`,
                referenceId: remission.id,
                createdAt: new Date().toISOString()
              });
              console.log(`Inventario revertido para producto: ${item.productName}`);
            }
          } catch (err) {
            console.error(`Error al revertir item ${item.productName}:`, err);
          }
        }
      }

      alert("Remisión cancelada exitosamente.");
      window.location.reload();
    } catch (error) {
      console.error("Error general en handleCancel:", error);
      alert("Error al cancelar la remisión.");
    } finally {
      setCanceling(false);
    }
  };

  const grossSubtotal = remission.items && Array.isArray(remission.items)
    ? remission.items.reduce((sum: number, item: any) => sum + (item.quantity * item.unitPrice), 0)
    : 0;
  const totalDiscount = remission.items && Array.isArray(remission.items)
    ? remission.items.reduce((sum: number, item: any) => sum + (item.quantity * item.unitPrice * (item.discountPercentage || 0) / 100), 0)
    : 0;

  const displaySubtotal = remission.subtotal || grossSubtotal;
  const displayDiscount = remission.totalDiscount || totalDiscount;
  const taxableSubtotal = displaySubtotal - displayDiscount;
  const displayTax = remission.tax !== undefined ? remission.tax : (taxableSubtotal * 0.16);
  const displayTotal = remission.totalAmount !== undefined ? remission.totalAmount : (taxableSubtotal + displayTax);

  return (
    <div className="flex flex-col space-y-6 max-w-5xl mx-auto pb-10">
      <div className="flex justify-between items-start">
        <div className="flex items-center gap-3">
          <Link href="/ventas/remisiones">
            <Button variant="ghost" size="icon" className="rounded-full">
              <ArrowLeft className="w-5 h-5" />
            </Button>
          </Link>
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold tracking-tight">Remisión {remission.remissionNumber}</h1>
            </div>
            <div className="text-muted-foreground text-sm mt-1 flex flex-wrap items-center gap-1.5">
              <span>Cliente:</span>
              <ClientNameWithNumber name={remission.clientName} clientNumber={resolvedClientNumber || remission.clientNumber} className="inline-flex items-center gap-1.5 font-medium text-slate-800" />
              <span>| Ref. Pedido:</span> {remission.orderId ? (
                <Link href={`/ventas/pedidos/${remission.orderId}`} target="_blank" className="text-indigo-600 hover:underline">{remission.orderNumber}</Link>
              ) : (
                <span className="text-slate-500 font-medium">{remission.orderNumber || 'Venta de Mostrador'}</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <Button 
            variant="outline" 
            onClick={() => window.open(`/ventas/remisiones/nueva?copyFrom=${remission.id}`, "_blank")}
            className="gap-2 text-indigo-600 border-indigo-200 hover:bg-indigo-50 font-bold"
          >
            <Copy className="w-4 h-4" /> Copiar Remisión
          </Button>
          {(remission.isPosSale || remission.orderNumber?.startsWith("POS-")) && (
            <Button 
              onClick={() => window.print()} 
              className="gap-2 bg-slate-800 hover:bg-slate-900 text-white font-bold"
            >
              <Printer className="w-4 h-4" /> Imprimir Ticket
            </Button>
          )}
          {(remission.status === 'activa' || remission.status === 'pagada') && (
            <>
              <Button variant="destructive" onClick={handleCancel} disabled={canceling} className="gap-2">
                {canceling ? <Loader2 className="w-4 h-4 animate-spin" /> : <XCircle className="w-4 h-4" />} Cancelar Remisión
              </Button>
              <Button 
                className="gap-2 bg-blue-600 hover:bg-blue-700 text-white"
                onClick={() => setIsInvoiceModalOpen(true)}
              >
                <Receipt className="w-4 h-4" /> Generar Factura (CFDI)
              </Button>
              {(remission.paidAmount || 0) < remission.totalAmount - 0.01 && (
                <Button onClick={() => setIsPaymentModalOpen(true)} className="gap-2 bg-emerald-600 hover:bg-emerald-700 text-white">
                  <DollarSign className="w-4 h-4" /> Registrar Pago
                </Button>
              )}
            </>
          )}
          {remission.status === 'facturada' && (
            <div className="px-4 py-2 bg-emerald-50 text-emerald-700 font-bold rounded-lg flex items-center gap-2">
              <Receipt className="w-5 h-5" /> Documento Facturado
            </div>
          )}
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex border-b mb-1 px-4 gap-2 bg-card rounded-t-xl border-t border-x pt-2 shrink-0">
        <button 
          onClick={() => setActiveTab("detalle")} 
          className={`px-4 py-2 text-sm font-semibold rounded-t-lg transition-colors ${activeTab === 'detalle' ? 'bg-background border-t border-x border-slate-200 text-indigo-600 font-bold -mb-[1px]' : 'text-slate-500 hover:text-slate-800'}`}
        >
          Detalle
        </button>
        <button 
          onClick={() => setActiveTab("pagos")} 
          className={`px-4 py-2 text-sm font-semibold rounded-t-lg transition-colors ${activeTab === 'pagos' ? 'bg-background border-t border-x border-slate-200 text-indigo-600 font-bold -mb-[1px]' : 'text-slate-500 hover:text-slate-800'}`}
        >
          Pagos
        </button>
        <button 
          onClick={() => setActiveTab("archivos")} 
          className={`px-4 py-2 text-sm font-semibold rounded-t-lg transition-colors ${activeTab === 'archivos' ? 'bg-background border-t border-x border-slate-200 text-indigo-600 font-bold -mb-[1px]' : 'text-slate-500 hover:text-slate-800'}`}
        >
          Archivos
        </button>
        <button 
          onClick={() => setActiveTab("relacionados")} 
          className={`px-4 py-2 text-sm font-semibold rounded-t-lg transition-colors ${activeTab === 'relacionados' ? 'bg-background border-t border-x border-slate-200 text-indigo-600 font-bold -mb-[1px]' : 'text-slate-500 hover:text-slate-800'}`}
        >
          Documentos relacionados
        </button>
      </div>

      {activeTab === "detalle" && (
        <div className="bg-white border rounded-xl shadow-sm p-6 space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-6 gap-6 mb-8 bg-slate-50 p-4 rounded-lg border border-slate-200">
          <div>
            <p className="text-xs text-slate-500 font-semibold uppercase mb-1">Estatus</p>
            <div className="mt-1">
              {remission.status === 'activa' && <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 text-xs font-bold border border-blue-200"><Truck className="w-3 h-3" /> Activa</span>}
              {remission.status === 'pagada' && <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-xs font-bold border border-indigo-200"><DollarSign className="w-3 h-3" /> Pagada</span>}
              {remission.status === 'facturada' && <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-xs font-bold border border-emerald-200"><Receipt className="w-3 h-3" /> Facturada</span>}
              {remission.status === 'cancelada' && <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-red-50 text-red-700 text-xs font-bold border border-red-200"><XCircle className="w-3 h-3" /> Cancelada</span>}
            </div>
          </div>
          <div>
            <p className="text-xs text-slate-500 font-semibold uppercase mb-1">Sucursal</p>
            <p className="font-bold text-slate-900">{remission.locationName || 'N/A'}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500 font-semibold uppercase mb-1">Almacén</p>
            <p className="font-bold text-slate-900">{remission.warehouseName || 'N/A'}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500 font-semibold uppercase mb-1">Proyecto Vinculado</p>
            <p className="font-bold text-indigo-700">{remission.projectName || 'Ninguno'}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500 font-semibold uppercase mb-1">Fecha de Creación</p>
            <p className="font-bold">{new Date(remission.createdAt).toLocaleString('es-MX')}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500 font-semibold uppercase mb-1">Creado por</p>
            <p className="font-bold">{remission.createdBy}</p>
          </div>
        </div>

        <h3 className="font-bold text-lg border-b pb-2 flex items-center gap-2">
          <Truck className="w-5 h-5 text-slate-400" /> Mercancía Entregada
        </h3>

        <div className="space-y-3">
          {remission.items?.map((item: any, idx: number) => (
            <div key={item.variantId ? `${item.variantId}-${idx}` : idx} className="flex flex-col border p-3 rounded-lg text-sm bg-white shadow-sm gap-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex-1 flex items-start gap-3">
                  <div className="w-12 h-12 rounded bg-slate-100 flex-shrink-0 overflow-hidden border">
                    {item.imageUrl ? (
                      <img src={item.imageUrl} alt={item.productName} className="w-full h-full object-cover" />
                    ) : (
                      <Package className="w-6 h-6 m-auto mt-3 text-slate-300" />
                    )}
                  </div>
                  <div className="flex-1">
                    {item.isService ? (
                      <div className="space-y-1">
                        {item.sku && (
                          <div>
                            <span className="inline-block font-mono bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200 text-slate-600 text-[10px] uppercase font-bold">
                              {item.sku}
                            </span>
                          </div>
                        )}
                        <p className="font-semibold text-sm leading-tight text-foreground/90 whitespace-pre-wrap">{item.description}</p>
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-bold">{item.productName}</p>
                          {item.sku && (
                            <span className="font-mono bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200 text-slate-600 text-[10px] uppercase font-bold">
                              {item.sku}
                            </span>
                          )}
                        </div>
                        {item.variantTitle && <p className="text-xs text-muted-foreground">{item.variantTitle}</p>}
                      </>
                    )}

                    {/* Comment in view mode */}
                    {item.comment && (
                      <p className="text-xs text-indigo-600 font-medium flex items-start gap-1 mt-1 bg-indigo-50/50 p-1.5 rounded border border-indigo-100/50 whitespace-pre-wrap">
                        <MessageSquare className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                        <span>{item.comment}</span>
                      </p>
                    )}
                  </div>
                </div>
                
                <div className="text-right flex items-center gap-6 justify-end">
                  <div className="text-slate-500 text-xs font-medium">
                    <span className="font-semibold text-slate-700">{item.quantity}</span> x ${item.unitPrice.toLocaleString('es-MX', {minimumFractionDigits:2})}
                    {item.discountPercentage > 0 && (
                      <span className="text-emerald-600 font-medium ml-1.5">(-{item.discountPercentage}%)</span>
                    )}
                  </div>
                  <div className="font-bold text-slate-950 min-w-[100px] text-base">
                    ${(item.quantity * item.unitPrice * (1 - item.discountPercentage / 100)).toLocaleString('es-MX', {minimumFractionDigits:2})}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>

        <div className="flex justify-end pt-6 border-t mt-6">
          <div className="w-72 space-y-2 text-sm bg-slate-50 p-4 rounded-lg border">
            <div className="flex justify-between text-slate-500">
              <span>Subtotal</span>
              <span>${displaySubtotal.toLocaleString('es-MX', {minimumFractionDigits:2})}</span>
            </div>
            {displayDiscount > 0 && (
              <div className="flex justify-between text-emerald-600 font-medium">
                <span>Descuento</span>
                <span>-${displayDiscount.toLocaleString('es-MX', {minimumFractionDigits:2})}</span>
              </div>
            )}
            <div className="flex justify-between text-slate-500">
              <span>IVA (16%)</span>
              <span>${displayTax.toLocaleString('es-MX', {minimumFractionDigits:2})}</span>
            </div>
            <div className="flex justify-between font-black text-xl pt-2 border-t mt-2 text-slate-900">
              <span>Total Entregado</span>
              <span className="text-indigo-700">${displayTotal.toLocaleString('es-MX', {minimumFractionDigits:2})}</span>
            </div>
            {(remission.paidAmount || 0) > 0 && (
              <>
                <div className="flex justify-between text-emerald-600 font-medium pt-2">
                  <span>Pagado</span>
                  <span>${(remission.paidAmount || 0).toLocaleString('es-MX', {minimumFractionDigits:2})}</span>
                </div>
                <div className="flex justify-between text-rose-600 font-bold border-t mt-2 pt-2">
                  <span>Saldo Pendiente</span>
                  <span>${Math.max(0, remission.totalAmount - (remission.paidAmount || 0)).toLocaleString('es-MX', {minimumFractionDigits:2})}</span>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
      )}

      {activeTab === "pagos" && (
        <div className="bg-white border rounded-xl shadow-sm p-6">
          <DocumentPaymentsTab 
            document={remission} 
            documentType="remision" 
            companyId={companyId || ""} 
            onUpdate={() => window.location.reload()}
          />
        </div>
      )}

      {activeTab === "archivos" && (
        <div className="bg-white border rounded-xl p-8 text-center text-slate-400">
          <FolderOpen className="w-12 h-12 mx-auto mb-3 opacity-20" />
          <p className="font-semibold text-slate-800 mb-1">Archivos</p>
          <p className="text-xs">Próximamente en el siguiente sprint.</p>
        </div>
      )}

      {activeTab === "relacionados" && (
        <div className="bg-card border rounded-xl overflow-hidden shadow-sm">
          <div className="p-4 border-b bg-slate-50/50 flex items-center gap-2">
            <FileText className="w-4 h-4 text-indigo-600" />
            <h3 className="font-bold text-sm text-slate-800">Documentos Vinculados</h3>
          </div>
          
          <div className="divide-y divide-slate-100">
            {remission.orderId && (
              <div className="p-4 hover:bg-slate-50 transition-colors flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="p-2 bg-indigo-50 rounded-lg">
                    <Package className="w-5 h-5 text-indigo-600" />
                  </div>
                  <div>
                    <p className="font-bold text-slate-900 text-sm">Pedido {remission.orderNumber}</p>
                    <p className="text-xs text-slate-500">Documento de origen</p>
                  </div>
                </div>
                <Link href={`/ventas/pedidos/${remission.orderId}`}>
                  <Button variant="outline" size="sm" className="font-bold text-xs h-8">Ver Pedido</Button>
                </Link>
              </div>
            )}
            
            {remission.invoiceId && (
              <div className="p-4 hover:bg-slate-50 transition-colors flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="p-2 bg-blue-50 rounded-lg">
                    <Receipt className="w-5 h-5 text-blue-600" />
                  </div>
                  <div>
                    <p className="font-bold text-slate-900 text-sm">Factura CFDI</p>
                    <p className="text-xs text-slate-500">UUID: {remission.invoiceUuid || 'Pendiente'}</p>
                  </div>
                </div>
                <Link href={`/ventas/facturas/${remission.invoiceId}`}>
                  <Button variant="outline" size="sm" className="font-bold text-xs h-8">Ver Factura</Button>
                </Link>
              </div>
            )}

            {!remission.orderId && !remission.invoiceId && (
              <div className="p-12 text-center text-slate-400">
                <FileText className="w-12 h-12 mx-auto mb-3 opacity-20" />
                <p className="font-semibold text-slate-800 mb-1">Sin otros documentos relacionados</p>
                <p className="text-xs text-slate-500">Esta remisión no tiene un pedido de origen ni ha sido facturada aún.</p>
              </div>
            )}
          </div>
        </div>
      )}
      
      <InvoiceModal 
        isOpen={isInvoiceModalOpen} 
        onClose={() => setIsInvoiceModalOpen(false)} 
        remission={remission} 
        companyId={companyId || ""} 
      />

      <PaymentModal
        isOpen={isPaymentModalOpen}
        onClose={() => setIsPaymentModalOpen(false)}
        document={remission}
        documentType="remision"
        companyId={companyId || ""}
      />

      {remission && (remission.isPosSale || remission.orderNumber?.startsWith("POS-")) && (
        <ThermalTicket 
          saleId={remission.posSaleId || remission.id} 
          saleData={{
            client: { name: remission.clientName, number: resolvedClientNumber || remission.clientNumber || undefined },
            createdAt: remission.createdAt,
            folio: remission.orderNumber?.replace("POS-", "") || remission.remissionNumber,
            items: remission.items?.map((item: any) => ({
              title: item.productName || item.title || "",
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              discountPercentage: item.discountPercentage || 0
            })) || [],
            financials: {
              subtotal: displaySubtotal,
              tax: displayTax,
              total: displayTotal
            },
            pointsEarned: 0
          }}
        />
      )}
    </div>
  );
}

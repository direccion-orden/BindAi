"use client";

import React, { useEffect, use } from "react";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { DocumentPrintLayout, EODC_COMPANY_ID } from "@/components/pdf/DocumentPrintLayout";
import { computePrintTotals, usePrintDocumentData } from "@/components/pdf/usePrintDocumentData";

export default function PedidoPDFPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { companyId } = useAuth();
  const { data: order, companyProfile, ticketConfig, clientNumber, loading } =
    usePrintDocumentData(companyId, "pedidos", id);

  useEffect(() => {
    if (order) {
      document.title = `${order.clientName || "Cliente"} ${order.orderNumber || ""}`.trim();
    }
  }, [order]);

  if (loading) {
    return (
      <div className="flex justify-center items-center h-screen bg-white">
        <Loader2 className="w-10 h-10 animate-spin text-stone-400" />
      </div>
    );
  }

  if (!order) {
    return (
      <div className="p-10 text-center font-bold text-red-500 bg-white min-h-screen">
        Pedido no encontrado.
      </div>
    );
  }

  const formattedDate = order.createdAt
    ? new Date(order.createdAt).toLocaleDateString("es-MX")
    : "";

  const {
    subtotal: displaySubtotal,
    discount: displayDiscount,
    tax: displayTax,
    total: displayTotal,
  } = computePrintTotals(order);

  const isRemisionado = order.status === "remisionado";
  const isCancelado = order.status === "cancelado" || order.status === "cancelada";

  const metaItems = [
    ...(formattedDate ? [{ label: "Emitido", value: formattedDate }] : []),
    ...(order.quoteNumber ? [{ label: "Ref. Cotización", value: String(order.quoteNumber) }] : []),
    ...(order.projectName ? [{ label: "Proyecto", value: String(order.projectName) }] : []),
  ];

  return (
    <DocumentPrintLayout
      companyId={companyId}
      companyProfile={companyProfile}
      ticketConfig={ticketConfig}
      documentTitle="PEDIDO DE VENTA"
      documentNumber={order.orderNumber || id}
      previewLabel={`Vista Previa de Impresión — ${order.orderNumber || id}`}
      statusLabel={
        isCancelado ? "Cancelado" : isRemisionado ? "Remisionado (Entregado)" : "En Proceso"
      }
      statusTone={isCancelado ? "warning" : isRemisionado ? "success" : "info"}
      metaItems={metaItems}
      clientSectionLabel="Cliente"
      clientName={order.clientName || "Cliente"}
      clientNumber={clientNumber}
      sectionSubtitle={
        companyId === EODC_COMPANY_ID
          ? "Detalle de Partidas"
          : ticketConfig?.customCompanyName || companyProfile?.name || "Detalle de Partidas"
      }
      items={order.items || []}
      subtotal={displaySubtotal}
      discount={displayDiscount}
      tax={displayTax}
      total={displayTotal}
      totalLabel="Total"
      notesTitle={order.notes ? "Instrucciones Especiales" : undefined}
      notesContent={order.notes ? String(order.notes) : undefined}
    />
  );
}

"use client";

import React, { useEffect, use } from "react";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { DocumentPrintLayout } from "@/components/pdf/DocumentPrintLayout";
import { computePrintTotals, usePrintDocumentData } from "@/components/pdf/usePrintDocumentData";

export default function RemisionPDFPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { companyId } = useAuth();
  const { data: remission, companyProfile, ticketConfig, clientNumber, loading } =
    usePrintDocumentData(companyId, "remisiones", id);

  useEffect(() => {
    if (remission) {
      document.title =
        `${remission.clientName || "Cliente"} ${remission.remissionNumber || ""}`.trim();
    }
  }, [remission]);

  if (loading) {
    return (
      <div className="flex justify-center items-center h-screen bg-white">
        <Loader2 className="w-10 h-10 animate-spin text-stone-400" />
      </div>
    );
  }

  if (!remission) {
    return (
      <div className="p-10 text-center font-bold text-red-500 bg-white min-h-screen">
        Remisión no encontrada.
      </div>
    );
  }

  const formattedDate = remission.createdAt
    ? new Date(remission.createdAt).toLocaleDateString("es-MX")
    : "";

  const {
    subtotal: displaySubtotal,
    discount: displayDiscount,
    tax: displayTax,
    total: displayTotal,
  } = computePrintTotals(remission);

  const statusText = String(remission.status || "ENTREGADO").toUpperCase();
  const isCancelada = statusText === "CANCELADA" || statusText === "CANCELADO";

  const metaItems = [
    ...(formattedDate ? [{ label: "Emitido", value: formattedDate }] : []),
    ...(remission.orderNumber ? [{ label: "Ref. Pedido", value: String(remission.orderNumber) }] : []),
    ...(remission.projectName ? [{ label: "Proyecto", value: String(remission.projectName) }] : []),
  ];

  return (
    <DocumentPrintLayout
      companyId={companyId}
      companyProfile={companyProfile}
      ticketConfig={ticketConfig}
      documentTitle="REMISIÓN"
      documentNumber={remission.remissionNumber || id}
      previewLabel={`Vista Previa de Impresión — ${remission.remissionNumber || id}`}
      statusLabel={statusText}
      statusTone={isCancelada ? "warning" : "success"}
      metaItems={metaItems}
      clientSectionLabel="Cliente"
      clientName={remission.clientName || "Cliente"}
      clientNumber={clientNumber}
      sectionSubtitle="Detalle de Mercancía Entregada"
      items={remission.items || []}
      subtotal={displaySubtotal}
      discount={displayDiscount}
      tax={displayTax}
      total={displayTotal}
      totalLabel="Total"
      notesTitle={remission.notes ? "Observaciones" : undefined}
      notesContent={remission.notes ? String(remission.notes) : undefined}
    />
  );
}

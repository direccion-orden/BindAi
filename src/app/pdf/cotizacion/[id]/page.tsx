"use client";

import React, { useEffect, use } from "react";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { DocumentPrintLayout } from "@/components/pdf/DocumentPrintLayout";
import { computePrintTotals, usePrintDocumentData } from "@/components/pdf/usePrintDocumentData";

export default function CotizacionPDFPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { companyId } = useAuth();
  const { data: quote, companyProfile, ticketConfig, clientNumber, loading } =
    usePrintDocumentData(companyId, "quotes", id);

  useEffect(() => {
    if (quote) {
      document.title = `${quote.clientName || "Cliente"} ${quote.quoteNumber || ""}`.trim();
    }
  }, [quote]);

  if (loading) {
    return (
      <div className="flex justify-center items-center h-screen bg-white">
        <Loader2 className="w-10 h-10 animate-spin text-stone-400" />
      </div>
    );
  }

  if (!quote) {
    return (
      <div className="p-10 text-center font-bold text-red-500 bg-white min-h-screen">
        Cotización no encontrada.
      </div>
    );
  }

  const formattedDate = quote.createdAt
    ? new Date(quote.createdAt).toLocaleDateString("es-MX")
    : "";
  const formattedValidUntil = quote.validUntil
    ? new Date(quote.validUntil).toLocaleDateString("es-MX")
    : "";

  const {
    subtotal: displaySubtotal,
    discount: displayDiscount,
    tax: displayTax,
    total: displayTotal,
  } = computePrintTotals(quote);

  const metaItems = [
    ...(formattedDate ? [{ label: "Emitido", value: formattedDate }] : []),
    ...(formattedValidUntil ? [{ label: "Vigencia", value: formattedValidUntil }] : []),
  ];

  const heroContent = quote.imageUrl ? (
    <div className="print-avoid-break mb-5 overflow-hidden rounded-lg border border-stone-200 bg-stone-50 relative">
      <div
        className="w-full aspect-[2.4/1] bg-center bg-no-repeat bg-cover"
        style={{ backgroundImage: `url(${quote.imageUrl})` }}
        aria-label="Visualización de propuesta"
      />
      {quote.imagePrompt && (
        <div className="absolute bottom-2.5 left-3 bg-white/95 px-2.5 py-1 rounded shadow-sm text-[10px] font-semibold text-stone-700 border border-stone-200">
          Concepto Visual: {quote.imagePrompt}
        </div>
      )}
    </div>
  ) : undefined;

  return (
    <DocumentPrintLayout
      companyId={companyId}
      companyProfile={companyProfile}
      ticketConfig={ticketConfig}
      documentTitle="COTIZACIÓN"
      documentNumber={quote.quoteNumber || id}
      previewLabel={`Vista Previa de Impresión — ${quote.quoteNumber || id}`}
      statusLabel={quote.status ? String(quote.status).toUpperCase() : "Propuesta Comercial"}
      statusTone="info"
      metaItems={metaItems}
      clientSectionLabel="Preparado para"
      clientName={quote.clientName || "Cliente"}
      clientNumber={clientNumber}
      heroContent={heroContent}
      sectionSubtitle="Propuesta de Productos y Servicios"
      items={quote.items || []}
      subtotal={displaySubtotal}
      discount={displayDiscount}
      tax={displayTax}
      total={displayTotal}
      totalLabel="Inversión Total"
      notesTitle={quote.notes ? "Políticas de Proyecto" : undefined}
      notesContent={quote.notes ? String(quote.notes) : undefined}
    />
  );
}

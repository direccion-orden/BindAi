"use client";

import React, { useEffect, use } from "react";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { DocumentPrintLayout } from "@/components/pdf/DocumentPrintLayout";
import { computePrintTotals, usePrintDocumentData } from "@/components/pdf/usePrintDocumentData";

export default function FacturaPDFPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { companyId } = useAuth();
  const { data: factura, companyProfile, ticketConfig, clientNumber, loading } =
    usePrintDocumentData(companyId, "facturas", id);

  useEffect(() => {
    if (factura) {
      document.title = `${factura.clientName || "Cliente"} FAC-${factura.invoiceNumber || ""}`.trim();
    }
  }, [factura]);

  if (loading) {
    return (
      <div className="flex justify-center items-center h-screen bg-white">
        <Loader2 className="w-10 h-10 animate-spin text-stone-400" />
      </div>
    );
  }

  if (!factura) {
    return (
      <div className="p-10 text-center font-bold text-red-500 bg-white min-h-screen">
        Factura no encontrada.
      </div>
    );
  }

  const formattedDate = factura.createdAt
    ? new Date(factura.createdAt).toLocaleDateString("es-MX")
    : "";

  const {
    subtotal: displaySubtotal,
    discount: displayDiscount,
    tax: displayTax,
    total: displayTotal,
  } = computePrintTotals(factura);

  const docNumber = `FAC-${factura.invoiceNumber || id}`;
  const isStamped = Boolean(factura.facturamaUuid);
  const isCancelada = factura.status === "cancelada" || factura.status === "cancelado";

  const metaItems = [
    ...(formattedDate ? [{ label: "Fecha Emisión", value: formattedDate }] : []),
    ...(factura.orderNumber ? [{ label: "Ref. Pedido", value: String(factura.orderNumber) }] : []),
  ];

  const clientExtraContent = (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-x-4 gap-y-1 text-[10px] text-stone-600">
      <p>
        <span className="font-bold text-stone-800">RFC:</span>{" "}
        <span className="font-mono">{factura.cfdiPayload?.Receiver?.Rfc || "Por definir"}</span>
      </p>
      <p>
        <span className="font-bold text-stone-800">C.P.:</span>{" "}
        <span className="font-mono">{factura.cfdiPayload?.Receiver?.TaxZipCode || "Por definir"}</span>
      </p>
      <p>
        <span className="font-bold text-stone-800">Régimen:</span>{" "}
        {factura.cfdiPayload?.Receiver?.FiscalRegime || "Por definir"}
      </p>
    </div>
  );

  const rightPanelContent = (
    <div className="rounded-md bg-white border border-stone-200 px-3 py-2 text-[9.5px] leading-snug space-y-1 text-stone-700">
      <div>
        <span className="font-bold uppercase tracking-wider text-stone-400 text-[8px] block">
          Folio Fiscal (UUID)
        </span>
        <span className="font-mono font-bold text-stone-900 break-all">
          {factura.facturamaUuid || "PENDIENTE DE TIMBRAR"}
        </span>
      </div>
      <div className="grid grid-cols-3 gap-2 pt-1 border-t border-stone-100">
        <div>
          <span className="text-[8px] uppercase text-stone-400 block">Uso CFDI</span>
          <span className="font-mono font-bold text-stone-800">
            {factura.cfdiPayload?.Receiver?.CfdiUse || "—"}
          </span>
        </div>
        <div>
          <span className="text-[8px] uppercase text-stone-400 block">Método</span>
          <span className="font-mono font-bold text-stone-800">
            {factura.cfdiPayload?.PaymentMethod || "PUE"}
          </span>
        </div>
        <div>
          <span className="text-[8px] uppercase text-stone-400 block">Forma</span>
          <span className="font-mono font-bold text-stone-800">
            {factura.cfdiPayload?.PaymentForm || "01"}
          </span>
        </div>
      </div>
    </div>
  );

  return (
    <DocumentPrintLayout
      companyId={companyId}
      companyProfile={companyProfile}
      ticketConfig={ticketConfig}
      documentTitle="FACTURA (CFDI)"
      documentNumber={docNumber}
      previewLabel={`Vista Previa de Impresión — ${docNumber}`}
      statusLabel={
        isCancelada ? "Cancelada" : isStamped ? "Timbrada SAT" : "Pendiente de Timbrar"
      }
      statusTone={isCancelada ? "warning" : isStamped ? "success" : "neutral"}
      metaItems={metaItems}
      clientSectionLabel="Facturado a"
      clientName={factura.clientName || "Cliente"}
      clientNumber={clientNumber}
      clientExtraContent={clientExtraContent}
      rightPanelContent={rightPanelContent}
      sectionSubtitle={`Representación impresa de CFDI${companyProfile?.name ? ` — ${companyProfile.name}` : ""}`}
      items={factura.items || []}
      showSatColumn={true}
      useNetUnitPrice={true}
      subtotal={displaySubtotal}
      discount={displayDiscount}
      tax={displayTax}
      total={displayTotal}
      totalLabel="Total Factura"
      bottomLegalNote="Este documento es una representación impresa de un CFDI (Comprobante Fiscal Digital por Internet) de conformidad con el SAT."
    />
  );
}

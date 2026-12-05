"use client";

import React from "react";
import { ArrowLeft, Printer } from "lucide-react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Logo } from "@/components/icons/logo";

export const EODC_COMPANY_ID = "0cb93750-138e-4b7d-832e-3a37b95c5093";

export interface PrintLineItem {
  productName?: string;
  description?: string;
  isService?: boolean;
  variantTitle?: string;
  comment?: string;
  imageUrl?: string;
  quantity?: number;
  unitPrice?: number;
  discountPercentage?: number;
  satCode?: string;
}

export interface PrintCompanyProfile {
  name?: string;
  rfc?: string;
  address?: string;
  phone?: string;
  email?: string;
}

export interface PrintTicketConfig {
  logoBase64?: string;
  logoUrl?: string;
  customCompanyName?: string;
  customRfc?: string;
  customAddress?: string;
  customPhone?: string;
  showRfc?: boolean;
  showAddress?: boolean;
  showPhone?: boolean;
}

export interface PrintMetaItem {
  label: string;
  value: string;
}

interface DocumentPrintLayoutProps {
  companyId: string | null | undefined;
  companyProfile?: PrintCompanyProfile | null;
  ticketConfig?: PrintTicketConfig | null;
  documentTitle: string;
  documentNumber: string;
  previewLabel: string;
  statusLabel?: string;
  statusTone?: "neutral" | "success" | "info" | "warning";
  metaItems?: PrintMetaItem[];
  clientSectionLabel: string;
  clientName: string;
  clientNumber?: string | null;
  clientExtraContent?: React.ReactNode;
  rightPanelContent?: React.ReactNode;
  heroContent?: React.ReactNode;
  sectionSubtitle?: string;
  items: PrintLineItem[];
  showSatColumn?: boolean;
  useNetUnitPrice?: boolean;
  subtotal: number;
  discount?: number;
  tax: number;
  total: number;
  totalLabel?: string;
  notesTitle?: string;
  notesContent?: React.ReactNode;
  bottomLegalNote?: string;
}

const STATUS_TONE_CLASSES: Record<NonNullable<DocumentPrintLayoutProps["statusTone"]>, string> = {
  neutral: "bg-stone-100 text-stone-700 border-stone-300",
  success: "bg-emerald-50 text-emerald-800 border-emerald-200",
  info: "bg-sky-50 text-sky-800 border-sky-200",
  warning: "bg-amber-50 text-amber-800 border-amber-200",
};

function formatCurrencyMXN(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `$${safe.toLocaleString("es-MX", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function DocumentPrintLayout({
  companyId,
  companyProfile,
  ticketConfig,
  documentTitle,
  documentNumber,
  previewLabel,
  statusLabel,
  statusTone = "neutral",
  metaItems = [],
  clientSectionLabel,
  clientName,
  clientNumber,
  clientExtraContent,
  rightPanelContent,
  heroContent,
  sectionSubtitle,
  items,
  showSatColumn = false,
  useNetUnitPrice = false,
  subtotal,
  discount = 0,
  tax,
  total,
  totalLabel = "Total",
  notesTitle,
  notesContent,
  bottomLegalNote,
}: DocumentPrintLayoutProps) {
  const router = useRouter();
  const isEodc = companyId === EODC_COMPANY_ID;
  const companyName = ticketConfig?.customCompanyName || companyProfile?.name || "";
  const emitterRfc =
    ticketConfig?.showRfc !== false
      ? ticketConfig?.customRfc || companyProfile?.rfc || ""
      : "";
  const emitterAddress =
    ticketConfig?.showAddress !== false
      ? ticketConfig?.customAddress || companyProfile?.address || ""
      : "";
  const emitterPhone =
    ticketConfig?.showPhone !== false
      ? ticketConfig?.customPhone || companyProfile?.phone || ""
      : "";

  const hasLineDiscount =
    !useNetUnitPrice && items.some((item) => Number(item.discountPercentage || 0) > 0);

  const handlePrint = () => {
    window.print();
  };

  return (
    <>
      <style
        dangerouslySetInnerHTML={{
          __html: `
            @page {
              size: letter portrait;
              margin: 14mm 14mm 16mm 14mm;
            }
            @media print {
              html,
              body {
                background: #ffffff !important;
                background-color: #ffffff !important;
                color: #1c1917 !important;
                display: block !important;
                min-height: 0 !important;
                height: auto !important;
                width: 100% !important;
                margin: 0 !important;
                padding: 0 !important;
                overflow: visible !important;
              }
              .no-print {
                display: none !important;
              }
              .print-container {
                display: block !important;
                background: #ffffff !important;
                min-height: 0 !important;
                height: auto !important;
                padding: 0 !important;
                margin: 0 !important;
              }
              .print-card {
                width: 100% !important;
                max-width: none !important;
                min-height: 0 !important;
                height: auto !important;
                display: block !important;
                background: #ffffff !important;
                box-shadow: none !important;
                border: none !important;
                border-radius: 0 !important;
                overflow: visible !important;
                margin: 0 !important;
                padding: 4mm 5mm !important;
              }
              .print-card * {
                -webkit-print-color-adjust: exact !important;
                print-color-adjust: exact !important;
              }
              .print-table thead {
                display: table-header-group;
              }
              .print-table tbody tr {
                break-inside: avoid;
                page-break-inside: avoid;
              }
              .print-avoid-break {
                break-inside: avoid;
                page-break-inside: avoid;
              }
            }
          `,
        }}
      />

      {/* Screen-only Action Bar */}
      <div className="no-print bg-slate-900 text-white px-4 py-3 flex flex-wrap justify-between items-center gap-3 fixed top-0 left-0 right-0 z-50 shadow-md border-b border-slate-800">
        <div className="flex items-center gap-3">
          <Button
            onClick={() => router.back()}
            variant="ghost"
            size="sm"
            className="text-slate-200 hover:text-white hover:bg-slate-800 text-xs gap-1.5"
          >
            <ArrowLeft className="h-4 w-4" /> Regresar
          </Button>
          <div className="h-4 w-px bg-slate-700 hidden sm:block" />
          <p className="text-xs sm:text-sm font-semibold tracking-tight">
            {previewLabel}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <span className="hidden md:inline text-[11px] text-slate-400">
            Formato Carta • Desactiva &ldquo;Encabezados y pies&rdquo; al guardar PDF
          </span>
          <Button
            onClick={handlePrint}
            size="sm"
            className="gap-2 bg-white text-slate-900 hover:bg-slate-100 font-bold shadow-sm"
          >
            <Printer className="w-4 h-4" /> Imprimir / Guardar PDF
          </Button>
        </div>
      </div>

      {/* Document Sheet */}
      <div className="print-container bg-slate-200/70 min-h-screen pt-20 pb-14 px-3 sm:px-6 flex justify-center">
        <div className="print-card w-full max-w-[816px] bg-white text-stone-900 shadow-[0_18px_45px_rgba(15,23,42,0.10)] border border-stone-200/80 rounded-sm px-8 py-9 sm:px-12 sm:py-11 flex flex-col justify-between">
          <div>
            {/* Top Brand Accent */}
            <div className="h-1 w-full bg-stone-800 rounded-full mb-5" />

            {/* Header */}
            <header className="flex flex-col sm:flex-row justify-between items-start gap-4 pb-5 mb-5 border-b border-stone-200">
              <div className="space-y-1.5 max-w-[360px]">
                {isEodc ? (
                  <Logo className="h-8 sm:h-9 w-auto text-stone-800" />
                ) : ticketConfig?.logoBase64 || ticketConfig?.logoUrl ? (
                  <>
                    {/* Native <img> ensures base64/remote logos render synchronously in window.print() */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={ticketConfig.logoBase64 || ticketConfig.logoUrl}
                      alt={companyName || "Logo"}
                      className="h-9 object-contain max-w-[190px]"
                    />
                  </>
                ) : (
                  <h1 className="text-xl font-black tracking-tight text-stone-900 uppercase">
                    {companyName || "ERP"}
                  </h1>
                )}

                <div className="text-[10px] text-stone-500 leading-relaxed space-y-0.5 pt-0.5">
                  {isEodc && !emitterAddress && !emitterRfc && (
                    <p className="font-semibold uppercase tracking-[0.18em] text-stone-500">
                      La mejor decoración es el orden
                    </p>
                  )}
                  {(emitterRfc || emitterPhone) && (
                    <p className="font-medium text-stone-600">
                      {emitterRfc ? `RFC: ${emitterRfc}` : ""}
                      {emitterRfc && emitterPhone ? "  •  " : ""}
                      {emitterPhone ? `Tel: ${emitterPhone}` : ""}
                    </p>
                  )}
                  {emitterAddress && (
                    <p className="text-stone-500">{emitterAddress}</p>
                  )}
                </div>
              </div>

              <div className="text-left sm:text-right sm:min-w-[230px]">
                <p className="text-[9px] font-bold uppercase tracking-[0.24em] text-stone-400 mb-0.5">
                  Documento Comercial
                </p>
                <h2 className="text-lg sm:text-xl font-black text-stone-900 uppercase tracking-tight leading-none">
                  {documentTitle}
                </h2>
                <p className="mt-1.5 text-sm font-mono font-bold text-stone-800 tracking-wider tabular-nums">
                  {documentNumber}
                </p>

                <div className="mt-2.5 flex flex-col sm:items-end gap-1 text-[10px] text-stone-600">
                  {metaItems.map((m, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <span className="font-semibold uppercase tracking-wider text-stone-400">
                        {m.label}:
                      </span>
                      <span className="font-bold text-stone-800 tabular-nums">{m.value}</span>
                    </div>
                  ))}
                  {statusLabel && (
                    <span
                      className={`mt-1 inline-flex items-center px-2 py-0.5 rounded border text-[9px] font-bold uppercase tracking-wider ${STATUS_TONE_CLASSES[statusTone]}`}
                    >
                      {statusLabel}
                    </span>
                  )}
                </div>
              </div>
            </header>

            {/* Optional Hero Cover (e.g. Quote visual preview) */}
            {heroContent}

            {/* Client & Auxiliary Metadata Card */}
            <section className="print-avoid-break rounded-lg border border-stone-200 bg-stone-50/75 px-4 py-3.5 mb-5">
              <div className="flex flex-col sm:flex-row justify-between items-start gap-4">
                <div className="flex-1 min-w-0">
                  <p className="text-[9px] font-bold uppercase tracking-[0.22em] text-stone-500 mb-1">
                    {clientSectionLabel}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {clientNumber && (
                      <span className="inline-flex items-center px-2 py-0.5 rounded bg-white text-stone-700 border border-stone-300 font-mono text-[10px] font-bold tracking-wider">
                        {clientNumber}
                      </span>
                    )}
                    <p className="text-base sm:text-lg font-bold text-stone-900 tracking-tight leading-snug">
                      {clientName || "Cliente"}
                    </p>
                  </div>
                  {clientExtraContent && <div className="mt-2">{clientExtraContent}</div>}
                </div>

                {rightPanelContent && (
                  <div className="w-full sm:w-auto sm:min-w-[240px] sm:max-w-[290px]">
                    {rightPanelContent}
                  </div>
                )}
              </div>
            </section>

            {sectionSubtitle && (
              <div className="flex items-center gap-2 mb-2.5">
                <div className="h-3.5 w-1 bg-stone-800 rounded-full" />
                <h3 className="text-[10px] font-bold text-stone-700 uppercase tracking-[0.2em]">
                  {sectionSubtitle}
                </h3>
              </div>
            )}

            {/* Line Items Table */}
            <div className="mb-5">
              <table className="print-table w-full border-collapse text-left">
                <thead>
                  <tr className="bg-stone-100 border-y border-stone-300">
                    <th className="py-2 px-2 text-center text-stone-600 font-bold uppercase text-[9px] tracking-wider w-8">
                      #
                    </th>
                    {showSatColumn && (
                      <th className="py-2 px-2 text-stone-600 font-bold uppercase text-[9px] tracking-wider w-20">
                        Clave SAT
                      </th>
                    )}
                    <th className="py-2 px-2 text-stone-600 font-bold uppercase text-[9px] tracking-wider">
                      Concepto
                    </th>
                    <th className="py-2 px-2 text-center text-stone-600 font-bold uppercase text-[9px] tracking-wider w-14">
                      Cant.
                    </th>
                    <th className="py-2 px-2 text-right text-stone-600 font-bold uppercase text-[9px] tracking-wider w-24">
                      Precio U.
                    </th>
                    {hasLineDiscount && (
                      <th className="py-2 px-2 text-center text-stone-600 font-bold uppercase text-[9px] tracking-wider w-14">
                        Desc.
                      </th>
                    )}
                    <th className="py-2 px-2 text-right text-stone-600 font-bold uppercase text-[9px] tracking-wider w-28">
                      Importe
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-200 border-b border-stone-300">
                  {items.map((item, idx) => {
                    const qty = Number(item.quantity || 0);
                    const rawUnit = Number(item.unitPrice || 0);
                    const discPct = Number(item.discountPercentage || 0);
                    const unitDisplay = useNetUnitPrice ? rawUnit * (1 - discPct / 100) : rawUnit;
                    const lineTotal = qty * rawUnit * (1 - discPct / 100);
                    const title = item.isService
                      ? item.description || item.productName || "Servicio"
                      : item.productName || item.description || "Producto";

                    return (
                      <tr key={idx} className="align-top">
                        <td className="py-2.5 px-2 text-center text-[10px] font-mono text-stone-400 tabular-nums">
                          {idx + 1}
                        </td>
                        {showSatColumn && (
                          <td className="py-2.5 px-2 font-mono text-[10px] text-stone-500 tabular-nums">
                            {item.satCode || "01010101"}
                          </td>
                        )}
                        <td className="py-2.5 px-2 pr-3">
                          <div className="flex items-start gap-2.5">
                            {item.imageUrl && (
                              <div className="w-8 h-8 rounded bg-stone-50 shrink-0 overflow-hidden border border-stone-200 mt-0.5">
                                {/* Native <img> avoids Next Image lazy-loading during window.print() */}
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img
                                  src={item.imageUrl}
                                  alt={title}
                                  className="w-full h-full object-cover"
                                />
                              </div>
                            )}
                            <div className="min-w-0">
                              <p className="font-semibold text-[11.5px] leading-snug text-stone-900 whitespace-pre-wrap">
                                {title}
                              </p>
                              {item.variantTitle && (
                                <p className="text-[10px] text-stone-500 mt-0.5">
                                  {item.variantTitle}
                                </p>
                              )}
                              {item.comment && (
                                <p className="text-[10px] text-stone-600 mt-1 bg-stone-50 px-2 py-0.5 rounded border border-stone-200 whitespace-pre-wrap italic">
                                  Nota: {item.comment}
                                </p>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-2 text-center font-medium text-[11px] text-stone-800 tabular-nums">
                          {qty}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono text-[11px] text-stone-700 tabular-nums">
                          {formatCurrencyMXN(unitDisplay)}
                        </td>
                        {hasLineDiscount && (
                          <td className="py-2.5 px-2 text-center text-emerald-700 font-semibold text-[11px] tabular-nums">
                            {discPct > 0 ? `${discPct}%` : "—"}
                          </td>
                        )}
                        <td className="py-2.5 px-2 text-right font-mono font-bold text-[11px] text-stone-900 tabular-nums">
                          {formatCurrencyMXN(lineTotal)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Notes + Totals Summary */}
            <section className="print-avoid-break grid grid-cols-1 sm:grid-cols-12 gap-5 items-start mt-4">
              <div className="sm:col-span-7">
                {notesContent ? (
                  <div className="rounded-lg border border-stone-200 bg-stone-50/60 px-3.5 py-3 text-[10px] text-stone-600">
                    {notesTitle && (
                      <h4 className="font-bold uppercase text-stone-800 tracking-wider text-[9px] pb-1.5 mb-1.5 border-b border-stone-200">
                        {notesTitle}
                      </h4>
                    )}
                    <div className="leading-relaxed whitespace-pre-wrap">{notesContent}</div>
                  </div>
                ) : bottomLegalNote ? (
                  <div className="rounded-lg border border-stone-200 bg-stone-50/60 px-3.5 py-2.5 text-[9.5px] text-stone-600 leading-relaxed">
                    {bottomLegalNote}
                  </div>
                ) : null}
              </div>

              <div className="sm:col-span-5">
                <div className="rounded-lg border border-stone-300 overflow-hidden bg-white">
                  <div className="px-4 py-2.5 space-y-1.5 text-[11px]">
                    <div className="flex justify-between items-center">
                      <span className="font-semibold text-stone-500 uppercase tracking-wider text-[9.5px]">
                        Subtotal
                      </span>
                      <span className="font-mono font-medium text-stone-800 tabular-nums">
                        {formatCurrencyMXN(subtotal)}
                      </span>
                    </div>
                    {discount > 0 && (
                      <div className="flex justify-between items-center">
                        <span className="font-semibold text-emerald-700 uppercase tracking-wider text-[9.5px]">
                          Descuento
                        </span>
                        <span className="font-mono font-semibold text-emerald-700 tabular-nums">
                          -{formatCurrencyMXN(discount)}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between items-center">
                      <span className="font-semibold text-stone-500 uppercase tracking-wider text-[9.5px]">
                        IVA (16%)
                      </span>
                      <span className="font-mono font-medium text-stone-800 tabular-nums">
                        {formatCurrencyMXN(tax)}
                      </span>
                    </div>
                  </div>
                  <div className="bg-stone-100 border-t-2 border-stone-800 px-4 py-2.5 flex justify-between items-center">
                    <span className="font-black text-stone-900 uppercase text-[10px] tracking-[0.18em]">
                      {totalLabel}
                    </span>
                    <span className="font-mono font-black text-base text-stone-900 tabular-nums">
                      {formatCurrencyMXN(total)}
                    </span>
                  </div>
                </div>
              </div>
            </section>

            {notesContent && bottomLegalNote && (
              <p className="print-avoid-break mt-4 text-[9.5px] text-stone-500 text-center">
                {bottomLegalNote}
              </p>
            )}
          </div>

          {/* Institutional Footer */}
          <footer className="print-avoid-break mt-6 pt-3 border-t border-stone-200 flex flex-col sm:flex-row justify-between items-center gap-1 text-[9px] text-stone-400 uppercase tracking-[0.2em] font-semibold">
            <span>
              {isEodc
                ? "El Orden de las Cosas • Siente la Paz"
                : `${companyName || "ERP"} • Documento Oficial`}
            </span>
            <span className="font-mono tracking-wider text-stone-400">{documentNumber}</span>
          </footer>
        </div>
      </div>
    </>
  );
}

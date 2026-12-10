import { jsPDF } from "jspdf";
import type { Firestore } from "firebase-admin/firestore";
import {
  getAccountsReceivableReportData,
  type AccountsReceivableReportData,
  type AccountsReceivableReportOptions,
} from "./accountsReceivable";
import { getMexicoTodayISO } from "./dateUtils";

export interface GeneratedCxCPdfResult {
  buffer: Buffer;
  fileName: string;
  reportData: AccountsReceivableReportData;
}

function formatMoneyEsMx(value: number): string {
  return `$${value.toLocaleString("es-MX", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDocDate(isoDate: string): string {
  if (!isoDate) return "—";
  try {
    return new Date(`${isoDate}T12:00:00`).toLocaleDateString("es-MX", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  } catch {
    return isoDate;
  }
}

export function renderAccountsReceivablePdfBuffer(
  reportData: AccountsReceivableReportData
): { buffer: Buffer; fileName: string } {
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "letter" });

  // Brand palette (matching cuentas-cobrar/page.tsx)
  const TAUPE_DARK: [number, number, number] = [56, 52, 50];
  const TAUPE_MID: [number, number, number] = [120, 113, 108];
  const TAUPE_LIGHT: [number, number, number] = [210, 206, 201];
  const TAUPE_BG: [number, number, number] = [243, 241, 238];
  const ACCENT: [number, number, number] = [122, 107, 140];

  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 14;
  let y = 14;

  // Header brand + title
  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...TAUPE_DARK);
  doc.text("EL ORDEN DE LAS COSAS", margin, y + 4);

  doc.setFontSize(7.5);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...TAUPE_MID);
  doc.text("BusinessFlow ERP", margin, y + 8.5);

  doc.setFontSize(16);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...TAUPE_DARK);
  doc.text("Detalle de Cuentas por Cobrar", pageWidth - margin, y + 7, { align: "right" });
  y += 13;

  // Divider line
  doc.setDrawColor(...TAUPE_LIGHT);
  doc.setLineWidth(0.4);
  doc.line(margin, y, pageWidth - margin, y);
  y += 5;

  // Report Info
  doc.setFontSize(8.5);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...TAUPE_MID);

  const filterText = `Filtros: ${reportData.filterSummary}`;
  const filterLines = doc.splitTextToSize(filterText, pageWidth / 2 - margin);
  doc.text(filterLines, margin, y);

  const generatedLabel = new Date().toLocaleDateString("es-MX", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Mexico_City",
  });
  doc.text(`Generado: ${generatedLabel}`, pageWidth - margin, y, { align: "right" });

  y += Math.max(filterLines.length * 4, 6) + 2;

  // Summary boxes
  const boxW = (pageWidth - margin * 2 - 12) / 4;
  const boxH = 12;
  const summaryData = [
    {
      label: "Total por Cobrar",
      value: formatMoneyEsMx(reportData.kpis.totalCuentasCobrar),
      borderColor: TAUPE_MID,
      textColor: TAUPE_DARK,
    },
    {
      label: "Facturas",
      value: formatMoneyEsMx(reportData.kpis.facturasPendientes),
      borderColor: ACCENT,
      textColor: ACCENT,
    },
    {
      label: "Remisiones/Pedidos",
      value: formatMoneyEsMx(reportData.kpis.remisionesPedidos),
      borderColor: TAUPE_MID,
      textColor: TAUPE_DARK,
    },
    {
      label: "Anticipos",
      value: formatMoneyEsMx(reportData.kpis.anticiposCreditos),
      borderColor: ACCENT,
      textColor: ACCENT,
    },
  ];

  summaryData.forEach((item, i) => {
    const x = margin + i * (boxW + 4);
    doc.setFillColor(...TAUPE_BG);
    doc.roundedRect(x, y, boxW, boxH, 1.5, 1.5, "F");
    doc.setDrawColor(...item.borderColor);
    doc.setLineWidth(0.4);
    doc.roundedRect(x, y, boxW, boxH, 1.5, 1.5, "S");

    doc.setFontSize(6.5);
    doc.setTextColor(...TAUPE_MID);
    doc.setFont("helvetica", "normal");
    doc.text(item.label, x + 3, y + 4);

    doc.setFontSize(8.5);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(...item.textColor);
    doc.text(item.value, x + 3, y + 9);
  });

  y += boxH + 6;

  // Table Headers
  const colWidths = [20, 22, 28, 32, 28, 28, 29];
  const colHeaders = [
    "Fecha",
    "Tipo",
    "Folio",
    "Sucursal",
    "Monto Original",
    "Cobrado / Crédito",
    "Saldo Pendiente",
  ];

  const renderTableHeader = (yPos: number) => {
    doc.setFillColor(...TAUPE_DARK);
    doc.rect(margin, yPos, pageWidth - margin * 2, 7, "F");
    doc.setFontSize(7.5);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(240, 238, 235);
    let hx = margin + 2;
    colHeaders.forEach((header, i) => {
      if (i >= 4) {
        doc.text(header, hx + colWidths[i] - 2, yPos + 5, { align: "right" });
      } else {
        doc.text(header, hx, yPos + 5);
      }
      hx += colWidths[i];
    });
  };

  renderTableHeader(y);
  y += 7;

  const maxY = doc.internal.pageSize.getHeight() - 14;
  const truncateText = (text: string, widthLimit: number): string => {
    return doc.getStringUnitWidth(text) * 7.5 * 0.352778 > widthLimit - 4
      ? doc.splitTextToSize(text, widthLimit - 4)[0]
      : text;
  };

  if (reportData.clientGroups.length === 0) {
    y += 6;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(...TAUPE_MID);
    doc.text(
      "No se encontraron cuentas por cobrar pendientes para los filtros seleccionados.",
      margin + 2,
      y
    );
    y += 8;
  } else {
    for (const client of reportData.clientGroups) {
      if (y > maxY - 12) {
        doc.addPage();
        y = 14;
        renderTableHeader(y);
        y += 7;
      }

      doc.setFillColor(...TAUPE_BG);
      doc.rect(margin, y, pageWidth - margin * 2, 6, "F");

      doc.setFont("helvetica", "bold");
      doc.setFontSize(8);
      doc.setTextColor(...TAUPE_DARK);
      doc.text(truncateText(client.clientName.toUpperCase(), pageWidth - margin * 2 - 36), margin + 2, y + 4.2);

      const docCountText = `${client.documents.length} ${client.documents.length === 1 ? "documento" : "documentos"}`;
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(...TAUPE_MID);
      doc.text(docCountText, pageWidth - margin - 2, y + 4.2, { align: "right" });

      y += 6;

      for (const docItem of client.documents) {
        if (y > maxY - 6) {
          doc.addPage();
          y = 14;
          renderTableHeader(y);
          y += 7;
        }

        doc.setFont("helvetica", "normal");
        doc.setFontSize(7);
        doc.setTextColor(...TAUPE_DARK);

        let typeLabel = "Pedido";
        if (docItem.type === "remision") typeLabel = "Remisión";
        else if (docItem.type === "factura") typeLabel = "Factura";
        else if (docItem.type === "anticipo") typeLabel = "Anticipo";

        const originalAmt =
          docItem.type === "anticipo" ? "—" : formatMoneyEsMx(docItem.montoOriginal);
        const paidAmt = formatMoneyEsMx(docItem.pagosAplicados);
        const balanceAmt = formatMoneyEsMx(docItem.saldoPendiente);

        const rowData = [
          formatDocDate(docItem.date),
          typeLabel,
          truncateText(docItem.number, colWidths[2]),
          truncateText(docItem.locationName, colWidths[3]),
          originalAmt,
          paidAmt,
          balanceAmt,
        ];

        let cx = margin + 2;
        rowData.forEach((text, i) => {
          if (i >= 4) {
            doc.text(text, cx + colWidths[i] - 2, y + 4, { align: "right" });
          } else {
            doc.text(text, cx, y + 4);
          }
          cx += colWidths[i];
        });

        y += 5.5;
      }

      if (y > maxY - 6) {
        doc.addPage();
        y = 14;
        renderTableHeader(y);
        y += 7;
      }

      doc.setDrawColor(...TAUPE_LIGHT);
      doc.setLineWidth(0.2);
      doc.line(margin + 2, y, pageWidth - margin - 2, y);
      y += 1;

      doc.setFont("helvetica", "bold");
      doc.setFontSize(7);
      doc.setTextColor(...TAUPE_DARK);

      const firstColsWidth = colWidths[0] + colWidths[1] + colWidths[2] + colWidths[3];
      doc.text("SUBTOTAL CLIENTE", margin + 2, y + 4);

      let cx = margin + 2 + firstColsWidth;
      doc.text(formatMoneyEsMx(client.totalMonto), cx + colWidths[4] - 2, y + 4, { align: "right" });
      cx += colWidths[4];
      doc.text(formatMoneyEsMx(client.totalPagos), cx + colWidths[5] - 2, y + 4, { align: "right" });
      cx += colWidths[5];
      doc.text(formatMoneyEsMx(client.totalSaldo), cx + colWidths[6] - 2, y + 4, { align: "right" });

      y += 7;
    }

    if (y > maxY - 8) {
      doc.addPage();
      y = 14;
      renderTableHeader(y);
      y += 7;
    }

    doc.setDrawColor(...TAUPE_LIGHT);
    doc.setLineWidth(0.4);
    doc.line(margin, y, pageWidth - margin, y);
    y += 1;

    doc.setFillColor(...TAUPE_BG);
    doc.rect(margin, y, pageWidth - margin * 2, 7, "F");

    doc.setFontSize(7.5);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(...TAUPE_DARK);

    const totalOrig = reportData.clientGroups.reduce((sum, c) => sum + c.totalMonto, 0);
    const totalPaid = reportData.clientGroups.reduce((sum, c) => sum + c.totalPagos, 0);
    const totalBal = reportData.clientGroups.reduce((sum, c) => sum + c.totalSaldo, 0);

    const firstColsWidth = colWidths[0] + colWidths[1] + colWidths[2] + colWidths[3];
    doc.text("TOTAL GENERAL", margin + 2, y + 4.5);

    let tcx = margin + 2 + firstColsWidth;
    doc.text(formatMoneyEsMx(totalOrig), tcx + colWidths[4] - 2, y + 4.5, { align: "right" });
    tcx += colWidths[4];
    doc.text(formatMoneyEsMx(totalPaid), tcx + colWidths[5] - 2, y + 4.5, { align: "right" });
    tcx += colWidths[5];
    doc.text(formatMoneyEsMx(totalBal), tcx + colWidths[6] - 2, y + 4.5, { align: "right" });
  }

  const pdfBuffer = Buffer.from(doc.output("arraybuffer"));
  const fileName = `detallado_cuentas_cobrar_${getMexicoTodayISO()}.pdf`;
  return { buffer: pdfBuffer, fileName };
}

export async function generateAccountsReceivablePdf(
  db: Firestore,
  companyId: string,
  options: AccountsReceivableReportOptions = {}
): Promise<GeneratedCxCPdfResult> {
  const reportData = await getAccountsReceivableReportData(db, companyId, options);
  const { buffer, fileName } = renderAccountsReceivablePdfBuffer(reportData);
  return { buffer, fileName, reportData };
}

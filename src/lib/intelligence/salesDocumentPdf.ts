import { jsPDF } from "jspdf";
import type { Firestore } from "firebase-admin/firestore";
import { resolveClientNumber } from "../utils/clientNumber";
import {
  computeSalesDocumentDisplayTotals,
  getSafeItemDiscountPercentage,
  getSafeItemLineTotal,
} from "../utils/discountEngine";
import { normalizeDate } from "../services/bankTransactionMatcher";
import { roundMoney, toNumber } from "./normalize";

export type SalesPdfDocumentType = "pedido" | "remision";

export interface ResolvedSalesPdfItem {
  index: number;
  title: string;
  variantTitle: string;
  sku: string;
  satCode: string;
  comment: string;
  quantity: number;
  unitPrice: number;
  discountPercentage: number;
  lineTotal: number;
}

export interface ResolvedSalesPdfDocument {
  id: string;
  documentType: SalesPdfDocumentType;
  documentNumber: string;
  clientId: string;
  clientName: string;
  clientNumber: string | null;
  status: string;
  statusLabel: string;
  issuedDate: string;
  projectName: string;
  referenceLabel: string;
  referenceValue: string;
  items: ResolvedSalesPdfItem[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  paidAmount: number;
  pendingAmount: number;
  notes: string;
  companyName: string;
  emitterRfc: string;
  emitterAddress: string;
  emitterPhone: string;
}

export interface GeneratedSalesDocPdfResult {
  buffer: Buffer;
  fileName: string;
  document: ResolvedSalesPdfDocument;
}

function formatMoneyEsMx(value: number): string {
  return `$${value.toLocaleString("es-MX", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDisplayDate(rawDate: unknown): string {
  const iso = normalizeDate(rawDate, "");
  if (!iso) return "—";
  try {
    return new Date(`${iso}T12:00:00`).toLocaleDateString("es-MX", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  } catch {
    return iso;
  }
}

function buildFolioCandidates(documentType: SalesPdfDocumentType, rawInput: string): string[] {
  const trimmed = rawInput.trim();
  const candidates = new Set<string>([trimmed, trimmed.toUpperCase()]);
  if (documentType === "pedido") {
    const digitsMatch = trimmed.match(/^(?:PED-)?0*(\d+)$/i);
    if (digitsMatch) {
      candidates.add(`PED-${digitsMatch[1].padStart(5, "0")}`);
      candidates.add(`PED-${digitsMatch[1]}`);
      candidates.add(digitsMatch[1]);
    }
  } else {
    const digitsMatch = trimmed.match(/^(?:REM-)?0*(\d+)$/i);
    if (digitsMatch) {
      candidates.add(`REM-${digitsMatch[1].padStart(5, "0")}`);
      candidates.add(`REM-${digitsMatch[1]}`);
      candidates.add(digitsMatch[1]);
    }
  }
  return Array.from(candidates).filter(Boolean);
}

function mapStatusLabel(documentType: SalesPdfDocumentType, rawStatus: unknown): string {
  const st = String(rawStatus || "").trim().toLowerCase();
  if (st === "cancelado" || st === "cancelada" || st === "cancelled") return "Cancelado";
  if (documentType === "pedido") {
    if (st === "remisionado") return "Remisionado (Entregado)";
    if (st === "pagado") return "Pagado";
    if (st === "por_surtir") return "Por surtir";
    return st ? st.toUpperCase() : "En Proceso";
  }
  if (st === "pagada" || st === "pagado") return "Pagada";
  if (st === "activa" || st === "activo") return "Activa";
  if (st === "facturada") return "Facturada";
  return st ? st.toUpperCase() : "ENTREGADO";
}

function buildSafePdfFileName(documentType: SalesPdfDocumentType, documentNumber: string): string {
  const clean = documentNumber
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const fallback = documentType === "pedido" ? "pedido" : "remision";
  return `${clean || fallback}.pdf`;
}

/**
 * Carga y normaliza un pedido o remisión de venta junto con los metadatos de empresa y cliente
 * para renderizar su PDF oficial desde el servidor MCP.
 */
export async function resolveSalesDocumentForPdf(
  db: Firestore,
  companyId: string,
  refInput: {
    documentType: SalesPdfDocumentType;
    documentId?: string;
    documentNumber?: string;
  }
): Promise<ResolvedSalesPdfDocument> {
  const documentType = refInput.documentType;
  if (documentType !== "pedido" && documentType !== "remision") {
    throw new Error("documentType debe ser 'pedido' o 'remision'.");
  }

  const companyRef = db.collection("companies").doc(companyId);
  const colName = documentType === "pedido" ? "pedidos" : "remisiones";
  const numberField = documentType === "pedido" ? "orderNumber" : "remissionNumber";
  const docCol = companyRef.collection(colName);

  let foundId = "";
  let rawDoc: Record<string, unknown> | null = null;

  if (refInput.documentId?.trim()) {
    const snap = await docCol.doc(refInput.documentId.trim()).get();
    if (!snap.exists) {
      throw new Error(
        `No se encontró ${documentType === "pedido" ? "el pedido" : "la remisión"} con ID '${refInput.documentId}'.`
      );
    }
    foundId = snap.id;
    rawDoc = (snap.data() || {}) as Record<string, unknown>;
  } else if (refInput.documentNumber?.trim()) {
    const folioCandidates = buildFolioCandidates(documentType, refInput.documentNumber);
    for (const candidate of folioCandidates) {
      const snap = await docCol.where(numberField, "==", candidate).limit(1).get();
      if (!snap.empty) {
        foundId = snap.docs[0].id;
        rawDoc = (snap.docs[0].data() || {}) as Record<string, unknown>;
        break;
      }
    }
    if (!rawDoc) {
      throw new Error(
        `No se encontró ${documentType === "pedido" ? "ningún pedido" : "ninguna remisión"} con folio '${refInput.documentNumber.trim()}'.`
      );
    }
  } else {
    throw new Error("Debes especificar documentId o documentNumber.");
  }

  const clientId = String(rawDoc.clientId || "").trim();
  const [companySnap, ticketSnap, clientSnap] = await Promise.all([
    companyRef.get(),
    companyRef.collection("settings").doc("ticket").get(),
    clientId ? companyRef.collection("clients").doc(clientId).get() : Promise.resolve(null),
  ]);

  const companyData = (companySnap.exists ? companySnap.data() : {}) as Record<string, unknown>;
  const ticketData = (ticketSnap.exists ? ticketSnap.data() : {}) as Record<string, unknown>;
  const clientData = (clientSnap && clientSnap.exists ? clientSnap.data() : null) as
    | Record<string, unknown>
    | null;

  const companyName = String(
    ticketData.customCompanyName || companyData.name || "EL ORDEN DE LAS COSAS"
  );
  const emitterRfc =
    ticketData.showRfc !== false
      ? String(ticketData.customRfc || companyData.rfc || "")
      : "";
  const emitterAddress =
    ticketData.showAddress !== false
      ? String(ticketData.customAddress || companyData.address || "")
      : "";
  const emitterPhone =
    ticketData.showPhone !== false
      ? String(ticketData.customPhone || companyData.phone || "")
      : "";

  const clientNumber = resolveClientNumber(rawDoc, clientData || undefined);
  const clientName = String(
    rawDoc.clientName || clientData?.legalName || clientData?.name || "Cliente"
  );
  const documentNumber = String(rawDoc[numberField] || foundId);

  const rawItems = Array.isArray(rawDoc.items) ? (rawDoc.items as Array<Record<string, unknown>>) : [];
  const items: ResolvedSalesPdfItem[] = rawItems.map((item, idx) => {
    const qty = toNumber(item.quantity, 0);
    const unitPrice = toNumber(item.unitPrice, 0);
    const discPct = getSafeItemDiscountPercentage(item.discountPercentage);
    const lineTotal = getSafeItemLineTotal({
      quantity: qty,
      unitPrice,
      discountPercentage: discPct,
    });
    const isService = Boolean(item.isService);
    const title = isService
      ? String(item.description || item.productName || "Servicio")
      : String(item.productName || item.description || "Producto");
    return {
      index: idx + 1,
      title,
      variantTitle: String(item.variantTitle || ""),
      sku: String(item.sku || ""),
      satCode: String(item.satCode || ""),
      comment: String(item.comment || ""),
      quantity: qty,
      unitPrice,
      discountPercentage: discPct,
      lineTotal,
    };
  });

  const totals = computeSalesDocumentDisplayTotals({
    items: rawItems as Array<{ quantity?: unknown; unitPrice?: unknown; discountPercentage?: unknown }>,
    subtotal: rawDoc.subtotal,
    totalDiscount: rawDoc.totalDiscount,
    tax: rawDoc.tax,
    totalAmount: rawDoc.totalAmount ?? rawDoc.total,
  });

  const total = roundMoney(totals.displayTotal);
  const paidAmount = roundMoney(toNumber(rawDoc.paidAmount, 0));
  const pendingAmount = roundMoney(Math.max(0, total - paidAmount));

  return {
    id: foundId,
    documentType,
    documentNumber,
    clientId,
    clientName,
    clientNumber,
    status: String(rawDoc.status || ""),
    statusLabel: mapStatusLabel(documentType, rawDoc.status),
    issuedDate: formatDisplayDate(rawDoc.date ?? rawDoc.createdAt),
    projectName: String(rawDoc.projectName || ""),
    referenceLabel: documentType === "pedido" ? "Ref. Cotización" : "Ref. Pedido",
    referenceValue:
      documentType === "pedido"
        ? String(rawDoc.quoteNumber || "")
        : String(rawDoc.orderNumber || ""),
    items,
    subtotal: roundMoney(totals.displaySubtotal),
    discount: roundMoney(totals.displayDiscount),
    tax: roundMoney(totals.displayTax),
    total,
    paidAmount,
    pendingAmount,
    notes: String(rawDoc.notes || ""),
    companyName,
    emitterRfc,
    emitterAddress,
    emitterPhone,
  };
}

/**
 * Renderiza el PDF tamaño Carta de un pedido o remisión de venta en Buffer.
 */
export function renderSalesDocumentPdfBuffer(
  docData: ResolvedSalesPdfDocument
): { buffer: Buffer; fileName: string } {
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "letter" });

  const TAUPE_DARK: [number, number, number] = [41, 37, 36];
  const TAUPE_MID: [number, number, number] = [120, 113, 108];
  const TAUPE_LIGHT: [number, number, number] = [214, 211, 209];
  const TAUPE_BG: [number, number, number] = [245, 245, 244];
  const ACCENT: [number, number, number] = [79, 70, 229];

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 14;
  const contentWidth = pageWidth - margin * 2;
  let y = 14;

  // Header
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.setTextColor(...TAUPE_DARK);
  doc.text(docData.companyName.toUpperCase(), margin, y + 4);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(...TAUPE_MID);
  const emitterDetails = [
    docData.emitterRfc ? `RFC: ${docData.emitterRfc}` : "",
    docData.emitterPhone ? `Tel: ${docData.emitterPhone}` : "",
    docData.emitterAddress ? docData.emitterAddress : "",
  ]
    .filter(Boolean)
    .join("  •  ");
  if (emitterDetails) {
    const emitterLines = doc.splitTextToSize(emitterDetails, contentWidth * 0.58);
    doc.text(emitterLines, margin, y + 8.5);
  } else {
    doc.text("BusinessFlow ERP", margin, y + 8.5);
  }

  doc.setFont("helvetica", "bold");
  doc.setFontSize(15);
  doc.setTextColor(...TAUPE_DARK);
  const docTitle = docData.documentType === "pedido" ? "PEDIDO DE VENTA" : "REMISIÓN DE VENTA";
  doc.text(docTitle, pageWidth - margin, y + 4.5, { align: "right" });

  doc.setFontSize(11);
  doc.setTextColor(...ACCENT);
  doc.text(docData.documentNumber, pageWidth - margin, y + 10.5, { align: "right" });

  y += 16;
  doc.setDrawColor(...TAUPE_LIGHT);
  doc.setLineWidth(0.4);
  doc.line(margin, y, pageWidth - margin, y);
  y += 5;

  // Client & Document Metadata card
  doc.setFillColor(...TAUPE_BG);
  doc.roundedRect(margin, y, contentWidth, 21, 1.5, 1.5, "F");

  doc.setFontSize(7);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...TAUPE_MID);
  doc.text("CLIENTE", margin + 3, y + 4.5);

  doc.setFontSize(9.5);
  doc.setTextColor(...TAUPE_DARK);
  const clientHeader = docData.clientNumber
    ? `${docData.clientName} (${docData.clientNumber})`
    : docData.clientName;
  const clientLines = doc.splitTextToSize(clientHeader, contentWidth * 0.54);
  doc.text(clientLines, margin + 3, y + 9.5);

  if (docData.projectName) {
    doc.setFontSize(7.5);
    doc.setFont("helvetica", "normal");
    doc.setTextColor(...TAUPE_MID);
    doc.text(`Proyecto: ${docData.projectName}`, margin + 3, y + 17.5);
  }

  const rightX = margin + contentWidth * 0.62;
  doc.setFontSize(7.5);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...TAUPE_MID);
  doc.text("EMITIDO:", rightX, y + 5.5);
  doc.text("ESTATUS:", rightX, y + 10.5);
  if (docData.referenceValue) {
    doc.text(`${docData.referenceLabel.toUpperCase()}:`, rightX, y + 15.5);
  }

  doc.setFont("helvetica", "normal");
  doc.setTextColor(...TAUPE_DARK);
  doc.text(docData.issuedDate, pageWidth - margin - 3, y + 5.5, { align: "right" });
  doc.text(docData.statusLabel, pageWidth - margin - 3, y + 10.5, { align: "right" });
  if (docData.referenceValue) {
    doc.text(docData.referenceValue, pageWidth - margin - 3, y + 15.5, { align: "right" });
  }

  y += 26;

  // Items Table
  const hasLineDiscount = docData.items.some((it) => it.discountPercentage > 0);
  const colWidths = hasLineDiscount
    ? [10, contentWidth - 84, 16, 22, 14, 22]
    : [10, contentWidth - 70, 16, 22, 0, 22];

  const renderTableHeader = (currY: number) => {
    doc.setFillColor(...TAUPE_DARK);
    doc.rect(margin, currY, contentWidth, 7, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(7.5);
    doc.setTextColor(255, 255, 255);

    let x = margin + 2;
    doc.text("#", x, currY + 4.7);
    x += colWidths[0];
    doc.text("DESCRIPCIÓN", x, currY + 4.7);
    x += colWidths[1];
    doc.text("CANT.", x + colWidths[2] - 2, currY + 4.7, { align: "right" });
    x += colWidths[2];
    doc.text("P. UNIT", x + colWidths[3] - 2, currY + 4.7, { align: "right" });
    x += colWidths[3];
    if (hasLineDiscount) {
      doc.text("DESC.", x + colWidths[4] - 2, currY + 4.7, { align: "right" });
      x += colWidths[4];
    }
    doc.text("IMPORTE", x + colWidths[5] - 4, currY + 4.7, { align: "right" });
  };

  renderTableHeader(y);
  y += 7;

  const maxBodyY = pageHeight - 28;
  for (let i = 0; i < docData.items.length; i++) {
    const item = docData.items[i];
    const metaParts: string[] = [];
    if (item.variantTitle) metaParts.push(item.variantTitle);
    if (item.sku) metaParts.push(`SKU: ${item.sku}`);
    if (item.comment) metaParts.push(`Nota: ${item.comment}`);
    const descLines = doc.splitTextToSize(item.title, colWidths[1] - 4);
    const metaLines =
      metaParts.length > 0 ? doc.splitTextToSize(metaParts.join("  •  "), colWidths[1] - 4) : [];

    const rowHeight = Math.max(7, descLines.length * 4 + metaLines.length * 3.4 + 3);
    if (y + rowHeight > maxBodyY) {
      doc.addPage();
      y = 14;
      renderTableHeader(y);
      y += 7;
    }

    if (i % 2 === 1) {
      doc.setFillColor(250, 250, 249);
      doc.rect(margin, y, contentWidth, rowHeight, "F");
    }

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(...TAUPE_DARK);

    let x = margin + 2;
    doc.text(String(item.index), x, y + 4.5);
    x += colWidths[0];

    doc.setFont("helvetica", "bold");
    doc.text(descLines, x, y + 4.5);
    if (metaLines.length > 0) {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7);
      doc.setTextColor(...TAUPE_MID);
      doc.text(metaLines, x, y + 4.5 + descLines.length * 4);
    }

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(...TAUPE_DARK);
    x += colWidths[1];
    doc.text(item.quantity.toLocaleString("es-MX"), x + colWidths[2] - 2, y + 4.5, {
      align: "right",
    });
    x += colWidths[2];
    doc.text(formatMoneyEsMx(item.unitPrice), x + colWidths[3] - 2, y + 4.5, {
      align: "right",
    });
    x += colWidths[3];
    if (hasLineDiscount) {
      doc.text(
        item.discountPercentage > 0 ? `${item.discountPercentage}%` : "—",
        x + colWidths[4] - 2,
        y + 4.5,
        { align: "right" }
      );
      x += colWidths[4];
    }
    doc.setFont("helvetica", "bold");
    doc.text(formatMoneyEsMx(item.lineTotal), x + colWidths[5] - 4, y + 4.5, {
      align: "right",
    });

    y += rowHeight;
    doc.setDrawColor(231, 229, 228);
    doc.setLineWidth(0.2);
    doc.line(margin, y, pageWidth - margin, y);
  }

  y += 6;
  if (y + 38 > pageHeight - 14) {
    doc.addPage();
    y = 14;
  }

  // Notes (left) + Totals summary (right)
  if (docData.notes) {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(7.5);
    doc.setTextColor(...TAUPE_MID);
    doc.text(
      docData.documentType === "pedido" ? "INSTRUCCIONES ESPECIALES" : "OBSERVACIONES",
      margin,
      y + 3
    );
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(...TAUPE_DARK);
    const noteLines = doc.splitTextToSize(docData.notes, contentWidth * 0.52);
    doc.text(noteLines, margin, y + 7.5);
  }

  const totBoxWidth = 74;
  const totBoxX = pageWidth - margin - totBoxWidth;
  let ty = y;

  const drawTotalRow = (label: string, val: string, bold = false, accent = false) => {
    doc.setFont("helvetica", bold ? "bold" : "normal");
    doc.setFontSize(bold ? 9.5 : 8.5);
    doc.setTextColor(...(accent ? ACCENT : TAUPE_DARK));
    doc.text(label, totBoxX + 2, ty + 4);
    doc.text(val, pageWidth - margin - 2, ty + 4, { align: "right" });
    ty += 5.5;
  };

  drawTotalRow("Subtotal:", formatMoneyEsMx(docData.subtotal));
  if (docData.discount > 0.005) {
    drawTotalRow("Descuento:", `-${formatMoneyEsMx(docData.discount)}`);
  }
  drawTotalRow("IVA (16%):", formatMoneyEsMx(docData.tax));
  doc.setDrawColor(...TAUPE_LIGHT);
  doc.setLineWidth(0.3);
  doc.line(totBoxX, ty + 1, pageWidth - margin, ty + 1);
  ty += 2.5;
  drawTotalRow("Total:", formatMoneyEsMx(docData.total), true, true);
  if (docData.paidAmount > 0 || docData.pendingAmount > 0) {
    ty += 1;
    drawTotalRow("Pagado:", formatMoneyEsMx(docData.paidAmount));
    drawTotalRow("Saldo pendiente:", formatMoneyEsMx(docData.pendingAmount), true);
  }

  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(...TAUPE_MID);
    doc.text(
      `Generado vía BusinessFlow ERP • Página ${p} de ${totalPages}`,
      pageWidth / 2,
      pageHeight - 8,
      { align: "center" }
    );
  }

  return {
    buffer: Buffer.from(doc.output("arraybuffer")),
    fileName: buildSafePdfFileName(docData.documentType, docData.documentNumber),
  };
}

export async function generateSalesDocumentPdf(
  db: Firestore,
  companyId: string,
  refInput: {
    documentType: SalesPdfDocumentType;
    documentId?: string;
    documentNumber?: string;
  }
): Promise<GeneratedSalesDocPdfResult> {
  const document = await resolveSalesDocumentForPdf(db, companyId, refInput);
  const { buffer, fileName } = renderSalesDocumentPdfBuffer(document);
  return { buffer, fileName, document };
}

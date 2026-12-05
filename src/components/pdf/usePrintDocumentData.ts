"use client";

import { useEffect, useState } from "react";
import { doc, getDoc } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { formatClientNumber } from "@/lib/utils/clientNumber";
import type {
  PrintCompanyProfile,
  PrintLineItem,
  PrintTicketConfig,
} from "./DocumentPrintLayout";

export interface PrintableDocumentRecord {
  clientId?: string;
  clientName?: string;
  orderNumber?: string;
  invoiceNumber?: string;
  quoteNumber?: string;
  remissionNumber?: string;
  projectName?: string;
  status?: string;
  createdAt?: string | number | Date;
  validUntil?: string | number | Date;
  notes?: string;
  subtotal?: number;
  totalDiscount?: number;
  tax?: number;
  totalAmount?: number;
  imageUrl?: string;
  imagePrompt?: string;
  facturamaUuid?: string;
  cfdiPayload?: {
    PaymentMethod?: string;
    PaymentForm?: string;
    Receiver?: {
      Rfc?: string;
      TaxZipCode?: string;
      FiscalRegime?: string;
      CfdiUse?: string;
    };
  };
  items?: PrintLineItem[];
  [key: string]: unknown;
}

export function computePrintTotals(docData: PrintableDocumentRecord | null | undefined): {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
} {
  const items = Array.isArray(docData?.items) ? docData.items : [];
  const subtotal =
    docData?.subtotal !== undefined
      ? Number(docData.subtotal)
      : items.reduce(
          (sum, item) => sum + Number(item.quantity || 0) * Number(item.unitPrice || 0),
          0
        );
  const discount =
    docData?.totalDiscount !== undefined
      ? Number(docData.totalDiscount)
      : items.reduce(
          (sum, item) =>
            sum +
            Number(item.quantity || 0) *
              Number(item.unitPrice || 0) *
              (Number(item.discountPercentage || 0) / 100),
          0
        );
  const tax = docData?.tax !== undefined ? Number(docData.tax) : (subtotal - discount) * 0.16;
  const total = Number(docData?.totalAmount ?? subtotal - discount + tax);

  return { subtotal, discount, tax, total };
}

export function usePrintDocumentData(
  companyId: string | null | undefined,
  collectionName: "pedidos" | "facturas" | "quotes" | "remisiones",
  docId: string
) {
  const [data, setData] = useState<PrintableDocumentRecord | null>(null);
  const [companyProfile, setCompanyProfile] = useState<PrintCompanyProfile | null>(null);
  const [ticketConfig, setTicketConfig] = useState<PrintTicketConfig | null>(null);
  const [clientNumber, setClientNumber] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;

    async function fetchData() {
      if (!companyId || !docId) return;
      setLoading(true);
      try {
        const [docSnap, companySnap, configSnap] = await Promise.all([
          getDoc(doc(db, "companies", companyId, collectionName, docId)),
          getDoc(doc(db, "companies", companyId)),
          getDoc(doc(db, "companies", companyId, "ticketConfig", "settings")),
        ]);

        if (!active) return;

        if (docSnap.exists()) {
          const docData = docSnap.data() as PrintableDocumentRecord;
          setData(docData);
          let resolvedNum = formatClientNumber(docData);
          if (!resolvedNum && docData.clientId && docData.clientId !== "public") {
            try {
              const clientSnap = await getDoc(
                doc(db, "companies", companyId, "clients", docData.clientId)
              );
              if (active && clientSnap.exists()) {
                resolvedNum = formatClientNumber(clientSnap.data());
              }
            } catch {
              // Ignore fallback lookup errors
            }
          }
          if (active) setClientNumber(resolvedNum);
        } else {
          setData(null);
        }

        if (companySnap.exists()) {
          const c = companySnap.data() as Record<string, unknown>;
          setCompanyProfile({
            name: String(c.name || ""),
            rfc: String(c.rfc || c.RFC || ""),
            address: String(c.address || c.Address || ""),
            phone: String(c.phone || c.Phone || ""),
            email: String(c.email || c.Email || ""),
          });
        }

        if (configSnap.exists()) {
          setTicketConfig(configSnap.data() as PrintTicketConfig);
        }
      } catch (e) {
        console.error(`Error loading PDF report data (${collectionName}):`, e);
      } finally {
        if (active) setLoading(false);
      }
    }

    fetchData();
    return () => {
      active = false;
    };
  }, [companyId, collectionName, docId]);

  return { data, companyProfile, ticketConfig, clientNumber, loading };
}

import { doc, getDoc, getDocs, collection, setDoc, updateDoc, addDoc, increment, query, where } from "firebase/firestore";
import { Firestore } from "firebase/firestore";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { isCreditAccount, findBankAccountingAccount } from "@/types/bank";
import { parseCfdiItems } from "@/lib/cfdi/parseInvoiceItems";
import { normalizeDate } from "@/lib/services/bankTransactionMatcher";
import {
  loadClassificationMemory,
  classifyExpenseItemsBatch,
  classifyProvisionalExpense,
  ClassificationMemory
} from "@/lib/services/expenseClassificationService";
import { buildRepetitiveChargeGroups } from "@/lib/services/repetitiveChargeGrouping";
import {
  computeRealCfdiVatSplit,
  detectBankInstitution,
  detectGatewaySettlement,
  detectThirdPartyPayee,
  extractTransferTrackingKeys,
  findGatewayOrTpvBatchMatch,
  scoreDocumentCandidate,
  type BatchCandidateDoc,
} from "@/lib/services/reconciliationMatchingCore";
export { findBankAccountingAccount };

export interface ReconcileResult {
  success: boolean;
  message: string;
  expenseId?: string;
  outflowId?: string;
  journalEntryId?: string;
}

export interface ReconcileControlSignal {
  isPaused: () => boolean;
  isCancelled: () => boolean;
  onProgress?: (current: number, total: number, message: string) => void;
}

function normalizeDateToISO(dateStr: unknown): string {
  return normalizeDate(dateStr, "");
}

/**
 * Agente Híbrido Determinista + IA para Conciliación Autónoma de Ultra Alto Rendimiento y Bajo Costo
 */
export async function runClientAiReconciliation(
  db: Firestore,
  companyId: string,
  bankAccountId: string,
  userEmail?: string,
  dateRange?: { startDate?: string; endDate?: string },
  control?: ReconcileControlSignal,
  options?: {
    includeProvisionalExpenses?: boolean;
  }
): Promise<{ success: boolean; processedCount: number; details: any[]; cancelled?: boolean; error?: string }> {
  try {
    const includeProvisionalExpenses = options?.includeProvisionalExpenses ?? false;
    control?.onProgress?.(0, 0, "Obteniendo configuración y facturas candidatas...");

    // 1. Obtener API Key de Gemini
    let apiKey = process.env.NEXT_PUBLIC_GEMINI_API_KEY || process.env.GEMINI_API_KEY || "";
    const companyDoc = await getDoc(doc(db, "companies", companyId));
    if (companyDoc.exists() && companyDoc.data()?.geminiApiKey) {
      apiKey = companyDoc.data().geminiApiKey;
    }

    if (!apiKey) {
      return { success: false, processedCount: 0, details: [], error: "No se encontró la API Key de Gemini. Configúrala en el perfil de la empresa o en variables de entorno." };
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

    const generateWithFallback = async (promptText: string) => {
      const modelNames = ["gemini-flash-latest", "gemini-3.6-flash"];
      let lastError: any = null;

      for (const modelName of modelNames) {
        let retries = 3;
        let delayMs = 3000;

        while (retries > 0) {
          try {
            const model = genAI.getGenerativeModel({
              model: modelName,
              generationConfig: { responseMimeType: "application/json" }
            });
            const result = await model.generateContent(promptText);
            let rawText = result.response.text().trim();
            if (rawText.startsWith("```")) {
              rawText = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
            }
            return rawText;
          } catch (err: any) {
            lastError = err;
            const msg = err.message || "";
            const isQuota = msg.includes("429") || msg.includes("Quota exceeded") || msg.includes("rate-limits");
            const isNotFound = msg.includes("404") || msg.includes("not found") || msg.includes("no longer available");

            if (isQuota) {
              if (retries > 1) {
                console.warn(`⏳ Límite de cuota (429) en ${modelName}. Esperando ${delayMs / 1000}s (reintento ${4 - retries}/3)...`);
                await sleep(delayMs);
                delayMs *= 1.5;
                retries--;
                continue;
              }
              throw new Error("Límite de cuota excedido en la API Key de Gemini (Error 429). Por favor espera un minuto o configura tu clave API propia en Configuración > Empresa.");
            }

            if (isNotFound) {
              console.warn(`⚠️ Modelo ${modelName} no disponible (404). Probando siguiente modelo...`);
              break;
            }

            console.warn(`⚠️ Error con ${modelName}: ${msg}`);
            break;
          }
        }
      }

      throw new Error(`Error en Gemini API: ${lastError?.message || "No se pudo conectar con Gemini."}`);
    };

    // 2. Obtener Facturas Candidatas del Inbox y Gastos Manuales Pendientes
    const candidates: any[] = [];
    
    try {
      const inboxSnap = await getDocs(query(collection(db, "companies", companyId, "expenses_inbox"), where("status", "!=", "paid")));
      inboxSnap.forEach(d => {
        const data = d.data();
        candidates.push({
          id: d.id,
          uuid: data.uuid,
          invoiceNumber: data.invoiceNumber || data.folio,
          date: data.date,
          total: data.total || data.amount || 0,
          subtotal: data.subtotal,
          tax: data.tax ?? data.iva ?? data.vatAmount,
          vatRate: data.vatRate,
          emitterName: data.emisorName || data.vendorName || data.issuerName,
          emitterRfc: data.emisorRfc || data.vendorRfc || data.issuerRfc,
          concept: data.concept || (data.conceptos ? JSON.stringify(data.conceptos) : ""),
          items: data.items,
          xmlBase64: data.xmlBase64,
          _type: "gasto"
        });
      });
    } catch (e) {
      const inboxSnapAll = await getDocs(collection(db, "companies", companyId, "expenses_inbox"));
      inboxSnapAll.forEach(d => {
        const data = d.data();
        if (data.status !== "paid") {
          candidates.push({
            id: d.id,
            uuid: data.uuid,
            invoiceNumber: data.invoiceNumber || data.folio,
            date: data.date,
            total: data.total || data.amount || 0,
            subtotal: data.subtotal,
            tax: data.tax ?? data.iva ?? data.vatAmount,
            vatRate: data.vatRate,
            emitterName: data.emisorName || data.vendorName || data.issuerName,
            emitterRfc: data.emisorRfc || data.vendorRfc || data.issuerRfc,
            concept: data.concept || (data.conceptos ? JSON.stringify(data.conceptos) : ""),
            items: data.items,
            xmlBase64: data.xmlBase64,
            _type: "gasto"
          });
        }
      });
    }

    const existingProvByTxId = new Map<string, { id: string; docNumber: string; data: any }>();
    try {
      const allExpensesSnap = await getDocs(collection(db, "companies", companyId, "expenses"));
      allExpensesSnap.forEach(d => {
        const data = d.data();
        const isProv = Boolean(
          data.isProvisional ||
          data.isPendingFiscalInvoice ||
          (data.documentNumber && data.documentNumber.startsWith("PROV-"))
        );
        if (!isProv && data.status !== "paid" && data.status !== "cancelado") {
          candidates.push({
            id: d.id,
            documentNumber: data.documentNumber,
            date: data.date,
            total: data.amount || 0,
            vendorName: data.vendorName,
            concept: data.concept,
            _type: "gasto_manual"
          });
        }
        if (isProv && data.linkedBankTransactionId) {
          existingProvByTxId.set(data.linkedBankTransactionId, { id: d.id, docNumber: data.documentNumber, data });
        }
        if (isProv && Array.isArray(data.linkedBankTransactionIds)) {
          for (const linkedTxId of data.linkedBankTransactionIds) {
            existingProvByTxId.set(linkedTxId, { id: d.id, docNumber: data.documentNumber, data });
          }
        }
      });
    } catch (e) {
      console.warn("Error prefetching expenses for candidates and provisional index:", e);
    }

    // 3. Obtener Cuentas Contables, Cuentas Bancarias y Catálogo Oficial de Proveedores
    const accountsSnap = await getDocs(collection(db, "companies", companyId, "accounts"));
    const allAccounts = accountsSnap.docs.map(d => ({ id: d.id, ...d.data() } as any));

    const bankAccountsSnap = await getDocs(collection(db, "companies", companyId, "bankAccounts"));
    const allBankAccounts = bankAccountsSnap.docs.map(d => ({ id: d.id, ...d.data() } as any));
    const currentBankAccount = allBankAccounts.find(b => b.id === bankAccountId) || { id: bankAccountId };
    const otherBankAccounts = allBankAccounts.filter(b => b.id !== bankAccountId);

    const isCredit = isCreditAccount(currentBankAccount);
    const defaultPaymentMethod = isCredit ? "Tarjeta de Crédito" : "Transferencia";

    let bankAccountInfo = findBankAccountingAccount(currentBankAccount, allAccounts);
    if (!bankAccountInfo) {
      bankAccountInfo = isCredit
        ? { id: "acc-205-01", code: "205.01", name: currentBankAccount.name || currentBankAccount.Name || "Tarjetas de Crédito (Pasivo)" }
        : { id: "acc-102-01", code: "102.01", name: currentBankAccount.name || currentBankAccount.Name || "Banco" };
    }

    const vendorsSnap = await getDocs(collection(db, "companies", companyId, "vendors"));
    const officialVendors = vendorsSnap.docs.map(d => {
      const data = d.data();
      return {
        id: d.id,
        name: (data.name || data.LegalName || "").trim(),
        legalName: (data.LegalName || data.name || "").trim(),
        rfc: (data.rfc || "").toUpperCase().trim()
      };
    });

    const resolveVendorAndConcept = (
      rawConcept: string,
      bankName: string,
      aiVendorName?: string,
      aiConcept?: string
    ): { vendorId: string; vendorName: string; vendorRfc: string; concept: string } => {
      const conceptUpper = (rawConcept || "").toUpperCase().trim();

      // 1. Detectar si es un cargo/comisión propio del banco o tarjeta de crédito
      const isBankCharge = 
        conceptUpper.includes("TASA DE DES") || 
        conceptUpper.includes("COM. VTA.") || 
        conceptUpper.includes("IVA TASA") || 
        conceptUpper.includes("IVA COM.") || 
        conceptUpper.includes("RETIRO CAJERO") || 
        conceptUpper.includes("COMISION") || 
        conceptUpper.includes("ANUALIDAD") ||
        conceptUpper.includes("INTERES") ||
        conceptUpper.includes("SEGURO") ||
        conceptUpper.includes("CARGO POR") ||
        conceptUpper.includes("DISPOSICION") ||
        conceptUpper.includes("TERMINALES PUNTO DE VENTA");

      if (isBankCharge) {
        const cleanBankName = bankName || "Institución Bancaria";
        const bNameUpper = cleanBankName.toUpperCase().trim();

        // Buscar estrictamente al proveedor oficial que corresponda a la institución de la cuenta actual
        const matchedBank = officialVendors.find(v => {
          const vName = (v.name || "").toUpperCase().trim();
          const vLegal = (v.legalName || "").toUpperCase().trim();
          const combined = `${vName} ${vLegal}`;

          if (bNameUpper.includes("BBVA") || bNameUpper.includes("BANCOMER")) {
            return combined.includes("BBVA") || combined.includes("BANCOMER");
          }
          if (bNameUpper.includes("BANREGIO") || bNameUpper.includes("REGIONAL")) {
            return combined.includes("BANREGIO") || combined.includes("BANCO REGIONAL");
          }
          if (bNameUpper.includes("BAJIO") || bNameUpper.includes("BANBAJIO")) {
            return combined.includes("BAJIO") || combined.includes("BANBAJIO");
          }
          if (bNameUpper.includes("INBURSA")) {
            return combined.includes("INBURSA");
          }
          if (bNameUpper.includes("SANTANDER")) {
            return combined.includes("SANTANDER");
          }
          if (bNameUpper.includes("BANORTE")) {
            return combined.includes("BANORTE");
          }
          if (bNameUpper.includes("CITIBANAMEX") || bNameUpper.includes("BANAMEX")) {
            return combined.includes("CITIBANAMEX") || combined.includes("BANAMEX");
          }
          if (bNameUpper.includes("AMEX") || bNameUpper.includes("AMERICAN EXPRESS")) {
            return combined.includes("AMERICAN EXPRESS") || combined.includes("AMEX");
          }

          return (bNameUpper.length >= 4 && combined.includes(bNameUpper)) ||
                 (vName.length >= 4 && bNameUpper.includes(vName));
        });

        let cleanConceptDesc = "Comisiones y servicios bancarios";
        if (conceptUpper.includes("IVA TASA") || conceptUpper.includes("IVA COM")) {
          cleanConceptDesc = "IVA de comisión / tasa por terminal TPV";
        } else if (conceptUpper.includes("TASA DE DES") || conceptUpper.includes("COM. VTA.")) {
          cleanConceptDesc = "Comisión / Tasa de descuento por terminal TPV";
        } else if (conceptUpper.includes("RETIRO CAJERO")) {
          cleanConceptDesc = "Retiro de efectivo en cajero automático";
        } else if (conceptUpper.includes("IVA INTERES")) {
          cleanConceptDesc = "IVA de intereses por financiamiento";
        } else if (conceptUpper.includes("INTERES")) {
          cleanConceptDesc = "Intereses por financiamiento de tarjeta de crédito";
        } else if (conceptUpper.includes("ANUALIDAD")) {
          cleanConceptDesc = "Comisión por anualidad de tarjeta de crédito";
        } else if (conceptUpper.includes("SEGURO")) {
          cleanConceptDesc = "Seguro asociado a tarjeta / cuenta bancaria";
        } else if (conceptUpper.includes("DISPOSICION")) {
          cleanConceptDesc = "Comisión por disposición de efectivo";
        }

        return {
          vendorId: matchedBank ? matchedBank.id : "",
          vendorName: matchedBank ? (matchedBank.name || matchedBank.legalName || cleanBankName) : cleanBankName,
          vendorRfc: matchedBank ? matchedBank.rfc : "",
          concept: cleanConceptDesc
        };
      }

      // 2. Extraer RFC del concepto si existe (ej. "RFC: TME 840315KT6" -> "TME840315KT6")
      const rfcMatch = rawConcept.match(/RFC:\s*([A-Z&Ñ]{3,4}\s*\d{6}\s*[A-Z0-9]{3})/i);
      if (rfcMatch) {
        const extractedRfc = rfcMatch[1].replace(/\s+/g, "").toUpperCase();
        const vendorByRfc = officialVendors.find(v => v.rfc && v.rfc.replace(/\s+/g, "").toUpperCase() === extractedRfc);
        if (vendorByRfc) {
          return {
            vendorId: vendorByRfc.id,
            vendorName: vendorByRfc.name,
            vendorRfc: vendorByRfc.rfc,
            concept: aiConcept || `Gasto operativo con ${vendorByRfc.name}`
          };
        }
      }

      // 3. Buscar coincidencia por nombre o razón social en el catálogo oficial
      const vendorByName = officialVendors.find(v => {
        const vName = v.name.toUpperCase().trim();
        const vLegal = v.legalName.toUpperCase().trim();
        if (vName.length >= 4 && conceptUpper.includes(vName)) return true;
        if (vLegal.length >= 4 && conceptUpper.includes(vLegal)) return true;
        return false;
      });

      if (vendorByName) {
        return {
          vendorId: vendorByName.id,
          vendorName: vendorByName.name,
          vendorRfc: vendorByName.rfc,
          concept: aiConcept || `Gasto operativo con ${vendorByName.name}`
        };
      }

      // 4. Si la IA sugirió un nombre, validar si existe en la lista oficial
      if (aiVendorName) {
        const aiUpper = aiVendorName.toUpperCase().trim();
        const vendorByAi = officialVendors.find(v => {
          const vName = v.name.toUpperCase().trim();
          return vName === aiUpper || vName.includes(aiUpper) || aiUpper.includes(vName);
        });

        if (vendorByAi) {
          return {
            vendorId: vendorByAi.id,
            vendorName: vendorByAi.name,
            vendorRfc: vendorByAi.rfc,
            concept: aiConcept || `Gasto operativo con ${vendorByAi.name}`
          };
        }
      }

      // 5. Si no coincide con un proveedor oficial registrado, conservar el nombre sugerido para el gasto provisional
      return {
        vendorId: "",
        vendorName: aiVendorName || "Proveedor Pendiente de Asignar",
        vendorRfc: "",
        concept: aiConcept || rawConcept
      };
    };

    // 4. Conciliación Determinista de Traspasos Entre Cuentas Propias ($0.00 MXN IA)
    control?.onProgress?.(0, 0, "Cargando movimientos bancarios...");
    const details: any[] = [];
    let processedCount = 0;

    const txsSnap = await getDocs(collection(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions"));
    let allCurrentPendingTxs = txsSnap.docs
      .map(d => ({ id: d.id, ...d.data() } as any))
      .filter(t => !t.reconciled);

    if (dateRange?.startDate) {
      allCurrentPendingTxs = allCurrentPendingTxs.filter(t => normalizeDateToISO(t.date || "") >= dateRange.startDate!);
    }
    if (dateRange?.endDate) {
      allCurrentPendingTxs = allCurrentPendingTxs.filter(t => normalizeDateToISO(t.date || "") <= dateRange.endDate!);
    }

    const reconciledTransferTxIds = new Set<string>();

    // Helper para verificar si un egreso de cuenta de cheques/débito tiene evidencia inequívoca de pago a tarjeta de crédito
    const hasExplicitCardPaymentEvidence = (debitText: string, creditAccountName: string): boolean => {
      const text = (debitText || "").toLowerCase();
      if (
        text.includes("tarjeta") ||
        text.includes("tarj") ||
        /\btdc\b/.test(text) ||
        /\btc\b/.test(text) ||
        text.includes("t.c.") ||
        text.includes("pago de tarjeta") ||
        text.includes("pago tarjeta") ||
        text.includes("pago servicio: tarjeta") ||
        text.includes("pago tc")
      ) {
        return true;
      }
      const accName = (creditAccountName || "").toLowerCase().trim();
      if (accName && accName.length >= 4 && text.includes(accName)) {
        return true;
      }
      return false;
    };

    // Helper para extraer secuencias numéricas de folios o referencias SPEI / BNET (de 6 a 24 dígitos)
    const extractNumericTokens = (text: string): string[] => {
      if (!text) return [];
      const matches = text.match(/\d{6,24}/g) || [];
      const tokens: string[] = [];
      for (const m of matches) {
        if (/^0+$/.test(m)) continue;
        tokens.push(m);
        // Si es una referencia compuesta larga (ej. BNET01002610080025160590),
        // extraer también los últimos 10 y 7 dígitos que corresponden al folio o rastreo original
        if (m.length >= 14) {
          tokens.push(m.slice(-10));
          tokens.push(m.slice(-7));
        }
      }
      return Array.from(new Set(tokens.filter(t => t.length >= 6 && !/^0+$/.test(t))));
    };

    if (otherBankAccounts.length > 0 && allCurrentPendingTxs.length > 0) {
      control?.onProgress?.(0, allCurrentPendingTxs.length, "Buscando traspasos entre cuentas propias...");

      // Cargar movimientos pendientes y ya conciliados de las otras cuentas bancarias
      const otherPendingTxs: Array<{ tx: any; bankAccountId: string; bankAccount: any }> = [];
      const otherReconciledTxs: Array<{ tx: any; bankAccountId: string; bankAccount: any }> = [];
      for (const otherAcc of otherBankAccounts) {
        const otherSnap = await getDocs(collection(db, "companies", companyId, "bankAccounts", otherAcc.id, "transactions"));
        otherSnap.docs.forEach(d => {
          const data = d.data();
          if (!data.reconciled) {
            otherPendingTxs.push({
              tx: { id: d.id, ...data },
              bankAccountId: otherAcc.id,
              bankAccount: otherAcc
            });
          } else {
            otherReconciledTxs.push({
              tx: { id: d.id, ...data },
              bankAccountId: otherAcc.id,
              bankAccount: otherAcc
            });
          }
        });
      }

      const matchedTargetIds = new Set<string>();

      for (const cTx of allCurrentPendingTxs) {
        if (control?.isCancelled()) break;
        while (control?.isPaused()) {
          if (control?.isCancelled()) break;
          await sleep(500);
        }

        const cAbs = Math.abs(cTx.amount);
        const cSign = Math.sign(cTx.amount);
        const cDateStr = normalizeDateToISO(cTx.date || "");
        const cDate = new Date(cDateStr + "T00:00:00");
        const cConcept = (cTx.concept || "").toLowerCase();
        const cRef = (cTx.reference || "").toLowerCase();
        const cTokens = extractNumericTokens((cTx.concept || "") + " " + (cTx.reference || ""));
        const isCurrentCredit = isCreditAccount(currentBankAccount);

        // Buscar candidatos con signo opuesto y mismo importe en las demás cuentas
        const candidates: Array<{
          item: typeof otherPendingTxs[0];
          diffDays: number;
          score: number;
          hasTransferKeyword: boolean;
          hasExactRefMatch: boolean;
          isCreditCardPayment: boolean;
        }> = [];

        for (const item of otherPendingTxs) {
          if (matchedTargetIds.has(item.tx.id)) continue;
          if (Math.sign(item.tx.amount) === cSign) continue;
          if (Math.abs(Math.abs(item.tx.amount) - cAbs) >= 0.01) continue;

          const isOtherCredit = isCreditAccount(item.bankAccount);
          const isRelationshipWithCreditCard = isCurrentCredit || isOtherCredit;

          // Dos tarjetas de crédito no se transfieren entre sí
          if (isCurrentCredit && isOtherCredit) continue;

          let isCreditCardPayment = false;
          let isCheckingTransfer = false;

          if (isRelationshipWithCreditCard) {
            const debitTx = !isCurrentCredit ? cTx : item.tx;
            const creditTx = isCurrentCredit ? cTx : item.tx;
            const creditAccount = isCurrentCredit ? currentBankAccount : item.bankAccount;

            // En un pago a tarjeta, la cuenta bancaria/débito DEBE ser la salida (< 0)
            // y la tarjeta de crédito DEBE ser el abono (> 0).
            if (debitTx.amount > 0 || creditTx.amount < 0) {
              continue;
            }

            const debitText = ((debitTx.concept || "") + " " + (debitTx.reference || "")).toLowerCase();
            const hasCardEvidence = hasExplicitCardPaymentEvidence(debitText, creditAccount.name || creditAccount.Name || "");

            // REGLA CRÍTICA:
            // Si la salida de la cuenta bancaria NO menciona tarjeta de crédito / TDC / etc.
            // (ej. dice "SPEI ENVIADO BANREGIO", "TRASPASO", "PAGO CUENTA DE TERCERO", "NOMINA"),
            // NO debe emparejarse con la tarjeta de crédito. Es un traspaso a cuentas de cheques o pago a terceros.
            if (!hasCardEvidence) {
              continue;
            }

            isCreditCardPayment = true;
          } else {
            isCheckingTransfer = true;
          }

          const oDateStr = normalizeDateToISO(item.tx.date || "");
          const oDate = new Date(oDateStr + "T00:00:00");
          const diffDays = Math.round(Math.abs((cDate.getTime() - oDate.getTime()) / (1000 * 60 * 60 * 24)));
          // Ventana de tolerancia a 3 días naturales
          if (isNaN(diffDays) || diffDays > 3) continue;

          const oConcept = (item.tx.concept || "").toLowerCase();
          const oRef = (item.tx.reference || "").toLowerCase();
          const oCombined = oConcept + " " + oRef;

          // Excluir pagos a terceros/wallets (ej. STP/Paquetería/Skydrop, OXXO, cajeros) en traspasos bancarios
          if (isCheckingTransfer) {
            const cThird = detectThirdPartyPayee(cTx.concept, cTx.reference);
            const oThird = detectThirdPartyPayee(item.tx.concept, item.tx.reference);
            if (cThird || oThird) continue;
          }

          // Cruce estricto SPEI / BNET / tracking tokens normalizados
          const cSpeiKeys = extractTransferTrackingKeys(`${cTx.concept || ""} ${cTx.reference || ""}`);
          const oSpeiKeys = extractTransferTrackingKeys(`${item.tx.concept || ""} ${item.tx.reference || ""}`);
          const oSpeiSet = new Set(oSpeiKeys);
          const matchedSpeiKeys = cSpeiKeys.filter(k => oSpeiSet.has(k));
          let hasExactRefMatch = matchedSpeiKeys.length > 0;
          if (!hasExactRefMatch && cSpeiKeys.length > 0 && oSpeiKeys.length > 0) {
            // Ambas transacciones tienen clave SPEI explícita y NO coinciden -> descartar conflicto
            continue;
          }
          if (!hasExactRefMatch) {
            for (const tok of cTokens) {
              if (oCombined.includes(tok)) {
                hasExactRefMatch = true;
                break;
              }
            }
          }
          if (!hasExactRefMatch) {
            const oTokens = extractNumericTokens(oCombined);
            const cCombined = cConcept + " " + cRef;
            for (const tok of oTokens) {
              if (cCombined.includes(tok)) {
                hasExactRefMatch = true;
                break;
              }
            }
          }

          // Detección de afinidad o conflicto institucional
          const currentBankInst = detectBankInstitution((currentBankAccount.name || "") + " " + (currentBankAccount.Name || ""));
          const targetBankInst = detectBankInstitution((item.bankAccount.name || "") + " " + (item.bankAccount.Name || ""));

          const cConceptBank = detectBankInstitution(cConcept);
          const oConceptBank = detectBankInstitution(oConcept);

          // Si el concepto menciona un banco destino diferente al del candidato, descartar conflicto
          if (cConceptBank && targetBankInst && cConceptBank !== targetBankInst) {
            continue;
          }
          if (oConceptBank && currentBankInst && oConceptBank !== currentBankInst) {
            continue;
          }

          let score = 50 - (diffDays * 5);

          // Bonificaciones institucionales
          if (cConceptBank && targetBankInst && cConceptBank === targetBankInst) {
            score += 60; // Ej: BBVA dice "SPEI ENVIADO BANREGIO" y la cuenta candidata es Banregio
          }
          if (oConceptBank && currentBankInst && oConceptBank === currentBankInst) {
            score += 40; // Ej: Banregio dice "SPEI. BBVA MEXICO" y la cuenta actual es BBVA
          }

          if (hasExactRefMatch) {
            score += 70; // Coincidencia de rastreo SPEI / BNET
          }

          const transferKeywords = ["traspas", "spei", "transferencia", "transfer", "bnet", "pago servicio"];
          const hasTransferKeyword = 
            transferKeywords.some(kw => cConcept.includes(kw)) ||
            transferKeywords.some(kw => oConcept.includes(kw));

          if (hasTransferKeyword) {
            score += 30;
          }

          if (isCreditCardPayment) {
            score += 50; // Abono a tarjeta de crédito con evidencia explícita en el débito
            if (currentBankInst && targetBankInst && currentBankInst === targetBankInst) {
              score += 40; // Misma institución (ej. Cheques Banregio pagando Tarjeta Banregio)
            }
          } else if (isCheckingTransfer) {
            score += 30; // Traspaso entre cuentas bancarias de cheques
          }

          candidates.push({
            item,
            diffDays,
            score,
            hasTransferKeyword,
            hasExactRefMatch,
            isCreditCardPayment
          });
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => b.score - a.score);
          const best = candidates[0];
          const runnerUp = candidates[1];
          const hasAmbiguousTie =
            Boolean(runnerUp) &&
            !best.hasExactRefMatch &&
            runnerUp.score >= best.score - 5;

          // Validación estricta: bloquear empates ambiguos sin clave SPEI única
          const isConfidentMatch = !hasAmbiguousTie && best.score >= 75 && (
            best.hasExactRefMatch ||
            (best.hasTransferKeyword && best.score >= 100) ||
            best.isCreditCardPayment
          );

          if (isConfidentMatch) {
            const targetItem = best.item;
            matchedTargetIds.add(targetItem.tx.id);
            reconciledTransferTxIds.add(cTx.id);

            const matchTypeLabel = best.isCreditCardPayment ? "Pago de tarjeta de crédito" : "Traspaso propio";

            control?.onProgress?.(
              processedCount + 1,
              allCurrentPendingTxs.length,
              `${matchTypeLabel} emparejado ($${cAbs.toFixed(2)}): ${currentBankAccount.name || currentBankAccount.Name || "Cuenta"} <-> ${targetItem.bankAccount.name || targetItem.bankAccount.Name || "Cuenta"}`
            );

            try {
              // Cuentas contables para ambas cuentas
              const currentAccountingAccount = findBankAccountingAccount(currentBankAccount, allAccounts);
              const currentBankAccountingId = currentAccountingAccount?.id;
              const targetAccountingAccount = findBankAccountingAccount(targetItem.bankAccount, allAccounts);
              const targetBankAccountingId = targetAccountingAccount?.id;

              // Actualizar transacción actual
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", cTx.id), {
                reconciled: true,
                matchedAt: new Date().toISOString(),
                reconcileType: "transfer",
                matchedDocumentId: targetItem.tx.id,
                matchedAccountId: targetItem.bankAccountId,
                reconciledBy: "AI_AGENT (Determinista)",
                aiMatchReason: `${matchTypeLabel} emparejado con ${targetItem.bankAccount.name || targetItem.bankAccount.Name || "otra cuenta bancaria"}`
              });

              // Actualizar transacción destino
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", targetItem.bankAccountId, "transactions", targetItem.tx.id), {
                reconciled: true,
                matchedAt: new Date().toISOString(),
                reconcileType: "transfer",
                matchedDocumentId: cTx.id,
                matchedAccountId: bankAccountId,
                reconciledBy: "AI_AGENT (Determinista)",
                aiMatchReason: `${matchTypeLabel} emparejado con ${currentBankAccount.name || currentBankAccount.Name || "otra cuenta bancaria"}`
              });

              const isCurrentOutflow = cTx.amount < 0;

              if (isCurrentOutflow) {
                await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId), {
                  balance: increment(-cAbs)
                });
                await updateDoc(doc(db, "companies", companyId, "bankAccounts", targetItem.bankAccountId), {
                  balance: increment(cAbs)
                });

                if (currentBankAccountingId && !currentBankAccountingId.startsWith("acc-")) {
                  await updateDoc(doc(db, "companies", companyId, "accounts", currentBankAccountingId), {
                    balance: increment(-cAbs)
                  }).catch(() => {});
                }
                if (targetBankAccountingId && !targetBankAccountingId.startsWith("acc-")) {
                  await updateDoc(doc(db, "companies", companyId, "accounts", targetBankAccountingId), {
                    balance: increment(cAbs)
                  }).catch(() => {});
                }

                if (currentAccountingAccount && targetAccountingAccount) {
                  const entries = [
                    {
                      accountId: targetBankAccountingId,
                      accountCode: targetAccountingAccount.code,
                      accountName: targetAccountingAccount.name,
                      debit: cAbs,
                      credit: 0
                    },
                    {
                      accountId: currentBankAccountingId,
                      accountCode: currentAccountingAccount.code,
                      accountName: currentAccountingAccount.name,
                      debit: 0,
                      credit: cAbs
                    }
                  ];

                  await addDoc(collection(db, "companies", companyId, "journal_entries"), {
                    type: "diario",
                    date: cTx.date || new Date().toISOString().split("T")[0],
                    description: `${matchTypeLabel}: ${cTx.concept || "Salida"} -> ${targetItem.tx.concept || "Entrada"}`,
                    referenceId: cTx.id,
                    referenceType: "bank_transfer_reconciliation",
                    createdAt: new Date().toISOString(),
                    status: "activa",
                    entries
                  }).catch(err => console.warn("Error creando póliza de traspaso:", err));
                }
              } else {
                await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId), {
                  balance: increment(cAbs)
                });
                await updateDoc(doc(db, "companies", companyId, "bankAccounts", targetItem.bankAccountId), {
                  balance: increment(-cAbs)
                });

                if (currentBankAccountingId && !currentBankAccountingId.startsWith("acc-")) {
                  await updateDoc(doc(db, "companies", companyId, "accounts", currentBankAccountingId), {
                    balance: increment(cAbs)
                  }).catch(() => {});
                }
                if (targetBankAccountingId && !targetBankAccountingId.startsWith("acc-")) {
                  await updateDoc(doc(db, "companies", companyId, "accounts", targetBankAccountingId), {
                    balance: increment(-cAbs)
                  }).catch(() => {});
                }

                if (currentAccountingAccount && targetAccountingAccount) {
                  const entries = [
                    {
                      accountId: currentBankAccountingId,
                      accountCode: currentAccountingAccount.code,
                      accountName: currentAccountingAccount.name,
                      debit: cAbs,
                      credit: 0
                    },
                    {
                      accountId: targetBankAccountingId,
                      accountCode: targetAccountingAccount.code,
                      accountName: targetAccountingAccount.name,
                      debit: 0,
                      credit: cAbs
                    }
                  ];

                  await addDoc(collection(db, "companies", companyId, "journal_entries"), {
                    type: "diario",
                    date: cTx.date || new Date().toISOString().split("T")[0],
                    description: `${matchTypeLabel}: ${targetItem.tx.concept || "Salida"} -> ${cTx.concept || "Entrada"}`,
                    referenceId: cTx.id,
                    referenceType: "bank_transfer_reconciliation",
                    createdAt: new Date().toISOString(),
                    status: "activa",
                    entries
                  }).catch(err => console.warn("Error creando póliza de traspaso:", err));
                }
              }

              processedCount++;
              details.push({
                txId: cTx.id,
                action: "TRANSFER",
                documentNumber: `TRASPASO-${targetItem.bankAccount.name || targetItem.bankAccount.Name || "BANCO"}`,
                reasoning: `Conciliación determinista de ${matchTypeLabel.toLowerCase()} ($0.00 IA): Monto $${cAbs.toFixed(2)} con cuenta ${targetItem.bankAccount.name || targetItem.bankAccount.Name}`
              });
            } catch (txErr) {
              console.error(`Error procesando traspaso ${cTx.id}:`, txErr);
            }
          }
        }

        // Si es abono de tarjeta de crédito y no encontró contraparte pendiente, buscar en movimientos ya conciliados de las otras cuentas
        if (!reconciledTransferTxIds.has(cTx.id) && isCurrentCredit && cTx.amount > 0) {
          const pastCandidates: Array<{
            item: typeof otherReconciledTxs[0];
            diffDays: number;
          }> = [];

          for (const item of otherReconciledTxs) {
            if (item.tx.amount >= 0) continue; // Debe ser cargo/egreso en la cuenta de cheques
            if (Math.abs(Math.abs(item.tx.amount) - cAbs) >= 0.01) continue;

            const oDateStr = normalizeDateToISO(item.tx.date || "");
            const oDate = new Date(oDateStr + "T00:00:00");
            const diffDays = Math.round(Math.abs((cDate.getTime() - oDate.getTime()) / (1000 * 60 * 60 * 24)));
            if (isNaN(diffDays) || diffDays > 3) continue;

            const oConcept = (item.tx.concept || "").toLowerCase();
            const isCardPayment = 
              oConcept.includes("tarjeta") || 
              oConcept.includes("tc") || 
              oConcept.includes("tdc") || 
              oConcept.includes("pago") || 
              oConcept.includes("traspas") ||
              item.tx.reconcileType === "transfer" ||
              item.tx.matchedAccountId === bankAccountId;

            if (isCardPayment) {
              pastCandidates.push({ item, diffDays });
            }
          }

          if (pastCandidates.length > 0) {
            pastCandidates.sort((a, b) => a.diffDays - b.diffDays);
            const targetItem = pastCandidates[0].item;
            reconciledTransferTxIds.add(cTx.id);

            control?.onProgress?.(
              processedCount + 1,
              allCurrentPendingTxs.length,
              `Abono de tarjeta vinculado con cargo bancario ($${cAbs.toFixed(2)}): ${targetItem.bankAccount.name || "Cuenta Bancaria"}`
            );

            try {
              // Actualizar transacción actual de tarjeta
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", cTx.id), {
                reconciled: true,
                matchedAt: new Date().toISOString(),
                reconcileType: "transfer",
                matchedDocumentId: targetItem.tx.id,
                matchedAccountId: targetItem.bankAccountId,
                reconciledBy: "AI_AGENT (Determinista)",
                aiMatchReason: `Abono de tarjeta emparejado con movimiento en ${targetItem.bankAccount.name || targetItem.bankAccount.Name || "cuenta bancaria"}`
              });

              // Actualizar saldo de la tarjeta de crédito (disminuye deuda)
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId), {
                balance: increment(cAbs)
              });

              const currentAccountingAccount = findBankAccountingAccount(currentBankAccount, allAccounts);
              const currentBankAccountingId = currentAccountingAccount?.id;
              const targetAccountingAccount = findBankAccountingAccount(targetItem.bankAccount, allAccounts);
              const targetBankAccountingId = targetAccountingAccount?.id;

              if (currentBankAccountingId && !currentBankAccountingId.startsWith("acc-")) {
                await updateDoc(doc(db, "companies", companyId, "accounts", currentBankAccountingId), {
                  balance: increment(cAbs)
                }).catch(() => {});
              }

              if (currentAccountingAccount && targetAccountingAccount) {
                const entries = [
                  {
                    accountId: currentBankAccountingId,
                    accountCode: currentAccountingAccount.code,
                    accountName: currentAccountingAccount.name,
                    debit: cAbs,
                    credit: 0
                  },
                  {
                    accountId: targetBankAccountingId,
                    accountCode: targetAccountingAccount.code,
                    accountName: targetAccountingAccount.name,
                    debit: 0,
                    credit: cAbs
                  }
                ];

                await addDoc(collection(db, "companies", companyId, "journal_entries"), {
                  type: "diario",
                  date: cTx.date || new Date().toISOString().split("T")[0],
                  description: `Abono a Tarjeta: ${targetItem.tx.concept || "Cargo banco"} -> ${cTx.concept || "Abono tarjeta"}`,
                  referenceId: cTx.id,
                  referenceType: "bank_transfer_reconciliation",
                  createdAt: new Date().toISOString(),
                  status: "activa",
                  entries
                }).catch(err => console.warn("Error creando póliza de abono:", err));
              }

              processedCount++;
              details.push({
                txId: cTx.id,
                action: "TRANSFER",
                documentNumber: `ABONO-TC-${targetItem.bankAccount.name || "BANCO"}`,
                reasoning: `Abono de tarjeta emparejado con movimiento de salida de ${targetItem.bankAccount.name || "cuenta bancaria"} ($${cAbs.toFixed(2)})`
              });
            } catch (txErr) {
              console.error(`Error procesando abono contra movimiento previo ${cTx.id}:`, txErr);
            }
          }
        }
      }
    }

    // 4.5. Conciliación Autónoma de Abonos / Pagos Directos a Tarjeta de Crédito Restantes
    if (isCredit) {
      const remainingCardInflows = allCurrentPendingTxs.filter(t => !reconciledTransferTxIds.has(t.id) && t.amount > 0);
      for (const inTx of remainingCardInflows) {
        if (control?.isCancelled()) break;
        const inAbs = Math.abs(inTx.amount);
        const inConcept = (inTx.concept || "").toLowerCase().trim();

        const isPaymentConcept = 
          inConcept.includes("su pago") ||
          inConcept.includes("pago recibido") ||
          inConcept.includes("pago tarjeta") ||
          inConcept.includes("pago de tarjeta") ||
          inConcept.includes("pago a tarjeta") ||
          inConcept.includes("pago tc") ||
          inConcept.includes("pago tdc") ||
          inConcept.includes("pago bnet") ||
          inConcept.includes("pago spei") ||
          inConcept.includes("pago interbancario") ||
          inConcept.includes("pago electronico") ||
          inConcept.includes("pago movil") ||
          inConcept.includes("pago en sucursal") ||
          inConcept.includes("abono") ||
          inConcept.includes("liquidacion") ||
          inConcept.includes("deposito") ||
          inConcept.includes("traspaso") ||
          inConcept.includes("transferencia") ||
          inConcept.includes("banca");

        if (isPaymentConcept) {
          reconciledTransferTxIds.add(inTx.id);

          control?.onProgress?.(
            processedCount + 1,
            allCurrentPendingTxs.length,
            `Conciliando pago a tarjeta de crédito ($${inAbs.toFixed(2)}): "${inTx.concept}"`
          );

          try {
            // Buscar si el concepto menciona un banco específico o asociar a cuenta bancaria principal
            const matchedBank = otherBankAccounts.find(b => {
              const bName = (b.name || b.Name || "").toLowerCase();
              return bName && inConcept.includes(bName);
            }) || otherBankAccounts[0];

            const currentAccountingAccount = findBankAccountingAccount(currentBankAccount, allAccounts);
            const currentBankAccountingId = currentAccountingAccount?.id;
            const targetAccountingAccount = matchedBank ? findBankAccountingAccount(matchedBank, allAccounts) : null;
            const targetBankAccountingId = targetAccountingAccount?.id;

            await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", inTx.id), {
              reconciled: true,
              matchedAt: new Date().toISOString(),
              reconcileType: "transfer",
              reconciledBy: "AI_AGENT (Pago Tarjeta)",
              aiMatchReason: `Abono / Pago a Tarjeta de Crédito registrado ($${inAbs.toFixed(2)} MXN)`
            });

            // Disminuye deuda en la tarjeta
            await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId), {
              balance: increment(inAbs)
            });

            if (currentBankAccountingId && !currentBankAccountingId.startsWith("acc-")) {
              await updateDoc(doc(db, "companies", companyId, "accounts", currentBankAccountingId), {
                balance: increment(inAbs)
              }).catch(() => {});
            }

            // Crear póliza contable de amortización de pasivo
            if (currentAccountingAccount) {
              const creditAccId = targetBankAccountingId || "acc-102-01";
              const creditAccCode = targetAccountingAccount?.code || "102.01";
              const creditAccName = targetAccountingAccount?.name || "Bancos";

              const entries = [
                {
                  accountId: currentBankAccountingId,
                  accountCode: currentAccountingAccount.code,
                  accountName: currentAccountingAccount.name,
                  debit: inAbs,
                  credit: 0
                },
                {
                  accountId: creditAccId,
                  accountCode: creditAccCode,
                  accountName: creditAccName,
                  debit: 0,
                  credit: inAbs
                }
              ];

              await addDoc(collection(db, "companies", companyId, "journal_entries"), {
                type: "diario",
                date: inTx.date || new Date().toISOString().split("T")[0],
                description: `Pago a Tarjeta de Crédito: ${inTx.concept || "Abono"}`,
                referenceId: inTx.id,
                referenceType: "credit_card_payment",
                createdAt: new Date().toISOString(),
                status: "activa",
                entries
              }).catch(err => console.warn("Error creando póliza de pago a tarjeta:", err));
            }

            processedCount++;
            details.push({
              txId: inTx.id,
              action: "TRANSFER",
              documentNumber: `PAGO-TC-${inTx.id.substring(0, 6)}`,
              reasoning: `Pago a Tarjeta de Crédito conciliado ($${inAbs.toFixed(2)}): ${inTx.concept}`
            });
          } catch (err) {
            console.error(`Error procesando abono autónomo a tarjeta ${inTx.id}:`, err);
          }
        } else {
          // 4.6. Conciliación Autónoma de Devoluciones / Reembolsos / Ajustes en Tarjeta de Crédito
          const isRefundConcept = 
            inConcept.includes("devolucion") ||
            inConcept.includes("devolución") ||
            inConcept.includes("reembolso") ||
            inConcept.includes("refund") ||
            inConcept.includes("bonificacion") ||
            inConcept.includes("bonificación") ||
            inConcept.includes("cargo por devolucion") ||
            inConcept.includes("cargo por devolución") ||
            inConcept.includes("ajuste a favor") ||
            inConcept.includes("acreditacion") ||
            inConcept.includes("cancelacion") ||
            inConcept.includes("cancelación");

          if (isRefundConcept) {
            reconciledTransferTxIds.add(inTx.id);

            control?.onProgress?.(
              processedCount + 1,
              allCurrentPendingTxs.length,
              `Conciliando devolución / reembolso en tarjeta de crédito ($${inAbs.toFixed(2)}): "${inTx.concept}"`
            );

            try {
              const currentAccountingAccount = findBankAccountingAccount(currentBankAccount, allAccounts);
              const currentBankAccountingId = currentAccountingAccount?.id;

              // Buscar cuenta de devoluciones sobre compras (503) o gastos generales (601)
              const refundAccountingAccount = 
                allAccounts.find(a => a.code?.startsWith("503")) ||
                allAccounts.find(a => a.code?.startsWith("601")) ||
                null;
              const refundAccId = refundAccountingAccount?.id || "acc-503-01";
              const refundAccCode = refundAccountingAccount?.code || "503.01";
              const refundAccName = refundAccountingAccount?.name || "Devoluciones sobre compras";

              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", inTx.id), {
                reconciled: true,
                matchedAt: new Date().toISOString(),
                reconcileType: "refund",
                reconciledBy: "AI_AGENT (Devolución Tarjeta)",
                aiMatchReason: `Devolución / Reembolso acreditado en Tarjeta de Crédito ($${inAbs.toFixed(2)} MXN): ${inTx.concept || "Devolución"}`
              });

              // Incrementa saldo en la tarjeta (disminuye deuda en tarjeta de crédito)
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId), {
                balance: increment(inAbs)
              });

              if (currentBankAccountingId && !currentBankAccountingId.startsWith("acc-")) {
                await updateDoc(doc(db, "companies", companyId, "accounts", currentBankAccountingId), {
                  balance: increment(inAbs)
                }).catch(() => {});
              }

              if (refundAccId && !refundAccId.startsWith("acc-")) {
                await updateDoc(doc(db, "companies", companyId, "accounts", refundAccId), {
                  balance: increment(inAbs)
                }).catch(() => {});
              }

              // Crear póliza contable de devolución: Cargo a Pasivo Tarjeta (205.01) y Abono a Devoluciones (503.01 / 601.01)
              if (currentAccountingAccount) {
                const entries = [
                  {
                    accountId: currentBankAccountingId,
                    accountCode: currentAccountingAccount.code,
                    accountName: currentAccountingAccount.name,
                    debit: inAbs,
                    credit: 0
                  },
                  {
                    accountId: refundAccId,
                    accountCode: refundAccCode,
                    accountName: refundAccName,
                    debit: 0,
                    credit: inAbs
                  }
                ];

                await addDoc(collection(db, "companies", companyId, "journal_entries"), {
                  type: "diario",
                  date: inTx.date || new Date().toISOString().split("T")[0],
                  description: `Devolución / Reembolso en Tarjeta de Crédito: ${inTx.concept || "Devolución"}`,
                  referenceId: inTx.id,
                  referenceType: "credit_card_refund",
                  createdAt: new Date().toISOString(),
                  status: "activa",
                  entries
                }).catch(err => console.warn("Error creando póliza de devolución en tarjeta:", err));
              }

              processedCount++;
              details.push({
                txId: inTx.id,
                action: "REFUND",
                documentNumber: `DEV-TC-${inTx.id.substring(0, 6)}`,
                reasoning: `Devolución / Reembolso conciliado en tarjeta de crédito ($${inAbs.toFixed(2)}): ${inTx.concept}`
              });
            } catch (err) {
              console.error(`Error procesando devolución autónoma a tarjeta ${inTx.id}:`, err);
            }
          }
        }
      }
    }

    // 4.7 Conciliación Determinista de Abonos / Ingresos (Facturas por cobrar, Remisiones y Lotes TPV exactos)
    if (!isCredit) {
      const pendingInflows = allCurrentPendingTxs.filter(t => !reconciledTransferTxIds.has(t.id) && t.amount > 0);
      if (pendingInflows.length > 0) {
        control?.onProgress?.(0, pendingInflows.length, "Buscando coincidencias deterministas de abonos (facturas, remisiones y lotes TPV)...");
        const isCardMethod = (m: any) => {
          if (!m || typeof m !== "string") return false;
          const clean = m.toLowerCase().replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
          return (
            clean.includes("tarjeta") || clean.includes("debito") || clean.includes("débito") ||
            clean.includes("credito") || clean.includes("crédito") || clean.includes("terminal") ||
            clean.includes("amex") || clean.includes("american express") || clean.includes("tpv")
          );
        };

        const unpaidSalesCandidates: Array<{
          id: string;
          collection: "facturas" | "remisiones";
          docNum: string;
          clientId: string | null;
          clientName: string;
          clientRfc: string;
          date: string;
          total: number;
          paidAmount: number;
          outstanding: number;
          isTpvSale: boolean;
          isEcommerceRem: boolean;
          orderId: string | null;
        }> = [];

        const preExistingAnticipos: Array<any> = [];
        const preExistingPayments: Array<any> = [];
        const preExistingAvailableEvidences: Array<any> = [];

        try {
          const [facSnap, remSnap, antSnap, paySnap, evSnap] = await Promise.all([
            getDocs(collection(db, "companies", companyId, "facturas")),
            getDocs(collection(db, "companies", companyId, "remisiones")),
            getDocs(collection(db, "companies", companyId, "anticipos")),
            getDocs(collection(db, "companies", companyId, "payments")),
            getDocs(collection(db, "companies", companyId, "payment_evidences")),
          ]);

          antSnap.forEach(d => {
            const a = d.data() as any;
            const st = String(a.status || "").trim().toLowerCase();
            if (st === "cancelado" || st === "cancelada" || st === "cancelled" || a.bankTransactionId) return;
            preExistingAnticipos.push({ id: d.id, ...a });
          });

          paySnap.forEach(d => {
            const p = d.data() as any;
            const st = String(p.status || "").trim().toLowerCase();
            if (st === "cancelado" || st === "cancelada" || st === "cancelled" || p.bankTransactionId) return;
            if (String(p.documentType || "") === "ingreso_directo") return;
            preExistingPayments.push({ id: d.id, ...p });
          });

          evSnap.forEach(d => {
            const ev = d.data() as any;
            if (String(ev.status || "").trim().toLowerCase() !== "available" || ev.bankTransactionId) return;
            preExistingAvailableEvidences.push({ id: d.id, ...ev });
          });

          facSnap.forEach(d => {
            const f = d.data() as any;
            const st = String(f.status || "").trim().toLowerCase();
            if (st === "cancelada" || st === "cancelado" || st === "cobrada" || st === "pagada") return;
            const total = Number(f.totalAmount ?? f.total ?? 0);
            const paid = Number(f.paidAmount ?? 0);
            const outstanding = Math.round((total - paid) * 100) / 100;
            if (outstanding < 0.01) return;
            unpaidSalesCandidates.push({
              id: d.id,
              collection: "facturas",
              docNum: String(f.invoiceNumber || f.folio || d.id),
              clientId: f.clientId || null,
              clientName: String(f.clientName || f.receptorName || "Cliente"),
              clientRfc: String(f.clientRfc || f.rfc || ""),
              date: normalizeDateToISO(f.date || f.createdAt || ""),
              total,
              paidAmount: paid,
              outstanding,
              isTpvSale: false,
              isEcommerceRem: false,
              orderId: f.orderId || null,
            });
          });

          remSnap.forEach(d => {
            const r = d.data() as any;
            const st = String(r.status || "").trim().toLowerCase();
            if (st === "cancelada" || st === "cancelado" || r.bankReconciled === true) return;
            const docNum = String(r.remissionNumber || r.number || d.id);
            const isEcommerceRem =
              /^ECOM-/i.test(docNum) ||
              /shopify|ecommerce|web|tienda/i.test(String(r.channel || r.origin || r.source || ""));
            const total = Number(r.totalAmount ?? r.total ?? 0);
            const paid = Number(r.paidAmount ?? 0);
            const outstanding = Math.round((total - paid) * 100) / 100;
            const isUnpaidCredit = !isEcommerceRem && st !== "facturada" && st !== "pagada" && outstanding >= 0.01;
            const rPays = Array.isArray(r.payments) ? r.payments : [];
            const cardPays = rPays.filter((p: any) => isCardMethod(p?.method));
            const hasCard = cardPays.length > 0 || isCardMethod(r.paymentMethod);
            if (!isUnpaidCredit && !hasCard && !isEcommerceRem) return;
            const isTpvSale = !isUnpaidCredit && !isEcommerceRem && hasCard;
            const cardTotal = cardPays.reduce((s: number, p: any) => s + Number(p?.amount || 0), 0);
            const effectiveOut = isEcommerceRem
              ? Math.round(total * 100) / 100
              : isTpvSale
              ? Math.round((cardTotal > 0 ? cardTotal : total) * 100) / 100
              : outstanding;
            if (effectiveOut < 0.01) return;
            unpaidSalesCandidates.push({
              id: d.id,
              collection: "remisiones",
              docNum,
              clientId: r.clientId || null,
              clientName: String(r.clientName || "Cliente"),
              clientRfc: "",
              date: normalizeDateToISO(r.date || r.createdAt || ""),
              total,
              paidAmount: paid,
              outstanding: effectiveOut,
              isTpvSale,
              isEcommerceRem,
              orderId: r.orderId || null,
            });
          });
        } catch (salesLoadErr) {
          console.warn("Error cargando ventas pendientes para abonos:", salesLoadErr);
        }

        const usedSalesDocIds = new Set<string>();
        const bankName = String(currentBankAccount.name || currentBankAccount.Name || "");

        for (const inTx of pendingInflows) {
          if (control?.isCancelled()) break;
          const inAbs = Math.round(Math.abs(Number(inTx.amount) || 0) * 100) / 100;
          const inIso = normalizeDateToISO(inTx.date || inTx.createdAt || "");
          const gateway = detectGatewaySettlement(inTx.concept, inTx.reference);

          let matchedBatchDocs: typeof unpaidSalesCandidates = [];
          let isTpvBatch = false;
          let matchNote = "";

          const availableSales = unpaidSalesCandidates.filter(c => !usedSalesDocIds.has(c.id));
          const inTimeMs = inIso ? Date.parse(`${inIso}T00:00:00Z`) : NaN;
          const within15Days = (rawD: unknown) => {
            const iso = normalizeDateToISO(String(rawD || ""));
            if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(inTimeMs)) return true;
            return Math.abs(inTimeMs - Date.parse(`${iso}T00:00:00Z`)) / 86_400_000 <= 15;
          };

          // 4.7a Preexistence check: unlinked applied anticipo, unlinked payment, or available payment evidence
          const matchingAnt = preExistingAnticipos.find(a =>
            Math.abs(Number(a.amount || 0) - inAbs) <= 0.05 &&
            within15Days(a.receivedAt || a.date || a.createdAt) &&
            (String(a.bankAccountId || "") === bankAccountId ||
              scoreDocumentCandidate({
                txAbsAmount: inAbs,
                txIsoDate: inIso,
                txConcept: String(inTx.concept || ""),
                txReference: String(inTx.reference || ""),
                bankAccountName: bankName,
                candAmount: Number(a.amount || 0),
                candIsoDate: normalizeDateToISO(String(a.receivedAt || a.createdAt || "")),
                candPartyName: String(a.clientName || "Cliente"),
                candDocNum: `ANT-${String(a.folio || "").padStart(4, "0")}`,
              }).isStrongMatch)
          );

          if (matchingAnt) {
            const antBal = Math.round((Number(matchingAnt.balance ?? 0)) * 100) / 100;
            const folioStr = matchingAnt.folio !== undefined ? `ANT-${String(matchingAnt.folio).padStart(4, "0")}` : matchingAnt.id;
            if (antBal <= 0.01 && String(matchingAnt.status || "").toLowerCase() === "applied") {
              // Anticipo ya aplicado en ERP: solo vincular banco + anticipo/pagos sin duplicar cobro
              const nowIso = new Date().toISOString();
              await updateDoc(doc(db, "companies", companyId, "anticipos", matchingAnt.id), {
                bankTransactionId: inTx.id,
                bankAccountId,
                bankReconciled: true,
                reconciledAt: nowIso,
                updatedAt: nowIso,
              });
              for (const pm of preExistingPayments.filter(p => p.anticipoId === matchingAnt.id)) {
                await updateDoc(doc(db, "companies", companyId, "payments", pm.id), {
                  bankTransactionId: inTx.id,
                  bankAccountId,
                  bankReconciled: true,
                  reconciledAt: nowIso,
                });
              }
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId), {
                balance: increment(inAbs),
              });
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", inTx.id), {
                reconciled: true,
                matchedAt: nowIso,
                reconcileType: "link_anticipo",
                matchedAnticipoId: matchingAnt.id,
                matchedDocumentId: matchingAnt.id,
                matchedDocumentIds: [matchingAnt.id],
                matchedDocumentNumbers: [folioStr],
                matchedDocumentType: "anticipo",
                reconciledBy: "AI_AGENT (Anticipo Preexistente)",
                aiMatchReason: `Vinculado con anticipo ya aplicado ${folioStr} sin duplicar ingreso.`,
              });
              const idxAnt = preExistingAnticipos.findIndex(x => x.id === matchingAnt.id);
              if (idxAnt >= 0) preExistingAnticipos.splice(idxAnt, 1);
              reconciledTransferTxIds.add(inTx.id);
              processedCount++;
              details.push({ txId: inTx.id, action: "LINK_ANTICIPO", documentNumber: folioStr, reasoning: `Anticipo preexistente ${folioStr} enlazado sin duplicar pago.` });
              continue;
            } else {
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", inTx.id), {
                aiSuggestedAction: "ANTICIPO_PREEXISTENTE_DISPONIBLE",
                aiReasoning: `Existe el anticipo ${folioStr} ($${Number(matchingAnt.amount || 0).toFixed(2)}, saldo $${antBal.toFixed(2)}) sin conciliar en banco; aplicar/vincular sin crear un cobro nuevo.`,
                requiresHumanReview: true,
              });
              details.push({ txId: inTx.id, action: "ANTICIPO_PREEXISTENTE_REVIEW", documentNumber: folioStr, reasoning: `Anticipo ${folioStr} pendiente requiere validación.` });
              continue;
            }
          }

          const matchingExistingPay = preExistingPayments.find(p =>
            Math.abs(Number(p.amount || 0) - inAbs) <= 0.05 &&
            within15Days(p.date || p.createdAt) &&
            (String(p.bankAccountId || "") === bankAccountId ||
              scoreDocumentCandidate({
                txAbsAmount: inAbs,
                txIsoDate: inIso,
                txConcept: String(inTx.concept || ""),
                txReference: String(inTx.reference || ""),
                bankAccountName: bankName,
                candAmount: Number(p.amount || 0),
                candIsoDate: normalizeDateToISO(String(p.date || p.createdAt || "")),
                candPartyName: String(p.clientName || "Cliente"),
                candDocNum: String(p.documentNumber || p.id),
              }).isStrongMatch)
          );
          if (matchingExistingPay) {
            await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", inTx.id), {
              aiSuggestedAction: "PAGO_PREEXISTENTE_REVIEW",
              aiReasoning: `Ya existe el pago ${matchingExistingPay.id} (${matchingExistingPay.documentNumber || ""}, $${Number(matchingExistingPay.amount || 0).toFixed(2)}) sin enlace bancario; vincular en lugar de duplicar ingreso.`,
              requiresHumanReview: true,
            });
            details.push({ txId: inTx.id, action: "PAGO_PREEXISTENTE_REVIEW", documentNumber: String(matchingExistingPay.documentNumber || matchingExistingPay.id), reasoning: "Cobro previo detectado; requiere vinculación sin duplicar." });
            continue;
          }

          const matchingAvailEv = preExistingAvailableEvidences.find(ev =>
            Math.abs(Number(ev.amount || 0) - inAbs) <= 0.05 &&
            within15Days(ev.date || ev.createdAt)
          );
          if (matchingAvailEv) {
            await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", inTx.id), {
              aiSuggestedAction: "EVIDENCIA_CONVERTIR_ANTICIPO",
              aiReasoning: `Existe evidencia de pago disponible (${matchingAvailEv.id}, ${matchingAvailEv.clientName || "Cliente"}, $${Number(matchingAvailEv.amount || 0).toFixed(2)}). Debe convertirse primero en anticipo antes de aplicarse como pago.`,
              requiresHumanReview: true,
            });
            details.push({ txId: inTx.id, action: "EVIDENCIA_CONVERTIR_ANTICIPO", reasoning: "Evidencia disponible detectada; convertir a anticipo antes de conciliar." });
            continue;
          }

          if (gateway.isGateway) {
            const batchPool: BatchCandidateDoc[] = availableSales
              .filter(c => c.isEcommerceRem || c.isTpvSale || c.collection === "remisiones")
              .map(c => ({
                id: c.id,
                documentNumber: c.docNum,
                date: c.date,
                amount: c.outstanding,
                clientName: c.clientName,
                isTpvSale: c.isTpvSale,
                channelHint: c.isEcommerceRem ? "ecommerce" : undefined,
              }));
            const batch = findGatewayOrTpvBatchMatch(inAbs, inIso, batchPool, { isGateway: true });
            if (batch && (batch.matchType === "exact_single" || batch.matchType === "exact_combo")) {
              matchedBatchDocs = availableSales.filter(c => batch.documentIds.includes(c.id));
              isTpvBatch = matchedBatchDocs.length > 1 || matchedBatchDocs.some(d => d.isTpvSale);
              matchNote = `Liquidación ${gateway.gatewayName} exacta (${matchedBatchDocs.map(d => d.docNum).join(", ")})`;
            } else if (batch && batch.matchType === "gateway_net_window") {
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", inTx.id), {
                aiSuggestedAction: "GATEWAY_BATCH_REVIEW",
                aiReasoning: `Posible liquidación neta de ${gateway.gatewayName} ($${inAbs.toFixed(2)}) vs lote bruto $${batch.grossTotal.toFixed(2)} (dif. ~$${batch.difference.toFixed(2)} / ${batch.estimatedFeePct}% comisión): ${batch.documentNumbers.slice(0, 8).join(", ")}.`,
                requiresHumanReview: true,
              });
              details.push({ txId: inTx.id, action: "GATEWAY_BATCH_REVIEW", reasoning: `Sugerencia lote ${gateway.gatewayName} pendiente de validación.` });
              continue;
            }
          } else {
            const exactSalesMatches = availableSales
              .filter(c => !c.isEcommerceRem)
              .map(c => ({
                cand: c,
                scored: scoreDocumentCandidate({
                  txAbsAmount: inAbs,
                  txIsoDate: inIso,
                  txConcept: String(inTx.concept || ""),
                  txReference: String(inTx.reference || ""),
                  bankAccountName: bankName,
                  candAmount: c.outstanding,
                  candIsoDate: c.date,
                  candPartyName: c.clientName,
                  candDocNum: c.docNum,
                  candExtraRfc: c.clientRfc,
                  isTpvSale: c.isTpvSale,
                }),
              }))
              .filter(
                ({ scored }) =>
                  scored.amountDiff < 0.01 &&
                  !scored.hasBankConflict &&
                  (scored.daysDiff === null || scored.daysDiff <= 60)
              )
              .sort((a, b) => b.scored.score - a.scored.score);

            if (exactSalesMatches.length === 1 && exactSalesMatches[0].scored.isStrongMatch) {
              matchedBatchDocs = [exactSalesMatches[0].cand];
              isTpvBatch = matchedBatchDocs[0].isTpvSale;
              matchNote = `Conciliación determinista de abono ($${inAbs.toFixed(2)}): ${matchedBatchDocs[0].collection} ${matchedBatchDocs[0].docNum} (${exactSalesMatches[0].scored.reasons.join(", ")})`;
            } else if (exactSalesMatches.length > 1) {
              const strongIdentity = exactSalesMatches.filter(m => m.scored.score >= 80);
              if (strongIdentity.length === 1) {
                matchedBatchDocs = [strongIdentity[0].cand];
                isTpvBatch = matchedBatchDocs[0].isTpvSale;
                matchNote = `Conciliación determinista exacta de abono (${matchedBatchDocs[0].docNum}) por folio/cliente.`;
              }
            }
          }

          if (matchedBatchDocs.length > 0) {
            reconciledTransferTxIds.add(inTx.id);
            matchedBatchDocs.forEach(d => usedSalesDocIds.add(d.id));
            const firstDoc = matchedBatchDocs[0];
            const matchedIds = matchedBatchDocs.map(d => d.id);
            const matchedNums = matchedBatchDocs.map(d => d.docNum);
            const nowIso = new Date().toISOString();

            try {
              for (const docItem of matchedBatchDocs) {
                if (docItem.collection === "remisiones" && docItem.isTpvSale) {
                  await updateDoc(doc(db, "companies", companyId, "remisiones", docItem.id), {
                    bankReconciled: true,
                    reconciledBankTxId: inTx.id,
                    reconciledBankAccountId: bankAccountId,
                    reconciledAt: nowIso,
                  });
                } else {
                  const applyAmt = matchedBatchDocs.length === 1 ? Math.min(inAbs, docItem.outstanding) : docItem.outstanding;
                  const paymentId = crypto.randomUUID();
                  const payPayload: Record<string, any> = {
                    amount: applyAmt,
                    date: inIso || nowIso.split("T")[0],
                    method: "Transferencia",
                    reference: inTx.reference || "CONCILIACION_IA",
                    documentId: docItem.id,
                    documentType: docItem.collection === "remisiones" ? "remision" : "factura",
                    documentNumber: docItem.docNum,
                    clientId: docItem.clientId,
                    clientName: docItem.clientName,
                    bankAccountId,
                    createdAt: nowIso,
                    createdBy: userEmail || "Agente IA (Abono)",
                  };
                  if (docItem.collection === "remisiones" && docItem.orderId) {
                    payPayload.orderId = docItem.orderId;
                  }
                  await setDoc(doc(db, "companies", companyId, "payments", paymentId), payPayload);

                  const newPaid = Math.round((docItem.paidAmount + applyAmt) * 100) / 100;
                  const docUpdates: Record<string, any> = { paidAmount: increment(applyAmt) };
                  if (newPaid >= docItem.total - 0.01) {
                    docUpdates.status = docItem.collection === "remisiones" ? "pagada" : "cobrada";
                  }
                  await updateDoc(doc(db, "companies", companyId, docItem.collection, docItem.id), docUpdates);

                  if (docItem.collection === "remisiones" && docItem.orderId) {
                    const oRef = doc(db, "companies", companyId, "pedidos", docItem.orderId);
                    const oSnap = await getDoc(oRef);
                    if (oSnap.exists()) {
                      const oData = oSnap.data();
                      const oPaid = Number(oData.paidAmount || 0) + applyAmt;
                      const oUpdates: Record<string, any> = { paidAmount: increment(applyAmt), updatedAt: nowIso };
                      if (String(oData.status || "").toLowerCase() !== "remisionado" && oPaid >= Number(oData.totalAmount || 0) - 0.01) {
                        oUpdates.status = "pagado";
                      }
                      await updateDoc(oRef, oUpdates);
                    }
                  }
                }
              }

              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId), {
                balance: increment(inAbs),
              });
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", inTx.id), {
                reconciled: true,
                matchedAt: nowIso,
                reconcileType: isTpvBatch ? "tpv_batch" : "match",
                matchedDocumentId: firstDoc.id,
                matchedDocumentIds: matchedIds,
                matchedDocumentNumbers: matchedNums,
                matchedDocumentType: firstDoc.collection === "remisiones" ? "remision" : "factura",
                reconcileNotes: isTpvBatch ? `Liquidación TPV IA (${matchedIds.length} docs)` : undefined,
                reconciledBy: "AI_AGENT (Determinista Abono)",
                aiMatchReason: matchNote,
              });

              processedCount++;
              details.push({ txId: inTx.id, action: "MATCH_INFLOW", documentNumber: matchedNums.join(", "), reasoning: matchNote });
            } catch (inflowErr) {
              console.error(`Error conciliando abono ${inTx.id}:`, inflowErr);
            }
          }
        }
      }
    }

    // 5. Filtrar Movimientos Bancarios de Egreso No Conciliados Restantes para Facturas / IA
    let pendingTxs = allCurrentPendingTxs.filter(t => !reconciledTransferTxIds.has(t.id) && t.amount < 0);

    if (pendingTxs.length === 0) {
      if (processedCount > 0) {
        return {
          success: true,
          processedCount,
          details
        };
      }
      return {
        success: true,
        processedCount: 0,
        details: [],
        error: isCredit 
          ? "No se encontraron movimientos pendientes de conciliar en la tarjeta de crédito y rango de fechas seleccionados."
          : "No se encontraron movimientos bancarios de egreso pendientes de conciliar en la cuenta y rango de fechas seleccionados."
      };
    }
    
    // Cargar en memoria caché el catálogo contable, centros de costos y memoria de reglas
    control?.onProgress?.(0, pendingTxs.length, "Cargando memoria contable y reglas de clasificación...");
    const classificationMemory: ClassificationMemory = await loadClassificationMemory(db, companyId);

    // 5.1 Pre-agrupación determinista de cargos pequeños repetitivos (Comisiones TPV + IVA, comisiones bancarias, microcargos)
    const groupedTxIds = new Set<string>();
    const chargeGroups = buildRepetitiveChargeGroups(pendingTxs, candidates, {
      bankAccountName: currentBankAccount.name || currentBankAccount.Name || ""
    });

    for (const group of chargeGroups) {
      if (control?.isCancelled()) {
        return { success: true, processedCount, details, cancelled: true };
      }

      const groupDate = group.lastDate || new Date().toISOString().split("T")[0];

      if (group.matchedConsolidatedCandidate) {
        const matchedCand = group.matchedConsolidatedCandidate;
        const targetExpenseId = crypto.randomUUID();
        const docNumber = matchedCand.invoiceNumber || matchedCand.uuid || "GAS-CONSOL";

        let parsedItems: any[] = [];
        if (matchedCand.items && matchedCand.items.length > 0) {
          parsedItems = matchedCand.items;
        } else if (matchedCand.xmlBase64) {
          const rawItems = parseCfdiItems(matchedCand.xmlBase64);
          parsedItems = rawItems.map((item) => ({
            productId: null,
            variantId: null,
            productName: item.productName || "Partida SAT",
            variantTitle: item.variantTitle || "",
            quantity: item.quantity || 1,
            unitCost: item.unitCost || 0,
            amount: item.amount || ((item.quantity || 1) * (item.unitCost || 0)),
            lineKey: item.lineKey || "",
            costCenterId: null,
            accountId: null,
            locationId: null,
            claveProdServ: item.claveProdServ || "",
            unit: item.unidad || item.claveUnidad || "PZA"
          }));
        }
        if (parsedItems.length === 0) {
          parsedItems = [{
            productId: null,
            variantId: null,
            productName: matchedCand.concept || group.label,
            variantTitle: "",
            quantity: 1,
            unitCost: matchedCand.total || group.totalAmount,
            amount: matchedCand.total || group.totalAmount,
            lineKey: "",
            costCenterId: null,
            accountId: null,
            locationId: null
          }];
        }

        const classifiedItems = await classifyExpenseItemsBatch(
          parsedItems,
          {
            id: matchedCand.vendorId || "",
            name: matchedCand.emitterName || matchedCand.vendorName || "Institución Bancaria",
            rfc: matchedCand.emitterRfc || matchedCand.vendorRfc || ""
          },
          classificationMemory,
          apiKey
        );
        const primaryItem = classifiedItems[0] || null;

        await setDoc(doc(db, "companies", companyId, "expenses", targetExpenseId), {
          id: targetExpenseId,
          number: 100,
          documentNumber: docNumber,
          date: matchedCand.date || groupDate,
          vendorId: matchedCand.vendorId || "",
          vendorName: matchedCand.emitterName || matchedCand.vendorName || "Institución Bancaria",
          vendorRfc: matchedCand.emitterRfc || matchedCand.vendorRfc || "",
          concept: matchedCand.concept || `${group.label} (${group.txs.length} movs.)`,
          amount: matchedCand.total || group.totalAmount,
          vatRate: 0.16,
          paidAmount: group.totalAmount,
          status: "paid",
          items: classifiedItems,
          accountId: primaryItem?.accountId || null,
          accountCode: primaryItem?.accountCode || null,
          accountName: primaryItem?.accountName || null,
          costCenterId: primaryItem?.costCenterId || null,
          satInvoiceId: matchedCand.id,
          xmlBase64: matchedCand.xmlBase64 || null,
          linkedBankTransactionId: group.txIds[0],
          linkedBankTransactionIds: group.txIds,
          groupedCount: group.txs.length,
          groupPeriod: group.monthKey,
          isProvisional: false,
          isPendingFiscalInvoice: false,
          createdAt: new Date().toISOString(),
          createdBy: userEmail || "Agente IA (Conciliación Agrupada)",
          _type: "gasto_manual"
        });

        await updateDoc(doc(db, "companies", companyId, "expenses_inbox", matchedCand.id), {
          status: "paid",
          paidAmount: matchedCand.total || group.totalAmount,
          reconciled: true,
          reconciledAt: new Date().toISOString(),
          expenseId: targetExpenseId,
          linkedExpenseId: targetExpenseId
        });

        const outflowId = crypto.randomUUID();
        await setDoc(doc(db, "companies", companyId, "outflows", outflowId), {
          id: outflowId,
          amount: group.totalAmount,
          date: groupDate,
          method: defaultPaymentMethod,
          reference: `LOTE-${group.monthKey}-${docNumber}`,
          documentId: targetExpenseId,
          documentType: "gasto_manual",
          documentNumber: docNumber,
          providerName: matchedCand.emitterName || "Institución Bancaria",
          bankAccountId,
          bankTransactionIds: group.txIds,
          createdAt: new Date().toISOString(),
          createdBy: "Agente IA"
        });

        const journalId = crypto.randomUUID();
        const vatAmount = group.vatSubtotal > 0 ? group.vatSubtotal : Number((group.totalAmount - group.totalAmount / 1.16).toFixed(2));
        const subtotal = Number((group.totalAmount - vatAmount).toFixed(2));
        const entries: any[] = [
          {
            accountId: primaryItem?.accountId || undefined,
            accountCode: primaryItem?.accountCode || "601.01",
            accountName: primaryItem?.accountName || "Gastos Generales",
            costCenterId: primaryItem?.costCenterId || null,
            debit: subtotal,
            credit: 0
          },
          ...(vatAmount > 0
            ? [{ accountCode: "118.01", accountName: "IVA Acreditable Pagado", debit: vatAmount, credit: 0 }]
            : []),
          { accountCode: bankAccountInfo.code, accountName: bankAccountInfo.name, debit: 0, credit: group.totalAmount }
        ];

        await setDoc(doc(db, "companies", companyId, "journal_entries", journalId), {
          id: journalId,
          date: groupDate,
          concept: `Conciliación Agrupada CFDI (${group.txs.length} movs.): ${matchedCand.emitterName || group.label}`,
          reference: docNumber,
          documentId: targetExpenseId,
          entries,
          createdAt: new Date().toISOString()
        });

        const reason = `Conciliación agrupada determinista (${group.txs.length} cargos en ${group.monthKey}, total $${group.totalAmount.toFixed(2)}) vinculada al CFDI ${docNumber}.`;
        for (const gTx of group.txs) {
          await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", gTx.id), {
            reconciled: true,
            reconciledType: "match",
            reconciledDocId: targetExpenseId,
            isGroupedReconciliation: true,
            groupPeriod: group.monthKey,
            reconciledBy: "AI_AGENT",
            confidenceScore: 0.96,
            aiMatchReason: reason,
            reconciledAt: new Date().toISOString()
          });
          groupedTxIds.add(gTx.id);
          processedCount++;
          details.push({ txId: gTx.id, action: "GROUPED_MATCH_INVOICE", docNumber, reasoning: reason });
        }

        const candIdx = candidates.findIndex(c => c.id === matchedCand.id);
        if (candIdx >= 0) candidates.splice(candIdx, 1);
      } else if (includeProvisionalExpenses) {
        const anchorTx = group.txs.find(t => {
          const c = String(t.concept || "").toUpperCase();
          return !c.includes("IVA TASA") && !c.includes("IVA COM");
        }) || group.txs[0];

        const resolved = resolveVendorAndConcept(
          String(anchorTx.concept || ""),
          bankAccountInfo.name || currentBankAccount.name || currentBankAccount.Name || "Banco",
          undefined,
          `${group.label} (${group.txs.length} movs.)`
        );

        const provClassification = await classifyProvisionalExpense(
          `${group.label} ${String(anchorTx.concept || "")}`,
          group.totalAmount,
          { id: resolved.vendorId, name: resolved.vendorName, rfc: resolved.vendorRfc },
          classificationMemory,
          apiKey
        );

        const existingGroupExp = group.txIds.map(id => existingProvByTxId.get(id)).find(Boolean);
        const expenseId = existingGroupExp?.id || crypto.randomUUID();
        const documentNumber =
          existingGroupExp?.docNumber || `PROV-${Math.floor(100000 + Math.random() * 900000)}`;

        const groupedItems =
          group.isBankCharge && group.feeSubtotal > 0 && group.vatSubtotal > 0
            ? [
                {
                  productName: "Comisiones y servicios bancarios / TPV agrupados",
                  quantity: 1,
                  unitCost: group.feeSubtotal,
                  amount: group.feeSubtotal,
                  accountId: provClassification.accountId || null,
                  accountCode: provClassification.accountCode,
                  accountName: provClassification.accountName,
                  costCenterId: provClassification.costCenterId || null
                },
                {
                  productName: "IVA de comisiones bancarias / TPV agrupado",
                  quantity: 1,
                  unitCost: group.vatSubtotal,
                  amount: group.vatSubtotal,
                  accountId: null,
                  accountCode: "118.01",
                  accountName: "IVA Acreditable Pagado",
                  costCenterId: null
                }
              ]
            : [
                {
                  productName: `${group.label} (${group.txs.length} cargos)`,
                  quantity: 1,
                  unitCost: group.totalAmount,
                  amount: group.totalAmount,
                  accountId: provClassification.accountId || null,
                  accountCode: provClassification.accountCode,
                  accountName: provClassification.accountName,
                  costCenterId: provClassification.costCenterId || null
                }
              ];

        await setDoc(doc(db, "companies", companyId, "expenses", expenseId), {
          id: expenseId,
          documentNumber,
          date: groupDate,
          vendorId: resolved.vendorId || "",
          vendorName: resolved.vendorName,
          vendorRfc: resolved.vendorRfc || "",
          concept: `${group.label} (${group.txs.length} movs.)`,
          rawBankConcept: group.txs.map(t => String(t.concept || "")).slice(0, 5).join(" | "),
          amount: group.totalAmount,
          paidAmount: group.totalAmount,
          status: "paid",
          isProvisional: true,
          isPendingFiscalInvoice: true,
          linkedBankTransactionId: group.txIds[0],
          linkedBankTransactionIds: group.txIds,
          groupedCount: group.txs.length,
          groupPeriod: group.monthKey,
          items: groupedItems,
          accountId: provClassification.accountId || null,
          accountCode: provClassification.accountCode,
          accountName: provClassification.accountName,
          costCenterId: provClassification.costCenterId || null,
          createdAt: existingGroupExp?.data?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          createdBy: existingGroupExp?.data?.createdBy || "Agente IA (Provisional Agrupado)",
          _type: "gasto_manual"
        }, { merge: true });

        const existingOutflowSnap = await getDocs(query(collection(db, "companies", companyId, "outflows"), where("documentId", "==", expenseId)));
        const outflowId = existingOutflowSnap.empty ? crypto.randomUUID() : existingOutflowSnap.docs[0].id;
        await setDoc(doc(db, "companies", companyId, "outflows", outflowId), {
          id: outflowId,
          amount: group.totalAmount,
          date: groupDate,
          method: defaultPaymentMethod,
          reference: `LOTE-${group.monthKey}-${documentNumber}`,
          documentId: expenseId,
          documentType: "gasto_manual",
          documentNumber,
          providerName: resolved.vendorName,
          bankAccountId,
          bankTransactionIds: group.txIds,
          createdAt: existingOutflowSnap.empty ? new Date().toISOString() : (existingOutflowSnap.docs[0].data().createdAt || new Date().toISOString()),
          updatedAt: new Date().toISOString(),
          createdBy: "Agente IA"
        }, { merge: true });

        const existingJournalSnap = await getDocs(query(collection(db, "companies", companyId, "journal_entries"), where("documentId", "==", expenseId)));
        const journalId = existingJournalSnap.empty ? crypto.randomUUID() : existingJournalSnap.docs[0].id;
        const provEntries: any[] =
          group.isBankCharge && group.feeSubtotal > 0 && group.vatSubtotal > 0
            ? [
                {
                  accountId: provClassification.accountId || undefined,
                  accountCode: provClassification.accountCode,
                  accountName: provClassification.accountName,
                  costCenterId: provClassification.costCenterId || null,
                  debit: group.feeSubtotal,
                  credit: 0
                },
                {
                  accountCode: "118.01",
                  accountName: "IVA Acreditable Pagado",
                  debit: group.vatSubtotal,
                  credit: 0
                },
                { accountCode: bankAccountInfo.code, accountName: bankAccountInfo.name, debit: 0, credit: group.totalAmount }
              ]
            : [
                {
                  accountId: provClassification.accountId || undefined,
                  accountCode: provClassification.accountCode,
                  accountName: provClassification.accountName,
                  costCenterId: provClassification.costCenterId || null,
                  debit: group.totalAmount,
                  credit: 0
                },
                { accountCode: bankAccountInfo.code, accountName: bankAccountInfo.name, debit: 0, credit: group.totalAmount }
              ];

        await setDoc(doc(db, "companies", companyId, "journal_entries", journalId), {
          id: journalId,
          date: groupDate,
          concept: `Gasto Provisional Agrupado IA (${group.txs.length} movs.): ${resolved.vendorName} - ${group.label}`,
          reference: documentNumber,
          documentId: expenseId,
          entries: provEntries,
          createdAt: existingJournalSnap.empty ? new Date().toISOString() : (existingJournalSnap.docs[0].data().createdAt || new Date().toISOString()),
          updatedAt: new Date().toISOString()
        }, { merge: true });

        const reason = `Agrupación automática (${group.txs.length} cargos repetitivos en ${group.monthKey}, total $${group.totalAmount.toFixed(2)}) consolidada en ${documentNumber}.`;
        for (const gTx of group.txs) {
          await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", gTx.id), {
            reconciled: true,
            reconciledType: "direct",
            reconciledDocId: expenseId,
            isGroupedReconciliation: true,
            groupPeriod: group.monthKey,
            reconciledBy: "AI_AGENT",
            confidenceScore: 0.95,
            aiMatchReason: reason,
            reconciledAt: new Date().toISOString()
          });
          groupedTxIds.add(gTx.id);
          processedCount++;
          details.push({ txId: gTx.id, action: "GROUPED_PROVISIONAL_EXPENSE", documentNumber, reasoning: reason });
        }
      }
    }

    if (groupedTxIds.size > 0) {
      pendingTxs = pendingTxs.filter(t => !groupedTxIds.has(t.id));
    }

    for (let idx = 0; idx < pendingTxs.length; idx++) {
      // ─────────────────────────────────────────────────────────────
      // VERIFICACIÓN DE CONTROL: CANCELACIÓN Y PAUSA
      // ─────────────────────────────────────────────────────────────
      if (control?.isCancelled()) {
        return { success: true, processedCount, details, cancelled: true };
      }

      while (control?.isPaused()) {
        if (control?.isCancelled()) {
          return { success: true, processedCount, details, cancelled: true };
        }
        await sleep(500);
      }

      const tx = pendingTxs[idx];
      const txAbsAmount = Math.abs(tx.amount);
      const txDate = tx.date || new Date().toISOString().split("T")[0];
      const conceptLower = (tx.concept || "").toLowerCase().trim();

      control?.onProgress?.(idx + 1, pendingTxs.length, `Procesando movimiento ${idx + 1} de ${pendingTxs.length}: "${tx.concept || ''}"`);

      let evalData: any = null;

      // ─────────────────────────────────────────────────────────────
      // ETAPA 1: MATCH DETERMINISTA GRATUITO ($0.00 MXN en IA)
      // ─────────────────────────────────────────────────────────────
      const bankNameForScore = String(currentBankAccount.name || currentBankAccount.Name || "");
      const scoredExactCands = candidates
        .map(c => ({
          cand: c,
          scored: scoreDocumentCandidate({
            txAbsAmount,
            txIsoDate: normalizeDateToISO(txDate),
            txConcept: String(tx.concept || ""),
            txReference: String(tx.reference || ""),
            bankAccountName: bankNameForScore,
            candAmount: Number(c.total) || 0,
            candIsoDate: normalizeDateToISO(c.date || ""),
            candPartyName: String(c.emitterName || c.vendorName || ""),
            candDocNum: String(c.invoiceNumber || c.documentNumber || c.id || ""),
            candExtraRfc: String(c.emitterRfc || c.vendorRfc || ""),
          }),
        }))
        .filter(
          ({ scored }) =>
            scored.amountDiff < 0.05 &&
            !scored.hasBankConflict &&
            (scored.daysDiff === null || scored.daysDiff <= 45)
        )
        .sort((a, b) => b.scored.score - a.scored.score);

      if (scoredExactCands.length === 1 && scoredExactCands[0].scored.isStrongMatch) {
        const single = scoredExactCands[0];
        evalData = {
          confidenceScore: 0.98,
          recommendedAction: "MATCH_INVOICE",
          matchedDocId: single.cand.id,
          reasoning: `Conciliación determinista directa ($0.00 IA): Monto $${txAbsAmount.toFixed(2)} con comprobante ${single.cand.invoiceNumber || single.cand.documentNumber || single.cand.id} (${single.scored.reasons.join(", ")})`
        };
      } else if (scoredExactCands.length > 1) {
        const clearWinner = scoredExactCands.filter(m => m.scored.score >= 80 && m.scored.isStrongMatch);
        if (clearWinner.length === 1) {
          evalData = {
            confidenceScore: 0.99,
            recommendedAction: "MATCH_INVOICE",
            matchedDocId: clearWinner[0].cand.id,
            reasoning: `Conciliación determinista exacta ($0.00 IA): Coincidencia por Monto ($${txAbsAmount.toFixed(2)}) y Proveedor/RFC (${clearWinner[0].cand.emitterName || clearWinner[0].cand.vendorName})`
          };
        }
      }

      // ─────────────────────────────────────────────────────────────
      // ETAPA 2: PRE-FILTRADO (CANDIDATE SLICING) Y LLAMADA OPTIMIZADA A IA
      // ─────────────────────────────────────────────────────────────
      if (!evalData) {
        // Si el concepto indica explícitamente un traspaso bancario propio o pago a tarjeta de crédito
        const isTransferConcept = 
          conceptLower.includes("traspas") || 
          conceptLower.includes("spei enviado") || 
          conceptLower.includes("spei recib") ||
          conceptLower.includes("pago tarjeta") ||
          conceptLower.includes("pago de tarjeta") ||
          conceptLower.includes("pago a tarjeta") ||
          conceptLower.includes("pago tc") ||
          conceptLower.includes("pago tdc") ||
          conceptLower.includes("tarjeta de credito");

        if (isTransferConcept) {
          evalData = {
            confidenceScore: 0.90,
            recommendedAction: "REVIEW_TRANSFER",
            matchedDocId: null,
            reasoning: `El movimiento por $${txAbsAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} MXN corresponde a un pago a tarjeta de crédito o traspaso bancario propio. Se recomienda verificar la cuenta de tarjeta de crédito destino para conciliarlo y amortizar el pasivo contable.`
          };
        }
      }

      if (!evalData) {
        // Filtrar candidatos cuya variación de monto sea menor al 15% o $100 MXN, o compartan coincidencia en concepto con fecha cercana
        const slicedCandidates = candidates.filter(c => {
          const diff = Math.abs((c.total || 0) - txAbsAmount);
          const percentDiff = diff / Math.max(txAbsAmount, 1);
          const vendorName = (c.emitterName || c.vendorName || "").toLowerCase().trim();

          // Candidato por cercanía de monto
          if (percentDiff <= 0.15 || diff <= 100) {
            return true;
          }

          // Candidato por coincidencia de proveedor: solo si la fecha está dentro de +/- 15 días
          if (vendorName && vendorName.length >= 4 && conceptLower.includes(vendorName)) {
            if (c.date && txDate) {
              const d1 = new Date(c.date.slice(0, 10)).getTime();
              const d2 = new Date(txDate.slice(0, 10)).getTime();
              const dayDiff = Math.abs((d1 - d2) / (1000 * 60 * 60 * 24));
              if (!isNaN(dayDiff) && dayDiff > 15) return false;
            }
            return true;
          }

          return false;
        }).slice(0, 8); // Máximo 8 candidatos en el prompt

        if (idx > 0) await sleep(500);

        const prompt = `
Eres un Agente Contable Experto y Conciliador de Inteligencia Artificial para un sistema ERP.
Analiza este movimiento bancario de egreso y compáralo con los candidatos filtrados.

MOVIMIENTO BANCARIO:
- ID: ${tx.id}
- Fecha: ${txDate}
- Monto Total: $${txAbsAmount.toFixed(2)} MXN
- Concepto Bancario: "${tx.concept}" (Ref: ${tx.reference || "N/A"})

CANDIDATOS CERCANOS FILTRADOS:
${JSON.stringify(slicedCandidates, null, 2)}

REGLAS DE CONCILIACIÓN:
1. MATCH_INVOICE: Si un candidato coincide en monto con el movimiento bancario (mismo monto exacto o variación de centavos justificada), mismo proveedor y fecha cercana, asigna confidenceScore >= 0.90 y recommendedAction = "MATCH_INVOICE" indicando el matchedDocId.
2. PROVEEDORES RECURRENTES Y COMPRAS INDEPENDIENTES: En comercios recurrentes (ej. Amazon, Costco, Mercado Pago, Uber, Oxxo, Telcel, Bed Bath, etc.), es habitual realizar múltiples compras en diferentes fechas y por distintos importes. Si los candidatos en la lista son de fechas o importes claramente diferentes a este movimiento, representan OTRAS compras y NO corresponden a este consumo. En tal situación, procede con la REGLA 3.
${includeProvisionalExpenses ? `3. CREATE_PROVISIONAL_EXPENSE: Si NO existe una factura exacta en los candidatos para este movimiento específico, pero el concepto corresponde a un gasto comercial, compra con tarjeta o servicio operativo identificable (ej. Costco, Amazon, Bed Bath, Uber, Oxxo, Telcel, restaurantes, papelerías, gasolina, casetas, comisiones, etc.):
   - recommendedAction = "CREATE_PROVISIONAL_EXPENSE"
   - confidenceScore = 0.95
   - suggestedAccountCode = cuenta contable de gastos (ej. "601.01" Gastos Generales)
   - suggestedAccountName = "Gastos Generales"
   - suggestedVendorName = Nombre limpio del comercio o proveedor (ej. "Costco", "Amazon", "Bed Bath", "Uber", "Oxxo")
   - suggestedConcept = Descripción clara del consumo (ej. "Compra en Costco", "Compra en Amazon")
4. REVIEW_REQUIRED: Asigna recommendedAction = "REVIEW_REQUIRED" (confidenceScore < 0.90) ÚNICAMENTE si:
   - Hay una factura con el MISMO proveedor y misma fecha pero con discrepancia en el monto que genera duda legítima (ej. pago parcial vs factura pendiente).
   - O el concepto bancario es completamente indescifrable o ambiguo (ej. cadenas aleatorias sin nombre de comercio ni banco).
   - NUNCA uses "REVIEW_REQUIRED" simplemente porque "no se encontró la factura en el sistema" o "falta el XML". Para consumos operativos o compras sin XML registrado, la regla contable obligatoria es SIEMPRE crear el gasto provisional ("CREATE_PROVISIONAL_EXPENSE").` : `3. MODO ESTRICTO SIN GASTOS PROVISIONALES (EXCLUSIVAMENTE FACTURAS XML): El usuario ha configurado el agente para conciliar EXCLUSIVAMENTE contra facturas o XMLs existentes en la lista de candidatos.
   - Si NO existe una factura o XML candidato que coincida claramente con este movimiento bancario, ASIGNA OBLIGATORIAMENTE:
     recommendedAction = "REVIEW_REQUIRED"
     confidenceScore = 0.50
     matchedDocId = null
     reasoning = "Sin factura XML correspondiente en el sistema."
   - NUNCA uses "CREATE_PROVISIONAL_EXPENSE" bajo este modo.`}

Formato JSON estricto:
{
  "confidenceScore": número entre 0.0 y 1.0,
  "recommendedAction": "MATCH_INVOICE" | "CREATE_PROVISIONAL_EXPENSE" | "REVIEW_REQUIRED",
  "matchedDocId": ID de la factura (o null),
  "suggestedAccountCode": "601.01",
  "suggestedAccountName": "Gastos Generales",
  "suggestedVendorName": "Nombre limpio del comercio/proveedor",
  "suggestedConcept": "Descripción clara del gasto",
  "reasoning": "Explicación clara en español."
}
`;

        const text = await generateWithFallback(prompt);
        evalData = JSON.parse(text);
      }

      // ─────────────────────────────────────────────────────────────
      // ETAPA 3: APLICACIÓN DE RESULTADO Y REGISTRO EN BASE DE DATOS
      // ─────────────────────────────────────────────────────────────
      if (evalData.confidenceScore >= 0.90) {
        if (evalData.recommendedAction === "MATCH_INVOICE" && evalData.matchedDocId) {
          const matchedCand = candidates.find(c => c.id === evalData.matchedDocId);
          const targetExpenseId = matchedCand?._type === "gasto" ? crypto.randomUUID() : evalData.matchedDocId;
          const docNumber = matchedCand?.invoiceNumber || matchedCand?.uuid || "GAS-000100";

          if (matchedCand?._type === "gasto") {
            let parsedItems: any[] = [];
            if (matchedCand.items && matchedCand.items.length > 0) {
              parsedItems = matchedCand.items;
            } else if (matchedCand.xmlBase64) {
              const rawItems = parseCfdiItems(matchedCand.xmlBase64);
              parsedItems = rawItems.map((item) => ({
                productId: null,
                variantId: null,
                productName: item.productName || "Partida SAT",
                variantTitle: item.variantTitle || "",
                quantity: item.quantity || 1,
                unitCost: item.unitCost || 0,
                amount: item.amount || ((item.quantity || 1) * (item.unitCost || 0)),
                lineKey: item.lineKey || "",
                costCenterId: null,
                accountId: null,
                locationId: null,
                claveProdServ: item.claveProdServ || "",
                unit: item.unidad || item.claveUnidad || "PZA"
              }));
            }

            if (parsedItems.length === 0) {
              parsedItems = [
                {
                  productId: null,
                  variantId: null,
                  productName: matchedCand.concept || `Gasto desde XML ${docNumber}`,
                  variantTitle: "",
                  quantity: 1,
                  unitCost: matchedCand.total || txAbsAmount,
                  amount: matchedCand.total || txAbsAmount,
                  lineKey: "",
                  costCenterId: null,
                  accountId: null,
                  locationId: null
                }
              ];
            }

            // Clasificación inteligente multipartida con memoria contable y centros de costos
            const vendorInfo = {
              id: matchedCand.vendorId || "",
              name: matchedCand.emitterName || matchedCand.vendorName || "Proveedor",
              rfc: matchedCand.emitterRfc || matchedCand.vendorRfc || ""
            };
            const classifiedItems = await classifyExpenseItemsBatch(
              parsedItems,
              vendorInfo,
              classificationMemory,
              apiKey
            );

            const primaryItem = classifiedItems[0] || null;

            // Crear gasto oficial en "expenses"
            await setDoc(doc(db, "companies", companyId, "expenses", targetExpenseId), {
              id: targetExpenseId,
              number: 100,
              documentNumber: docNumber,
              date: matchedCand.date || txDate,
              vendorId: matchedCand.vendorId || "",
              vendorName: matchedCand.emitterName || matchedCand.vendorName || "Proveedor",
              vendorRfc: matchedCand.emitterRfc || matchedCand.vendorRfc || "",
              concept: matchedCand.concept || `Gasto desde XML ${docNumber}`,
              amount: matchedCand.total || txAbsAmount,
              vatRate: 0.16,
              paidAmount: txAbsAmount,
              status: "paid",
              items: classifiedItems,
              accountId: primaryItem?.accountId || null,
              accountCode: primaryItem?.accountCode || null,
              accountName: primaryItem?.accountName || null,
              costCenterId: primaryItem?.costCenterId || null,
              satInvoiceId: evalData.matchedDocId,
              xmlBase64: matchedCand.xmlBase64 || null,
              isProvisional: false,
              isPendingFiscalInvoice: false,
              createdAt: new Date().toISOString(),
              createdBy: userEmail || "Agente IA (Conciliación Autónoma)",
              _type: "gasto_manual"
            });

            await updateDoc(doc(db, "companies", companyId, "expenses_inbox", evalData.matchedDocId), {
              status: "paid",
              paidAmount: matchedCand.total || txAbsAmount,
              reconciled: true,
              reconciledAt: new Date().toISOString(),
              expenseId: targetExpenseId,
              linkedExpenseId: targetExpenseId
            });

            // Outflow
            const outflowId = crypto.randomUUID();
            await setDoc(doc(db, "companies", companyId, "outflows", outflowId), {
              id: outflowId,
              amount: txAbsAmount,
              date: txDate,
              method: defaultPaymentMethod,
              reference: tx.reference || tx.concept || "CONCILIACION_IA",
              documentId: targetExpenseId,
              documentType: "gasto_manual",
              documentNumber: docNumber,
              providerName: matchedCand?.emitterName || "Proveedor",
              bankAccountId,
              createdAt: new Date().toISOString(),
              createdBy: "Agente IA"
            });

            // Póliza Contable desagregada por partidas y centros de costos (usando IVA real del CFDI)
            const journalId = crypto.randomUUID();
            const vatSplit = computeRealCfdiVatSplit(matchedCand || {}, txAbsAmount);
            const vatAmount = vatSplit.vatAmount;
            const subtotal = vatSplit.subtotal;

            const itemEntries: any[] = [];
            const groupMap = new Map<string, { accountId?: string; accountCode: string; accountName: string; costCenterId?: string | null; debit: number }>();

            for (const it of classifiedItems) {
              const code = it.accountCode || "601.01";
              const name = it.accountName || "Gastos Generales";
              const ccId = it.costCenterId || null;
              const key = `${code}_${ccId || ""}`;
              const itSubtotal = (it.amount || 0) / (1 + vatSplit.effectiveVatRate);
              if (!groupMap.has(key)) {
                groupMap.set(key, {
                  accountId: it.accountId || undefined,
                  accountCode: code,
                  accountName: name,
                  costCenterId: ccId,
                  debit: 0
                });
              }
              groupMap.get(key)!.debit += itSubtotal;
            }

            for (const grp of groupMap.values()) {
              itemEntries.push({
                accountId: grp.accountId,
                accountCode: grp.accountCode,
                accountName: grp.accountName,
                costCenterId: grp.costCenterId || null,
                debit: grp.debit,
                credit: 0
              });
            }

            if (itemEntries.length === 0) {
              itemEntries.push({
                accountCode: "601.01",
                accountName: "Gastos Generales",
                costCenterId: null,
                debit: subtotal,
                credit: 0
              });
            }

            if (vatAmount > 0) {
              itemEntries.push({ accountCode: "118.01", accountName: "IVA Acreditable Pagado", debit: vatAmount, credit: 0 });
            }
            itemEntries.push({ accountCode: bankAccountInfo.code, accountName: bankAccountInfo.name, debit: 0, credit: txAbsAmount });

            await setDoc(doc(db, "companies", companyId, "journal_entries", journalId), {
              id: journalId,
              date: txDate,
              concept: `Conciliación Autónoma IA: ${matchedCand?.emitterName || 'Proveedor'} - ${tx.concept}`,
              reference: tx.reference || docNumber,
              documentId: targetExpenseId,
              entries: itemEntries,
              createdAt: new Date().toISOString()
            });

            // Retirar el CFDI ya conciliado para evitar doble conciliación con otro cargo
            const matchedCandIdx = candidates.findIndex(c => c.id === evalData.matchedDocId);
            if (matchedCandIdx >= 0) {
              candidates.splice(matchedCandIdx, 1);
            }

            // Actualizar transacción bancaria
            await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", tx.id), {
              reconciled: true,
              reconciledType: "match",
              reconciledDocId: targetExpenseId,
              reconciledBy: "AI_AGENT",
              confidenceScore: evalData.confidenceScore,
              aiMatchReason: evalData.reasoning,
              reconciledAt: new Date().toISOString()
            });

            processedCount++;
            details.push({ txId: tx.id, action: "MATCH_INVOICE", docNumber, reasoning: evalData.reasoning });
          }
        } else if (evalData.recommendedAction === "CREATE_PROVISIONAL_EXPENSE") {
          if (!includeProvisionalExpenses) {
            details.push({ txId: tx.id, action: "SKIPPED_NO_XML", reasoning: "Omitido: Modo sin gastos provisionales (requiere factura XML)." });
            continue;
          }
          // Reutilizar gasto provisional previo si ya existe para esta transacción bancaria
          let expenseId = crypto.randomUUID();
          let documentNumber = `PROV-${Math.floor(100000 + Math.random() * 900000)}`;
          const existingProv = existingProvByTxId.get(tx.id);
          if (existingProv) {
            expenseId = existingProv.id;
            documentNumber = existingProv.docNumber || existingProv.data.documentNumber || documentNumber;
          }

          const resolved = resolveVendorAndConcept(
            tx.concept || "",
            bankAccountInfo.name || currentBankAccount.name || currentBankAccount.Name || "Banco",
            evalData.suggestedVendorName,
            evalData.suggestedConcept
          );

          // Clasificación inteligente del gasto provisional con memoria y catálogo contable
          const provClassification = await classifyProvisionalExpense(
            tx.concept || "",
            txAbsAmount,
            { id: resolved.vendorId, name: resolved.vendorName, rfc: resolved.vendorRfc },
            classificationMemory,
            apiKey
          );

          // Crear o actualizar Gasto Directo Provisional con Proveedor y Concepto Validados
          await setDoc(doc(db, "companies", companyId, "expenses", expenseId), {
            id: expenseId,
            documentNumber,
            date: txDate,
            vendorId: resolved.vendorId || "",
            vendorName: resolved.vendorName,
            vendorRfc: resolved.vendorRfc || "",
            concept: resolved.concept,
            rawBankConcept: tx.concept || "",
            amount: txAbsAmount,
            paidAmount: txAbsAmount,
            status: "paid",
            isProvisional: true,
            isPendingFiscalInvoice: true,
            linkedBankTransactionId: tx.id,
            accountId: provClassification.accountId || null,
            accountCode: provClassification.accountCode,
            accountName: provClassification.accountName,
            costCenterId: provClassification.costCenterId || null,
            createdAt: existingProv?.data?.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            createdBy: existingProv?.data?.createdBy || "Agente IA (Provisional)",
            _type: "gasto_manual"
          }, { merge: true });

          existingProvByTxId.set(tx.id, { id: expenseId, docNumber: documentNumber, data: { status: "paid" } });

          // Outflow: Reutilizar o crear
          const existingOutflowSnap = await getDocs(query(collection(db, "companies", companyId, "outflows"), where("documentId", "==", expenseId)));
          const outflowId = existingOutflowSnap.empty ? crypto.randomUUID() : existingOutflowSnap.docs[0].id;
          await setDoc(doc(db, "companies", companyId, "outflows", outflowId), {
            id: outflowId,
            amount: txAbsAmount,
            date: txDate,
            method: defaultPaymentMethod,
            reference: tx.reference || tx.concept || "CONCILIACION_IA_PROVISIONAL",
            documentId: expenseId,
            documentType: "gasto_manual",
            documentNumber,
            providerName: resolved.vendorName,
            bankAccountId,
            createdAt: existingOutflowSnap.empty ? new Date().toISOString() : (existingOutflowSnap.docs[0].data().createdAt || new Date().toISOString()),
            updatedAt: new Date().toISOString(),
            createdBy: "Agente IA"
          }, { merge: true });

          // Póliza Contable: Reutilizar o crear
          const existingJournalSnap = await getDocs(query(collection(db, "companies", companyId, "journal_entries"), where("documentId", "==", expenseId)));
          const journalId = existingJournalSnap.empty ? crypto.randomUUID() : existingJournalSnap.docs[0].id;
          await setDoc(doc(db, "companies", companyId, "journal_entries", journalId), {
            id: journalId,
            date: txDate,
            concept: `Gasto Provisional IA: ${resolved.vendorName} - ${resolved.concept}`,
            reference: tx.reference || documentNumber,
            documentId: expenseId,
            entries: [
              {
                accountId: provClassification.accountId || undefined,
                accountCode: provClassification.accountCode,
                accountName: provClassification.accountName,
                costCenterId: provClassification.costCenterId || null,
                debit: txAbsAmount,
                credit: 0
              },
              { accountCode: bankAccountInfo.code, accountName: bankAccountInfo.name, debit: 0, credit: txAbsAmount }
            ],
            createdAt: existingJournalSnap.empty ? new Date().toISOString() : (existingJournalSnap.docs[0].data().createdAt || new Date().toISOString()),
            updatedAt: new Date().toISOString()
          }, { merge: true });

          // Actualizar transacción bancaria
          await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", tx.id), {
            reconciled: true,
            reconciledType: "direct",
            reconciledDocId: expenseId,
            reconciledBy: "AI_AGENT",
            confidenceScore: evalData.confidenceScore,
            aiMatchReason: evalData.reasoning,
            reconciledAt: new Date().toISOString()
          });

          processedCount++;
          details.push({ txId: tx.id, action: "CREATE_PROVISIONAL_EXPENSE", documentNumber, reasoning: evalData.reasoning });
        }
      } else {
        await updateDoc(doc(db, "companies", companyId, "bankAccounts", bankAccountId, "transactions", tx.id), {
          aiSuggestedAction: evalData.recommendedAction,
          aiSuggestedDocId: evalData.matchedDocId || null,
          aiConfidenceScore: evalData.confidenceScore,
          aiReasoning: evalData.reasoning,
          requiresHumanReview: true
        });
        details.push({ txId: tx.id, action: "FLAGGED_FOR_REVIEW", reasoning: evalData.reasoning });
      }
    }

    return {
      success: true,
      processedCount,
      details
    };
  } catch (err: any) {
    console.error("Error en runClientAiReconciliation:", err);
    return {
      success: false,
      processedCount: 0,
      details: [],
      error: err.message || "Error al ejecutar el Agente de IA"
    };
  }
}

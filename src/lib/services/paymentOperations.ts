import { doc, getDoc, updateDoc, increment, collection, query, where, getDocs, addDoc, deleteField } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { isAnticipoApplicationPayment } from "@/lib/utils/paymentFilters";
import {
  isCancelledStatus,
  isPaymentActive,
  matchAnticipoApplicationIndex,
  remapAnticipoApplicationsForTarget,
  roundMoney2,
  sumActivePayments,
  validatePaymentCap,
} from "@/lib/utils/paymentGuards";

export { isAnticipoApplicationPayment };

function resolveDocumentCollection(documentType: string): "pedidos" | "remisiones" | "facturas" | "" {
  const norm = String(documentType || "").trim().toLowerCase();
  if (norm === "pedido" || norm === "order") return "pedidos";
  if (norm === "remision" || norm === "remission") return "remisiones";
  if (norm === "factura" || norm === "invoice") return "facturas";
  return "";
}

async function resolveAnticipoIdForPayment(
  companyId: string,
  payment: Record<string, any>
): Promise<string | null> {
  if (payment.anticipoId) return String(payment.anticipoId);
  if (payment.reference) {
    const match = String(payment.reference).match(/ANT-(\d+)/i);
    if (match) {
      const folioNum = parseInt(match[1], 10);
      const antisSnap = await getDocs(
        query(collection(db, "companies", companyId, "anticipos"), where("folio", "==", folioNum))
      );
      if (!antisSnap.empty) {
        return antisSnap.docs[0].id;
      }
    }
  }
  return null;
}

export interface LiveDocumentPaymentSummary {
  allPaymentsCount: number;
  activeDocs: Array<{ id: string; data: Record<string, any> }>;
  activePaidSum: number;
}

/**
 * Fetches live payment records from Firestore for a target document, returning active docs and exact sum.
 */
export async function getLiveDocumentPaymentSummary(
  companyId: string,
  documentId: string
): Promise<LiveDocumentPaymentSummary> {
  const snap = await getDocs(
    query(collection(db, "companies", companyId, "payments"), where("documentId", "==", documentId))
  );
  const allDocs = snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
  const activeDocs = allDocs.filter((d) => isPaymentActive(d.data));
  const activePaidSum = sumActivePayments(activeDocs.map((d) => d.data));
  return {
    allPaymentsCount: allDocs.length,
    activeDocs,
    activePaidSum,
  };
}

/**
 * Fetches total active payments tied to an order either directly or via its child remision/factura.
 */
export async function getLiveOrderTotalPaidSum(
  companyId: string,
  orderId: string,
  remissionId?: string | null,
  invoiceId?: string | null
): Promise<{ hasAnyPaymentRecords: boolean; activePaidSum: number }> {
  const paymentsRef = collection(db, "companies", companyId, "payments");
  const queries = [
    getDocs(query(paymentsRef, where("documentId", "==", orderId))),
    getDocs(query(paymentsRef, where("orderId", "==", orderId))),
  ];
  if (remissionId) {
    queries.push(getDocs(query(paymentsRef, where("documentId", "==", remissionId))));
  }
  if (invoiceId) {
    queries.push(getDocs(query(paymentsRef, where("documentId", "==", invoiceId))));
  }
  const snaps = await Promise.all(queries);
  const merged = new Map<string, Record<string, any>>();
  for (const s of snaps) {
    for (const d of s.docs) {
      merged.set(d.id, d.data());
    }
  }
  return {
    hasAnyPaymentRecords: merged.size > 0,
    activePaidSum: sumActivePayments(Array.from(merged.values())),
  };
}

/**
 * Recalculates a document's `paidAmount` and payment status directly from active `payments` records.
 */
export async function recalculateDocumentPaidAndStatus(
  companyId: string,
  documentId: string,
  documentType: "pedido" | "remision" | "factura"
): Promise<number> {
  const collectionName = resolveDocumentCollection(documentType);
  if (!collectionName) return 0;

  const docRef = doc(db, "companies", companyId, collectionName, documentId);
  const docSnap = await getDoc(docRef);
  if (!docSnap.exists()) return 0;

  const docData = docSnap.data();
  let newPaidAmount = 0;

  if (documentType === "pedido") {
    const orderSummary = await getLiveOrderTotalPaidSum(
      companyId,
      documentId,
      docData.remissionId,
      docData.invoiceId
    );
    newPaidAmount = orderSummary.activePaidSum;
  } else {
    const summary = await getLiveDocumentPaymentSummary(companyId, documentId);
    newPaidAmount = summary.activePaidSum;
  }

  const totalAmount = roundMoney2(docData.totalAmount);
  const currentStatus = String(docData.status || "").trim().toLowerCase();
  const updates: Record<string, any> = {
    paidAmount: newPaidAmount,
    updatedAt: new Date().toISOString(),
  };

  const isTerminalWorkflowStatus =
    isCancelledStatus(currentStatus) ||
    currentStatus === "remisionado" ||
    currentStatus === "surtido" ||
    currentStatus === "facturada" ||
    currentStatus === "facturado";

  if (!isTerminalWorkflowStatus) {
    if (newPaidAmount >= totalAmount - 0.01 && totalAmount > 0) {
      updates.status = documentType === "pedido" ? "pagado" : "pagada";
    } else if (currentStatus === "pagada" || currentStatus === "pagado") {
      if (documentType === "factura") {
        updates.status = docData.facturamaUuid || docData.facturamaId ? "timbrada" : "por_timbrar";
      } else if (documentType === "remision") {
        updates.status = docData.invoiceNumber || docData.invoiceId || docData.invoiceUuid ? "facturada" : "activa";
      } else {
        updates.status = "por_surtir";
      }
    }
  }

  await updateDoc(docRef, updates);
  return newPaidAmount;
}

export async function cancelPaymentOperation(companyId: string, paymentId: string, documentId: string, documentType: string) {
  const paymentRef = doc(db, "companies", companyId, "payments", paymentId);
  const paymentSnap = await getDoc(paymentRef);
  if (!paymentSnap.exists()) {
    throw new Error("El pago no existe.");
  }
  const payment = paymentSnap.data();
  if (isCancelledStatus(payment.status)) {
    throw new Error("El pago ya está cancelado.");
  }

  // 1. Find the corresponding journal entry
  const journalQuery = query(
    collection(db, "companies", companyId, "journal_entries"),
    where("referenceId", "==", paymentId),
    where("referenceType", "==", "payment")
  );
  const journalSnap = await getDocs(journalQuery);
  const journalDoc = journalSnap.docs[0];

  // 2. Revert account balances
  if (journalDoc && journalDoc.exists()) {
    const journalData = journalDoc.data();
    if (journalData.entries && Array.isArray(journalData.entries) && journalData.status !== "cancelada") {
      for (const entry of journalData.entries) {
        const accountRef = doc(db, "companies", companyId, "accounts", entry.accountId);
        const amountToSubtract = entry.debit > 0 ? entry.debit : entry.credit;
        await updateDoc(accountRef, {
          balance: increment(-amountToSubtract)
        });
      }
    }
    // Cancel the journal entry
    await updateDoc(journalDoc.ref, { status: "cancelada" });
  }

  // 3. Revert payment status
  await updateDoc(paymentRef, { status: "cancelado", updatedAt: new Date().toISOString() });

  // 4. Recalculate parent document paidAmount and status from live active payments
  const resolvedCol = resolveDocumentCollection(documentType);
  if (resolvedCol && documentId) {
    const normType =
      resolvedCol === "pedidos" ? "pedido" : resolvedCol === "remisiones" ? "remision" : "factura";
    await recalculateDocumentPaidAndStatus(companyId, documentId, normType);
  }

  // 4b. If the payment originated from an order and was assigned to a remission/invoice, recalculate the order too
  if (payment.orderId && resolvedCol && resolvedCol !== "pedidos") {
    try {
      await recalculateDocumentPaidAndStatus(companyId, String(payment.orderId), "pedido");
    } catch (err) {
      console.error("Error updating linked order on payment cancellation:", err);
    }
  }

  // 5. If it was an Anticipo application, revert the balance on the Anticipo document
  if (isAnticipoApplicationPayment(payment)) {
    const anticipoId = await resolveAnticipoIdForPayment(companyId, payment);

    if (anticipoId) {
      const antRef = doc(db, "companies", companyId, "anticipos", anticipoId);
      const antSnap = await getDoc(antRef);
      if (antSnap.exists()) {
        const antData = antSnap.data();
        const currentBalance = parseFloat(antData.balance) || 0;
        const amountToRevert = parseFloat(payment.amount) || 0;
        const originalAmount = parseFloat(antData.amount) || amountToRevert;
        const newBalance = Math.min(originalAmount, roundMoney2(currentBalance + amountToRevert));

        const newApplications = Array.isArray(antData.applications) ? [...antData.applications] : [];
        const initialLength = newApplications.length;
        const idxToRemove = matchAnticipoApplicationIndex(newApplications, {
          documentId,
          documentNumber: payment.documentNumber,
          amount: amountToRevert,
        });
        if (idxToRemove !== -1) {
          newApplications.splice(idxToRemove, 1);
        }

        const updates: any = {
          balance: newBalance,
          status:
            newApplications.length === 0 || newBalance >= (originalAmount - 0.01)
              ? "pending"
              : "partially_applied",
          updatedAt: new Date().toISOString()
        };

        if (newApplications.length !== initialLength) {
          updates.applications = newApplications;
        }

        await updateDoc(antRef, updates);
      }
    }
  }
}

export async function editPaymentOperation(
  companyId: string, 
  paymentId: string, 
  originalPayment: any, 
  updatedFields: {
    amount: number;
    date: string;
    method: string;
    reference: string;
    bankAccountId: string;
    vatRate: number;
    accountId?: string;
    accountCode?: string;
    accountName?: string;
  }
) {
  // 0. Guard against overpaying the parent document before modifying any state
  const targetCol = resolveDocumentCollection(originalPayment.documentType);
  if (targetCol && originalPayment.documentId) {
    const targetSnap = await getDoc(doc(db, "companies", companyId, targetCol, originalPayment.documentId));
    if (targetSnap.exists()) {
      const targetData = targetSnap.data();
      const summary = await getLiveDocumentPaymentSummary(companyId, originalPayment.documentId);
      const otherActivePaid = roundMoney2(
        Math.max(0, summary.activePaidSum - (Number(originalPayment.amount) || 0))
      );
      const capCheck = validatePaymentCap({
        totalAmount: targetData.totalAmount,
        activePaidSum: otherActivePaid,
        newAmount: updatedFields.amount,
        documentStatus: targetData.status,
        documentLabel:
          originalPayment.documentNumber ||
          targetData.remissionNumber ||
          targetData.invoiceNumber ||
          targetData.orderNumber ||
          originalPayment.documentId,
      });
      if (!capCheck.valid) {
        throw new Error(capCheck.error);
      }
    }
  }

  // 1. Revert original payment
  await cancelPaymentOperation(companyId, paymentId, originalPayment.documentId, originalPayment.documentType);

  // 2. Update payment document with new active details
  const paymentRef = doc(db, "companies", companyId, "payments", paymentId);
  await updateDoc(paymentRef, {
    amount: roundMoney2(updatedFields.amount),
    date: updatedFields.date,
    method: updatedFields.method,
    reference: updatedFields.reference,
    bankAccountId: updatedFields.bankAccountId,
    status: "activo", // reactivate
    updatedAt: new Date().toISOString()
  });

  // 3. Create a new journal entry (Póliza de Ingreso)
  if (updatedFields.accountId) {
    let subtotalAmount = updatedFields.amount;
    let vatAmount = 0;
    let vatAccount = null;

    if (updatedFields.vatRate > 0) {
      subtotalAmount = updatedFields.amount / (1 + updatedFields.vatRate);
      vatAmount = updatedFields.amount - subtotalAmount;
      
      const allAccSnap = await getDocs(collection(db, "companies", companyId, "accounts"));
      const vatAccounts = allAccSnap.docs
        .map(d => ({ id: d.id, ...d.data() } as any))
        .filter(a => a.code.startsWith("208") && a.level >= 2);
      vatAccount = vatAccounts[0];
    }

    const allAccSnap = await getDocs(collection(db, "companies", companyId, "accounts"));
    const bankAccount = allAccSnap.docs.map(d => ({ id: d.id, ...d.data() } as any)).find(a => a.id === updatedFields.bankAccountId);

    const entries = [
      {
        accountId: updatedFields.bankAccountId,
        accountCode: bankAccount?.code || "",
        accountName: bankAccount?.name || "",
        debit: updatedFields.amount,
        credit: 0
      },
      {
        accountId: updatedFields.accountId,
        accountCode: updatedFields.accountCode || "",
        accountName: updatedFields.accountName || "",
        debit: 0,
        credit: subtotalAmount
      }
    ];

    if (vatAmount > 0 && vatAccount) {
      entries.push({
        accountId: vatAccount.id,
        accountCode: vatAccount.code,
        accountName: vatAccount.name,
        debit: 0,
        credit: vatAmount
      });
    }

    await addDoc(collection(db, "companies", companyId, "journal_entries"), {
      type: "ingreso",
      date: updatedFields.date,
      description: `Cobro de ${originalPayment.documentType} ${originalPayment.documentNumber || originalPayment.documentId} (Editado)`,
      referenceId: paymentId,
      referenceType: "payment",
      createdAt: new Date().toISOString(),
      status: "activa",
      entries
    });

    // Update Account Balances
    await updateDoc(doc(db, "companies", companyId, "accounts", updatedFields.bankAccountId), {
      balance: increment(updatedFields.amount)
    });
    await updateDoc(doc(db, "companies", companyId, "accounts", updatedFields.accountId), {
      balance: increment(subtotalAmount)
    });
    if (vatAmount > 0 && vatAccount) {
      await updateDoc(doc(db, "companies", companyId, "accounts", vatAccount.id), {
        balance: increment(vatAmount)
      });
    }
  }

  // 4. Recalculate parent document paidAmount and status from live payments
  if (targetCol && originalPayment.documentId) {
    const normType =
      targetCol === "pedidos" ? "pedido" : targetCol === "remisiones" ? "remision" : "factura";
    await recalculateDocumentPaidAndStatus(companyId, originalPayment.documentId, normType);
  }

  // 4b. If the payment originated from an order and was assigned to a remission/invoice, recalculate the order
  if (originalPayment.orderId && targetCol && targetCol !== "pedidos") {
    try {
      await recalculateDocumentPaidAndStatus(companyId, String(originalPayment.orderId), "pedido");
    } catch (err) {
      console.error("Error updating linked order on payment edit:", err);
    }
  }

  // 5. If it was an Anticipo, re-apply the new balance
  if (isAnticipoApplicationPayment(originalPayment)) {
    const anticipoId = await resolveAnticipoIdForPayment(companyId, originalPayment);

    if (anticipoId) {
      const antRef = doc(db, "companies", companyId, "anticipos", anticipoId);
      const antSnap = await getDoc(antRef);
      if (antSnap.exists()) {
        const antData = antSnap.data();
        const currentBalance = parseFloat(antData.balance) || 0;
        const newBalance = Math.max(0, roundMoney2(currentBalance - updatedFields.amount));

        const newApplications = Array.isArray(antData.applications) ? [...antData.applications] : [];
        newApplications.push({
          erpDocumentId: originalPayment.documentId,
          erpDocumentNumber: originalPayment.documentNumber || "Doc Editado",
          erpDocumentType:
            targetCol === "pedidos" ? "Order" : targetCol === "facturas" ? "Invoice" : "Remission",
          amount: roundMoney2(updatedFields.amount),
          appliedAt: updatedFields.date
        });

        await updateDoc(antRef, {
          balance: newBalance,
          status: newBalance <= 0.05 ? "applied" : "partially_applied",
          applications: newApplications,
          updatedAt: new Date().toISOString()
        });
      }
    }
  }
}

export async function getActivePaymentsForDocument(companyId: string, documentId: string) {
  const snap = await getDocs(
    query(collection(db, "companies", companyId, "payments"), where("documentId", "==", documentId))
  );
  const activeDocs = snap.docs.filter((d) => {
    const st = String(d.data().status || "").trim().toLowerCase();
    return st !== "cancelado" && st !== "cancelada" && st !== "cancelled";
  });
  const totalAmount = activeDocs.reduce((sum, d) => sum + (Number(d.data().amount) || 0), 0);
  return { activeDocs, totalAmount };
}

/**
 * Cancels every active payment linked directly to a document (reverting anticipos and journal entries).
 */
export async function cancelActivePaymentsForDocument(
  companyId: string,
  documentId: string,
  documentType: "pedido" | "remision" | "factura"
) {
  const { activeDocs } = await getActivePaymentsForDocument(companyId, documentId);
  for (const pDoc of activeDocs) {
    await cancelPaymentOperation(companyId, pDoc.id, documentId, documentType);
  }
  return activeDocs.length;
}

/**
 * Confirms document cancellation, warning the user when active payments will be cancelled/reverted.
 */
export async function confirmCancelWithActivePayments(
  companyId: string,
  documentId: string,
  baseMessage: string,
  hasOriginOrder: boolean = false
): Promise<boolean> {
  if (!hasOriginOrder) {
    const { activeDocs, totalAmount } = await getActivePaymentsForDocument(companyId, documentId);
    if (activeDocs.length > 0 && totalAmount > 0) {
      return window.confirm(
        `${baseMessage}\n\n⚠️ Este documento tiene ${activeDocs.length} pago(s) activo(s) por $${totalAmount.toLocaleString("es-MX", { minimumFractionDigits: 2 })}. Al cancelar, esos pagos se cancelarán (o sus anticipos regresarán a pendiente) para no dejar saldos fantasma.`
      );
    }
  }
  return window.confirm(baseMessage);
}

async function reconcileOriginOrderAfterChildCancel(
  companyId: string,
  childDocumentId: string,
  targetOrderDocRef: any,
  targetOrderData: Record<string, any>,
  childLinkField: "remissionId" | "invoiceId"
) {
  const finalTargetOrderId = targetOrderDocRef.id;
  const orderNumber = String(targetOrderData.orderNumber || finalTargetOrderId);
  const paymentsRef = collection(db, "companies", companyId, "payments");
  const [snapChildPayments, snapOrderPayments] = await Promise.all([
    getDocs(query(paymentsRef, where("documentId", "==", childDocumentId))),
    getDocs(query(paymentsRef, where("orderId", "==", finalTargetOrderId)))
  ]);

  const paymentDocsMap = new Map<string, any>();
  snapChildPayments.docs.forEach((d) => paymentDocsMap.set(d.id, d));
  snapOrderPayments.docs.forEach((d) => paymentDocsMap.set(d.id, d));

  let activePaymentsSum = 0;
  for (const pDoc of paymentDocsMap.values()) {
    const pData = pDoc.data();
    if (isPaymentActive(pData)) {
      const pAmount = roundMoney2(pData.amount);
      activePaymentsSum = roundMoney2(activePaymentsSum + pAmount);
      if (pData.documentId === childDocumentId) {
        await updateDoc(pDoc.ref, {
          documentId: finalTargetOrderId,
          documentType: "pedido",
          ...(targetOrderData.orderNumber ? { documentNumber: targetOrderData.orderNumber } : {}),
          updatedAt: new Date().toISOString()
        });

        if (isAnticipoApplicationPayment(pData)) {
          const antId = await resolveAnticipoIdForPayment(companyId, pData);
          if (antId) {
            const antRef = doc(db, "companies", companyId, "anticipos", antId);
            const antSnap = await getDoc(antRef);
            if (antSnap.exists()) {
              const antData = antSnap.data();
              const remapped = remapAnticipoApplicationsForTarget(
                Array.isArray(antData.applications) ? antData.applications : [],
                {
                  fromDocumentId: childDocumentId,
                  fromDocumentNumber: pData.documentNumber,
                  toDocumentId: finalTargetOrderId,
                  toDocumentNumber: orderNumber,
                  toDocumentType: "Order",
                  amount: pAmount,
                }
              );
              if (remapped.changed) {
                await updateDoc(antRef, {
                  applications: remapped.applications,
                  updatedAt: new Date().toISOString(),
                });
              }
            }
          }
        }
      }
    }
  }

  const orderTotal = roundMoney2(targetOrderData.totalAmount);
  const newOrderStatus =
    activePaymentsSum >= orderTotal - 0.01 && orderTotal > 0 ? "pagado" : "por_surtir";

  await updateDoc(targetOrderDocRef, {
    status: newOrderStatus,
    paidAmount: activePaymentsSum,
    [childLinkField]: deleteField(),
    updatedAt: new Date().toISOString()
  });
}

async function findMatchingActivePaymentForAnticipoApp(
  companyId: string,
  anticipoId: string,
  app: Record<string, any>
) {
  const snap = await getDocs(
    query(collection(db, "companies", companyId, "payments"), where("anticipoId", "==", anticipoId))
  );
  const active = snap.docs.filter((d) => isPaymentActive(d.data()));
  const docId = String(app.erpDocumentId || "").trim();
  const appAmt = roundMoney2(app.amount);

  if (docId) {
    const exactBoth = active.find(
      (d) =>
        String(d.data().documentId || "").trim() === docId &&
        Math.abs(roundMoney2(d.data().amount) - appAmt) <= 0.01
    );
    if (exactBoth) return exactBoth;

    const byDocId = active.find((d) => String(d.data().documentId || "").trim() === docId);
    if (byDocId) return byDocId;
  }

  const normNum = String(app.erpDocumentNumber || "").trim().toUpperCase().replace(/^(PED|REM|FAC|ORD)-/, "");
  if (normNum) {
    const byNum = active.find(
      (d) =>
        String(d.data().documentNumber || "").trim().toUpperCase().replace(/^(PED|REM|FAC|ORD)-/, "") === normNum
    );
    if (byNum) return byNum;
  }

  return active.find((d) => Math.abs(roundMoney2(d.data().amount) - appAmt) <= 0.01) || null;
}

/**
 * Cancels an anticipo application from the modal and synchronizes `payments` + document `paidAmount`.
 */
export async function cancelAnticipoApplicationFromModal(
  companyId: string,
  anticipoId: string,
  appIndex: number
) {
  const antRef = doc(db, "companies", companyId, "anticipos", anticipoId);
  const antSnap = await getDoc(antRef);
  if (!antSnap.exists()) throw new Error("El anticipo no existe.");

  const antData = antSnap.data();
  const apps = Array.isArray(antData.applications) ? [...antData.applications] : [];
  const appToCancel = apps[appIndex];
  if (!appToCancel) throw new Error("La aplicación seleccionada ya no existe.");

  const matchingPayment = await findMatchingActivePaymentForAnticipoApp(companyId, anticipoId, appToCancel);
  if (matchingPayment) {
    const pData = matchingPayment.data();
    await cancelPaymentOperation(
      companyId,
      matchingPayment.id,
      String(pData.documentId || appToCancel.erpDocumentId || ""),
      String(pData.documentType || "")
    );

    // Ensure the application index is cleaned up even if legacy fields prevented match in cancelPaymentOperation
    const refreshedSnap = await getDoc(antRef);
    if (refreshedSnap.exists()) {
      const refreshed = refreshedSnap.data();
      const refreshedApps = Array.isArray(refreshed.applications) ? [...refreshed.applications] : [];
      if (refreshedApps.length === apps.length && appIndex < refreshedApps.length) {
        refreshedApps.splice(appIndex, 1);
        await updateDoc(antRef, {
          applications: refreshedApps,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    return;
  }

  const newApps = [...apps];
  newApps.splice(appIndex, 1);
  const originalAmount = roundMoney2(antData.amount);
  const revertedBalance = Math.min(
    originalAmount,
    roundMoney2((Number(antData.balance) || 0) + (Number(appToCancel.amount) || 0))
  );
  const newStatus =
    newApps.length === 0 || revertedBalance >= originalAmount - 0.01 ? "pending" : "partially_applied";

  await updateDoc(antRef, {
    applications: newApps,
    balance: revertedBalance,
    status: newStatus,
    updatedAt: new Date(),
  });
}

/**
 * Updates an anticipo application amount from the modal after enforcing target document balance caps,
 * synchronizing `payments`, target document `paidAmount`/status, and anticipo balance.
 */
export async function updateAnticipoApplicationFromModal(
  companyId: string,
  anticipoId: string,
  appIndex: number,
  rawNewAmount: number
) {
  const newAmount = roundMoney2(rawNewAmount);
  if (!Number.isFinite(newAmount) || newAmount <= 0) {
    throw new Error("Monto inválido.");
  }

  const antRef = doc(db, "companies", companyId, "anticipos", anticipoId);
  const antSnap = await getDoc(antRef);
  if (!antSnap.exists()) throw new Error("El anticipo no existe.");

  const antData = antSnap.data();
  const apps = Array.isArray(antData.applications) ? [...antData.applications] : [];
  const appToEdit = apps[appIndex];
  if (!appToEdit) throw new Error("La aplicación seleccionada ya no existe.");

  const oldAmount = roundMoney2(appToEdit.amount);
  const currentBalance = roundMoney2(antData.balance);
  const maxAvailable = roundMoney2(currentBalance + oldAmount);
  if (newAmount > maxAvailable + 0.01) {
    throw new Error(
      `La aplicación no puede exceder el fondo disponible máximo ($${maxAvailable.toLocaleString("es-MX", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}).`
    );
  }

  const matchingPayment = await findMatchingActivePaymentForAnticipoApp(companyId, anticipoId, appToEdit);
  if (matchingPayment) {
    const pData = matchingPayment.data();
    const targetDocId = String(pData.documentId || appToEdit.erpDocumentId || "").trim();
    const colName = resolveDocumentCollection(pData.documentType || appToEdit.erpDocumentType || "");
    if (colName && targetDocId) {
      const targetSnap = await getDoc(doc(db, "companies", companyId, colName, targetDocId));
      if (targetSnap.exists()) {
        const targetData = targetSnap.data();
        const summary = await getLiveDocumentPaymentSummary(companyId, targetDocId);
        const otherPaid = roundMoney2(
          Math.max(0, summary.activePaidSum - roundMoney2(pData.amount))
        );
        const capCheck = validatePaymentCap({
          totalAmount: targetData.totalAmount,
          activePaidSum: otherPaid,
          newAmount,
          documentStatus: targetData.status,
          documentLabel: appToEdit.erpDocumentNumber || targetDocId,
        });
        if (!capCheck.valid) {
          throw new Error(capCheck.error);
        }
      }
    }

    await updateDoc(matchingPayment.ref, {
      amount: newAmount,
      updatedAt: new Date().toISOString(),
    });

    if (colName && targetDocId) {
      const normType =
        colName === "pedidos" ? "pedido" : colName === "remisiones" ? "remision" : "factura";
      await recalculateDocumentPaidAndStatus(companyId, targetDocId, normType);
    }
    if (pData.orderId && colName && colName !== "pedidos") {
      await recalculateDocumentPaidAndStatus(companyId, String(pData.orderId), "pedido");
    }
  }

  const delta = roundMoney2(newAmount - oldAmount);
  let newBalance = roundMoney2(currentBalance - delta);
  if (Math.abs(newBalance) <= 0.01) newBalance = 0;

  const newApps = [...apps];
  newApps[appIndex] = { ...appToEdit, amount: newAmount };
  const newStatus = newBalance <= 0.01 ? "applied" : "partially_applied";

  await updateDoc(antRef, {
    applications: newApps,
    balance: Math.max(0, newBalance),
    status: newStatus,
    updatedAt: new Date(),
  });
}

/**
 * Reconciles order status and payments when cancelling a remision.
 * If the remision came from an order, active payments return to the origin order;
 * otherwise active payments on the direct remision are cancelled cleanly.
 */
export async function reconcileRemissionCancellation(
  companyId: string,
  remissionId: string,
  remData: Record<string, any>
) {
  const orderId = remData.orderId || remData.idPedido;
  const orderNumber = remData.orderNumber;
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
    const qSnap = await getDocs(
      query(collection(db, "companies", companyId, "pedidos"), where("orderNumber", "==", orderNumber))
    );
    if (!qSnap.empty) {
      targetOrderDocRef = qSnap.docs[0].ref;
      targetOrderData = qSnap.docs[0].data();
    }
  }

  if (targetOrderDocRef && targetOrderData) {
    await reconcileOriginOrderAfterChildCancel(
      companyId,
      remissionId,
      targetOrderDocRef,
      targetOrderData,
      "remissionId"
    );
    return;
  }

  // Direct remision without origin order: cancel active payments so no phantom credit stays on client
  await cancelActivePaymentsForDocument(companyId, remissionId, "remision");
}

/**
 * Reconciles payments and origin order when cancelling a direct factura (no linked remisiones).
 * If linked to an origin order, returns active payments to that order; otherwise cancels them.
 */
export async function reconcileDirectInvoiceCancellation(
  companyId: string,
  facturaId: string,
  orderId?: string | null
) {
  if (orderId) {
    const orderRef = doc(db, "companies", companyId, "pedidos", orderId);
    const orderSnap = await getDoc(orderRef);
    if (orderSnap.exists()) {
      await reconcileOriginOrderAfterChildCancel(
        companyId,
        facturaId,
        orderRef,
        orderSnap.data(),
        "invoiceId"
      );
      return;
    }
  }

  await cancelActivePaymentsForDocument(companyId, facturaId, "factura");
}

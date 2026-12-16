import { doc, getDoc, updateDoc, increment, collection, query, where, getDocs, addDoc, deleteField } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { isAnticipoApplicationPayment } from "@/lib/utils/paymentFilters";

export { isAnticipoApplicationPayment };

export async function cancelPaymentOperation(companyId: string, paymentId: string, documentId: string, documentType: string) {
  const paymentRef = doc(db, "companies", companyId, "payments", paymentId);
  const paymentSnap = await getDoc(paymentRef);
  if (!paymentSnap.exists()) {
    throw new Error("El pago no existe.");
  }
  const payment = paymentSnap.data();
  if (payment.status === "cancelado") {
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
  await updateDoc(paymentRef, { status: "cancelado" });

  // 4. Revert parent document paidAmount and status
  let collectionName = "";
  if (documentType === "pedido") collectionName = "pedidos";
  else if (documentType === "remision") collectionName = "remisiones";
  else if (documentType === "factura") collectionName = "facturas";

  if (collectionName) {
    const docRef = doc(db, "companies", companyId, collectionName, documentId);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      const docData = docSnap.data();
      const newPaidAmount = Math.max(0, (docData.paidAmount || 0) - payment.amount);
      const updates: any = {
        paidAmount: newPaidAmount
      };
      const totalAmount = docData.totalAmount || 0;

      // Revert status from pagada/pagado to its previous state
      if ((docData.status === "pagada" || docData.status === "pagado") && newPaidAmount < totalAmount - 0.01) {
        if (documentType === "factura") {
          updates.status = docData.facturamaUuid || docData.facturamaId ? "timbrada" : "por_timbrar";
        } else if (documentType === "remision") {
          updates.status = docData.invoiceNumber || docData.invoiceId || docData.invoiceUuid ? "facturada" : "activa";
        } else if (documentType === "pedido") {
          updates.status = "por_surtir";
        }
      }
      await updateDoc(docRef, updates);
    }
  }

  // 4b. If the payment originated from an order and was assigned to a remission/invoice, also update the order's paidAmount and status
  if (payment.orderId && (documentType === "remision" || documentType === "factura")) {
    try {
      const orderRef = doc(db, "companies", companyId, "pedidos", payment.orderId);
      const orderSnap = await getDoc(orderRef);
      if (orderSnap.exists()) {
        const orderData = orderSnap.data();
        const currentOrderPaid = orderData.paidAmount || 0;
        const newOrderPaid = Math.max(0, currentOrderPaid - payment.amount);
        const orderTotal = orderData.totalAmount || 0;
        const orderUpdates: any = {
          paidAmount: newOrderPaid,
          updatedAt: new Date().toISOString()
        };

        if (newOrderPaid < orderTotal - 0.01) {
          if (orderData.status === "pagado" || orderData.status === "pagada") {
            orderUpdates.status = "por_surtir";
          }
        }
        await updateDoc(orderRef, orderUpdates);
      }
    } catch (err) {
      console.error("Error updating linked order on payment cancellation:", err);
    }
  }

  // 5. If it was an Anticipo application, revert the balance on the Anticipo document
  if (isAnticipoApplicationPayment(payment)) {
    let anticipoId = payment.anticipoId;
    
    // Fallback: If anticipoId is missing, try to find it by folio from reference (e.g., "ANT-0111")
    if (!anticipoId && payment.reference) {
      const match = payment.reference.match(/ANT-(\d+)/i);
      if (match) {
        const folioNum = parseInt(match[1], 10);
        const antisQuery = query(
          collection(db, "companies", companyId, "anticipos"),
          where("folio", "==", folioNum)
        );
        const antisSnap = await getDocs(antisQuery);
        if (!antisSnap.empty) {
          anticipoId = antisSnap.docs[0].id;
        }
      }
    }

    if (anticipoId) {
      const antRef = doc(db, "companies", companyId, "anticipos", anticipoId);
      const antSnap = await getDoc(antRef);
      if (antSnap.exists()) {
        const antData = antSnap.data();
        const currentBalance = parseFloat(antData.balance) || 0;
        const amountToRevert = parseFloat(payment.amount) || 0;
        // Safety cap: balance should not exceed original amount
        const originalAmount = parseFloat(antData.amount) || amountToRevert;
        const newBalance = Math.min(originalAmount, currentBalance + amountToRevert);
        
        // Remove this application from the applications array if it exists
        let newApplications = Array.isArray(antData.applications) ? [...antData.applications] : [];
        const initialLength = newApplications.length;

        // 1) Primary match by documentId (order-2781, etc.)
        newApplications = newApplications.filter(app => app.erpDocumentId !== documentId);

        // 2) Fallback match by documentNumber or exact amount (handles legacy remission/order cross-cancellation)
        if (newApplications.length === initialLength && newApplications.length > 0) {
          const stripPrefix = (v: unknown) =>
            String(v || "").trim().toUpperCase().replace(/^(PED|REM|FAC|ORD)-/, "");
          const payDocNum = stripPrefix(payment.documentNumber);

          let idxToRemove = payDocNum
            ? newApplications.findIndex(app => stripPrefix(app.erpDocumentNumber) === payDocNum)
            : -1;

          if (idxToRemove === -1) {
            idxToRemove = newApplications.findIndex(
              app => Math.abs((parseFloat(app.amount) || 0) - amountToRevert) <= 0.01
            );
          }

          if (idxToRemove !== -1) {
            newApplications.splice(idxToRemove, 1);
          }
        }

        const updates: any = {
          balance: newBalance,
          status:
            newApplications.length === 0 || newBalance >= (antData.amount || 0) - 0.01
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
  // 1. Revert original payment
  await cancelPaymentOperation(companyId, paymentId, originalPayment.documentId, originalPayment.documentType);

  // 2. Update payment document with new active details
  const paymentRef = doc(db, "companies", companyId, "payments", paymentId);
  await updateDoc(paymentRef, {
    amount: updatedFields.amount,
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

  // 4. Update parent document paidAmount and status
  let collectionName = "";
  if (originalPayment.documentType === "pedido") collectionName = "pedidos";
  else if (originalPayment.documentType === "remision") collectionName = "remisiones";
  else if (originalPayment.documentType === "factura") collectionName = "facturas";

  if (collectionName) {
    const docRef = doc(db, "companies", companyId, collectionName, originalPayment.documentId);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      const docData = docSnap.data();
      const updates: any = {
        paidAmount: increment(updatedFields.amount)
      };

      const newPaidAmount = (docData.paidAmount || 0) + updatedFields.amount;
      const totalAmount = docData.totalAmount || 0;

      if (newPaidAmount >= totalAmount - 0.01) {
        if (originalPayment.documentType === "factura" || originalPayment.documentType === "remision") {
          if (
            docData.status !== "cancelada" && 
            docData.status !== "cancelado" && 
            docData.status !== "facturada" && 
            docData.status !== "facturado"
          ) {
            updates.status = "pagada";
          }
        }
      }
      await updateDoc(docRef, updates);
    }
  }

  // 4b. If the payment originated from an order and was assigned to a remission/invoice, also update the order's paidAmount
  if (originalPayment.orderId && (originalPayment.documentType === "remision" || originalPayment.documentType === "factura")) {
    try {
      const orderRef = doc(db, "companies", companyId, "pedidos", originalPayment.orderId);
      const orderSnap = await getDoc(orderRef);
      if (orderSnap.exists()) {
        const orderData = orderSnap.data();
        const currentOrderPaid = orderData.paidAmount || 0;
        const newOrderPaid = Math.max(0, currentOrderPaid + updatedFields.amount);
        const orderTotal = orderData.totalAmount || 0;
        const orderUpdates: any = {
          paidAmount: newOrderPaid,
          updatedAt: new Date().toISOString()
        };

        if (newOrderPaid >= orderTotal - 0.01) {
          if (orderData.status !== "cancelado" && orderData.status !== "cancelada") {
            orderUpdates.status = "pagado";
          }
        } else {
          if (orderData.status === "pagado" || orderData.status === "pagada") {
            orderUpdates.status = "por_surtir";
          }
        }
        await updateDoc(orderRef, orderUpdates);
      }
    } catch (err) {
      console.error("Error updating linked order on payment edit:", err);
    }
  }

  // 5. If it was an Anticipo, re-apply the new balance
  if (isAnticipoApplicationPayment(originalPayment)) {
    let anticipoId = originalPayment.anticipoId;
    if (!anticipoId && originalPayment.reference) {
      const match = originalPayment.reference.match(/ANT-(\d+)/i);
      if (match) {
        const folioNum = parseInt(match[1], 10);
        const antisQuery = query(collection(db, "companies", companyId, "anticipos"), where("folio", "==", folioNum));
        const antisSnap = await getDocs(antisQuery);
        if (!antisSnap.empty) anticipoId = antisSnap.docs[0].id;
      }
    }

    if (anticipoId) {
      const antRef = doc(db, "companies", companyId, "anticipos", anticipoId);
      const antSnap = await getDoc(antRef);
      if (antSnap.exists()) {
        const antData = antSnap.data();
        const currentBalance = parseFloat(antData.balance) || 0;
        const newBalance = Math.max(0, currentBalance - updatedFields.amount);
        
        let newApplications = Array.isArray(antData.applications) ? [...antData.applications] : [];
        newApplications.push({
          erpDocumentId: originalPayment.documentId,
          erpDocumentNumber: originalPayment.documentNumber || "Doc Editado",
          erpDocumentType: originalPayment.documentType,
          amount: updatedFields.amount,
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
    const st = String(pData.status || "").trim().toLowerCase();
    if (st !== "cancelado" && st !== "cancelada" && st !== "cancelled") {
      activePaymentsSum += Number(pData.amount) || 0;
      if (pData.documentId === childDocumentId) {
        await updateDoc(pDoc.ref, {
          documentId: finalTargetOrderId,
          documentType: "pedido",
          ...(targetOrderData.orderNumber ? { documentNumber: targetOrderData.orderNumber } : {}),
          updatedAt: new Date().toISOString()
        });
      }
    }
  }

  const orderTotal = Number(targetOrderData.totalAmount) || 0;
  const newOrderStatus =
    activePaymentsSum >= orderTotal - 0.01 && orderTotal > 0 ? "pagado" : "por_surtir";

  await updateDoc(targetOrderDocRef, {
    status: newOrderStatus,
    paidAmount: activePaymentsSum,
    [childLinkField]: deleteField(),
    updatedAt: new Date().toISOString()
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

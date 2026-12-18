import {
  collection,
  doc,
  getDoc,
  getDocs,
  increment,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { roundMoney2 } from "@/lib/services/reconciliationMatchingCore";
import {
  InflowPreexistences,
  PreexistingAnticipoCandidate,
  PreexistingPaymentCandidate,
  isCancelledPreexistenceStatus,
  scoreAndFilterInflowPreexistences,
} from "@/lib/services/reconcilePreexistenceCore";

/**
 * Carga y puntúa anticipos, cobros (`payments`) y evidencias (`payment_evidences`)
 * preexistentes de una empresa para conciliar un depósito bancario en la UI web.
 */
export async function fetchInflowPreexistencesClient(params: {
  companyId: string;
  bankAccountId: string;
  txAbsAmount: number;
  txDate: string;
  txConcept: string;
  txReference?: string;
}): Promise<InflowPreexistences> {
  const { companyId, bankAccountId, txAbsAmount, txDate, txConcept, txReference } = params;
  const [antSnap, paySnap, evSnap] = await Promise.all([
    getDocs(collection(db, "companies", companyId, "anticipos")),
    getDocs(collection(db, "companies", companyId, "payments")),
    getDocs(collection(db, "companies", companyId, "payment_evidences")),
  ]);

  return scoreAndFilterInflowPreexistences({
    txAbsAmount,
    txIsoDate: txDate,
    txConcept,
    txReference: txReference || "",
    bankAccountId,
    anticipos: antSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    payments: paySnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    evidences: evSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
  });
}

/**
 * Vincula un depósito bancario a un Anticipo preexistente sin duplicar cobros ni ingresos.
 * Si el anticipo aún tiene saldo (`balance > 0.01`) y el usuario eligió un documento destino,
 * lo aplica al documento; si ya estaba aplicado (`balance <= 0.01`), solo enlaza el movimiento
 * con el anticipo, sus pagos y remisiones cubiertas.
 */
export async function executeLinkAnticipoClient(params: {
  companyId: string;
  accountId: string;
  transaction: { id: string; date: string; concept?: string; reference?: string; amount: number };
  anticipo: PreexistingAnticipoCandidate;
  targetDoc?: Record<string, any> | null;
  userEmail: string;
}): Promise<void> {
  const { companyId, accountId, transaction, anticipo, targetDoc, userEmail } = params;
  const nowIso = new Date().toISOString();

  const antRef = doc(db, "companies", companyId, "anticipos", anticipo.id);
  const antSnap = await getDoc(antRef);
  if (!antSnap.exists()) {
    throw new Error(`No se encontró el anticipo '${anticipo.folioStr}'.`);
  }
  const antData = antSnap.data();
  if (isCancelledPreexistenceStatus(antData.status)) {
    throw new Error(`El anticipo '${anticipo.folioStr}' está cancelado.`);
  }
  if (antData.bankTransactionId && String(antData.bankTransactionId) !== transaction.id) {
    throw new Error(`El anticipo '${anticipo.folioStr}' ya está conciliado con otro movimiento bancario.`);
  }

  let antBalance = roundMoney2(Number(antData.balance ?? 0));
  const antApplications: any[] = Array.isArray(antData.applications) ? [...antData.applications] : [];
  const linkedPaymentIds: string[] = [];
  const createdPaymentIds: string[] = [];
  const touchedDocIds: string[] = [];
  const touchedDocNums: string[] = [];
  let createdApplication = false;

  // 1. Vincular pagos existentes asociados a este anticipo
  const existingAntPaysSnap = await getDocs(
    query(collection(db, "companies", companyId, "payments"), where("anticipoId", "==", anticipo.id))
  );
  for (const ep of existingAntPaysSnap.docs) {
    const epData = ep.data();
    if (isCancelledPreexistenceStatus(epData.status)) continue;
    await updateDoc(ep.ref, {
      bankTransactionId: transaction.id,
      bankAccountId: accountId,
      bankReconciled: true,
      reconciledAt: nowIso,
    });
    linkedPaymentIds.push(ep.id);
    if (epData.documentId && !touchedDocIds.includes(String(epData.documentId))) {
      touchedDocIds.push(String(epData.documentId));
    }
    if (epData.documentNumber && !touchedDocNums.includes(String(epData.documentNumber))) {
      touchedDocNums.push(String(epData.documentNumber));
    }
  }

  // 2. Marcar como conciliadas con banco las remisiones cubiertas por aplicaciones previas del anticipo
  for (const app of antApplications) {
    const appDocId = String(app?.erpDocumentId || "");
    if (!appDocId) continue;
    const appRemRef = doc(db, "companies", companyId, "remisiones", appDocId);
    const appRemSnap = await getDoc(appRemRef);
    if (appRemSnap.exists() && !isCancelledPreexistenceStatus(appRemSnap.data().status)) {
      await updateDoc(appRemRef, {
        bankReconciled: true,
        reconciledBankTxId: transaction.id,
        reconciledBankAccountId: accountId,
        reconciledAt: nowIso,
      });
      if (!touchedDocIds.includes(appDocId)) touchedDocIds.push(appDocId);
      const rn = String(appRemSnap.data().remissionNumber || appDocId);
      if (!touchedDocNums.includes(rn)) touchedDocNums.push(rn);
    } else {
      const orderRems = await getDocs(
        query(collection(db, "companies", companyId, "remisiones"), where("orderId", "==", appDocId))
      );
      for (const orDoc of orderRems.docs) {
        if (isCancelledPreexistenceStatus(orDoc.data().status)) continue;
        await updateDoc(orDoc.ref, {
          bankReconciled: true,
          reconciledBankTxId: transaction.id,
          reconciledBankAccountId: accountId,
          reconciledAt: nowIso,
        });
        if (!touchedDocIds.includes(orDoc.id)) touchedDocIds.push(orDoc.id);
        const rn = String(orDoc.data().remissionNumber || orDoc.id);
        if (!touchedDocNums.includes(rn)) touchedDocNums.push(rn);
      }
    }
  }

  // 3. Si el usuario seleccionó un documento destino y el anticipo aún tiene saldo pendiente, aplicarlo
  if (targetDoc && targetDoc.id && targetDoc.id !== anticipo.id) {
    const col: "remisiones" | "facturas" = targetDoc._type === "factura" ? "facturas" : "remisiones";
    const targetRef = doc(db, "companies", companyId, col, targetDoc.id);
    const targetSnap = await getDoc(targetRef);
    if (targetSnap.exists() && !isCancelledPreexistenceStatus(targetSnap.data().status)) {
      const dData = targetSnap.data();
      const docNum = String(dData.remissionNumber || dData.invoiceNumber || dData.folio || targetDoc.id);
      const docTotal = roundMoney2(Number(dData.totalAmount ?? dData.total ?? 0));
      const docPaid = roundMoney2(Number(dData.paidAmount || 0));
      const docOutstanding = roundMoney2(Math.max(0, docTotal - docPaid));

      const alreadyCoveredByAnt =
        linkedPaymentIds.length > 0 &&
        (touchedDocIds.includes(targetDoc.id) ||
          (dData.orderId && antApplications.some((a) => String(a?.erpDocumentId || "") === String(dData.orderId))));

      if (alreadyCoveredByAnt || docOutstanding < 0.01) {
        await updateDoc(targetRef, {
          bankReconciled: true,
          reconciledBankTxId: transaction.id,
          reconciledBankAccountId: accountId,
          reconciledAt: nowIso,
        });
        if (!touchedDocIds.includes(targetDoc.id)) touchedDocIds.push(targetDoc.id);
        if (!touchedDocNums.includes(docNum)) touchedDocNums.push(docNum);
      } else {
        if (antBalance < 0.01) {
          throw new Error(
            `El anticipo '${anticipo.folioStr}' ya tiene saldo $0.00 y no puede aplicarse a '${docNum}' (pendiente: $${docOutstanding.toFixed(2)}). Desmarca el documento destino para vincular solo el anticipo.`
          );
        }
        const applyAmt = roundMoney2(Math.min(antBalance, docOutstanding));
        const payId = crypto.randomUUID();
        const methodName = String(antData.paymentTermName || "Transferencia Electrónica");
        await setDoc(doc(db, "companies", companyId, "payments", payId), {
          amount: applyAmt,
          date: transaction.date,
          method: methodName,
          originalMethod: "Anticipo",
          reference: `Aplicación de Anticipo ${anticipo.folioStr} (${methodName})`,
          anticipoId: anticipo.id,
          documentId: targetDoc.id,
          documentType: col === "facturas" ? "factura" : "remision",
          documentNumber: docNum,
          clientId: dData.clientId || antData.clientId || null,
          clientName: String(dData.clientName || antData.clientName || "Cliente"),
          bankAccountId: accountId,
          bankTransactionId: transaction.id,
          bankReconciled: true,
          ...(dData.orderId ? { orderId: dData.orderId } : {}),
          createdAt: nowIso,
          createdBy: userEmail,
        });
        createdPaymentIds.push(payId);
        createdApplication = true;

        const newPaid = roundMoney2(docPaid + applyAmt);
        const docUpdates: Record<string, any> = {
          paidAmount: newPaid,
          bankReconciled: true,
          reconciledBankTxId: transaction.id,
          reconciledBankAccountId: accountId,
          reconciledAt: nowIso,
          updatedAt: nowIso,
        };
        if (newPaid >= docTotal - 0.01 && docTotal > 0) {
          docUpdates.status = col === "remisiones" ? "pagada" : "cobrada";
        }
        await updateDoc(targetRef, docUpdates);

        if (col === "remisiones" && dData.orderId) {
          const orderRef = doc(db, "companies", companyId, "pedidos", String(dData.orderId));
          const orderSnap = await getDoc(orderRef);
          if (orderSnap.exists()) {
            const orderData = orderSnap.data();
            const orderPaid = roundMoney2(Number(orderData.paidAmount || 0) + applyAmt);
            const orderUpdates: Record<string, any> = {
              paidAmount: increment(applyAmt),
              updatedAt: nowIso,
            };
            if (orderPaid >= Number(orderData.totalAmount || 0) - 0.01 && orderData.status !== "remisionado") {
              orderUpdates.status = "pagado";
            }
            await updateDoc(orderRef, orderUpdates);
          }
        }

        antBalance = roundMoney2(antBalance - applyAmt);
        antApplications.push({
          erpDocumentId: targetDoc.id,
          erpDocumentNumber: docNum,
          erpDocumentType: col === "facturas" ? "Invoice" : "Remission",
          amount: applyAmt,
          appliedAt: transaction.date,
        });
        if (!touchedDocIds.includes(targetDoc.id)) touchedDocIds.push(targetDoc.id);
        if (!touchedDocNums.includes(docNum)) touchedDocNums.push(docNum);
      }
    }
  }

  // 4. Actualizar el anticipo y su evidencia si existe
  await updateDoc(antRef, {
    balance: antBalance,
    status: antBalance <= 0.01 ? "applied" : antApplications.length > 0 ? "partially_applied" : "pending",
    applications: antApplications,
    bankTransactionId: transaction.id,
    bankAccountId: accountId,
    bankReconciled: true,
    reconciledAt: nowIso,
    updatedAt: nowIso,
  });

  if (antData.paymentEvidenceId) {
    const evRef = doc(db, "companies", companyId, "payment_evidences", String(antData.paymentEvidenceId));
    const evSnap = await getDoc(evRef);
    if (evSnap.exists()) {
      await updateDoc(evRef, {
        bankTransactionId: transaction.id,
        bankAccountId: accountId,
        reconciledAt: nowIso,
      });
    }
  }

  // 5. Marcar movimiento bancario conciliado como `link_anticipo`
  const matchedIdsOut = touchedDocIds.length > 0 ? touchedDocIds : [anticipo.id];
  await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId, "transactions", transaction.id), {
    reconciled: true,
    matchedAt: nowIso,
    reconcileType: "link_anticipo",
    matchedAnticipoId: anticipo.id,
    matchedDocumentId: matchedIdsOut[0],
    matchedDocumentIds: matchedIdsOut,
    matchedDocumentNumbers: touchedDocNums.length > 0 ? touchedDocNums : [anticipo.folioStr],
    matchedDocumentType: "anticipo",
    createdAnticipoApplication: createdApplication,
    createdPaymentIds,
    linkedPaymentIds,
    reconcileNotes: createdApplication
      ? `Anticipo ${anticipo.folioStr} aplicado y conciliado con banco`
      : `Anticipo ${anticipo.folioStr} vinculado con banco sin duplicar cobro`,
    reconciledBy: userEmail,
  });
}

/**
 * Vincula un depósito bancario a un cobro preexistente (`payments`) sin duplicar pagos ni ingresos.
 */
export async function executeLinkExistingPaymentClient(params: {
  companyId: string;
  accountId: string;
  transaction: { id: string; date: string; concept?: string; reference?: string; amount: number };
  payment: PreexistingPaymentCandidate;
  userEmail: string;
}): Promise<void> {
  const { companyId, accountId, transaction, payment, userEmail } = params;
  const nowIso = new Date().toISOString();

  const payRef = doc(db, "companies", companyId, "payments", payment.id);
  const paySnap = await getDoc(payRef);
  if (!paySnap.exists()) {
    throw new Error(`No se encontró el pago '${payment.id}'.`);
  }
  const payData = paySnap.data();
  if (isCancelledPreexistenceStatus(payData.status)) {
    throw new Error(`El pago '${payment.id}' está cancelado.`);
  }
  if (payData.bankTransactionId && String(payData.bankTransactionId) !== transaction.id) {
    throw new Error(`El pago '${payment.id}' ya está conciliado con otro movimiento bancario.`);
  }

  await updateDoc(payRef, {
    bankTransactionId: transaction.id,
    bankAccountId: accountId,
    bankReconciled: true,
    reconciledAt: nowIso,
  });

  const linkedDocs: string[] = [];
  const linkedDocNums: string[] = [];

  if (payData.documentId) {
    const col = String(payData.documentType || "") === "factura" ? "facturas" : "remisiones";
    const docRef = doc(db, "companies", companyId, col, String(payData.documentId));
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      await updateDoc(docRef, {
        bankReconciled: true,
        reconciledBankTxId: transaction.id,
        reconciledBankAccountId: accountId,
        reconciledAt: nowIso,
      });
    }
    linkedDocs.push(String(payData.documentId));
  }
  if (payData.documentNumber) {
    linkedDocNums.push(String(payData.documentNumber));
  }
  if (payData.anticipoId) {
    const antRef = doc(db, "companies", companyId, "anticipos", String(payData.anticipoId));
    const antSnap = await getDoc(antRef);
    if (antSnap.exists()) {
      await updateDoc(antRef, {
        bankTransactionId: transaction.id,
        bankAccountId: accountId,
        bankReconciled: true,
        reconciledAt: nowIso,
      });
    }
  }

  const matchedIdsOut = linkedDocs.length > 0 ? linkedDocs : [payment.id];
  await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId, "transactions", transaction.id), {
    reconciled: true,
    matchedAt: nowIso,
    reconcileType: "link_payment",
    matchedDocumentId: matchedIdsOut[0],
    matchedDocumentIds: matchedIdsOut,
    matchedDocumentNumbers: linkedDocNums.length > 0 ? linkedDocNums : [payment.id],
    matchedDocumentType: "existing_payment",
    linkedPaymentIds: [payment.id],
    reconcileNotes: `Cobro preexistente vinculado sin duplicar ingreso`,
    reconciledBy: userEmail,
  });
}

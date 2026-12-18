import { doc, getDoc, updateDoc, deleteDoc, collection, query, where, getDocs } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { BankTransaction } from "@/types/bank";

/**
 * Reverts a bank transaction's reconciliation, updating all associated
 * documents (expenses, sales invoices, TPV remisiones, transfer counterparts)
 * back to their pending states.
 */
export async function unreconcileBankTransaction(
  companyId: string,
  bankAccountId: string,
  transaction: BankTransaction
): Promise<void> {
  if (!companyId || !bankAccountId || !transaction) {
    throw new Error("Faltan parámetros requeridos para desconciliar la transacción.");
  }

  const absAmount = Math.abs(transaction.amount);
  const isCharge = transaction.amount < 0;
  const docId = (transaction as any).reconciledDocId || transaction.matchedDocumentId;
  const type = (transaction as any).reconciledType || transaction.reconcileType || "match";
  const matchedIds: string[] = (transaction as any).matchedDocumentIds && (transaction as any).matchedDocumentIds.length > 0
    ? (transaction as any).matchedDocumentIds
    : (docId ? [docId] : []);
  const matchedAnticipoId = (transaction as any).matchedAnticipoId as string | undefined;
  const linkedPaymentIds: string[] = Array.isArray((transaction as any).linkedPaymentIds)
    ? (transaction as any).linkedPaymentIds
    : [];
  const createdPaymentIds: string[] = Array.isArray((transaction as any).createdPaymentIds)
    ? (transaction as any).createdPaymentIds
    : [];
  const createdAnticipoApplication = Boolean((transaction as any).createdAnticipoApplication);

  // 1. Inflows (Abonos / Cobros / Lotes TPV / Facturas / Remisiones / Anticipos / Pagos preexistentes)
  if (!isCharge) {
    // 1.0 Preexisting payments or pure link_anticipo (without new application)
    if (
      type === "link_payment" ||
      (type === "link_anticipo" && !createdAnticipoApplication)
    ) {
      for (const pId of linkedPaymentIds) {
        try {
          const pRef = doc(db, "companies", companyId, "payments", pId);
          if ((await getDoc(pRef)).exists()) {
            await updateDoc(pRef, { bankTransactionId: null, bankReconciled: false, reconciledAt: null });
          }
        } catch (e) {
          console.warn("Could not unlink payment:", pId, e);
        }
      }
      if (matchedAnticipoId) {
        try {
          const aRef = doc(db, "companies", companyId, "anticipos", matchedAnticipoId);
          const aSnap = await getDoc(aRef);
          if (aSnap.exists()) {
            await updateDoc(aRef, { bankTransactionId: null, bankReconciled: false, reconciledAt: null });
            if (aSnap.data().paymentEvidenceId) {
              const evRef = doc(db, "companies", companyId, "payment_evidences", String(aSnap.data().paymentEvidenceId));
              if ((await getDoc(evRef)).exists()) {
                await updateDoc(evRef, { bankTransactionId: null, reconciledAt: null });
              }
            }
          }
        } catch (e) {
          console.warn("Could not unlink anticipo:", matchedAnticipoId, e);
        }
      }
      for (const mId of matchedIds) {
        for (const col of ["remisiones", "facturas"] as const) {
          try {
            const dRef = doc(db, "companies", companyId, col, mId);
            const dSnap = await getDoc(dRef);
            if (dSnap.exists() && dSnap.data().bankReconciled) {
              await updateDoc(dRef, {
                bankReconciled: false,
                reconciledBankTxId: null,
                reconciledBankAccountId: null,
                reconciledAt: null,
              });
            }
          } catch (e) {
            console.warn(`Could not clear bankReconciled on ${col}/${mId}:`, e);
          }
        }
      }
    } else if (type === "link_anticipo" && matchedAnticipoId) {
      let revertAmt = 0;
      for (const cpId of createdPaymentIds) {
        try {
          const cpRef = doc(db, "companies", companyId, "payments", cpId);
          const cpSnap = await getDoc(cpRef);
          if (cpSnap.exists() && cpSnap.data().status !== "cancelado") {
            revertAmt += Number(cpSnap.data().amount || 0);
            await updateDoc(cpRef, {
              status: "cancelado",
              canceledAt: new Date().toISOString(),
              cancelReason: "Desconciliación bancaria",
            });
          }
        } catch (e) {
          console.warn("Could not cancel created anticipo application payment:", cpId, e);
        }
      }
      try {
        const aRef = doc(db, "companies", companyId, "anticipos", matchedAnticipoId);
        const aSnap = await getDoc(aRef);
        if (aSnap.exists()) {
          const aData = aSnap.data();
          const aUpdates: Record<string, any> = {
            bankTransactionId: null,
            bankReconciled: false,
            reconciledAt: null,
            updatedAt: new Date().toISOString(),
          };
          if (revertAmt > 0) {
            const origAmt = Number(aData.amount || 0);
            const newBal = Math.round(Math.min(origAmt, Number(aData.balance || 0) + revertAmt) * 100) / 100;
            const filteredApps = (Array.isArray(aData.applications) ? aData.applications : []).filter(
              (app: any) => !matchedIds.includes(String(app?.erpDocumentId || ""))
            );
            aUpdates.balance = newBal;
            aUpdates.applications = filteredApps;
            aUpdates.status = filteredApps.length === 0 || newBal >= origAmt - 0.01 ? "pending" : "partially_applied";
          }
          await updateDoc(aRef, aUpdates);
          if (aData.paymentEvidenceId) {
            const evRef = doc(db, "companies", companyId, "payment_evidences", String(aData.paymentEvidenceId));
            if ((await getDoc(evRef)).exists()) {
              await updateDoc(evRef, { bankTransactionId: null, reconciledAt: null });
            }
          }
        }
      } catch (e) {
        console.warn("Could not revert anticipo application:", matchedAnticipoId, e);
      }

      if (revertAmt > 0) {
        for (const mId of matchedIds) {
          if (mId === matchedAnticipoId) continue;
          for (const col of ["remisiones", "facturas"] as const) {
            try {
              const dRef = doc(db, "companies", companyId, col, mId);
              const dSnap = await getDoc(dRef);
              if (!dSnap.exists()) continue;
              const dData = dSnap.data();
              const dTotal = Number(dData.totalAmount ?? dData.total ?? 0);
              const newPaid = Math.max(0, Math.round((Number(dData.paidAmount || 0) - revertAmt) * 100) / 100);
              const dUpdates: Record<string, any> = {
                paidAmount: newPaid,
                bankReconciled: false,
                reconciledBankTxId: null,
                reconciledBankAccountId: null,
                reconciledAt: null,
              };
              if (newPaid < dTotal - 0.01) {
                dUpdates.status = col === "remisiones" ? "activa" : "por_cobrar";
              }
              await updateDoc(dRef, dUpdates);
              if (col === "remisiones" && dData.orderId) {
                const oRef = doc(db, "companies", companyId, "pedidos", String(dData.orderId));
                const oSnap = await getDoc(oRef);
                if (oSnap.exists()) {
                  const oPaid = Math.max(0, Math.round((Number(oSnap.data().paidAmount || 0) - revertAmt) * 100) / 100);
                  const oUpdates: Record<string, any> = { paidAmount: oPaid };
                  if (oSnap.data().status !== "remisionado" && oPaid < Number(oSnap.data().totalAmount || 0) - 0.01) {
                    oUpdates.status = "por_surtir";
                  }
                  await updateDoc(oRef, oUpdates);
                }
              }
            } catch (e) {
              console.warn(`Could not revert ${col}/${mId} on link_anticipo unreconcile:`, e);
            }
          }
        }
      }
    } else {
      // 1.1 TPV batch or multi-document remisiones
      for (const mId of matchedIds) {
        try {
          const remRef = doc(db, "companies", companyId, "remisiones", mId);
          const remSnap = await getDoc(remRef);
          if (remSnap.exists()) {
            const remData = remSnap.data();
            if (remData.bankReconciled || remData.isTpvSale) {
              await updateDoc(remRef, {
                bankReconciled: false,
                reconciledBankTxId: null,
                reconciledBankAccountId: null,
                reconciledAt: null,
              });
            } else {
              // Unpaid credit sale remission
              const currentPaid = remData.paidAmount || 0;
              const newPaid = Math.max(0, currentPaid - absAmount);
              await updateDoc(remRef, {
                paidAmount: newPaid,
                status: "activa",
              });

              if (remData.orderId) {
                try {
                  const orderRef = doc(db, "companies", companyId, "pedidos", remData.orderId);
                  const orderSnap = await getDoc(orderRef);
                  if (orderSnap.exists()) {
                    const orderData = orderSnap.data();
                    const orderPaid = orderData.paidAmount || 0;
                    const oUpdates: Record<string, any> = {
                      paidAmount: Math.max(0, orderPaid - absAmount),
                    };
                    if (orderData.status !== "remisionado") {
                      oUpdates.status = "por_surtir";
                    }
                    await updateDoc(orderRef, oUpdates);
                  }
                } catch (err) {
                  console.warn("Could not revert parent order paidAmount:", err);
                }
              }
            }
          }
        } catch (e) {
          console.warn("Could not revert remission for id:", mId, e);
        }
      }

      // 1.2 Facturas de venta (invoices)
      if (docId && type !== "tpv_batch") {
        try {
          const fRef = doc(db, "companies", companyId, "facturas", docId);
          const fSnap = await getDoc(fRef);
          if (fSnap.exists()) {
            const currentPaid = fSnap.data().paidAmount || 0;
            const newPaid = Math.max(0, currentPaid - absAmount);
            await updateDoc(fRef, {
              paidAmount: newPaid,
              status: "por_cobrar",
            });
          }
        } catch (e) {
          console.warn("Could not revert factura paidAmount:", e);
        }
      }
    }
  }

  // 2. Outflows (Cargos / Gastos / Compras)
  if (isCharge && docId) {
    // 2.1 Check expenses (gastos manuales / creados desde XML)
    try {
      const expRef = doc(db, "companies", companyId, "expenses", docId);
      const expSnap = await getDoc(expRef);
      if (expSnap.exists()) {
        const expData = expSnap.data();
        const isProv = Boolean(
          expData.isProvisional ||
          expData.isPendingFiscalInvoice ||
          (expData.documentNumber && expData.documentNumber.startsWith("PROV-"))
        );

        const linkedIds: string[] = Array.isArray(expData.linkedBankTransactionIds)
          ? expData.linkedBankTransactionIds.map(String)
          : [];
        const remainingLinkedIds = linkedIds.filter((id) => id !== transaction.id);

        if (isProv && remainingLinkedIds.length > 0) {
          const currentAmount = Number(expData.amount || 0);
          const currentPaid = Number(expData.paidAmount || currentAmount);
          const newAmount = Math.max(0, Math.round((currentAmount - absAmount) * 100) / 100);
          const newPaid = Math.max(0, Math.round((currentPaid - absAmount) * 100) / 100);

          await updateDoc(expRef, {
            amount: newAmount,
            paidAmount: newPaid,
            linkedBankTransactionId: remainingLinkedIds[0],
            linkedBankTransactionIds: remainingLinkedIds,
            groupedCount: remainingLinkedIds.length,
            updatedAt: new Date().toISOString(),
          });

          const outSnap = await getDocs(query(collection(db, "companies", companyId, "outflows"), where("documentId", "==", docId)));
          for (const oDoc of outSnap.docs) {
            const oAmt = Number(oDoc.data().amount || 0);
            await updateDoc(oDoc.ref, {
              amount: Math.max(0, Math.round((oAmt - absAmount) * 100) / 100),
              bankTransactionIds: remainingLinkedIds,
            });
          }
        } else if (isProv) {
          // Gasto provisional automático: al desconciliar por completo se cancela para no dejar deuda fantasma ni duplicados
          await updateDoc(expRef, {
            status: "cancelado",
            paidAmount: 0,
            linkedBankTransactionIds: [],
            groupedCount: 0,
            cancelledAt: new Date().toISOString(),
            cancelledReason: "Desconciliación bancaria",
          });

          // Limpiar o dar de baja outflows vinculados a este gasto provisional
          const outSnap = await getDocs(query(collection(db, "companies", companyId, "outflows"), where("documentId", "==", docId)));
          for (const oDoc of outSnap.docs) {
            await deleteDoc(oDoc.ref);
          }

          // Limpiar o dar de baja pólizas contables vinculadas
          const jSnap = await getDocs(query(collection(db, "companies", companyId, "journal_entries"), where("documentId", "==", docId)));
          for (const jDoc of jSnap.docs) {
            await deleteDoc(jDoc.ref);
          }
        } else {
          const currentPaid = expData.paidAmount || 0;
          const newPaid = Math.max(0, Math.round((currentPaid - absAmount) * 100) / 100);
          const updates: Record<string, any> = {
            paidAmount: newPaid,
            status: "pending",
          };
          if (linkedIds.length > 0) {
            updates.linkedBankTransactionIds = remainingLinkedIds;
            updates.linkedBankTransactionId = remainingLinkedIds[0] || null;
            updates.groupedCount = remainingLinkedIds.length;
          }
          await updateDoc(expRef, updates);

          if (expData.satInvoiceId) {
            const satRef = doc(db, "companies", companyId, "expenses_inbox", expData.satInvoiceId);
            const satSnap = await getDoc(satRef);
            if (satSnap.exists()) {
              const satPaid = Number(satSnap.data().paidAmount || 0);
              await updateDoc(satRef, {
                paidAmount: Math.max(0, Math.round((satPaid - absAmount) * 100) / 100),
                status: "pending",
              });
            }
          }
        }
      }
    } catch (e) {
      console.warn("Could not revert expense paidAmount:", e);
    }

    // 2.2 Check expenses_inbox (CFDI XMLs recibidos)
    try {
      const inbRef = doc(db, "companies", companyId, "expenses_inbox", docId);
      const inbSnap = await getDoc(inbRef);
      if (inbSnap.exists()) {
        const currentPaid = inbSnap.data().paidAmount || 0;
        const newPaid = Math.max(0, currentPaid - absAmount);
        await updateDoc(inbRef, {
          paidAmount: newPaid,
          status: "pending",
        });
      }
    } catch (e) {
      console.warn("Could not revert expenses_inbox paidAmount:", e);
    }
  }

  // 3. Transfers between own accounts (Traspasos propios)
  if (type === "transfer" && docId && (transaction as any).matchedAccountId) {
    try {
      const counterpartRef = doc(
        db,
        "companies",
        companyId,
        "bankAccounts",
        (transaction as any).matchedAccountId,
        "transactions",
        docId
      );
      await updateDoc(counterpartRef, {
        reconciled: false,
        matchedAt: null,
        reconciledAt: null,
        reconcileType: null,
        reconciledType: null,
        matchedDocumentId: null,
        reconciledDocId: null,
        matchedAccountId: null,
      });
    } catch (e) {
      console.warn("Could not revert counterpart transfer transaction:", e);
    }
  }

  // 4. Reset bank transaction document
  const txRef = doc(
    db,
    "companies",
    companyId,
    "bankAccounts",
    bankAccountId,
    "transactions",
    transaction.id
  );

  await updateDoc(txRef, {
    reconciled: false,
    matchedAt: null,
    reconciledAt: null,
    reconcileType: null,
    reconciledType: null,
    matchedDocumentId: null,
    matchedDocumentIds: null,
    matchedDocumentNumbers: null,
    matchedDocumentType: null,
    reconcileNotes: null,
    reconciledDocId: null,
    matchedAnticipoId: null,
    linkedPaymentIds: null,
    createdPaymentIds: null,
    createdAnticipoApplication: null,
    matchedAccountId: null,
    accountingAccountId: null,
    reconciledBy: null,
    aiMatchReason: null,
    confidenceScore: null,
  });
}

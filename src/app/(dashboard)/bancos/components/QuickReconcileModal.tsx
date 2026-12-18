"use client";

import React, { useState, useEffect } from "react";
import { doc, collection, getDoc, getDocs, setDoc, query, where, updateDoc, addDoc, increment } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { getNextSequence } from "@/lib/firebase/counters";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Loader2, Landmark, CheckCircle, X, DollarSign, BookOpen, AlertCircle, AlertTriangle, Link2, Sparkles } from "lucide-react";
import { BankTransaction } from "@/types/bank";
import { parseCfdiItems } from "@/lib/cfdi/parseInvoiceItems";
import {
  InflowPreexistences,
  findPreexistenceConflict,
} from "@/lib/services/reconcilePreexistenceCore";
import {
  executeLinkAnticipoClient,
  executeLinkExistingPaymentClient,
  fetchInflowPreexistencesClient,
} from "@/lib/services/clientReconcilePreexistence";

interface QuickReconcileModalProps {
  transaction: BankTransaction;
  accountId: string; // Physical bank account id
  onClose: () => void;
  onSuccess: () => void;
}

export function QuickReconcileModal({ transaction, accountId, onClose, onSuccess }: QuickReconcileModalProps) {
  const { companyId, user } = useAuth();
  const [loading, setLoading] = useState(false);
  const [reconcileMode, setReconcileMode] = useState<"match" | "link_anticipo" | "link_payment" | "direct">("match");

  // Options loaded from DB
  const [unpaidDocs, setUnpaidDocs] = useState<any[]>([]);
  const [accountingAccounts, setAccountingAccounts] = useState<any[]>([]);
  const [accountingAccountsAll, setAccountingAccountsAll] = useState<any[]>([]);
  const [preexistences, setPreexistences] = useState<InflowPreexistences>({
    anticipos: [],
    payments: [],
    evidences: [],
  });

  // Selections
  const [selectedDocId, setSelectedDocId] = useState("");
  const [selectedAnticipoId, setSelectedAnticipoId] = useState("");
  const [applyAnticipoTargetDocId, setApplyAnticipoTargetDocId] = useState("");
  const [selectedExistingPaymentId, setSelectedExistingPaymentId] = useState("");
  const [overridePreexistence, setOverridePreexistence] = useState(false);
  const [selectedExpenseOrIncomeAccountId, setSelectedExpenseOrIncomeAccountId] = useState("");
  const [vatRate, setVatRate] = useState<number>(0.16);

  const isCharge = transaction.amount < 0;
  const absAmount = Math.abs(transaction.amount);

  useEffect(() => {
    if (!companyId) return;

    const loadOptions = async () => {
      try {
        // 1. Fetch accounting accounts for direct categorization
        const accountsSnap = await getDocs(collection(db, "companies", companyId, "accounts"));
        const allAcc = accountsSnap.docs.map(d => ({ id: d.id, ...d.data() } as any));
        setAccountingAccountsAll(allAcc);

        // Allow all operative accounts across types (Pasivo, Activo, Gastos, Costos, Ingresos)
        setAccountingAccounts(allAcc.filter(a => a.level >= 1 && !["100", "200", "300", "400", "500", "600", "700"].includes(a.code)));

        // 2. Fetch unpaid invoices/documents to match
        if (isCharge) {
          // Received invoices (Gastos / expenses_inbox)
          const q = query(
            collection(db, "companies", companyId, "expenses_inbox"),
            where("status", "!=", "paid")
          );
          const snap = await getDocs(q);
          const list = snap.docs.map(d => ({ id: d.id, _type: "gasto", ...d.data() } as any));
          // Filter dynamically in memory for safety
          const unpaidInbox = list.filter(inv => !inv.paidAmount || inv.paidAmount < inv.total - 0.01);

          // Manual expenses (expenses)
          const qManual = query(
            collection(db, "companies", companyId, "expenses"),
            where("status", "!=", "paid")
          );
          const snapManual = await getDocs(qManual);
          const listManual = snapManual.docs.map(d => ({ id: d.id, _type: "gasto_manual", ...d.data() } as any));
          const unpaidManual = listManual.filter(inv => !inv.paidAmount || inv.paidAmount < inv.amount - 0.01);

          setUnpaidDocs([...unpaidInbox, ...unpaidManual]);
        } else {
          // Sales invoices (ventas/facturas) & remisiones
          const q = query(
            collection(db, "companies", companyId, "facturas"),
            where("status", "==", "por_cobrar") // or pending status
          );
          const snap = await getDocs(q);
          const list = snap.docs.map(d => ({ id: d.id, _type: "factura", ...d.data() } as any));
          const unpaidFacturas = list.filter(inv => !inv.paidAmount || inv.paidAmount < (inv.totalAmount || inv.total || 0) - 0.01);

          let unpaidRemisiones: any[] = [];
          try {
            const isCardMethod = (m: any) => {
              if (!m || typeof m !== "string") return false;
              const clean = m.toLowerCase().replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
              return clean.includes("tarjeta") || clean.includes("debito") || clean.includes("débito") || 
                     clean.includes("credito") || clean.includes("crédito") || clean.includes("terminal") || 
                     clean.includes("amex") || clean.includes("american express") || clean.includes("tpv");
            };

            const remSnap = await getDocs(collection(db, "companies", companyId, "remisiones"));
            const remList = remSnap.docs.map(d => ({ id: d.id, _type: "remision", ...d.data() } as any));
            unpaidRemisiones = remList.filter(rem => {
              const status = String(rem.status || "").trim().toLowerCase();
              if (status === "cancelada" || status === "cancelado") return false;
              if (rem.bankReconciled === true) return false;

              const total = Number(rem.totalAmount || rem.total || 0);
              const paid = Number(rem.paidAmount || 0);

              const isUnpaidCredit = status !== "facturada" && status !== "pagada" && (!rem.paidAmount || paid < total - 0.01);
              if (isUnpaidCredit) {
                rem.isTpvSale = false;
                return true;
              }

              const payments = Array.isArray(rem.payments) ? rem.payments : [];
              const hasCardPayment = payments.some((p: any) => isCardMethod(p?.method)) || isCardMethod(rem.paymentMethod);
              if (hasCardPayment) {
                rem.isTpvSale = true;
                return true;
              }

              return false;
            });
          } catch (e) {
            console.warn("Could not fetch remisiones in QuickReconcileModal:", e);
          }

          setUnpaidDocs([...unpaidFacturas, ...unpaidRemisiones]);

          const pre = await fetchInflowPreexistencesClient({
            companyId,
            bankAccountId: accountId,
            txAbsAmount: absAmount,
            txDate: transaction.date,
            txConcept: transaction.concept,
            txReference: transaction.reference,
          });
          setPreexistences(pre);
          if (pre.anticipos.length > 0) {
            setSelectedAnticipoId(pre.anticipos[0].id);
          }
          if (pre.payments.length > 0) {
            setSelectedExistingPaymentId(pre.payments[0].id);
          }
        }
      } catch (err) {
        console.error("Error loading options for conciliation:", err);
      }
    };

    loadOptions();
  }, [companyId, isCharge, accountId, absAmount, transaction.date, transaction.concept, transaction.reference]);

  const handleReconcile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!companyId || !accountId) return;

    setLoading(true);
    try {
      if (reconcileMode === "link_anticipo") {
        if (isCharge) {
          alert("La vinculación de anticipos solo aplica a depósitos / abonos.");
          setLoading(false);
          return;
        }
        const anticipo = preexistences.anticipos.find(a => a.id === selectedAnticipoId);
        if (!anticipo) {
          alert("Selecciona un anticipo preexistente válido.");
          setLoading(false);
          return;
        }
        const targetDoc = applyAnticipoTargetDocId
          ? unpaidDocs.find(d => d.id === applyAnticipoTargetDocId) || null
          : null;
        await executeLinkAnticipoClient({
          companyId,
          accountId,
          transaction,
          anticipo,
          targetDoc,
          userEmail: user?.email || "Usuario ERP",
        });
        alert("Anticipo vinculado con el movimiento bancario sin duplicar el cobro.");
        onSuccess();
        onClose();
        return;
      }

      if (reconcileMode === "link_payment") {
        if (isCharge) {
          alert("La vinculación de cobros solo aplica a depósitos / abonos.");
          setLoading(false);
          return;
        }
        const existingPay = preexistences.payments.find(p => p.id === selectedExistingPaymentId);
        if (!existingPay) {
          alert("Selecciona un cobro preexistente válido.");
          setLoading(false);
          return;
        }
        await executeLinkExistingPaymentClient({
          companyId,
          accountId,
          transaction,
          payment: existingPay,
          userEmail: user?.email || "Usuario ERP",
        });
        alert("Cobro preexistente vinculado con el movimiento bancario sin duplicar el ingreso.");
        onSuccess();
        onClose();
        return;
      }

      const selectedDoc = reconcileMode === "match" ? unpaidDocs.find(d => d.id === selectedDocId) : null;

      if (!isCharge && (reconcileMode === "match" || reconcileMode === "direct")) {
        const conflict = findPreexistenceConflict({
          preexistences,
          txAbsAmount: absAmount,
          txIsoDate: transaction.date,
          bankAccountId: accountId,
          selectedDocs: selectedDoc ? [selectedDoc] : [],
          mode: reconcileMode,
        });
        if (conflict) {
          if (conflict.kind === "already_settled") {
            alert(conflict.message);
            setLoading(false);
            return;
          }
          if (conflict.kind === "evidence") {
            alert(conflict.message);
            setLoading(false);
            return;
          }
          if (!overridePreexistence) {
            alert(
              `${conflict.message}\n\nSi realmente corresponde a otra operación distinta, activa la casilla de confirmación debajo del aviso antes de continuar.`
            );
            if (conflict.kind === "anticipo" && conflict.targetId) {
              setSelectedAnticipoId(conflict.targetId);
              setReconcileMode("link_anticipo");
            } else if (conflict.kind === "payment" && conflict.targetId) {
              setSelectedExistingPaymentId(conflict.targetId);
              setReconcileMode("link_payment");
            }
            setLoading(false);
            return;
          }
        }
      }

      if (reconcileMode === "match") {
        if (!selectedDocId) {
          alert("Por favor selecciona un documento a asociar.");
          setLoading(false);
          return;
        }

        if (!selectedDoc) {
          alert("Documento no encontrado.");
          setLoading(false);
          return;
        }

        // --- Option A: Match with Existing Invoice ---
        if (isCharge) {
          const isManual = selectedDoc._type === "gasto_manual";
          const docType = isManual ? "gasto_manual" : "gasto";
          const docCollection = isManual ? "expenses" : "expenses_inbox";

          let targetDocId = selectedDoc.id;
          let targetDocType = docType;
          let targetDocNumber = selectedDoc.documentNumber || selectedDoc.invoiceNumber || selectedDoc.uuid || selectedDoc.id;

          if (!isManual) {
            const existingExpenseId = selectedDoc.linkedExpenseId || selectedDoc.expenseId;
            let existingExpenseDoc: any = null;

            if (existingExpenseId) {
              try {
                const expSnap = await getDoc(doc(db, "companies", companyId, "expenses", existingExpenseId));
                if (expSnap.exists()) {
                  existingExpenseDoc = expSnap.data();
                }
              } catch (e) {
                console.warn("Could not fetch existing expense in QuickReconcileModal:", e);
              }
            }

            const totalAmt = selectedDoc.total || (existingExpenseDoc ? existingExpenseDoc.amount : 0);
            const currentPaid = (existingExpenseDoc ? existingExpenseDoc.paidAmount : (selectedDoc.paidAmount || 0)) || 0;
            const newPaid = currentPaid + absAmount;
            const status = newPaid >= totalAmt - 0.01 ? "paid" : "pending";

            if (existingExpenseDoc && existingExpenseId) {
              targetDocId = existingExpenseId;
              targetDocType = "gasto_manual";
              targetDocNumber = existingExpenseDoc.documentNumber || targetDocId;

              await updateDoc(doc(db, "companies", companyId, "expenses", existingExpenseId), {
                paidAmount: increment(absAmount),
                status: status,
                updatedAt: new Date().toISOString()
              });
            } else {
              // Create the main expense record in "expenses" from SAT XML
              const newExpenseId = crypto.randomUUID();
              const sequenceNum = await getNextSequence(companyId, "gastos");
              const numericVal = parseInt(sequenceNum.split("-")[1]) || 0;

              let mappedItems: any[] = [];
              if (selectedDoc.items && selectedDoc.items.length > 0) {
                mappedItems = selectedDoc.items.map((item: any) => ({
                  ...item,
                  accountId: selectedDoc.accountId || null,
                  locationId: selectedDoc.locationId || null,
                  costCenterId: selectedDoc.costCenterId || null
                }));
              } else if (selectedDoc.xmlBase64) {
                const parsed = parseCfdiItems(selectedDoc.xmlBase64);
                if (parsed.length > 0) {
                  mappedItems = parsed.map((item) => ({
                    productId: null,
                    variantId: null,
                    productName: item.productName || "Partida SAT",
                    variantTitle: item.variantTitle || "",
                    quantity: item.quantity || 1,
                    unitCost: item.unitCost || 0,
                    amount: item.amount || ((item.quantity || 1) * (item.unitCost || 0)),
                    lineKey: "",
                    costCenterId: selectedDoc.costCenterId || null,
                    accountId: selectedDoc.accountId || null,
                    locationId: selectedDoc.locationId || null,
                    claveProdServ: item.claveProdServ || "",
                    unit: item.unidad || item.claveUnidad || "PZA"
                  }));
                }
              }

              if (mappedItems.length === 0) {
                mappedItems = [
                  {
                    productId: null,
                    variantId: null,
                    productName: selectedDoc.concept || "Gasto desde XML",
                    variantTitle: "",
                    quantity: 1,
                    unitCost: totalAmt,
                    amount: totalAmt,
                    lineKey: "",
                    costCenterId: selectedDoc.costCenterId || null,
                    accountId: selectedDoc.accountId || null,
                    locationId: selectedDoc.locationId || null
                  }
                ];
              }

              const expenseDoc = {
                id: newExpenseId,
                number: numericVal,
                documentNumber: sequenceNum,
                date: selectedDoc.date || transaction.date || new Date().toISOString().split("T")[0],
                vendorId: selectedDoc.vendorId || null,
                vendorName: selectedDoc.emisorName || selectedDoc.vendorName || "Proveedor",
                concept: selectedDoc.concept || "Gasto desde XML " + (selectedDoc.invoiceNumber || selectedDoc.uuid || ""),
                amount: totalAmt,
                vatRate: selectedDoc.vatRate !== undefined ? selectedDoc.vatRate : 0.16,
                locationId: selectedDoc.locationId || null,
                locationName: selectedDoc.locationName || "",
                accountId: selectedDoc.accountId || "",
                accountCode: selectedDoc.accountCode || "",
                accountName: selectedDoc.accountName || "",
                paidAmount: absAmount,
                status: status,
                items: mappedItems,
                satInvoiceId: selectedDoc.id,
                xmlBase64: selectedDoc.xmlBase64 || null,
                createdAt: new Date().toISOString(),
                createdBy: user?.email || "Sistema (Conciliación Rápida)",
                _type: "gasto_manual"
              };

              await setDoc(doc(db, "companies", companyId, "expenses", newExpenseId), expenseDoc);

              targetDocId = newExpenseId;
              targetDocType = "gasto_manual";
              targetDocNumber = sequenceNum;
            }
          }

          // 1. Create outflow record
          const outflowData = {
            amount: absAmount,
            date: transaction.date,
            method: "Transferencia",
            reference: transaction.reference || "CONCILIACION",
            documentId: targetDocId,
            documentType: targetDocType,
            documentNumber: targetDocNumber,
            providerName: selectedDoc.emisorName || selectedDoc.vendorName || "Proveedor",
            bankAccountId: accountId,
            expenseAccountId: selectedDoc.accountId || "",
            createdAt: new Date().toISOString(),
          };
          const outflowRef = await addDoc(collection(db, "companies", companyId, "outflows"), outflowData);

          // 2. Update invoice paidAmount
          const updates: any = {
            paidAmount: increment(absAmount)
          };
          const newPaid = (selectedDoc.paidAmount || 0) + absAmount;
          const totalAmt = isManual ? (selectedDoc.amount || 0) : (selectedDoc.total || 0);
          if (newPaid >= totalAmt - 0.01) {
            updates.status = "paid";
          }
          if (!isManual) {
            updates.expenseId = targetDocId;
            updates.linkedExpenseId = targetDocId;
          }
          await updateDoc(doc(db, "companies", companyId, docCollection, selectedDoc.id), updates);
        } else {
          const isRemision = selectedDoc._type === "remision";
          const docCollection = isRemision ? "remisiones" : "facturas";
          const docNumber = selectedDoc.remissionNumber || selectedDoc.invoiceNumber || selectedDoc.folio || selectedDoc.id;

          if (isRemision && selectedDoc.isTpvSale) {
            // POS sale already paid in shop via TPV. Reconcile with bank without duplicating revenue
            await updateDoc(doc(db, "companies", companyId, "remisiones", selectedDoc.id), {
              bankReconciled: true,
              reconciledBankTxId: transaction.id,
              reconciledBankAccountId: accountId,
              reconciledAt: new Date().toISOString()
            });
          } else {
            // 1. Create incoming payment record
            const paymentData: any = {
              amount: absAmount,
              date: transaction.date,
              method: "Transferencia",
              reference: transaction.reference || "CONCILIACION",
              documentId: selectedDoc.id,
              documentType: isRemision ? "remision" : "factura",
              documentNumber: docNumber,
              clientName: selectedDoc.clientName || "Cliente",
              bankAccountId: accountId,
              createdAt: new Date().toISOString(),
            };
            if (isRemision && selectedDoc.orderId) {
              paymentData.orderId = selectedDoc.orderId;
            }
            await addDoc(collection(db, "companies", companyId, "payments"), paymentData);

            // 2. Update document paidAmount
            const updates: any = {
              paidAmount: increment(absAmount)
            };
            const newPaid = (selectedDoc.paidAmount || 0) + absAmount;
            const totalAmt = selectedDoc.totalAmount || selectedDoc.total || 0;
            if (newPaid >= totalAmt - 0.01) {
              updates.status = isRemision ? "pagada" : "cobrada";
            }
            await updateDoc(doc(db, "companies", companyId, docCollection, selectedDoc.id), updates);

            if (isRemision && selectedDoc.orderId) {
              try {
                const orderRef = doc(db, "companies", companyId, "pedidos", selectedDoc.orderId);
                const orderSnap = await getDoc(orderRef);
                if (orderSnap.exists()) {
                  const orderData = orderSnap.data();
                  const orderPaid = (orderData.paidAmount || 0) + absAmount;
                  const orderUpdates: any = {
                    paidAmount: increment(absAmount),
                    updatedAt: new Date().toISOString()
                  };
                  if (orderPaid >= (orderData.totalAmount || 0) - 0.01 && orderData.status !== "remisionado") {
                    orderUpdates.status = "pagado";
                  }
                  await updateDoc(orderRef, orderUpdates);
                }
              } catch (err) {
                console.error("Error updating parent order paidAmount:", err);
              }
            }
          }
        }
      } else {
        // --- Option B: Register Direct Expense/Income ---
        if (!selectedExpenseOrIncomeAccountId) {
          alert("Por favor selecciona una clasificación contable.");
          setLoading(false);
          return;
        }

        const selectedAccount = accountingAccounts.find(a => a.id === selectedExpenseOrIncomeAccountId);
        const bankAccountSnap = await getDocs(collection(db, "companies", companyId, "bankAccounts"));
        const bankAccountsList = bankAccountSnap.docs.map(d => ({ id: d.id, ...d.data() } as any));
        const physicalBankAccount = bankAccountsList.find(b => b.id === accountId);
        
        const bankAccountingId = physicalBankAccount?.accountId;
        const bankAccountingAccount = bankAccountingId ? accountingAccountsAll.find(a => a.id === bankAccountingId) : null;

        if (isCharge) {
          // 1. Register Outflow
          const outflowData = {
            amount: absAmount,
            date: transaction.date,
            method: "Transferencia",
            reference: transaction.reference || "CONCILIACION_DIRECTA",
            documentId: null,
            documentType: "gasto_directo",
            documentNumber: `CONC-${transaction.id.substring(0, 5)}`,
            providerName: "Banco / Varios",
            bankAccountId: accountId,
            expenseAccountId: selectedExpenseOrIncomeAccountId,
            createdAt: new Date().toISOString(),
          };
          await addDoc(collection(db, "companies", companyId, "outflows"), outflowData);

          // 2. Journal Entry (Póliza)
          if (physicalBankAccount && selectedAccount && bankAccountingAccount) {
            let subtotalAmount = absAmount;
            let vatAmount = 0;
            const vatAccounts = accountingAccountsAll.filter(a => a.code?.startsWith("118") && a.level >= 2);
            const vatAccount = vatAccounts.length > 0 ? vatAccounts[0] : null;

            if (vatRate > 0) {
              subtotalAmount = absAmount / (1 + vatRate);
              vatAmount = absAmount - subtotalAmount;
            }

            const entries = [
              {
                accountId: selectedExpenseOrIncomeAccountId,
                accountCode: selectedAccount.code,
                accountName: selectedAccount.name,
                debit: subtotalAmount,
                credit: 0
              },
              {
                accountId: bankAccountingId,
                accountCode: bankAccountingAccount.code,
                accountName: bankAccountingAccount.name,
                debit: 0,
                credit: absAmount
              }
            ];

            if (vatAmount > 0 && vatAccount) {
              entries.push({
                accountId: vatAccount.id,
                accountCode: vatAccount.code,
                accountName: vatAccount.name,
                debit: vatAmount,
                credit: 0
              });
            }

            await addDoc(collection(db, "companies", companyId, "journal_entries"), {
              type: "egreso",
              date: transaction.date,
              description: `Conciliación de gasto directo: ${transaction.concept}`,
              referenceId: transaction.id,
              referenceType: "bank_transaction_reconciliation",
              createdAt: new Date().toISOString(),
              status: "activa",
              entries
            });

            // Update Balances
            await updateDoc(doc(db, "companies", companyId, "accounts", selectedExpenseOrIncomeAccountId), {
              balance: increment(subtotalAmount)
            });
            await updateDoc(doc(db, "companies", companyId, "accounts", bankAccountingId), {
              balance: increment(-absAmount)
            });
            await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId), {
              balance: increment(-absAmount)
            });
            if (vatAmount > 0 && vatAccount) {
              await updateDoc(doc(db, "companies", companyId, "accounts", vatAccount.id), {
                balance: increment(vatAmount)
              });
            }
          }
        } else {
          // 1. Register Inflow (Payment)
          const paymentData = {
            amount: absAmount,
            date: transaction.date,
            method: "Transferencia",
            reference: transaction.reference || "CONCILIACION_DIRECTA",
            documentId: null,
            documentType: "ingreso_directo",
            documentNumber: `CONC-${transaction.id.substring(0, 5)}`,
            clientName: "Público en General / Varios",
            bankAccountId: accountId,
            createdAt: new Date().toISOString(),
          };
          await addDoc(collection(db, "companies", companyId, "payments"), paymentData);

          // 2. Journal Entry (Póliza)
          if (physicalBankAccount && selectedAccount && bankAccountingAccount) {
            const entries = [
              {
                accountId: bankAccountingId,
                accountCode: bankAccountingAccount.code,
                accountName: bankAccountingAccount.name,
                debit: absAmount,
                credit: 0
              },
              {
                accountId: selectedExpenseOrIncomeAccountId,
                accountCode: selectedAccount.code,
                accountName: selectedAccount.name,
                debit: 0,
                credit: absAmount
              }
            ];

            await addDoc(collection(db, "companies", companyId, "journal_entries"), {
              type: "ingreso",
              date: transaction.date,
              description: `Conciliación de ingreso directo: ${transaction.concept}`,
              referenceId: transaction.id,
              referenceType: "bank_transaction_reconciliation",
              createdAt: new Date().toISOString(),
              status: "activa",
              entries
            });

            // Update Balances
            await updateDoc(doc(db, "companies", companyId, "accounts", selectedExpenseOrIncomeAccountId), {
              balance: increment(absAmount)
            });
            await updateDoc(doc(db, "companies", companyId, "accounts", bankAccountingId), {
              balance: increment(absAmount)
            });
            await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId), {
              balance: increment(absAmount)
            });
          }
        }
      }

      // --- Reconcile the Bank Transaction document ---
      const isRemision = selectedDoc?._type === "remision";
      const isTpv = isRemision && selectedDoc?.isTpvSale;
      const docNumber = selectedDoc?.remissionNumber || selectedDoc?.invoiceNumber || selectedDoc?.folio || selectedDoc?.id;

      await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId, "transactions", transaction.id), {
        reconciled: true,
        matchedAt: new Date().toISOString(),
        reconcileType: isTpv ? "tpv_batch" : reconcileMode,
        matchedDocumentId: reconcileMode === "match" ? selectedDocId : selectedExpenseOrIncomeAccountId,
        matchedDocumentIds: reconcileMode === "match" && selectedDocId ? [selectedDocId] : undefined,
        matchedDocumentNumbers: reconcileMode === "match" && docNumber ? [docNumber] : undefined,
        matchedDocumentType: reconcileMode === "match" ? (isRemision ? "remision" : "factura") : undefined
      });

      alert("Movimiento conciliado exitosamente.");
      onSuccess();
      onClose();
    } catch (err) {
      console.error(err);
      alert("Hubo un error al conciliar el movimiento.");
    } finally {
      setLoading(false);
    }
  };

  const selectedAnticipoObj = preexistences.anticipos.find(a => a.id === selectedAnticipoId) || null;
  const activeConflict = !isCharge && (reconcileMode === "match" || reconcileMode === "direct")
    ? findPreexistenceConflict({
        preexistences,
        txAbsAmount: absAmount,
        txIsoDate: transaction.date,
        bankAccountId: accountId,
        selectedDocs: reconcileMode === "match" && selectedDocId ? [unpaidDocs.find(d => d.id === selectedDocId)].filter(Boolean) : [],
        mode: reconcileMode,
      })
    : null;

  return (
    <div className="fixed inset-0 bg-background/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-card border rounded-2xl shadow-lg w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden animate-in zoom-in-95 duration-200">
        
        {/* Header */}
        <div className="flex justify-between items-center p-4 border-b bg-muted/20 shrink-0">
          <h2 className="text-lg font-bold flex items-center gap-2">
            <Landmark className="w-5 h-5 text-indigo-600" />
            Conciliación Rápida de Movimiento
          </h2>
          <Button variant="ghost" size="icon" onClick={onClose} className="h-8 w-8 rounded-full">
            <X className="w-4 h-4" />
          </Button>
        </div>

        {/* Transaction Summary Info Card */}
        <div className="p-4 bg-slate-50 border-b space-y-2 text-sm shrink-0">
          <div className="flex justify-between items-center">
            <span className="text-xs text-slate-500 font-semibold uppercase">Concepto del Banco</span>
            <span className="text-xs text-slate-500 font-mono">{transaction.date}</span>
          </div>
          <p className="font-bold text-slate-800 leading-tight">{transaction.concept}</p>
          <div className="flex justify-between items-end pt-1">
            <span className="text-xs text-slate-500 font-mono">Ref: {transaction.reference || "S/R"}</span>
            <span className={`text-xl font-black ${isCharge ? 'text-red-600' : 'text-emerald-700'}`}>
              {isCharge ? '-' : '+'}${absAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}
            </span>
          </div>
        </div>

        {/* Mode Selector Tabs */}
        <div className="flex flex-wrap border-b bg-slate-100/30 p-1 gap-1 shrink-0">
          <button
            type="button"
            onClick={() => { setReconcileMode("match"); setOverridePreexistence(false); }}
            className={`flex-1 min-w-[110px] py-2 px-2 text-xs font-bold rounded-lg transition-all ${reconcileMode === 'match' ? 'bg-white shadow text-indigo-600 font-extrabold' : 'text-slate-500 hover:text-slate-800'}`}
          >
            Asociar Docto.
          </button>
          {!isCharge && (
            <>
              <button
                type="button"
                onClick={() => { setReconcileMode("link_anticipo"); setOverridePreexistence(false); }}
                className={`flex-1 min-w-[110px] py-2 px-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1 ${reconcileMode === 'link_anticipo' ? 'bg-white shadow text-emerald-700 font-extrabold' : 'text-slate-500 hover:text-slate-800'}`}
              >
                Anticipos ({preexistences.anticipos.length})
              </button>
              <button
                type="button"
                onClick={() => { setReconcileMode("link_payment"); setOverridePreexistence(false); }}
                className={`flex-1 min-w-[110px] py-2 px-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1 ${reconcileMode === 'link_payment' ? 'bg-white shadow text-blue-700 font-extrabold' : 'text-slate-500 hover:text-slate-800'}`}
              >
                Cobros ({preexistences.payments.length})
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => { setReconcileMode("direct"); setOverridePreexistence(false); }}
            className={`flex-1 min-w-[110px] py-2 px-2 text-xs font-bold rounded-lg transition-all ${reconcileMode === 'direct' ? 'bg-white shadow text-indigo-600 font-extrabold' : 'text-slate-500 hover:text-slate-800'}`}
          >
            Directo
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleReconcile} className="p-6 space-y-4 overflow-y-auto flex-1">
          {!isCharge && preexistences.evidences.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-900 space-y-1">
              <div className="flex items-center gap-1.5 font-extrabold">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                Evidencia(s) de pago detectadas ({preexistences.evidences.length})
              </div>
              {preexistences.evidences.slice(0, 2).map(ev => (
                <p key={ev.id} className="text-[11px] leading-snug text-amber-800">
                  • {ev.clientName} — ${ev.amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} ({ev.status === "available" ? "Disponible: convertir primero a Anticipo antes de aplicar como pago" : `Vinculada a ${ev.linkedTo?.anticipoFolio || "anticipo"}`}).
                </p>
              ))}
            </div>
          )}

          {activeConflict && (
            <div className={`border rounded-xl p-3 text-xs space-y-2 ${activeConflict.kind === "already_settled" || activeConflict.kind === "evidence" ? "bg-red-50 border-red-200 text-red-900" : "bg-indigo-50 border-indigo-200 text-indigo-900"}`}>
              <p className="font-extrabold flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 shrink-0" />
                {activeConflict.title}
              </p>
              <p className="text-[11px] whitespace-pre-line">{activeConflict.message}</p>
              {(activeConflict.kind === "anticipo" || activeConflict.kind === "payment") && (
                <div className="flex flex-col gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-[11px] bg-white"
                    onClick={() => {
                      if (activeConflict.kind === "anticipo" && activeConflict.targetId) {
                        setSelectedAnticipoId(activeConflict.targetId);
                        setReconcileMode("link_anticipo");
                      } else if (activeConflict.kind === "payment" && activeConflict.targetId) {
                        setSelectedExistingPaymentId(activeConflict.targetId);
                        setReconcileMode("link_payment");
                      }
                    }}
                  >
                    <Link2 className="w-3.5 h-3.5 mr-1" />
                    Ir a vincular sin duplicar cobro
                  </Button>
                  <label className="flex items-center gap-2 text-[11px] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={overridePreexistence}
                      onChange={(e) => setOverridePreexistence(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    Confirmar manualmente que es una operación distinta y omitir alerta
                  </label>
                </div>
              )}
            </div>
          )}

          {reconcileMode === "match" ? (
            <div className="space-y-3">
              <label className="text-xs font-bold text-slate-600 flex items-center gap-1">
                <AlertCircle className="w-3.5 h-3.5 text-slate-400" />
                Selecciona el Documento Pendiente a Asociar *
              </label>
              {unpaidDocs.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-6 border border-dashed rounded-lg bg-slate-50">
                  No se encontraron facturas ni remisiones pendientes de cobro/pago para asociar.
                </p>
              ) : (
                <select
                  value={selectedDocId}
                  onChange={(e) => setSelectedDocId(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus-visible:outline-none"
                  required
                >
                  <option value="" disabled>Selecciona el documento...</option>
                  {unpaidDocs.map(doc => {
                    const docNumber = doc.remissionNumber || doc.invoiceNumber || doc.folio || doc.uuid?.substring(0, 8) || doc.id;
                    const docTotal = doc._type === "gasto_manual" ? (doc.amount || 0) : (doc.totalAmount || doc.total || 0);
                    const docPaid = doc.paidAmount || 0;
                    const docOutstanding = docTotal - docPaid;
                    const partnerName = doc.vendorName || doc.emisorName || doc.clientName || "Proveedor/Cliente";
                    const isManualLabel = doc._type === "gasto_manual" ? " (Manual)" : "";
                    const typeLabel = doc._type === "remision" ? " [Remisión]" : "";
                    return (
                      <option key={doc.id} value={doc.id}>
                        {typeLabel}{typeLabel ? " " : ""}{partnerName} - #{docNumber}{isManualLabel} (Pendiente: ${docOutstanding.toLocaleString('es-MX', { minimumFractionDigits: 2 })} / Total: ${docTotal.toLocaleString('es-MX')})
                      </option>
                    );
                  })}
                </select>
              )}
            </div>
          ) : reconcileMode === "link_anticipo" ? (
            <div className="space-y-3">
              <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
                <Link2 className="w-3.5 h-3.5 text-emerald-600" />
                Anticipo Preexistente sin Conciliar *
              </label>
              {preexistences.anticipos.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-6 border border-dashed rounded-lg bg-slate-50">
                  No se detectaron anticipos pendientes de conciliar coincidentes con este depósito.
                </p>
              ) : (
                <>
                  <select
                    value={selectedAnticipoId}
                    onChange={(e) => setSelectedAnticipoId(e.target.value)}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus-visible:outline-none"
                    required
                  >
                    <option value="" disabled>Selecciona el anticipo...</option>
                    {preexistences.anticipos.map(a => (
                      <option key={a.id} value={a.id}>
                        {a.folioStr} • {a.clientName} — Total: ${a.amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} (Saldo: ${a.balance.toLocaleString('es-MX', { minimumFractionDigits: 2 })} | {a.status})
                      </option>
                    ))}
                  </select>
                  {selectedAnticipoObj && selectedAnticipoObj.balance > 0.01 && unpaidDocs.length > 0 && (
                    <div className="space-y-1">
                      <label className="text-[11px] font-bold text-slate-600">
                        Aplicar saldo del anticipo a documento pendiente (opcional)
                      </label>
                      <select
                        value={applyAnticipoTargetDocId}
                        onChange={(e) => setApplyAnticipoTargetDocId(e.target.value)}
                        className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs shadow-sm"
                      >
                        <option value="">Solo vincular anticipo con el banco (sin aplicar aún)</option>
                        {unpaidDocs
                          .filter(d => !selectedAnticipoObj.clientId || !d.clientId || d.clientId === selectedAnticipoObj.clientId)
                          .map(d => {
                            const num = d.remissionNumber || d.invoiceNumber || d.folio || d.id;
                            const tot = d.totalAmount || d.total || 0;
                            const out = Math.max(0, tot - (d.paidAmount || 0));
                            return (
                              <option key={d.id} value={d.id}>
                                {d.clientName} - #{num} (Pendiente: ${out.toLocaleString('es-MX', { minimumFractionDigits: 2 })})
                              </option>
                            );
                          })}
                      </select>
                    </div>
                  )}
                  <p className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-2.5">
                    {selectedAnticipoObj && selectedAnticipoObj.balance <= 0.01
                      ? "Este anticipo ya fue aplicado ($0.00 disponible). Se enlazará al banco junto con sus pagos y remisiones cubiertas sin crear un ingreso duplicado."
                      : "Vinculará el depósito con el anticipo preexistente (y lo aplicará al documento si elegiste uno) sin duplicar el cobro."}
                  </p>
                </>
              )}
            </div>
          ) : reconcileMode === "link_payment" ? (
            <div className="space-y-3">
              <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
                <Link2 className="w-3.5 h-3.5 text-blue-600" />
                Cobro Preexistente en ERP sin Conciliar *
              </label>
              {preexistences.payments.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-6 border border-dashed rounded-lg bg-slate-50">
                  No se detectaron cobros preexistentes pendientes de vincular con el banco.
                </p>
              ) : (
                <>
                  <select
                    value={selectedExistingPaymentId}
                    onChange={(e) => setSelectedExistingPaymentId(e.target.value)}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus-visible:outline-none"
                    required
                  >
                    <option value="" disabled>Selecciona el cobro registrado...</option>
                    {preexistences.payments.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.clientName} • #{p.documentNumber} — ${p.amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} ({p.date || "S/F"})
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-blue-800 bg-blue-50 border border-blue-200 rounded-lg p-2.5">
                    Enlazará este movimiento bancario con el cobro ya registrado en el ERP y marcará su documento como conciliado sin duplicar el pago.
                  </p>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-4 animate-in fade-in duration-200">
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
                  <BookOpen className="w-3.5 h-3.5 text-slate-400" />
                  Clasificación Contable *
                </label>
                <select
                  value={selectedExpenseOrIncomeAccountId}
                  onChange={(e) => setSelectedExpenseOrIncomeAccountId(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus-visible:outline-none"
                  required
                >
                  <option value="" disabled>Selecciona la cuenta de clasificación...</option>
                  {accountingAccounts.map(a => (
                    <option key={a.id} value={a.id}>{a.code} - {a.name}</option>
                  ))}
                </select>
              </div>

              {isCharge && (
                <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
                    <DollarSign className="w-3.5 h-3.5 text-slate-400" />
                    IVA Acreditable Incluido *
                  </label>
                  <select
                    value={vatRate}
                    onChange={(e) => setVatRate(Number(e.target.value))}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus-visible:outline-none"
                    required
                  >
                    <option value={0.16}>16% (General)</option>
                    <option value={0.08}>8% (Frontera)</option>
                    <option value={0}>0% / Exento</option>
                  </select>
                </div>
              )}
            </div>
          )}

          {/* Action buttons */}
          <div className="pt-4 flex gap-3 border-t">
            <Button type="button" variant="outline" className="flex-1" onClick={onClose} disabled={loading}>
              Cerrar
            </Button>
            <Button
              type="submit"
              className="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-bold"
              disabled={
                loading ||
                (reconcileMode === "match" && unpaidDocs.length === 0) ||
                (reconcileMode === "link_anticipo" && !selectedAnticipoId) ||
                (reconcileMode === "link_payment" && !selectedExistingPaymentId)
              }
            >
              {loading ? (
                <Loader2 className="w-4 h-4 animate-spin mr-2" />
              ) : (
                <CheckCircle className="w-4 h-4 mr-2" />
              )}
              Conciliar Movimiento
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

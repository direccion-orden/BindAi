"use client";

import React, { useState, useEffect, useMemo, useRef } from "react";
import { doc, collection, getDoc, getDocs, updateDoc, addDoc, increment, setDoc, onSnapshot, query, where, orderBy } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { getNextSequence } from "@/lib/firebase/counters";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Loader2, Landmark, DollarSign, BookOpen, AlertCircle, AlertTriangle, Sparkles, Receipt, FileCheck, ArrowRightLeft, ChevronDown, Scissors, Check, X, Plus, Link2 } from "lucide-react";
import { BankTransaction, isCreditAccount } from "@/types/bank";
import { runClientAiReconciliation } from "@/lib/services/autoReconcileClientService";
import { parseCfdiItems } from "@/lib/cfdi/parseInvoiceItems";
import {
  loadClassificationMemory,
  classifyItemLocally,
  recordClassificationLearning,
  ClassificationMemory
} from "@/lib/services/expenseClassificationService";
import {
  InflowPreexistences,
  findPreexistenceConflict,
} from "@/lib/services/reconcilePreexistenceCore";
import {
  executeLinkAnticipoClient,
  executeLinkExistingPaymentClient,
  fetchInflowPreexistencesClient,
} from "@/lib/services/clientReconcilePreexistence";

interface ReconcilePanelProps {
  transactions: BankTransaction[];
  accountId: string;
  unpaidDocs: any[]; // Already filtered by transaction type (inflow/outflow)
  accountingAccounts: any[]; // Filtered by type (GASTOS/COSTOS vs INGRESOS)
  accountingAccountsAll: any[]; // All accounting accounts
  onSuccess: () => void;
  onDeselect: () => void;
  onOpenSplitModal?: (tx: BankTransaction) => void;
}

interface SearchableSelectProps {
  label: string;
  placeholder: string;
  items: { id: string; name: string; subtitle?: string }[];
  selectedId: string;
  onSelect: (id: string) => void;
  required?: boolean;
}

function SearchableSelect({
  label,
  placeholder,
  items,
  selectedId,
  onSelect,
  required = false
}: SearchableSelectProps) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const selectedItem = items.find(item => item.id === selectedId);

  useEffect(() => {
    if (!open) {
      setSearch(selectedItem ? selectedItem.name : "");
    }
  }, [selectedId, selectedItem, open]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const filteredItems = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q || (selectedItem && q === selectedItem.name.toLowerCase().trim())) {
      return items;
    }
    return items.filter(item => 
      item.name.toLowerCase().includes(q) || 
      (item.subtitle && item.subtitle.toLowerCase().includes(q))
    );
  }, [items, search, selectedItem]);

  return (
    <div className="space-y-1.5 relative w-full" ref={containerRef}>
      <label className="text-xs font-bold text-slate-600 flex justify-between">
        <span>{label} {required && <span className="text-red-500">*</span>}</span>
        {selectedItem && (
          <button 
            type="button" 
            onClick={() => {
              onSelect("");
              setSearch("");
            }} 
            className="text-[10px] text-slate-400 hover:text-slate-600 font-semibold"
          >
            Limpiar
          </button>
        )}
      </label>
      <div className="relative">
        <input
          type="text"
          placeholder={placeholder}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setOpen(true);
            if (!e.target.value) {
              onSelect("");
            }
          }}
          onFocus={(e) => {
            setOpen(true);
            e.target.select();
          }}
          className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none font-semibold text-slate-800"
        />
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
        >
          <ChevronDown className="w-4 h-4" />
        </button>
      </div>

      {open && (
        <div className="absolute z-[100] left-0 right-0 mt-1 bg-white border border-slate-200 rounded-md shadow-lg max-h-52 overflow-y-auto custom-scrollbar animate-in fade-in duration-100">
          {filteredItems.length === 0 ? (
            <div className="p-3 text-xs text-slate-500 text-center">
              No se encontraron resultados
            </div>
          ) : (
            filteredItems.map(item => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onSelect(item.id);
                  setSearch(item.name);
                  setOpen(false);
                }}
                className={`w-full text-left px-3 py-2.5 text-xs hover:bg-slate-50 flex flex-col border-b last:border-b-0 transition-colors whitespace-normal break-words ${
                  item.id === selectedId ? "bg-indigo-50/50 font-bold" : ""
                }`}
              >
                <span className="text-slate-800 font-medium whitespace-normal break-words">{item.name}</span>
                {item.subtitle && (
                  <span className="text-[10px] text-slate-400 font-mono mt-0.5 whitespace-normal break-words">{item.subtitle}</span>
                )}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

export const findBankAccountingAccount = (physicalBankAccount: any, accountingAccountsAll: any[]) => {
  if (!physicalBankAccount) return null;
  const bankAccountingId = physicalBankAccount.accountId;
  if (bankAccountingId && bankAccountingId !== "undefined") {
    const acc = accountingAccountsAll.find(a => a.id === bankAccountingId);
    if (acc) return acc;
  }
  
  const isCredit = isCreditAccount(physicalBankAccount);

  // Fallback: search by name
  const bankName = (physicalBankAccount.Name || physicalBankAccount.name || "").toLowerCase().trim();
  if (bankName) {
    if (isCredit) {
      // Try exact or partial match on credit/liability accounts (205, 201)
      let matchedAcc = accountingAccountsAll.find(a => 
        (a.code?.startsWith("205") || a.code?.startsWith("201")) && 
        a.name.toLowerCase().trim() === bankName
      );
      if (matchedAcc) return matchedAcc;

      matchedAcc = accountingAccountsAll.find(a => 
        (a.code?.startsWith("205") || a.code?.startsWith("201")) && 
        (bankName.includes(a.name.toLowerCase().trim()) || a.name.toLowerCase().trim().includes(bankName))
      );
      if (matchedAcc) return matchedAcc;

      matchedAcc = accountingAccountsAll.find(a => a.code?.startsWith("205"));
      if (matchedAcc) return matchedAcc;
    }

    // Try exact match first on bank accounts (102) or cash accounts (101)
    let matchedAcc = accountingAccountsAll.find(a => 
      (a.code?.startsWith("102") || a.code?.startsWith("101")) && 
      a.name.toLowerCase().trim() === bankName
    );
    if (matchedAcc) return matchedAcc;

    // Try partial match
    matchedAcc = accountingAccountsAll.find(a => 
      (a.code?.startsWith("102") || a.code?.startsWith("101")) && 
      (bankName.includes(a.name.toLowerCase().trim()) || a.name.toLowerCase().trim().includes(bankName))
    );
    if (matchedAcc) return matchedAcc;
  }
  return null;
};

export interface TpvBatchSuggestion {
  docs: any[];
  total: number;
  matchType: "exact_single" | "exact_combo";
  diffDaysMax: number;
}

export function findTpvBatchMatch(
  targetAmount: number,
  txDate: string,
  candidateDocs: any[]
): TpvBatchSuggestion | null {
  if (targetAmount <= 0) return null;

  // Filter only TPV/card sales that are not yet bank reconciled
  const tpvCandidates = candidateDocs.filter(d => d._type === "remision" && d.isTpvSale && !d.bankReconciled);
  if (tpvCandidates.length === 0) return null;

  // Window: 7 days before txDate up to 1 day after
  const txTime = txDate ? new Date(txDate + "T23:59:59").getTime() : Date.now();
  
  const windowCandidates = tpvCandidates.filter(d => {
    const dDateStr = d.docDateStr || (d.createdAt ? String(d.createdAt).substring(0, 10) : "") || (d.date ? String(d.date).substring(0, 10) : "");
    if (!dDateStr) return true;
    const dTime = new Date(dDateStr + "T00:00:00").getTime();
    const diffDays = (txTime - dTime) / (1000 * 60 * 60 * 24);
    return diffDays >= -1 && diffDays <= 7;
  });

  // Sort by date proximity
  windowCandidates.sort((a, b) => {
    const diffA = Math.abs(a.diffDays ?? 0);
    const diffB = Math.abs(b.diffDays ?? 0);
    return diffA - diffB;
  });

  // 1. Single exact match
  const single = windowCandidates.find(d => Math.abs((d.cardAmount || d.docOutstanding || d.docTotal) - targetAmount) < 0.02);
  if (single) {
    return {
      docs: [single],
      total: single.cardAmount || single.docOutstanding || single.docTotal,
      matchType: "exact_single",
      diffDaysMax: single.diffDays ?? 0
    };
  }

  // 2. Combinations of 2 to 4 documents
  const n = Math.min(windowCandidates.length, 30);
  const pool = windowCandidates.slice(0, n);

  // Check pairs
  for (let i = 0; i < pool.length; i++) {
    const valI = pool[i].cardAmount || pool[i].docOutstanding || pool[i].docTotal || 0;
    if (valI > targetAmount + 0.05) continue;
    for (let j = i + 1; j < pool.length; j++) {
      const valJ = pool[j].cardAmount || pool[j].docOutstanding || pool[j].docTotal || 0;
      if (Math.abs(valI + valJ - targetAmount) < 0.02) {
        return {
          docs: [pool[i], pool[j]],
          total: valI + valJ,
          matchType: "exact_combo",
          diffDaysMax: Math.max(pool[i].diffDays ?? 0, pool[j].diffDays ?? 0)
        };
      }
    }
  }

  // Check triplets
  for (let i = 0; i < pool.length; i++) {
    const valI = pool[i].cardAmount || pool[i].docOutstanding || pool[i].docTotal || 0;
    if (valI > targetAmount) continue;
    for (let j = i + 1; j < pool.length; j++) {
      const valJ = pool[j].cardAmount || pool[j].docOutstanding || pool[j].docTotal || 0;
      if (valI + valJ > targetAmount) continue;
      for (let k = j + 1; k < pool.length; k++) {
        const valK = pool[k].cardAmount || pool[k].docOutstanding || pool[k].docTotal || 0;
        if (Math.abs(valI + valJ + valK - targetAmount) < 0.02) {
          return {
            docs: [pool[i], pool[j], pool[k]],
            total: valI + valJ + valK,
            matchType: "exact_combo",
            diffDaysMax: Math.max(pool[i].diffDays ?? 0, pool[j].diffDays ?? 0, pool[k].diffDays ?? 0)
          };
        }
      }
    }
  }

  // Check quadruplets
  for (let i = 0; i < pool.length; i++) {
    const valI = pool[i].cardAmount || pool[i].docOutstanding || pool[i].docTotal || 0;
    if (valI > targetAmount) continue;
    for (let j = i + 1; j < pool.length; j++) {
      const valJ = pool[j].cardAmount || pool[j].docOutstanding || pool[j].docTotal || 0;
      if (valI + valJ > targetAmount) continue;
      for (let k = j + 1; k < pool.length; k++) {
        const valK = pool[k].cardAmount || pool[k].docOutstanding || pool[k].docTotal || 0;
        if (valI + valJ + valK > targetAmount) continue;
        for (let l = k + 1; l < pool.length; l++) {
          const valL = pool[l].cardAmount || pool[l].docOutstanding || pool[l].docTotal || 0;
          if (Math.abs(valI + valJ + valK + valL - targetAmount) < 0.02) {
            return {
              docs: [pool[i], pool[j], pool[k], pool[l]],
              total: valI + valJ + valK + valL,
              matchType: "exact_combo",
              diffDaysMax: Math.max(pool[i].diffDays ?? 0, pool[j].diffDays ?? 0, pool[k].diffDays ?? 0, pool[l].diffDays ?? 0)
            };
          }
        }
      }
    }
  }

  return null;
};

export function ReconcilePanel({
  transactions,
  accountId,
  unpaidDocs,
  accountingAccounts,
  accountingAccountsAll,
  onSuccess,
  onDeselect,
  onOpenSplitModal
}: ReconcilePanelProps) {
  const { companyId, user } = useAuth();
  const [loading, setLoading] = useState(false);
  const [reconcileMode, setReconcileMode] = useState<"match" | "link_anticipo" | "link_payment" | "direct" | "transfer">("match");

  // Catalog Data
  const [vendors, setVendors] = useState<any[]>([]);
  const [locations, setLocations] = useState<any[]>([]);
  const [costCenters, setCostCenters] = useState<any[]>([]);
  const [classificationMemory, setClassificationMemory] = useState<ClassificationMemory | null>(null);
  const [preexistences, setPreexistences] = useState<InflowPreexistences>({
    anticipos: [],
    payments: [],
    evidences: [],
  });

  // Form selections
  const [selectedDocId, setSelectedDocId] = useState("");
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);
  const [selectedAnticipoId, setSelectedAnticipoId] = useState("");
  const [applyAnticipoTargetDocId, setApplyAnticipoTargetDocId] = useState("");
  const [selectedExistingPaymentId, setSelectedExistingPaymentId] = useState("");
  const [overridePreexistence, setOverridePreexistence] = useState(false);
  const [selectedExpenseOrIncomeAccountId, setSelectedExpenseOrIncomeAccountId] = useState("");
  const [vatRate, setVatRate] = useState<number>(0.16);

  const handleSelectDoc = (id: string) => {
    if (!id) return;
    setSelectedDocId(id);
    setSelectedDocIds(prev => prev.includes(id) ? prev : [...prev, id]);
  };

  const handleRemoveDoc = (id: string) => {
    setSelectedDocIds(prev => {
      const next = prev.filter(dId => dId !== id);
      setSelectedDocId(next[0] || "");
      return next;
    });
  };

  // New fields for direct classification of charges (gasto + egreso)
  const [selectedVendorId, setSelectedVendorId] = useState("");
  const [expenseDate, setExpenseDate] = useState("");
  const [selectedCostCenterId, setSelectedCostCenterId] = useState("");
  const [selectedLocationId, setSelectedLocationId] = useState("");
  const [directDescription, setDirectDescription] = useState("");

  // Own transfer reconciliation states
  const [bankAccounts, setBankAccounts] = useState<any[]>([]);
  const [selectedTargetAccountId, setSelectedTargetAccountId] = useState("");
  const [targetAccountTransactions, setTargetAccountTransactions] = useState<any[]>([]);
  const [selectedTargetTxId, setSelectedTargetTxId] = useState("");

  const transaction = transactions[0];
  const isCharge = transaction ? transaction.amount < 0 : true;
  const absAmount = transactions.reduce((sum, tx) => sum + Math.abs(tx.amount), 0);

  const sortedVendors = useMemo(() => {
    return [...vendors].sort((a, b) => a.name.localeCompare(b.name, "es"));
  }, [vendors]);

  const searchableVendors = useMemo(() => {
    return sortedVendors.map(v => ({
      id: v.id,
      name: v.name,
      subtitle: v.rfc
    }));
  }, [sortedVendors]);

  const sortedAccounts = useMemo(() => {
    return [...accountingAccounts].sort((a, b) => {
      const aLabel = `${a.code} - ${a.name}`;
      const bLabel = `${b.code} - ${b.name}`;
      return aLabel.localeCompare(bLabel, "es");
    });
  }, [accountingAccounts]);

  const searchableAccounts = useMemo(() => {
    return sortedAccounts.map(a => ({
      id: a.id,
      name: `${a.code} - ${a.name}`,
      subtitle: a.type
    }));
  }, [sortedAccounts]);

  const sortedCostCenters = useMemo(() => {
    return [...costCenters]
      .filter(cc => cc.isActive)
      .sort((a, b) => {
        const aLabel = `${a.code} - ${a.name}`;
        const bLabel = `${b.code} - ${b.name}`;
        return aLabel.localeCompare(bLabel, "es");
      });
  }, [costCenters]);

  const searchableCostCenters = useMemo(() => {
    return sortedCostCenters.map(cc => ({
      id: cc.id,
      name: `${cc.code} - ${cc.name}`,
      subtitle: cc.isActive ? "Activo" : "Inactivo"
    }));
  }, [sortedCostCenters]);

  // Auto-suggest and sort exact matches
  const sortedAndMatchedDocs = useMemo(() => {
    return unpaidDocs.map(doc => {
      const docTotal = doc._type === "gasto_manual" ? (doc.amount || 0) : (doc.totalAmount || doc.total || 0);
      const docPaid = doc.paidAmount || 0;
      const docOutstanding = doc.isTpvSale ? (doc.cardAmount || docTotal) : (docTotal - docPaid);
      // Is exact match within 1 cent (tolerance for float precision)
      const isExactMatch = Math.abs(docOutstanding - absAmount) < 0.01;

      // Parse document date
      let docDateStr = '';
      if (doc.date && typeof doc.date === 'string') {
        docDateStr = doc.date.substring(0, 10);
      } else if (doc.createdAt && typeof doc.createdAt === 'string') {
        docDateStr = doc.createdAt.substring(0, 10);
      }

      // Calculate absolute difference in days
      let diffDays = 999999;
      if (docDateStr && transaction.date) {
        try {
          const docDateObj = new Date(docDateStr + 'T00:00:00');
          const txDateObj = new Date(transaction.date + 'T00:00:00');
          if (!isNaN(docDateObj.getTime()) && !isNaN(txDateObj.getTime())) {
            const diffTime = Math.abs(txDateObj.getTime() - docDateObj.getTime());
            diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
          }
        } catch (e) {
          console.error("Error parsing date for matching:", e);
        }
      }

      return { ...doc, docOutstanding, docTotal, isExactMatch, docDateStr, diffDays };
    }).sort((a, b) => {
      // First priority: Exact match
      if (a.isExactMatch && !b.isExactMatch) return -1;
      if (!a.isExactMatch && b.isExactMatch) return 1;

      // Second priority: Days difference (closer date first)
      if (a.diffDays !== b.diffDays) {
        return a.diffDays - b.diffDays;
      }

      // Third priority: Outstanding amount descending
      return b.docOutstanding - a.docOutstanding;
    });
  }, [unpaidDocs, absAmount, transaction.date]);

  // Auto-detect TPV batch suggestion (when inflow / deposit)
  const tpvBatchSuggestion = useMemo(() => {
    if (isCharge || absAmount <= 0) return null;
    return findTpvBatchMatch(absAmount, transaction?.date, sortedAndMatchedDocs);
  }, [isCharge, absAmount, transaction?.date, sortedAndMatchedDocs]);

  // Auto-select exact match or suggested TPV batch if found
  useEffect(() => {
    const exactMatch = sortedAndMatchedDocs.find(d => d.isExactMatch);
    if (exactMatch) {
      setSelectedDocId(exactMatch.id);
      setSelectedDocIds([exactMatch.id]);
    } else if (tpvBatchSuggestion && tpvBatchSuggestion.docs.length > 0) {
      setSelectedDocId(tpvBatchSuggestion.docs[0].id);
      setSelectedDocIds(tpvBatchSuggestion.docs.map(d => d.id));
    } else {
      setSelectedDocId("");
      setSelectedDocIds([]);
    }
  }, [sortedAndMatchedDocs, tpvBatchSuggestion]);

  const selectedDocsList = useMemo(() => {
    if (selectedDocIds.length === 0) {
      if (selectedDocId) {
        const single = sortedAndMatchedDocs.find(d => d.id === selectedDocId);
        return single ? [single] : [];
      }
      return [];
    }
    return sortedAndMatchedDocs.filter(d => selectedDocIds.includes(d.id));
  }, [selectedDocIds, selectedDocId, sortedAndMatchedDocs]);

  const selectedDocsTotal = useMemo(() => {
    return selectedDocsList.reduce((sum, d) => sum + (d.cardAmount || d.docOutstanding || d.docTotal || 0), 0);
  }, [selectedDocsList]);

  const docsDiff = useMemo(() => {
    return Math.abs(selectedDocsTotal - absAmount);
  }, [selectedDocsTotal, absAmount]);

  const isExactCuadre = docsDiff < 0.05;

  const selectedDoc = useMemo(() => {
    if (!selectedDocId || reconcileMode !== "match") return null;
    return sortedAndMatchedDocs.find(d => d.id === selectedDocId);
  }, [selectedDocId, sortedAndMatchedDocs, reconcileMode]);

  const searchableDocs = useMemo(() => {
    return sortedAndMatchedDocs.map(doc => {
      const isTpv = doc._type === "remision" && doc.isTpvSale;
      const typeLabel = isTpv ? " [TPV Tarjeta]" : doc._type === "remision" ? " [Remisión]" : doc._type === "gasto_manual" ? " (Manual)" : "";
      const partnerName = doc.vendorName || doc.emisorName || doc.clientName || "Proveedor/Cliente";
      const docNumber = doc.remissionNumber || doc.documentNumber || doc.invoiceNumber || doc.folio || doc.uuid?.substring(0, 8) || doc.id;
      const matchLabel = doc.isExactMatch ? "⭐ [SUGERIDO] " : "";
      const dateDisplay = doc.docDateStr ? ` [${doc.docDateStr}]` : "";
      const isAlreadySelected = selectedDocIds.includes(doc.id) ? " ✓ (En selección)" : "";

      const subtitleText = isTpv 
        ? `Cobro Tarjeta: $${doc.docOutstanding.toLocaleString('es-MX', { minimumFractionDigits: 2 })} / Total: $${doc.docTotal.toLocaleString('es-MX')}`
        : `Pendiente: $${doc.docOutstanding.toLocaleString('es-MX', { minimumFractionDigits: 2 })} / Total: $${doc.docTotal.toLocaleString('es-MX')}`;

      return {
        id: doc.id,
        name: `${matchLabel}${typeLabel}${typeLabel ? " " : ""}${partnerName} - #${docNumber}${dateDisplay}${isAlreadySelected}`,
        subtitle: subtitleText
      };
    });
  }, [sortedAndMatchedDocs, selectedDocIds]);

  const selectedDocConcepts = useMemo(() => {
    if (!selectedDoc) return [];
    
    // 1. If it already has structured items (e.g. from invoice)
    if (selectedDoc.items && selectedDoc.items.length > 0) {
      return selectedDoc.items.map((item: any) => ({
        descripcion: item.productName || item.concept || item.description || item.name || "Concepto sin nombre",
        cantidad: item.quantity || 1,
        valorUnitario: item.unitPrice || item.unitCost || item.price || item.cost || 0,
        importe: item.total || item.lineTotal || ((item.quantity || 1) * (item.unitPrice || 0)),
        claveProdServ: item.claveProdServ || "",
        variantTitle: item.variantTitle || ""
      }));
    }
    
    // 2. If it has a conceptos field saved directly
    if (selectedDoc.conceptos && selectedDoc.conceptos.length > 0) {
      return selectedDoc.conceptos.map((item: any) => ({
        descripcion: item.descripcion || item.concept || item.productName || "Concepto sin nombre",
        cantidad: item.cantidad || 1,
        valorUnitario: item.valorUnitario || item.unitCost || item.price || 0,
        importe: item.importe || ((item.cantidad || 1) * (item.valorUnitario || 0)),
        claveProdServ: item.claveProdServ || ""
      }));
    }
    
    // 3. If it has xmlBase64, parse CFDI XML on the fly!
    if (selectedDoc.xmlBase64) {
      try {
        let xmlText = "";
        try {
          xmlText = decodeURIComponent(escape(atob(selectedDoc.xmlBase64)));
        } catch (e) {
          xmlText = atob(selectedDoc.xmlBase64);
        }
        
        const cleanXml = xmlText.trim().replace(/^\uFEFF/, "");
        const parser = new DOMParser();
        const xmlDoc = parser.parseFromString(cleanXml, "text/xml");
        const parserError = xmlDoc.getElementsByTagName("parsererror");
        if (parserError.length === 0) {
          let conceptosNode = xmlDoc.getElementsByTagName("cfdi:Concepto");
          if (conceptosNode.length === 0) {
            conceptosNode = xmlDoc.getElementsByTagName("Concepto");
          }
          
          const items: any[] = [];
          for (let i = 0; i < conceptosNode.length; i++) {
            const node = conceptosNode[i];
            const claveProdServ = node.getAttribute("ClaveProdServ") || "";
            const noIdentificacion = node.getAttribute("NoIdentificacion") || "";
            const cantidad = parseFloat(node.getAttribute("Cantidad") || "0") || 0;
            const descripcion = node.getAttribute("Descripcion") || "";
            const valorUnitario = parseFloat(node.getAttribute("ValorUnitario") || "0") || 0;
            const importe = parseFloat(node.getAttribute("Importe") || "0") || 0;
            
            items.push({
              descripcion,
              cantidad,
              valorUnitario,
              importe,
              claveProdServ,
              noIdentificacion
            });
          }
          return items;
        }
      } catch (err) {
        console.error("Error parsing CFDI XML in ReconcilePanel:", err);
      }
    }
    
    return [];
  }, [selectedDoc]);

  // Auto-select first categorization account if empty and we switch to direct
  useEffect(() => {
    if (reconcileMode === "direct" && accountingAccounts.length > 0 && !selectedExpenseOrIncomeAccountId) {
      setSelectedExpenseOrIncomeAccountId(accountingAccounts[0].id);
    }
  }, [reconcileMode, accountingAccounts, selectedExpenseOrIncomeAccountId]);

  // Load continuous classification memory
  useEffect(() => {
    if (!companyId) return;
    loadClassificationMemory(db, companyId)
      .then(mem => setClassificationMemory(mem))
      .catch(err => console.warn("Error cargando memoria contable en ReconcilePanel:", err));
  }, [companyId]);

  // Load catalogs (vendors, locations, cost centers, bank accounts)
  useEffect(() => {
    if (!companyId) return;

    // Load vendors
    const unsubV = onSnapshot(collection(db, "companies", companyId, "vendors"), (snap) => {
      setVendors(snap.docs.map(d => {
        const data = d.data();
        return {
          id: d.id,
          name: data.LegalName || data.name || data.CommercialName || "Proveedor sin nombre",
          rfc: data.rfc || data.RFC || "",
          defaultLocationId: data.defaultLocationId || data.locationId || "",
          defaultAccountId: data.defaultAccountId || data.accountId || "",
          defaultCostCenterId: data.defaultCostCenterId || data.costCenterId || ""
        };
      }));
    });

    // Load locations
    const unsubLoc = onSnapshot(collection(db, "companies", companyId, "locations"), (snap) => {
      setLocations(snap.docs.map(d => ({
        id: d.id,
        name: d.data().name || d.data().Name || "Sucursal sin nombre"
      })));
    });

    // Load cost centers
    const unsubCC = onSnapshot(collection(db, "companies", companyId, "cost_centers"), (snap) => {
      setCostCenters(snap.docs.map(d => ({
        id: d.id,
        code: d.data().code || "",
        name: d.data().name || "",
        isActive: d.data().isActive ?? true
      })));
    });

    // Load bank accounts
    const unsubBank = onSnapshot(collection(db, "companies", companyId, "bankAccounts"), (snap) => {
      setBankAccounts(snap.docs.map(d => ({
        id: d.id,
        name: d.data().name || d.data().Name || "Banco sin nombre",
        accountId: d.data().accountId || "",
        currency: d.data().currency || "MXN"
      })));
    });

    return () => {
      unsubV();
      unsubLoc();
      unsubCC();
      unsubBank();
    };
  }, [companyId]);

  // Load target account pending transactions
  useEffect(() => {
    if (!companyId || !selectedTargetAccountId) {
      setTargetAccountTransactions([]);
      setSelectedTargetTxId("");
      return;
    }

    const q = query(
      collection(db, "companies", companyId, "bankAccounts", selectedTargetAccountId, "transactions")
    );

    const unsub = onSnapshot(q, (snap) => {
      const txs = snap.docs
        .map(doc => ({ id: doc.id, ...doc.data() } as any))
        .filter(tx => !tx.reconciled); // Filter in memory to include undefined/null reconciled fields
      
      // Sort by date descending in memory to avoid Firestore index requirement
      txs.sort((a, b) => {
        const dateA = a.date || "";
        const dateB = b.date || "";
        return dateB.localeCompare(dateA);
      });
      setTargetAccountTransactions(txs);
    }, (err) => {
      console.error("Error loading target transactions:", err);
    });

    return () => unsub();
  }, [companyId, selectedTargetAccountId]);

  // Set default values for expenseDate and directDescription when transactions changes
  useEffect(() => {
    if (transactions.length > 0) {
      const tx = transactions[0];
      setExpenseDate(tx.date || new Date().toISOString().split("T")[0]);
      setDirectDescription(tx.concept || "");
      setSelectedVendorId("");
      setSelectedLocationId("");
      setSelectedCostCenterId("");
      setSelectedTargetTxId("");

      const conceptLower = (tx.concept || "").toLowerCase();
      const isTransferConcept = conceptLower.includes("traspas") || (tx as any).aiSuggestedAction === "REVIEW_TRANSFER";

      // Auto-detect target bank account if concept mentions another bank name
      let detectedTargetAccountId = "";
      if (bankAccounts.length > 0) {
        const otherBanks = bankAccounts.filter(b => b.id !== accountId);
        const matchedBank = otherBanks.find(b => {
          const bName = (b.name || b.Name || b.bankName || b.BankName || "").toLowerCase().trim();
          return bName && conceptLower.includes(bName);
        });
        if (matchedBank) {
          detectedTargetAccountId = matchedBank.id;
        }
      }

      if (detectedTargetAccountId) {
        setSelectedTargetAccountId(detectedTargetAccountId);
      }

      if (isTransferConcept) {
        setReconcileMode("transfer");
      }
    }
  }, [transactions, bankAccounts, accountId]);

  // Load preexisting anticipos, payments & evidences for single inflow deposits
  useEffect(() => {
    setOverridePreexistence(false);
    setApplyAnticipoTargetDocId("");
    if (!companyId || !accountId || transactions.length !== 1 || isCharge) {
      setPreexistences({ anticipos: [], payments: [], evidences: [] });
      setSelectedAnticipoId("");
      setSelectedExistingPaymentId("");
      return;
    }

    let cancelled = false;
    const tx = transactions[0];
    fetchInflowPreexistencesClient({
      companyId,
      bankAccountId: accountId,
      txAbsAmount: Math.abs(tx.amount),
      txDate: tx.date,
      txConcept: tx.concept,
      txReference: tx.reference,
    })
      .then((pre) => {
        if (cancelled) return;
        setPreexistences(pre);
        setSelectedAnticipoId(pre.anticipos[0]?.id || "");
        setSelectedExistingPaymentId(pre.payments[0]?.id || "");
      })
      .catch((err) => {
        console.warn("Error loading inflow preexistences:", err);
      });

    return () => {
      cancelled = true;
    };
  }, [companyId, accountId, transactions, isCharge]);

  // Pre-fill selections intelligently from selected document, continuous memory and vendor defaults (for charges in match mode)
  useEffect(() => {
    if (!selectedDocId || !isCharge || reconcileMode !== "match") return;
    const selectedDoc = sortedAndMatchedDocs.find(d => d.id === selectedDocId);
    if (!selectedDoc) return;

    // 1. Detect vendor associated with document
    const docVendorId = selectedDoc.vendorId;
    const docRfc = (selectedDoc.rfc || selectedDoc.emisorRfc || "").trim().toUpperCase();
    const docVendorName = (selectedDoc.vendorName || selectedDoc.emisorName || "").trim().toLowerCase();

    const matchedVendor = vendors.find(v => {
      if (docVendorId && v.id === docVendorId) return true;
      if (docRfc && v.rfc && v.rfc.toUpperCase() === docRfc) return true;
      if (docVendorName && v.name && v.name.toLowerCase() === docVendorName) return true;
      return false;
    });

    // 2. Intelligent Pre-fill: Sucursal / Location
    let targetLocationId = selectedDoc.locationId || "";
    if (!targetLocationId && matchedVendor?.defaultLocationId) {
      targetLocationId = matchedVendor.defaultLocationId;
    }
    if (!targetLocationId && locations.length > 0) {
      targetLocationId = locations[0].id;
    }
    if (targetLocationId) {
      setSelectedLocationId(targetLocationId);
    }

    // 3. Intelligent Pre-fill: Cuenta Contable & Centro de Costos
    let targetAccountId = selectedDoc.accountId || "";
    let targetCostCenterId = selectedDoc.costCenterId || selectedDoc.items?.[0]?.costCenterId || "";

    // 3a. Evaluate concepts / items with continuous memory if available
    if ((!targetAccountId || !targetCostCenterId) && classificationMemory) {
      if (selectedDocConcepts && selectedDocConcepts.length > 0) {
        for (const concept of selectedDocConcepts) {
          const itemToClassify = {
            productName: concept.descripcion || concept.productName || "",
            claveProdServ: concept.claveProdServ || "",
            quantity: concept.cantidad || 1,
            unitCost: concept.valorUnitario || 0,
            amount: concept.importe || 0
          };
          const classified = classifyItemLocally(itemToClassify, matchedVendor?.id, classificationMemory);
          if (classified) {
            if (!targetAccountId && classified.accountId) {
              targetAccountId = classified.accountId;
            }
            if (!targetCostCenterId && classified.costCenterId) {
              targetCostCenterId = classified.costCenterId;
            }
          }
          if (targetAccountId && targetCostCenterId) break;
        }
      }

      // 3b. Vendor memory rule or vendor default catalog
      if (!targetAccountId && matchedVendor?.defaultAccountId) {
        targetAccountId = matchedVendor.defaultAccountId;
      }
      if (!targetCostCenterId && matchedVendor?.defaultCostCenterId) {
        targetCostCenterId = matchedVendor.defaultCostCenterId;
      }

      if (matchedVendor?.id && (!targetAccountId || !targetCostCenterId)) {
        const vRule = classificationMemory.rulesByVendor.get(matchedVendor.id);
        if (vRule) {
          if (!targetAccountId && vRule.accountId) targetAccountId = vRule.accountId;
          if (!targetCostCenterId && vRule.costCenterId) targetCostCenterId = vRule.costCenterId;
        }
      }

      // 3c. Default fallback account (e.g. 601.01 Gastos Generales)
      if (!targetAccountId && accountingAccounts.length > 0) {
        const defaultAcc = accountingAccounts.find(a => a.code === "601.01" || a.code?.startsWith("601")) || accountingAccounts[0];
        if (defaultAcc) {
          targetAccountId = defaultAcc.id;
        }
      }
    }

    // Fallback if classificationMemory wasn't ready yet
    if (!targetAccountId && matchedVendor?.defaultAccountId) {
      targetAccountId = matchedVendor.defaultAccountId;
    }
    if (!targetCostCenterId && matchedVendor?.defaultCostCenterId) {
      targetCostCenterId = matchedVendor.defaultCostCenterId;
    }
    if (!targetAccountId && accountingAccounts.length > 0) {
      const defaultAcc = accountingAccounts.find(a => a.code === "601.01" || a.code?.startsWith("601")) || accountingAccounts[0];
      if (defaultAcc) {
        targetAccountId = defaultAcc.id;
      }
    }

    setSelectedExpenseOrIncomeAccountId(targetAccountId || "");
    setSelectedCostCenterId(targetCostCenterId || "");

    // 4. VAT Rate
    if (selectedDoc.vatRate !== undefined) {
      setVatRate(Number(selectedDoc.vatRate));
    } else {
      setVatRate(0.16);
    }

    // 5. Pre-fill expenseDate with document date if available, otherwise fallback to transaction date
    if (selectedDoc.date) {
      setExpenseDate(selectedDoc.date.substring(0, 10));
    } else if (selectedDoc.createdAt) {
      setExpenseDate(selectedDoc.createdAt.substring(0, 10));
    } else if (transactions.length > 0) {
      setExpenseDate(transactions[0].date || new Date().toISOString().split("T")[0]);
    }
  }, [
    selectedDocId,
    sortedAndMatchedDocs,
    selectedDocConcepts,
    classificationMemory,
    vendors,
    locations,
    accountingAccounts,
    isCharge,
    reconcileMode,
    transactions
  ]);

  // Pre-fill defaults when vendor is selected in direct classification mode
  useEffect(() => {
    if (reconcileMode !== "direct" || !selectedVendorId) return;
    const v = vendors.find(item => item.id === selectedVendorId);
    if (!v) return;

    if (v.defaultLocationId) {
      setSelectedLocationId(v.defaultLocationId);
    } else if (locations.length > 0 && !selectedLocationId) {
      setSelectedLocationId(locations[0].id);
    }

    let accId = v.defaultAccountId || "";
    let ccId = v.defaultCostCenterId || "";

    if ((!accId || !ccId) && classificationMemory) {
      const vRule = classificationMemory.rulesByVendor.get(selectedVendorId);
      if (vRule) {
        if (!accId && vRule.accountId) accId = vRule.accountId;
        if (!ccId && vRule.costCenterId) ccId = vRule.costCenterId;
      }
    }

    if (accId) setSelectedExpenseOrIncomeAccountId(accId);
    if (ccId) setSelectedCostCenterId(ccId);
  }, [selectedVendorId, reconcileMode, vendors, locations, selectedLocationId, classificationMemory]);

  // Suggestion and sorting logic for own transfer matching
  const sortedTargetTransactions = useMemo(() => {
    if (transactions.length !== 1 || targetAccountTransactions.length === 0) return [];
    
    const currentTx = transactions[0];
    const currentTxAbsAmount = Math.abs(currentTx.amount);

    const cTokens = ((currentTx.concept || "") + " " + (currentTx.reference || "")).match(/\d{6,14}/g) || [];
    const validCTokens = Array.from(new Set(cTokens.filter(tok => !/^0+$/.test(tok))));

    return targetAccountTransactions.map(tx => {
      const txAbsAmount = Math.abs(tx.amount);
      const isExactAmount = Math.abs(txAbsAmount - currentTxAbsAmount) < 0.01;
      const isOppositeSign = Math.sign(tx.amount) !== Math.sign(currentTx.amount);
      
      const oCombined = (tx.concept || "") + " " + (tx.reference || "");
      const hasExactRef = validCTokens.some(tok => oCombined.includes(tok));

      // Calculate day difference
      let diffDays = 999999;
      if (tx.date && currentTx.date) {
        try {
          const tDate = new Date(tx.date + 'T00:00:00');
          const cDate = new Date(currentTx.date + 'T00:00:00');
          if (!isNaN(tDate.getTime()) && !isNaN(cDate.getTime())) {
            diffDays = Math.ceil(Math.abs(tDate.getTime() - cDate.getTime()) / (1000 * 60 * 60 * 24));
          }
        } catch (e) {
          console.error("Error calculating day diff for transfer suggest:", e);
        }
      }

      return { ...tx, isExactAmount, isOppositeSign, hasExactRef, diffDays };
    }).filter(tx => tx.isOppositeSign) // Show only opposite sign transactions
    .sort((a, b) => {
      // Prioridad 1: Monto exacto Y Folio/Referencia SPEI exacta
      if (a.isExactAmount && a.hasExactRef && (!b.isExactAmount || !b.hasExactRef)) return -1;
      if (b.isExactAmount && b.hasExactRef && (!a.isExactAmount || !a.hasExactRef)) return 1;

      // Prioridad 2: Monto exacto
      if (a.isExactAmount && !b.isExactAmount) return -1;
      if (!a.isExactAmount && b.isExactAmount) return 1;

      // Prioridad 3: Diferencia de días menor (fecha más cercana primero)
      if (a.diffDays !== b.diffDays) {
        return a.diffDays - b.diffDays;
      }

      return 0;
    });
  }, [transactions, targetAccountTransactions]);

  // Auto-select best match when suggestions list changes
  useEffect(() => {
    const exactMatch = sortedTargetTransactions.find(t => t.isExactAmount);
    if (exactMatch) {
      setSelectedTargetTxId(exactMatch.id);
    } else if (sortedTargetTransactions.length > 0) {
      setSelectedTargetTxId(sortedTargetTransactions[0].id);
    } else {
      setSelectedTargetTxId("");
    }
  }, [sortedTargetTransactions]);

  const searchableTargetTransactions = useMemo(() => {
    return sortedTargetTransactions.map(tx => {
      const matchTag = tx.isExactAmount ? "⭐ [SUGERIDO] " : "";
      const dateTag = tx.date ? ` [${tx.date}]` : "";
      const txAmount = Math.abs(tx.amount);
      return {
        id: tx.id,
        name: `${matchTag}${tx.concept}${dateTag}`,
        subtitle: `Monto: $${txAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}`
      };
    });
  }, [sortedTargetTransactions]);

  const handleReconcile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!companyId || !accountId || transactions.length === 0) return;

    setLoading(true);
    try {
      if (reconcileMode === "link_anticipo") {
        if (isCharge || transactions.length !== 1) {
          alert("La vinculación de anticipos solo aplica a 1 abono bancario.");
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
          ? sortedAndMatchedDocs.find(d => d.id === applyAnticipoTargetDocId) || null
          : null;
        await executeLinkAnticipoClient({
          companyId,
          accountId,
          transaction: transactions[0],
          anticipo,
          targetDoc,
          userEmail: user?.email || "Usuario ERP",
        });
        onSuccess();
        return;
      }

      if (reconcileMode === "link_payment") {
        if (isCharge || transactions.length !== 1) {
          alert("La vinculación de cobros preexistentes solo aplica a 1 abono bancario.");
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
          transaction: transactions[0],
          payment: existingPay,
          userEmail: user?.email || "Usuario ERP",
        });
        onSuccess();
        return;
      }

      if (reconcileMode === "match") {
        const effectiveDocIds = selectedDocIds.length > 0 ? selectedDocIds : (selectedDocId ? [selectedDocId] : []);
        if (effectiveDocIds.length === 0) {
          alert("Por favor selecciona un documento a asociar.");
          setLoading(false);
          return;
        }

        const selectedDocs = sortedAndMatchedDocs.filter(d => effectiveDocIds.includes(d.id));
        if (selectedDocs.length === 0) {
          alert("Documento(s) no encontrado(s).");
          setLoading(false);
          return;
        }

        if (!isCharge && transactions.length === 1) {
          const conflict = findPreexistenceConflict({
            preexistences,
            txAbsAmount: Math.abs(transactions[0].amount),
            txIsoDate: transactions[0].date,
            bankAccountId: accountId,
            selectedDocs,
            mode: "match",
          });
          if (conflict) {
            if (conflict.kind === "already_settled" || conflict.kind === "evidence") {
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

        const selectedDoc = selectedDocs[0];

        if (isCharge) {
          if (!selectedExpenseOrIncomeAccountId) {
            alert("Por favor selecciona una cuenta contable.");
            setLoading(false);
            return;
          }
          if (!selectedLocationId) {
            alert("Por favor selecciona una sucursal.");
            setLoading(false);
            return;
          }
        }

        const isManual = selectedDoc._type === "gasto_manual";
        const isRemision = selectedDoc._type === "remision";
        const docType = isManual ? "gasto_manual" : selectedDoc._type === "gasto" ? "gasto" : isRemision ? "remision" : "factura";
        const docCollection = isManual ? "expenses" : selectedDoc._type === "gasto" ? "expenses_inbox" : isRemision ? "remisiones" : "facturas";

        const selectedAccount = accountingAccountsAll.find(a => a.id === selectedExpenseOrIncomeAccountId);
        const physicalBankAccount = bankAccounts.find(b => b.id === accountId);
        const bankAccountingAccount = findBankAccountingAccount(physicalBankAccount, accountingAccountsAll);
        const bankAccountingId = bankAccountingAccount?.id;

        if (isCharge && !bankAccountingAccount) {
          alert(`La cuenta/caja "${physicalBankAccount?.Name || physicalBankAccount?.name || 'seleccionada'}" no está enlazada a una cuenta contable. Por favor configúrala.`);
          setLoading(false);
          return;
        }

        let targetDocId = selectedDoc.id;
        let targetDocType = docType;
        let targetDocNumber = selectedDoc.remissionNumber || selectedDoc.documentNumber || selectedDoc.invoiceNumber || selectedDoc.folio || selectedDoc.uuid || selectedDoc.id;

        const isRecurringTemplate = isManual && selectedDoc.isRecurring === true;
        let recurringSequenceNum = "";

        if (isRecurringTemplate) {
          targetDocId = crypto.randomUUID();
          targetDocType = "gasto_manual";
          recurringSequenceNum = await getNextSequence(companyId, "gastos");
          targetDocNumber = recurringSequenceNum;
        }

        if (isCharge && selectedDoc._type === "gasto") {
          const totalAbsAmount = transactions.reduce((sum, tx) => sum + Math.abs(tx.amount), 0);
          const totalAmt = selectedDoc.docTotal || selectedDoc.total || 0;
          const existingExpenseId = selectedDoc.linkedExpenseId || selectedDoc.expenseId;
          let existingExpenseDoc: any = null;

          if (existingExpenseId) {
            try {
              const expSnap = await getDoc(doc(db, "companies", companyId, "expenses", existingExpenseId));
              if (expSnap.exists()) {
                existingExpenseDoc = expSnap.data();
              }
            } catch (e) {
              console.warn("Could not fetch existing expense for inbox invoice:", e);
            }
          }

          if (existingExpenseDoc && existingExpenseId) {
            targetDocId = existingExpenseId;
            targetDocType = "gasto_manual";
            targetDocNumber = existingExpenseDoc.documentNumber || targetDocId;

            const currentPaid = (existingExpenseDoc.paidAmount !== undefined ? existingExpenseDoc.paidAmount : selectedDoc.paidAmount) || 0;
            const newPaid = currentPaid + totalAbsAmount;
            const status = newPaid >= totalAmt - 0.01 ? "paid" : "pending";

            await updateDoc(doc(db, "companies", companyId, "expenses", existingExpenseId), {
              paidAmount: increment(totalAbsAmount),
              status: status,
              updatedAt: new Date().toISOString()
            });
          } else {
            // Create the main expense record in the "expenses" collection from XML
            const newExpenseId = crypto.randomUUID();
            const sequenceNum = await getNextSequence(companyId, "gastos");
            const numericVal = parseInt(sequenceNum.split("-")[1]) || 0;
            const locationName = locations.find(l => l.id === selectedLocationId)?.name || "";

            const newPaid = (selectedDoc.paidAmount || 0) + totalAbsAmount;
            const status = newPaid >= totalAmt - 0.01 ? "paid" : "pending";

            let mappedItems: any[] = [];
            if (selectedDoc.items && selectedDoc.items.length > 0) {
              mappedItems = selectedDoc.items.map((item: any) => ({
                ...item,
                accountId: selectedExpenseOrIncomeAccountId,
                locationId: selectedLocationId,
                costCenterId: selectedCostCenterId || null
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
                  costCenterId: selectedCostCenterId || null,
                  accountId: selectedExpenseOrIncomeAccountId,
                  locationId: selectedLocationId,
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
                  costCenterId: selectedCostCenterId || null,
                  accountId: selectedExpenseOrIncomeAccountId,
                  locationId: selectedLocationId
                }
              ];
            }

            const expenseDoc = {
              id: newExpenseId,
              number: numericVal,
              documentNumber: sequenceNum,
              date: expenseDate || selectedDoc.date || new Date().toISOString().split("T")[0],
              vendorId: selectedDoc.vendorId || null,
              vendorName: selectedDoc.emisorName || selectedDoc.vendorName || "Proveedor",
              concept: selectedDoc.concept || "Gasto desde XML " + (selectedDoc.invoiceNumber || selectedDoc.uuid || ""),
              amount: totalAmt,
              vatRate: vatRate !== undefined ? vatRate : (selectedDoc.vatRate || 0.16),
              locationId: selectedLocationId,
              locationName,
              accountId: selectedExpenseOrIncomeAccountId,
              accountCode: selectedAccount?.code || "",
              accountName: selectedAccount?.name || "",
              costCenterId: selectedCostCenterId || null,
              paidAmount: totalAbsAmount,
              status: status,
              items: mappedItems,
              satInvoiceId: selectedDoc.id,
              xmlBase64: selectedDoc.xmlBase64 || null,
              createdAt: new Date().toISOString(),
              createdBy: user?.email || "Sistema (Conciliación)",
              _type: "gasto_manual"
            };

            await setDoc(doc(db, "companies", companyId, "expenses", newExpenseId), expenseDoc);

            targetDocId = newExpenseId;
            targetDocType = "gasto_manual";
            targetDocNumber = sequenceNum;
          }
        }

        // Loop and reconcile each transaction
        for (const tx of transactions) {
          const txAbsAmount = Math.abs(tx.amount);
          
          if (isCharge) {
            // 1. Create outflow record for each payment
            const outflowData = {
              amount: txAbsAmount,
              date: tx.date,
              method: isCreditAccount(physicalBankAccount) ? "Tarjeta de Crédito" : "Transferencia",
              reference: tx.reference || "CONCILIACION",
              documentId: targetDocId,
              documentType: targetDocType,
              documentNumber: targetDocNumber,
              providerName: selectedDoc.emisorName || selectedDoc.vendorName || "Proveedor",
              bankAccountId: accountId,
              expenseAccountId: selectedExpenseOrIncomeAccountId,
              createdAt: new Date().toISOString(),
            };
            const paymentRef = await addDoc(collection(db, "companies", companyId, "outflows"), outflowData);

            // 2. Journal Entry (Póliza de egreso)
            if (physicalBankAccount && selectedAccount && bankAccountingAccount) {
              let subtotalAmount = txAbsAmount;
              let vatAmount = 0;
              const vatAccounts = accountingAccountsAll.filter(a => a.code?.startsWith("118") && a.level >= 2);
              const vatAccount = vatAccounts.length > 0 ? vatAccounts[0] : null;

              if (vatRate > 0) {
                subtotalAmount = txAbsAmount / (1 + vatRate);
                vatAmount = txAbsAmount - subtotalAmount;
              }

              const entries = [
                {
                  accountId: selectedExpenseOrIncomeAccountId,
                  accountCode: selectedAccount.code,
                  accountName: selectedAccount.name,
                  costCenterId: selectedCostCenterId || null,
                  debit: subtotalAmount,
                  credit: 0
                },
                {
                  accountId: bankAccountingId,
                  accountCode: bankAccountingAccount.code,
                  accountName: bankAccountingAccount.name,
                  debit: 0,
                  credit: txAbsAmount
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
                date: tx.date,
                description: `Pago de gasto (Conciliación): ${targetDocNumber}`,
                referenceId: paymentRef.id,
                referenceType: "payment_outflow",
                createdAt: new Date().toISOString(),
                status: "activa",
                entries
              });

              // Update Balances
              await updateDoc(doc(db, "companies", companyId, "accounts", selectedExpenseOrIncomeAccountId), {
                balance: increment(subtotalAmount)
              });
              await updateDoc(doc(db, "companies", companyId, "accounts", bankAccountingId), {
                balance: increment(-txAbsAmount)
              });
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId), {
                balance: increment(-txAbsAmount)
              });
              if (vatAmount > 0 && vatAccount) {
                await updateDoc(doc(db, "companies", companyId, "accounts", vatAccount.id), {
                  balance: increment(vatAmount)
                });
              }
            }
          } else {
            // !isCharge: Income / TPV batch reconciliation
            const isTpvBatch = selectedDocs.some(d => d.isTpvSale) || selectedDocs.length > 1;
            const matchedDocNumbers = selectedDocs.map(d => d.remissionNumber || d.documentNumber || d.invoiceNumber || d.folio || d.id);
            const matchedDocIds = selectedDocs.map(d => d.id);
            const firstDoc = selectedDocs[0];

            for (const docItem of selectedDocs) {
              if (docItem._type === "remision" && docItem.isTpvSale) {
                // POS sale already pagada at checkout. Reconcile with bank without duplicating revenue
                await updateDoc(doc(db, "companies", companyId, "remisiones", docItem.id), {
                  bankReconciled: true,
                  reconciledBankTxId: tx.id,
                  reconciledBankAccountId: accountId,
                  reconciledAt: new Date().toISOString()
                });
              } else {
                // Regular unpaid sale (credit remision or invoice)
                const docAbs = docItem.docOutstanding || docItem.docTotal || txAbsAmount;
                const isRem = docItem._type === "remision";
                const num = docItem.remissionNumber || docItem.documentNumber || docItem.invoiceNumber || docItem.folio || docItem.id;
                
                const paymentData: any = {
                  amount: docAbs,
                  date: tx.date,
                  method: "Transferencia",
                  reference: tx.reference || "CONCILIACION",
                  documentId: docItem.id,
                  documentType: isRem ? "remision" : "factura",
                  documentNumber: num,
                  clientName: docItem.clientName || "Cliente",
                  bankAccountId: accountId,
                  createdAt: new Date().toISOString(),
                };
                if (isRem && docItem.orderId) {
                  paymentData.orderId = docItem.orderId;
                }
                await addDoc(collection(db, "companies", companyId, "payments"), paymentData);

                const newPaid = (docItem.paidAmount || 0) + docAbs;
                const totalAmt = docItem.docTotal || 0;
                const targetCol = isRem ? "remisiones" : "facturas";
                const targetStatus = isRem ? "pagada" : "cobrada";
                const docUpdates: any = {
                  paidAmount: increment(docAbs)
                };
                if (newPaid >= totalAmt - 0.01) {
                  docUpdates.status = targetStatus;
                }
                await updateDoc(doc(db, "companies", companyId, targetCol, docItem.id), docUpdates);

                if (isRem && docItem.orderId) {
                  try {
                    const orderRef = doc(db, "companies", companyId, "pedidos", docItem.orderId);
                    const orderSnap = await getDoc(orderRef);
                    if (orderSnap.exists()) {
                      const orderData = orderSnap.data();
                      const orderPaid = (orderData.paidAmount || 0) + docAbs;
                      const orderUpdates: any = {
                        paidAmount: increment(docAbs),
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

            // Mark Bank Transaction as Reconciled
            await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId, "transactions", tx.id), {
              reconciled: true,
              matchedAt: new Date().toISOString(),
              reconcileType: isTpvBatch ? "tpv_batch" : reconcileMode,
              matchedDocumentId: firstDoc.id,
              matchedDocumentIds: matchedDocIds,
              matchedDocumentNumbers: matchedDocNumbers,
              matchedDocumentType: firstDoc._type,
              reconcileNotes: isTpvBatch ? `Liquidación TPV (${matchedDocIds.length} remisiones)` : undefined
            });
          }

          if (isCharge) {
            // 3. Mark the Bank Transaction document as Reconciled (charges)
            await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId, "transactions", tx.id), {
              reconciled: true,
              matchedAt: new Date().toISOString(),
              reconcileType: reconcileMode,
              matchedDocumentId: targetDocId
            });
          }
        }

        if (isCharge) {
          // 4. Update document paidAmount by incrementing it with total amount and save classification (expenses only)
          const totalAbsAmount = transactions.reduce((sum, tx) => sum + Math.abs(tx.amount), 0);
          const updates: any = {
            paidAmount: increment(totalAbsAmount)
          };

          const locationName = locations.find(l => l.id === selectedLocationId)?.name || "";
          updates.accountId = selectedExpenseOrIncomeAccountId;
          updates.accountCode = selectedAccount?.code || "";
          updates.accountName = selectedAccount?.name || "";
          updates.locationId = selectedLocationId;
          updates.locationName = locationName;
          updates.costCenterId = selectedCostCenterId || null;
          updates.vatRate = vatRate;
          updates.date = expenseDate;
          
          if (selectedDoc.items && selectedDoc.items.length > 0) {
            updates.items = selectedDoc.items.map((item: any) => ({
              ...item,
              accountId: selectedExpenseOrIncomeAccountId,
              locationId: selectedLocationId,
              costCenterId: selectedCostCenterId || null
            }));
          }

          if (selectedDoc._type === "gasto") {
            updates.expenseId = targetDocId;
            updates.linkedExpenseId = targetDocId;
          }

          if (isRecurringTemplate) {
            const numericVal = parseInt(recurringSequenceNum.split("-")[1]) || 0;
            const locationName = locations.find(l => l.id === selectedLocationId)?.name || "";
            
            const childExpenseDoc = {
              id: targetDocId,
              number: numericVal,
              documentNumber: targetDocNumber,
              date: expenseDate || new Date().toISOString().split("T")[0],
              vendorId: selectedDoc.vendorId || null,
              vendorName: selectedDoc.vendorName || "Proveedor Gasto",
              concept: selectedDoc.concept || "Pago recurrente",
              amount: totalAbsAmount,
              vatRate: vatRate !== undefined ? vatRate : (selectedDoc.vatRate || 0.16),
              locationId: selectedLocationId,
              locationName,
              accountId: selectedExpenseOrIncomeAccountId,
              accountCode: selectedAccount?.code || "",
              accountName: selectedAccount?.name || "",
              paidAmount: totalAbsAmount,
              status: "paid",
              reconciled: true,
              parentExpenseId: selectedDoc.id,
              items: [
                {
                  productId: null,
                  variantId: null,
                  productName: selectedDoc.concept || "Pago recurrente",
                  variantTitle: "",
                  quantity: 1,
                  unitCost: totalAbsAmount,
                  lineKey: "",
                  costCenterId: selectedCostCenterId || null,
                  accountId: selectedExpenseOrIncomeAccountId,
                  locationId: selectedLocationId
                }
              ],
              createdAt: new Date().toISOString(),
              createdBy: user?.email || "Sistema (Conciliación Recurrente)",
              _type: "gasto_manual"
            };

            await setDoc(doc(db, "companies", companyId, "expenses", targetDocId), childExpenseDoc);
          } else {
            const newPaid = (selectedDoc.paidAmount || 0) + totalAbsAmount;
            const totalAmt = selectedDoc.docTotal;
            if (newPaid >= totalAmt - 0.01) {
              updates.status = docCollection === "facturas" ? "cobrada" : docCollection === "remisiones" ? "pagada" : "paid";
            }
            await updateDoc(doc(db, "companies", companyId, docCollection, selectedDoc.id), updates);

            if (selectedDoc._type === "remision" && selectedDoc.orderId) {
              try {
                const orderRef = doc(db, "companies", companyId, "pedidos", selectedDoc.orderId);
                const orderSnap = await getDoc(orderRef);
                if (orderSnap.exists()) {
                  const orderData = orderSnap.data();
                  const orderPaid = (orderData.paidAmount || 0) + totalAbsAmount;
                  const orderUpdates: any = {
                    paidAmount: increment(totalAbsAmount),
                    updatedAt: new Date().toISOString()
                  };
                  if (orderPaid >= (orderData.totalAmount || 0) - 0.01) {
                    orderUpdates.status = "pagado";
                  }
                  await updateDoc(orderRef, orderUpdates);
                }
              } catch (err) {
                console.error("Error updating parent order paidAmount:", err);
              }
            }

            if (selectedDoc._type === "gasto_manual" && selectedDoc.satInvoiceId) {
              try {
                const totalAmt = selectedDoc.amount || selectedDoc.total || 0;
                const newPaid = (selectedDoc.paidAmount || 0) + totalAbsAmount;
                await updateDoc(doc(db, "companies", companyId, "expenses_inbox", selectedDoc.satInvoiceId), {
                  paidAmount: increment(totalAbsAmount),
                  status: newPaid >= totalAmt - 0.01 ? "paid" : "pending",
                  reconciled: newPaid >= totalAmt - 0.01,
                  expenseId: selectedDoc.id,
                  linkedExpenseId: selectedDoc.id
                });
              } catch (err) {
                console.warn("Could not sync linked expenses_inbox doc:", err);
              }
            }
          }

          // Continuous Learning: Record rule updates for future reconciliations
          if (isCharge && selectedExpenseOrIncomeAccountId) {
            const learningUpdates = (selectedDocConcepts && selectedDocConcepts.length > 0)
              ? selectedDocConcepts.map((item: any) => ({
                  vendorId: selectedDoc.vendorId || undefined,
                  vendorName: selectedDoc.emisorName || selectedDoc.vendorName || undefined,
                  claveProdServ: item.claveProdServ || undefined,
                  productName: item.descripcion || item.productName || undefined,
                  accountId: selectedExpenseOrIncomeAccountId,
                  costCenterId: selectedCostCenterId || null
                }))
              : [{
                  vendorId: selectedDoc.vendorId || undefined,
                  vendorName: selectedDoc.emisorName || selectedDoc.vendorName || undefined,
                  productName: selectedDoc.concept || undefined,
                  accountId: selectedExpenseOrIncomeAccountId,
                  costCenterId: selectedCostCenterId || null
                }];

            recordClassificationLearning(db, companyId, learningUpdates).catch(err => {
              console.warn("Error guardando regla de aprendizaje contable en match:", err);
            });
          }
        }

      } else if (reconcileMode === "direct") {
        // --- Option B: Register Direct Expense/Income ---
        if (!isCharge && transactions.length === 1) {
          const conflict = findPreexistenceConflict({
            preexistences,
            txAbsAmount: Math.abs(transactions[0].amount),
            txIsoDate: transactions[0].date,
            bankAccountId: accountId,
            selectedDocs: [],
            mode: "direct",
          });
          if (conflict) {
            if (conflict.kind === "already_settled" || conflict.kind === "evidence") {
              alert(conflict.message);
              setLoading(false);
              return;
            }
            if (!overridePreexistence) {
              alert(
                `${conflict.message}\n\nSi realmente corresponde a un ingreso directo distinto, activa la casilla de confirmación debajo del aviso.`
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
        if (!selectedExpenseOrIncomeAccountId) {
          alert("Por favor selecciona una clasificación contable.");
          setLoading(false);
          return;
        }

        if (isCharge) {
          if (!selectedVendorId) {
            alert("Por favor selecciona un proveedor.");
            setLoading(false);
            return;
          }
          if (!expenseDate) {
            alert("Por favor especifica la fecha del gasto.");
            setLoading(false);
            return;
          }
          if (!selectedLocationId) {
            alert("Por favor selecciona una sucursal.");
            setLoading(false);
            return;
          }
          if (!directDescription.trim()) {
            alert("Por favor ingresa una descripción para el gasto.");
            setLoading(false);
            return;
          }
        }

        const selectedAccount = accountingAccounts.find(a => a.id === selectedExpenseOrIncomeAccountId);
        const bankAccountSnap = await getDocs(collection(db, "companies", companyId, "bankAccounts"));
        const bankAccountsList = bankAccountSnap.docs.map(d => ({ id: d.id, ...d.data() } as any));
        const physicalBankAccount = bankAccountsList.find(b => b.id === accountId);
        
        const bankAccountingAccount = findBankAccountingAccount(physicalBankAccount, accountingAccountsAll);
        const bankAccountingId = bankAccountingAccount?.id;

        let expenseId = "";
        let sequenceNum = "";
        let vendorName = "Proveedor General";
        let locationName = "";

        if (isCharge) {
          expenseId = crypto.randomUUID();
          sequenceNum = await getNextSequence(companyId, "gastos");
          const numericVal = parseInt(sequenceNum.split("-")[1]) || 0;
          vendorName = vendors.find(v => v.id === selectedVendorId)?.name || "Proveedor General";
          locationName = locations.find(l => l.id === selectedLocationId)?.name || "";

          // Create Expense Record (gasto administrativo)
          const expenseDoc = {
            id: expenseId,
            number: numericVal,
            documentNumber: sequenceNum,
            date: expenseDate,
            vendorId: selectedVendorId,
            vendorName,
            concept: directDescription,
            amount: absAmount,
            vatRate,
            locationId: selectedLocationId,
            locationName,
            accountId: selectedExpenseOrIncomeAccountId,
            accountCode: selectedAccount?.code || "",
            accountName: selectedAccount?.name || "",
            costCenterId: selectedCostCenterId || null,
            paidAmount: absAmount,
            status: "paid",
            items: [
              {
                productId: null,
                variantId: null,
                productName: directDescription,
                variantTitle: "",
                quantity: 1,
                unitCost: absAmount,
                lineKey: "",
                costCenterId: selectedCostCenterId || null,
                accountId: selectedExpenseOrIncomeAccountId,
                locationId: selectedLocationId
              }
            ],
            createdAt: new Date().toISOString(),
            createdBy: user?.email || "Unknown",
            _type: "gasto_manual"
          };

          await setDoc(doc(db, "companies", companyId, "expenses", expenseId), expenseDoc);
        }

        for (const tx of transactions) {
          const txAbsAmount = Math.abs(tx.amount);
          
          if (isCharge) {
            // 1. Register Outflow
            const outflowData = {
              amount: txAbsAmount,
              date: tx.date,
              method: isCreditAccount(physicalBankAccount) ? "Tarjeta de Crédito" : "Transferencia",
              reference: tx.reference || "CONCILIACION_DIRECTA",
              documentId: expenseId,
              documentType: "gasto_manual",
              documentNumber: sequenceNum,
              providerName: vendorName,
              bankAccountId: accountId,
              expenseAccountId: selectedExpenseOrIncomeAccountId,
              createdAt: new Date().toISOString(),
            };
            await addDoc(collection(db, "companies", companyId, "outflows"), outflowData);

            // 2. Journal Entry (Póliza)
            if (physicalBankAccount && selectedAccount && bankAccountingAccount) {
              let subtotalAmount = txAbsAmount;
              let vatAmount = 0;
              const vatAccounts = accountingAccountsAll.filter(a => a.code?.startsWith("118") && a.level >= 2);
              const vatAccount = vatAccounts.length > 0 ? vatAccounts[0] : null;

              if (vatRate > 0) {
                subtotalAmount = txAbsAmount / (1 + vatRate);
                vatAmount = txAbsAmount - subtotalAmount;
              }

              const entries = [
                {
                  accountId: selectedExpenseOrIncomeAccountId,
                  accountCode: selectedAccount.code,
                  accountName: selectedAccount.name,
                  costCenterId: selectedCostCenterId || null,
                  debit: subtotalAmount,
                  credit: 0
                },
                {
                  accountId: bankAccountingId,
                  accountCode: bankAccountingAccount.code,
                  accountName: bankAccountingAccount.name,
                  debit: 0,
                  credit: txAbsAmount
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
                date: tx.date,
                description: `Clasificación directa: ${tx.concept} - ${directDescription}`,
                referenceId: tx.id,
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
                balance: increment(-txAbsAmount)
              });
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId), {
                balance: increment(-txAbsAmount)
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
              amount: txAbsAmount,
              date: tx.date,
              method: "Transferencia",
              reference: tx.reference || "CONCILIACION_DIRECTA",
              documentId: null,
              documentType: "ingreso_directo",
              documentNumber: `CONC-${tx.id.substring(0, 5)}`,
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
                  debit: txAbsAmount,
                  credit: 0
                },
                {
                  accountId: selectedExpenseOrIncomeAccountId,
                  accountCode: selectedAccount.code,
                  accountName: selectedAccount.name,
                  debit: 0,
                  credit: txAbsAmount
                }
              ];

              await addDoc(collection(db, "companies", companyId, "journal_entries"), {
                type: "ingreso",
                date: tx.date,
                description: `Conciliación de ingreso directo: ${tx.concept}`,
                referenceId: tx.id,
                referenceType: "bank_transaction_reconciliation",
                createdAt: new Date().toISOString(),
                status: "activa",
                entries
              });

              // Update Balances
              await updateDoc(doc(db, "companies", companyId, "accounts", selectedExpenseOrIncomeAccountId), {
                balance: increment(txAbsAmount)
              });
              await updateDoc(doc(db, "companies", companyId, "accounts", bankAccountingId), {
                balance: increment(txAbsAmount)
              });
              await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId), {
                balance: increment(txAbsAmount)
              });
            }
          }

          // Reconcile the Bank Transaction document
          await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId, "transactions", tx.id), {
            reconciled: true,
            matchedAt: new Date().toISOString(),
            reconcileType: reconcileMode,
            matchedDocumentId: isCharge ? expenseId : selectedExpenseOrIncomeAccountId
          });
        }

        // Continuous Learning: Record rule update for direct classification
        if (isCharge && selectedExpenseOrIncomeAccountId && (selectedVendorId || directDescription)) {
          recordClassificationLearning(db, companyId, [{
            vendorId: selectedVendorId || undefined,
            vendorName: vendorName || undefined,
            productName: directDescription || undefined,
            accountId: selectedExpenseOrIncomeAccountId,
            costCenterId: selectedCostCenterId || null
          }]).catch(err => console.warn("Error guardando regla de aprendizaje contable directo:", err));
        }
      } else if (reconcileMode === "transfer") {
        if (!selectedTargetAccountId) {
          alert("Por favor selecciona la cuenta bancaria relacionada.");
          setLoading(false);
          return;
        }
        if (!selectedTargetTxId) {
          alert("Por favor selecciona el movimiento de emparejamiento.");
          setLoading(false);
          return;
        }

        const targetTx = sortedTargetTransactions.find(t => t.id === selectedTargetTxId);
        if (!targetTx) {
          alert("No se encontró el movimiento de emparejamiento seleccionado.");
          setLoading(false);
          return;
        }

        const currentTx = transactions[0];
        const txAbsAmount = Math.abs(currentTx.amount);

        // Get accounting accounts for both bank accounts
        const currentBankAccount = bankAccounts.find(b => b.id === accountId);
        const targetBankAccount = bankAccounts.find(b => b.id === selectedTargetAccountId);

        if (!currentBankAccount || !targetBankAccount) {
          alert("Error al cargar la información de las cuentas bancarias.");
          setLoading(false);
          return;
        }

        const currentAccountingAccount = findBankAccountingAccount(currentBankAccount, accountingAccountsAll);
        const currentBankAccountingId = currentAccountingAccount?.id;
        const targetAccountingAccount = findBankAccountingAccount(targetBankAccount, accountingAccountsAll);
        const targetBankAccountingId = targetAccountingAccount?.id;

        // Mark current transaction as reconciled
        await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId, "transactions", currentTx.id), {
          reconciled: true,
          matchedAt: new Date().toISOString(),
          reconcileType: "transfer",
          matchedDocumentId: selectedTargetTxId,
          matchedAccountId: selectedTargetAccountId
        });

        // Mark target transaction as reconciled
        await updateDoc(doc(db, "companies", companyId, "bankAccounts", selectedTargetAccountId, "transactions", selectedTargetTxId), {
          reconciled: true,
          matchedAt: new Date().toISOString(),
          reconcileType: "transfer",
          matchedDocumentId: currentTx.id,
          matchedAccountId: accountId
        });

        // Adjust bank accounts and accounting account balances
        if (isCharge) {
          // Current is charge (money leaves current, enters target)
          // Current bank account: decrement balance
          await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId), {
            balance: increment(-txAbsAmount)
          });
          // Target bank account: increment balance
          await updateDoc(doc(db, "companies", companyId, "bankAccounts", selectedTargetAccountId), {
            balance: increment(txAbsAmount)
          });

          // Ledger updates
          if (currentBankAccountingId) {
            await updateDoc(doc(db, "companies", companyId, "accounts", currentBankAccountingId), {
              balance: increment(-txAbsAmount)
            });
          }
          if (targetBankAccountingId) {
            await updateDoc(doc(db, "companies", companyId, "accounts", targetBankAccountingId), {
              balance: increment(txAbsAmount)
            });
          }

          // Create Journal Entry
          if (currentAccountingAccount && targetAccountingAccount) {
            const entries = [
              {
                accountId: targetBankAccountingId,
                accountCode: targetAccountingAccount.code,
                accountName: targetAccountingAccount.name,
                debit: txAbsAmount,
                credit: 0
              },
              {
                accountId: currentBankAccountingId,
                accountCode: currentAccountingAccount.code,
                accountName: currentAccountingAccount.name,
                debit: 0,
                credit: txAbsAmount
              }
            ];

            await addDoc(collection(db, "companies", companyId, "journal_entries"), {
              type: "diario",
              date: currentTx.date,
              description: `Traspaso propio: ${currentTx.concept} -> ${targetTx.concept}`,
              referenceId: currentTx.id,
              referenceType: "bank_transfer_reconciliation",
              createdAt: new Date().toISOString(),
              status: "activa",
              entries
            });
          }
        } else {
          // Current is deposit (money enters current, leaves target)
          // Current bank account: increment balance
          await updateDoc(doc(db, "companies", companyId, "bankAccounts", accountId), {
            balance: increment(txAbsAmount)
          });
          // Target bank account: decrement balance
          await updateDoc(doc(db, "companies", companyId, "bankAccounts", selectedTargetAccountId), {
            balance: increment(-txAbsAmount)
          });

          // Ledger updates
          if (currentBankAccountingId) {
            await updateDoc(doc(db, "companies", companyId, "accounts", currentBankAccountingId), {
              balance: increment(txAbsAmount)
            });
          }
          if (targetBankAccountingId) {
            await updateDoc(doc(db, "companies", companyId, "accounts", targetBankAccountingId), {
              balance: increment(-txAbsAmount)
            });
          }

          // Create Journal Entry
          if (currentAccountingAccount && targetAccountingAccount) {
            const entries = [
              {
                accountId: currentBankAccountingId,
                accountCode: currentAccountingAccount.code,
                accountName: currentAccountingAccount.name,
                debit: txAbsAmount,
                credit: 0
              },
              {
                accountId: targetBankAccountingId,
                accountCode: targetAccountingAccount.code,
                accountName: targetAccountingAccount.name,
                debit: 0,
                credit: txAbsAmount
              }
            ];

            await addDoc(collection(db, "companies", companyId, "journal_entries"), {
              type: "diario",
              date: currentTx.date,
              description: `Traspaso propio: ${targetTx.concept} -> ${currentTx.concept}`,
              referenceId: currentTx.id,
              referenceType: "bank_transfer_reconciliation",
              createdAt: new Date().toISOString(),
              status: "activa",
              entries
            });
          }
        }
      }

      onSuccess();
    } catch (err) {
      console.error(err);
      alert("Hubo un error al conciliar el movimiento.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="bg-card border rounded-xl overflow-hidden shadow-md h-full flex flex-col animate-in fade-in slide-in-from-right-4 duration-300">
      {/* Header card info */}
      <div className="p-5 border-b bg-gradient-to-r from-slate-950 to-slate-800 text-white space-y-3 relative overflow-hidden shrink-0">
        <div className="absolute right-[-20px] top-[-20px] opacity-10">
          <Landmark className="w-32 h-32 text-white" />
        </div>
        
        {transactions.length === 1 ? (
          <>
            <div className="flex justify-between items-start z-10 relative">
              <div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="px-2 py-0.5 text-[10px] font-bold tracking-wide uppercase rounded bg-white/20 text-white">
                    {isCharge ? "Egreso / Cargo" : "Ingreso / Abono"}
                  </span>
                  {transaction.isSplitPart && (
                    <span className="px-2 py-0.5 text-[10px] font-bold tracking-wide uppercase rounded bg-amber-400/20 text-amber-200 border border-amber-400/30 flex items-center gap-1">
                      <Scissors className="w-2.5 h-2.5 text-amber-300" />
                      Parte Dividida
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-300 font-mono mt-1">{transaction.date}</p>
              </div>
              <div className="flex items-center gap-2">
                {onOpenSplitModal && !transaction.reconciled && (
                  <button 
                    type="button"
                    onClick={() => onOpenSplitModal(transaction)} 
                    className="text-xs font-semibold text-amber-200 hover:text-white bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/30 px-2.5 py-1 rounded transition-colors flex items-center gap-1.5 shadow-sm"
                    title="Dividir este movimiento en 2 o más partes"
                  >
                    <Scissors className="w-3.5 h-3.5" />
                    Dividir
                  </button>
                )}
                <button 
                  type="button"
                  onClick={onDeselect} 
                  className="text-xs font-semibold text-slate-300 hover:text-white bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded transition-colors"
                >
                  Deseleccionar
                </button>
              </div>
            </div>

            <h3 className="font-extrabold text-lg leading-tight z-10 relative line-clamp-2">
              {transaction.concept}
            </h3>

            <div className="flex justify-between items-end pt-1 z-10 relative">
              <span className="text-xs text-slate-300 font-mono">Ref: {transaction.reference || "Sin Referencia"}</span>
              <span className={`text-2xl font-black ${isCharge ? 'text-red-400' : 'text-emerald-400'}`}>
                {isCharge ? '-' : '+'}${absAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}
              </span>
            </div>
          </>
        ) : (
          <>
            <div className="flex justify-between items-start z-10 relative">
              <div>
                <span className="px-2 py-0.5 text-[10px] font-bold tracking-wide uppercase rounded bg-indigo-600 text-white">
                  {isCharge ? "Egreso Múltiple" : "Ingreso Múltiple"}
                </span>
                <p className="text-xs text-slate-300 font-mono mt-1">{transactions.length} movimientos seleccionados</p>
              </div>
              <button 
                type="button"
                onClick={onDeselect} 
                className="text-xs font-semibold text-slate-300 hover:text-white bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded transition-colors"
              >
                Cancelar Selección
              </button>
            </div>

            {/* Scrollable list of concepts */}
            <div className="bg-slate-900/50 p-2.5 rounded-lg border border-white/10 text-xs space-y-1.5 max-h-[110px] overflow-y-auto custom-scrollbar z-10 relative animate-in fade-in zoom-in-95 duration-200">
              {transactions.map(tx => (
                <div key={tx.id} className="flex justify-between items-center text-[11px] text-slate-300 gap-2 border-b border-white/5 pb-1 last:border-0 last:pb-0">
                  <span className="truncate max-w-[200px] font-medium" title={tx.concept}>{tx.concept}</span>
                  <div className="flex items-center gap-2 shrink-0 font-mono">
                    <span className="text-slate-400 text-[10px]">{tx.date}</span>
                    <span className="font-bold">${Math.abs(tx.amount).toLocaleString('es-MX', { minimumFractionDigits: 2 })}</span>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex justify-between items-end pt-1 z-10 relative">
              <span className="text-xs text-slate-300">Total Acumulado</span>
              <span className={`text-2xl font-black ${isCharge ? 'text-red-400' : 'text-emerald-400'}`}>
                {isCharge ? '-' : '+'}${absAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}
              </span>
            </div>
          </>
        )}
      </div>

      {/* Mode tabs */}
      <div className="flex flex-wrap border-b bg-slate-50 p-1.5 gap-1 shrink-0">
        <button
          type="button"
          onClick={() => { setReconcileMode("match"); setOverridePreexistence(false); }}
          className={`flex-1 min-w-[115px] py-2 px-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 ${
            reconcileMode === "match" 
              ? "bg-white shadow text-indigo-700 font-extrabold border" 
              : "text-slate-500 hover:text-slate-800 hover:bg-slate-100"
          }`}
        >
          <Receipt className="w-3.5 h-3.5 text-indigo-600" />
          Asociar Docto.
        </button>
        {!isCharge && transactions.length === 1 && (
          <>
            <button
              type="button"
              onClick={() => { setReconcileMode("link_anticipo"); setOverridePreexistence(false); }}
              className={`flex-1 min-w-[100px] py-2 px-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1 ${
                reconcileMode === "link_anticipo"
                  ? "bg-white shadow text-emerald-700 font-extrabold border"
                  : "text-slate-500 hover:text-slate-800 hover:bg-slate-100"
              }`}
            >
              <Link2 className="w-3.5 h-3.5 text-emerald-600" />
              Anticipos ({preexistences.anticipos.length})
            </button>
            <button
              type="button"
              onClick={() => { setReconcileMode("link_payment"); setOverridePreexistence(false); }}
              className={`flex-1 min-w-[95px] py-2 px-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1 ${
                reconcileMode === "link_payment"
                  ? "bg-white shadow text-blue-700 font-extrabold border"
                  : "text-slate-500 hover:text-slate-800 hover:bg-slate-100"
              }`}
            >
              <Link2 className="w-3.5 h-3.5 text-blue-600" />
              Cobros ({preexistences.payments.length})
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => { setReconcileMode("direct"); setOverridePreexistence(false); }}
          className={`flex-1 min-w-[105px] py-2 px-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 ${
            reconcileMode === "direct" 
              ? "bg-white shadow text-indigo-700 font-extrabold border" 
              : "text-slate-500 hover:text-slate-800 hover:bg-slate-100"
          }`}
        >
          <BookOpen className="w-3.5 h-3.5 text-indigo-600" />
          Directa
        </button>
        {transactions.length === 1 && (
          <button
            type="button"
            onClick={() => { setReconcileMode("transfer"); setOverridePreexistence(false); }}
            className={`flex-1 min-w-[105px] py-2 px-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 ${
              reconcileMode === "transfer" 
                ? "bg-white shadow text-indigo-700 font-extrabold border" 
                : "text-slate-500 hover:text-slate-800 hover:bg-slate-100"
            }`}
          >
            <ArrowRightLeft className="w-3.5 h-3.5 text-indigo-600" />
            Traspaso
          </button>
        )}
      </div>

      {/* Form content */}
      <form onSubmit={handleReconcile} className="flex-1 overflow-y-auto p-5 flex flex-col justify-between space-y-6">
        
        {/* Dynamic Contextual AI Suggestion Banner */}
        {transactions.length === 1 && (() => {
          const currentTx = transactions[0] as any;
          const conceptLower = (currentTx.concept || "").toLowerCase();
          const isTransferConcept = conceptLower.includes("traspas") || currentTx.aiSuggestedAction === "REVIEW_TRANSFER";
          const exactTransferMatch = sortedTargetTransactions.find(t => t.isExactAmount);

          if (reconcileMode === "transfer") {
            if (exactTransferMatch) {
              const targetAccName = bankAccounts.find(b => b.id === selectedTargetAccountId)?.name || "la cuenta destino";
              return (
                <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3.5 text-emerald-950 text-xs space-y-1 shadow-sm animate-in fade-in">
                  <div className="flex items-center gap-1.5 font-bold text-emerald-800">
                    <Sparkles className="w-4 h-4 text-emerald-600" />
                    <span>Sugerencia del Agente Conciliador IA</span>
                    <span className="ml-auto text-[10px] bg-emerald-200 text-emerald-900 px-2 py-0.5 rounded-full font-extrabold">
                      Coincidencia 100%
                    </span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-emerald-800">
                    <strong>Traspaso propio identificado:</strong> Hemos encontrado el movimiento recíproco correspondiente en <strong>{targetAccName}</strong> por el monto exacto de ${absAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}. Se ha preseleccionado para su conciliación directa.
                  </p>
                </div>
              );
            }

            return (
              <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-3.5 text-indigo-950 text-xs space-y-1 shadow-sm">
                <div className="flex items-center gap-1.5 font-bold text-indigo-800">
                  <ArrowRightLeft className="w-4 h-4 text-indigo-600" />
                  <span>Conciliación de Traspaso Propio</span>
                </div>
                <p className="text-[11px] leading-relaxed text-indigo-700">
                  Selecciona la cuenta bancaria de contraparte y el movimiento correspondiente para generar la póliza contable de traspaso entre cuentas.
                </p>
              </div>
            );
          }

          // Si estamos en modo "match" o "direct" pero el movimiento es claramente un traspaso
          if (isTransferConcept) {
            return (
              <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-3.5 text-indigo-950 text-xs space-y-1.5 shadow-sm animate-in fade-in">
                <div className="flex items-center gap-1.5 font-bold text-indigo-800">
                  <ArrowRightLeft className="w-4 h-4 text-indigo-600" />
                  <span>Sugerencia del Agente Conciliador IA</span>
                  <span className="ml-auto text-[10px] bg-indigo-200 text-indigo-900 px-2 py-0.5 rounded-full font-extrabold">
                    Traspaso Detectado
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-indigo-800">
                  Este movimiento bancario corresponde a una transferencia o traspaso entre cuentas. Te sugerimos conciliarlo en la pestaña{" "}
                  <button
                    type="button"
                    onClick={() => setReconcileMode("transfer")}
                    className="underline font-black text-indigo-700 hover:text-indigo-900 cursor-pointer"
                  >
                    &quot;Traspaso Propio&quot;
                  </button>{" "}
                  para emparejarlo con su contraparte sin requerir factura de proveedor.
                </p>
              </div>
            );
          }

          // Caso estándar: sugerencia de factura / revisión manual para egresos regulares
          if (currentTx.aiReasoning || currentTx.requiresHumanReview) {
            return (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-amber-900 text-xs space-y-1 shadow-sm">
                <div className="flex items-center gap-1.5 font-bold text-amber-800">
                  <Sparkles className="w-4 h-4 text-amber-600 animate-pulse" />
                  <span>Sugerencia del Agente Conciliador IA</span>
                  {currentTx.aiConfidenceScore && (
                    <span className="ml-auto text-[10px] bg-amber-200 text-amber-900 px-1.5 py-0.5 rounded-full font-extrabold">
                      Confianza: {Math.round((currentTx.aiConfidenceScore || 0) * 100)}%
                    </span>
                  )}
                </div>
                <p className="text-[11px] leading-relaxed">
                  {currentTx.aiReasoning || "El movimiento fue evaluado por la IA y requiere confirmación manual."}
                </p>
              </div>
            );
          }

          return null;
        })()}

        {/* Evidences Info & Preexistence Conflict Guard Banner */}
        {!isCharge && transactions.length === 1 && preexistences.evidences.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-900 space-y-1">
            <div className="flex items-center gap-1.5 font-extrabold">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              Evidencia(s) de pago relacionadas ({preexistences.evidences.length})
            </div>
            {preexistences.evidences.slice(0, 3).map((ev) => (
              <p key={ev.id} className="text-[11px] text-amber-800 leading-snug">
                • {ev.clientName} — ${ev.amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} ({ev.status === "available" ? "Disponible: convertir primero a Anticipo en el ERP antes de aplicar como pago" : `Vinculada a ${ev.linkedTo?.anticipoFolio || "anticipo"}`}).
              </p>
            ))}
          </div>
        )}

        {!isCharge && transactions.length === 1 && (reconcileMode === "match" || reconcileMode === "direct") && (() => {
          const activeConflict = findPreexistenceConflict({
            preexistences,
            txAbsAmount: Math.abs(transactions[0].amount),
            txIsoDate: transactions[0].date,
            bankAccountId: accountId,
            selectedDocs: reconcileMode === "match" ? selectedDocsList : [],
            mode: reconcileMode,
          });
          if (!activeConflict) return null;
          return (
            <div className={`border rounded-xl p-3.5 text-xs space-y-2 ${activeConflict.kind === "already_settled" || activeConflict.kind === "evidence" ? "bg-red-50 border-red-200 text-red-900" : "bg-indigo-50 border-indigo-200 text-indigo-950"}`}>
              <p className="font-extrabold flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 shrink-0" />
                {activeConflict.title}
              </p>
              <p className="text-[11px] whitespace-pre-line leading-relaxed">{activeConflict.message}</p>
              {(activeConflict.kind === "anticipo" || activeConflict.kind === "payment") && (
                <div className="flex flex-col gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-[11px] bg-white w-fit"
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
          );
        })()}

        {reconcileMode === "link_anticipo" ? (
          <div className="space-y-4">
            <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
              <Link2 className="w-4 h-4 text-emerald-600" />
              Anticipo Preexistente sin Conciliar *
            </label>
            {preexistences.anticipos.length === 0 ? (
              <div className="text-center py-8 border border-dashed rounded-lg bg-slate-50 text-slate-500 space-y-1.5 px-4">
                <AlertCircle className="w-7 h-7 mx-auto text-slate-400" />
                <p className="text-xs font-semibold">No se detectaron anticipos preexistentes coincidentes sin conciliar.</p>
              </div>
            ) : (
              <>
                <select
                  value={selectedAnticipoId}
                  onChange={(e) => setSelectedAnticipoId(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus-visible:outline-none"
                  required
                >
                  <option value="" disabled>Selecciona el anticipo...</option>
                  {preexistences.anticipos.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.folioStr} • {a.clientName} — Total: ${a.amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} (Saldo: ${a.balance.toLocaleString('es-MX', { minimumFractionDigits: 2 })} | {a.status})
                    </option>
                  ))}
                </select>
                {(() => {
                  const selAnt = preexistences.anticipos.find((a) => a.id === selectedAnticipoId);
                  if (!selAnt) return null;
                  return (
                    <div className="space-y-3">
                      {selAnt.balance > 0.01 && sortedAndMatchedDocs.length > 0 && (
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
                            {sortedAndMatchedDocs
                              .filter((d) => !selAnt.clientId || !d.clientId || d.clientId === selAnt.clientId)
                              .map((d) => {
                                const num = d.remissionNumber || d.invoiceNumber || d.folio || d.id;
                                return (
                                  <option key={d.id} value={d.id}>
                                    {d.clientName} - #{num} (Pendiente: ${Number(d.docOutstanding || 0).toLocaleString('es-MX', { minimumFractionDigits: 2 })})
                                  </option>
                                );
                              })}
                          </select>
                        </div>
                      )}
                      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-xs text-emerald-900 space-y-1">
                        <p className="font-bold">
                          {selAnt.folioStr} ({selAnt.clientName}) — {selAnt.balance <= 0.01 ? "Anticipo ya aplicado ($0.00 saldo)" : `Saldo disponible: $${selAnt.balance.toLocaleString('es-MX', { minimumFractionDigits: 2 })}`}
                        </p>
                        <p className="text-[11px] text-emerald-800 leading-relaxed">
                          {selAnt.balance <= 0.01
                            ? "Vinculará este abono con el anticipo, sus pagos y remisiones cubiertas sin crear ingresos ni cobros duplicados."
                            : "Vinculará este abono al anticipo preexistente (y aplicará su saldo si elegiste un documento) sin duplicar el registro en bancos."}
                        </p>
                      </div>
                    </div>
                  );
                })()}
              </>
            )}
          </div>
        ) : reconcileMode === "link_payment" ? (
          <div className="space-y-4">
            <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
              <Link2 className="w-4 h-4 text-blue-600" />
              Cobro Preexistente en ERP sin Conciliar *
            </label>
            {preexistences.payments.length === 0 ? (
              <div className="text-center py-8 border border-dashed rounded-lg bg-slate-50 text-slate-500 space-y-1.5 px-4">
                <AlertCircle className="w-7 h-7 mx-auto text-slate-400" />
                <p className="text-xs font-semibold">No se detectaron cobros preexistentes pendientes de vincular.</p>
              </div>
            ) : (
              <>
                <select
                  value={selectedExistingPaymentId}
                  onChange={(e) => setSelectedExistingPaymentId(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus-visible:outline-none"
                  required
                >
                  <option value="" disabled>Selecciona el cobro preexistente...</option>
                  {preexistences.payments.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.clientName} • #{p.documentNumber} — ${p.amount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} ({p.date || "S/F"})
                    </option>
                  ))}
                </select>
                <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 text-xs text-blue-900">
                  <p className="text-[11px] leading-relaxed">
                    Enlazará este movimiento bancario con el pago ya registrado en el ERP y marcará su documento como conciliado sin duplicar el cobro.
                  </p>
                </div>
              </>
            )}
          </div>
        ) : reconcileMode === "match" ? (
          <div className="space-y-4">
            <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
              <Receipt className="w-4 h-4 text-indigo-600" />
              Selecciona el documento pendiente *
            </label>

            {sortedAndMatchedDocs.length === 0 ? (
              <div className="text-center py-10 border border-dashed rounded-lg bg-slate-50 text-slate-500 space-y-2">
                <AlertCircle className="w-8 h-8 mx-auto text-slate-400" />
                <p className="text-xs font-semibold">No hay documentos pendientes.</p>
                <p className="text-[11px] text-slate-400">
                  {isCharge 
                    ? "Registra egresos recibidos o manuales para poder asociar este cargo." 
                    : "Emite facturas o remisiones pendientes de cobro para asociar este abono."}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {/* TPV Batch Detection Banner */}
                {tpvBatchSuggestion && (
                  <div className="bg-gradient-to-r from-purple-50 to-indigo-50 border border-purple-200 text-purple-900 rounded-xl p-3.5 text-xs space-y-2 animate-in zoom-in-95 shadow-sm">
                    <div className="flex items-start gap-2.5">
                      <Sparkles className="w-5 h-5 text-purple-600 shrink-0 mt-0.5" />
                      <div className="flex-1">
                        <div className="flex items-center justify-between">
                          <p className="font-extrabold text-purple-950 flex items-center gap-1.5">
                            ¡Lote de Tarjetas TPV Sugerido Encontrado!
                          </p>
                          <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-purple-200/80 text-purple-800">
                            {tpvBatchSuggestion.docs.length} {tpvBatchSuggestion.docs.length === 1 ? "Remisión" : "Remisiones"}
                          </span>
                        </div>
                        <p className="text-[11px] text-purple-800 mt-1 leading-relaxed">
                          El depósito bancario de <strong>${absAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}</strong> coincide exactamente con {tpvBatchSuggestion.docs.length === 1 ? "la remisión pagada con tarjeta en mostrador" : `la suma de ${tpvBatchSuggestion.docs.length} remisiones pagadas con tarjeta`}. Se han preseleccionado automáticamente.
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {/* Highlight exact single match (if not TPV combo) */}
                {!tpvBatchSuggestion && sortedAndMatchedDocs.find(d => d.isExactMatch) && (
                  <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg p-3 text-xs flex items-start gap-2.5 animate-in zoom-in-95">
                    <Sparkles className="w-4.5 h-4.5 text-emerald-600 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-extrabold flex items-center gap-1.5 text-emerald-900">
                        ¡Coincidencia Sugerida Encontrada!
                      </p>
                      <p className="text-[11px] text-emerald-700 mt-0.5">
                        Hemos detectado un documento pendiente con el monto exacto de ${absAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}. Se ha seleccionado automáticamente para facilitar tu conciliación.
                      </p>
                    </div>
                  </div>
                )}

                <SearchableSelect
                  label={!isCharge ? "Buscar y Agregar Documentos / Remisiones al Lote" : "Seleccionar Documento Pendiente"}
                  placeholder="Busca por cliente/proveedor, folio, total..."
                  items={searchableDocs}
                  selectedId={selectedDocId}
                  onSelect={handleSelectDoc}
                  required={selectedDocsList.length === 0}
                />

                {/* Multi-document Batch Summary & Cuadre Bar */}
                {selectedDocsList.length > 0 && (
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 shadow-sm space-y-3 animate-in fade-in duration-200">
                    <div className="flex items-center justify-between pb-2 border-b border-slate-200">
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-black uppercase tracking-wider text-slate-500">
                          {selectedDocsList.length > 1 ? `Lote Seleccionado (${selectedDocsList.length} docs)` : "Documento Seleccionado"}
                        </span>
                        {isExactCuadre ? (
                          <span className="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 flex items-center gap-1">
                            <Check className="w-3 h-3" /> Cuadre 100%
                          </span>
                        ) : (
                          <span className="text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
                            Dif: ${docsDiff.toLocaleString('es-MX', { minimumFractionDigits: 2 })}
                          </span>
                        )}
                      </div>
                      {selectedDocsList.length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedDocIds([]);
                            setSelectedDocId("");
                          }}
                          className="text-[10px] text-slate-400 hover:text-red-600 font-bold"
                        >
                          Quitar todos
                        </button>
                      )}
                    </div>

                    {/* Chips / Cards for each selected doc */}
                    <div className="space-y-1.5 max-h-[160px] overflow-y-auto pr-1">
                      {selectedDocsList.map((docItem: any) => {
                        const isTpv = docItem._type === "remision" && docItem.isTpvSale;
                        const docNum = docItem.remissionNumber || docItem.documentNumber || docItem.invoiceNumber || docItem.folio || docItem.id;
                        const docVal = docItem.cardAmount || docItem.docOutstanding || docItem.docTotal || 0;
                        const partner = docItem.clientName || docItem.vendorName || docItem.emisorName || "Cliente";

                        return (
                          <div 
                            key={docItem.id}
                            className="flex items-center justify-between p-2 rounded-lg bg-white border border-slate-200 text-xs hover:border-slate-300 transition-all"
                          >
                            <div className="flex items-center gap-2 min-w-0 pr-2">
                              <span className={`text-[9px] font-black uppercase px-1.5 py-0.5 rounded ${
                                isTpv 
                                  ? "bg-purple-100 text-purple-800" 
                                  : docItem._type === "remision" 
                                  ? "bg-blue-100 text-blue-800"
                                  : "bg-emerald-100 text-emerald-800"
                              }`}>
                                {isTpv ? "TPV" : docItem._type === "remision" ? "REM" : "FAC"}
                              </span>
                              <div className="min-w-0">
                                <p className="font-bold text-slate-800 truncate text-[11px] leading-tight">
                                  #{docNum} • {partner}
                                </p>
                                <p className="text-[10px] text-slate-400">
                                  {docItem.docDateStr || docItem.date || "Fecha N/A"}
                                </p>
                              </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="font-mono font-extrabold text-slate-900 text-xs">
                                ${docVal.toLocaleString('es-MX', { minimumFractionDigits: 2 })}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleRemoveDoc(docItem.id)}
                                className="w-5 h-5 rounded flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                                title="Quitar de la selección"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Live Cuadre Totals */}
                    <div className="pt-2 border-t border-slate-200 space-y-1.5 text-xs">
                      <div className="flex justify-between items-center text-slate-600">
                        <span>Depósito Banco:</span>
                        <span className="font-mono font-extrabold text-slate-900">
                          ${absAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}
                        </span>
                      </div>
                      <div className="flex justify-between items-center text-slate-600">
                        <span>Suma Documentos:</span>
                        <span className="font-mono font-extrabold text-indigo-600">
                          ${selectedDocsTotal.toLocaleString('es-MX', { minimumFractionDigits: 2 })}
                        </span>
                      </div>
                      <div className={`flex justify-between items-center pt-1 border-t border-dashed font-bold ${
                        isExactCuadre ? "text-emerald-700" : "text-amber-700"
                      }`}>
                        <span>{isExactCuadre ? "Diferencia (Cuadrado):" : "Diferencia Pendiente:"}</span>
                        <span className="font-mono">
                          {isExactCuadre ? "$0.00" : `$${docsDiff.toLocaleString('es-MX', { minimumFractionDigits: 2 })}`}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Details box for single non-TPV document (e.g. expenses with concept breakdown) */}
                {selectedDoc && selectedDocsList.length === 1 && !selectedDoc.isTpvSale && (
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 shadow-sm space-y-3 animate-in fade-in duration-200 mt-2">
                    <div className="flex justify-between items-start border-b border-slate-200 pb-2.5">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                            Documento Seleccionado
                          </span>
                          <span className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded-full uppercase ${
                            selectedDoc._type === "factura" 
                              ? "bg-emerald-100 text-emerald-800" 
                              : selectedDoc._type === "remision"
                              ? "bg-purple-100 text-purple-800"
                              : "bg-blue-100 text-blue-800"
                          }`}>
                            {selectedDoc._type === "factura" ? "Factura emit." : selectedDoc._type === "remision" ? "Remisión de Venta" : "Gasto / Compra"}
                          </span>
                        </div>
                        <p className="text-xs font-black text-slate-800 mt-0.5">
                          {selectedDoc.vendorName || selectedDoc.emisorName || selectedDoc.clientName || "Proveedor/Cliente"}
                        </p>
                      </div>
                      <div className="text-right">
                        <span className="text-xs font-mono font-extrabold text-indigo-600 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-lg">
                          #{selectedDoc.remissionNumber || selectedDoc.invoiceNumber || selectedDoc.folio || selectedDoc.uuid?.substring(0, 8) || selectedDoc.id}
                        </span>
                        {(selectedDoc.docDateStr || selectedDoc.date) && (
                          <span className="block text-[10px] font-bold text-slate-500 mt-1">
                            {selectedDoc.docDateStr || selectedDoc.date}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Items list */}
                    <div className="space-y-2 max-h-[140px] overflow-y-auto pr-1">
                      {selectedDocConcepts.length > 0 ? (
                        selectedDocConcepts.map((item: any, idx: number) => {
                          return (
                            <div key={idx} className="flex justify-between items-start text-xs pb-2 border-b border-slate-100 last:border-0 last:pb-0 gap-3">
                              <div className="flex-1 min-w-0">
                                <p className="font-bold text-slate-800 truncate" title={item.descripcion}>
                                  {item.descripcion}
                                </p>
                                {(item.claveProdServ || item.variantTitle) && (
                                  <p className="text-[10px] text-slate-400 font-medium">
                                    {item.variantTitle ? item.variantTitle : `Clave: ${item.claveProdServ}`}
                                  </p>
                                )}
                              </div>
                              <div className="text-right shrink-0 font-mono text-[11px] text-slate-500">
                                <span>{item.cantidad} x ${item.valorUnitario.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                <span className="block font-black text-slate-700">${item.importe.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                              </div>
                            </div>
                          );
                        })
                      ) : (
                        <div className="flex justify-between items-center text-xs text-slate-600 py-1">
                          <span className="font-medium">{selectedDoc.concept || "Concepto general"}</span>
                          <span className="font-mono font-bold">${(selectedDoc.docTotal || selectedDoc.amount || 0).toLocaleString('es-MX', { minimumFractionDigits: 2 })}</span>
                        </div>
                      )}
                    </div>

                    {/* Totals */}
                    <div className="border-t border-slate-200 pt-2.5 flex justify-between items-center font-bold text-slate-800 text-xs">
                      <span>Total del Documento</span>
                      <span className="font-mono text-sm text-slate-900">${(selectedDoc.docTotal || selectedDoc.amount || 0).toLocaleString('es-MX', { minimumFractionDigits: 2 })}</span>
                    </div>
                  </div>
                )}

                {/* Classification controls for matched charges */}
                {isCharge && selectedDocId && (
                  <div className="space-y-4 border-t pt-4 mt-4 animate-in fade-in duration-300">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-bold text-indigo-950 uppercase tracking-wider">
                        Datos de Clasificación del Gasto
                      </p>
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 shadow-2xs">
                        <Sparkles className="w-2.5 h-2.5 text-emerald-500" />
                        Precarga Inteligente
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <label className="text-xs font-bold text-slate-600">
                          Fecha del Gasto *
                        </label>
                        <input
                          type="date"
                          value={expenseDate}
                          onChange={(e) => setExpenseDate(e.target.value)}
                          className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none"
                          required
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-xs font-bold text-slate-600">
                          Sucursal *
                        </label>
                        <select
                          value={selectedLocationId}
                          onChange={(e) => setSelectedLocationId(e.target.value)}
                          className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none"
                          required
                        >
                          <option value="" disabled>Selecciona sucursal...</option>
                          {locations.map((l) => (
                            <option key={l.id} value={l.id}>
                              {l.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <label className="text-xs font-bold text-slate-600">
                          IVA Incluido *
                        </label>
                        <select
                          value={vatRate}
                          onChange={(e) => setVatRate(Number(e.target.value))}
                          className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none"
                          required
                        >
                          <option value={0.16}>16% (General)</option>
                          <option value={0.08}>8% (Frontera)</option>
                          <option value={0}>0% / Exento</option>
                        </select>
                      </div>
                    </div>

                    <SearchableSelect
                      label="Cuenta Contable"
                      placeholder="Selecciona cuenta..."
                      items={searchableAccounts}
                      selectedId={selectedExpenseOrIncomeAccountId}
                      onSelect={setSelectedExpenseOrIncomeAccountId}
                      required
                    />

                    <SearchableSelect
                      label="Centro de Costos"
                      placeholder="Ninguno / General"
                      items={searchableCostCenters}
                      selectedId={selectedCostCenterId}
                      onSelect={setSelectedCostCenterId}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        ) : reconcileMode === "direct" ? (
          <div className="space-y-4 animate-in fade-in duration-300">
            {isCharge ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-slate-600">
                      Fecha de Gasto *
                    </label>
                    <input
                      type="date"
                      value={expenseDate}
                      onChange={(e) => setExpenseDate(e.target.value)}
                      className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none"
                      required
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-slate-600">
                      Sucursal *
                    </label>
                    <select
                      value={selectedLocationId}
                      onChange={(e) => setSelectedLocationId(e.target.value)}
                      className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none"
                      required
                    >
                      <option value="" disabled>Selecciona sucursal...</option>
                      {locations.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <SearchableSelect
                  label="Proveedor"
                  placeholder="Selecciona proveedor..."
                  items={searchableVendors}
                  selectedId={selectedVendorId}
                  onSelect={setSelectedVendorId}
                  required
                />

                <div className="grid grid-cols-2 gap-3">
                  <SearchableSelect
                    label="Cuenta Contable"
                    placeholder="Selecciona cuenta..."
                    items={searchableAccounts}
                    selectedId={selectedExpenseOrIncomeAccountId}
                    onSelect={setSelectedExpenseOrIncomeAccountId}
                    required
                  />

                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-slate-600">
                      IVA Incluido *
                    </label>
                    <select
                      value={vatRate}
                      onChange={(e) => setVatRate(Number(e.target.value))}
                      className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none"
                      required
                    >
                      <option value={0.16}>16% (General)</option>
                      <option value={0.08}>8% (Frontera)</option>
                      <option value={0}>0% / Exento</option>
                    </select>
                  </div>
                </div>

                <SearchableSelect
                  label="Centro de Costos"
                  placeholder="Ninguno / General"
                  items={searchableCostCenters}
                  selectedId={selectedCostCenterId}
                  onSelect={setSelectedCostCenterId}
                />

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-600">
                    Descripción / Concepto *
                  </label>
                  <input
                    type="text"
                    value={directDescription}
                    onChange={(e) => setDirectDescription(e.target.value)}
                    placeholder="Descripción del gasto..."
                    className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none"
                    required
                  />
                </div>
              </>
            ) : (
              <>
                <SearchableSelect
                  label="Clasificación Contable"
                  placeholder="Selecciona la cuenta de clasificación..."
                  items={searchableAccounts}
                  selectedId={selectedExpenseOrIncomeAccountId}
                  onSelect={setSelectedExpenseOrIncomeAccountId}
                  required
                />
              </>
            )}

            <div className="bg-slate-50 border rounded-lg p-3 text-xs text-slate-600 space-y-1">
              <p className="font-semibold text-slate-700">Póliza y Gasto Automático:</p>
              <p className="text-[11px] leading-relaxed">
                Al conciliar directamente, el sistema creará el documento de Gasto administrativo (con estado Pagado) y registrará los egresos correspondientes. También se generarán las pólizas contables automáticas.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-4 animate-in fade-in duration-300">
            {/* Traspaso Propio (transfer) Form */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
                <ArrowRightLeft className="w-4 h-4 text-indigo-600" />
                {isCharge ? "Banco Destino *" : "Banco Origen *"}
              </label>
              <select
                value={selectedTargetAccountId}
                onChange={(e) => setSelectedTargetAccountId(e.target.value)}
                className="flex h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-xs shadow-sm focus:ring-2 focus:ring-primary outline-none"
                required
              >
                <option value="" disabled>Selecciona la cuenta bancaria relacionada...</option>
                {bankAccounts.filter(b => b.id !== accountId).map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name} ({acc.currency})
                  </option>
                ))}
              </select>
            </div>

            {selectedTargetAccountId && (
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-600 flex items-center gap-1.5">
                  <Landmark className="w-4 h-4 text-indigo-600" />
                  Movimiento de Emparejamiento *
                </label>
                {sortedTargetTransactions.length === 0 ? (
                  <div className="p-4 border rounded-lg bg-slate-50 text-slate-500 text-center text-xs space-y-1">
                    <AlertCircle className="w-6 h-6 mx-auto text-slate-400" />
                    <p className="font-semibold">No se encontraron movimientos no conciliados.</p>
                    <p className="text-[10px] text-slate-400">
                      Carga el estado de cuenta del otro banco para conciliar el traspaso. Debe ser un movimiento de signo opuesto.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <SearchableSelect
                      label="Selecciona el movimiento correspondiente"
                      placeholder="Busca por concepto, fecha o monto..."
                      items={searchableTargetTransactions}
                      selectedId={selectedTargetTxId}
                      onSelect={setSelectedTargetTxId}
                      required
                    />

                    {sortedTargetTransactions.find(t => t.isExactAmount) && (
                      <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg p-3 text-xs flex items-start gap-2.5 animate-in zoom-in-95">
                        <Sparkles className="w-4.5 h-4.5 text-emerald-600 shrink-0 mt-0.5" />
                        <div>
                          <p className="font-extrabold flex items-center gap-1.5 text-emerald-900">
                            ¡Coincidencia de Traspaso Encontrada!
                          </p>
                          <p className="text-[11px] text-emerald-700 mt-0.5">
                            Hemos encontrado un movimiento en el banco seleccionado con el monto opuesto exacto de ${absAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })}. Se ha preseleccionado de forma sugerida.
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="bg-slate-50 border rounded-lg p-3 text-xs text-slate-600 space-y-1">
              <p className="font-semibold text-slate-700">Póliza de Traspaso y Saldos:</p>
              <p className="text-[11px] leading-relaxed">
                Al conciliar el traspaso propio, el sistema marcará ambos movimientos como conciliados y creará una póliza contable de diario traspasando los fondos entre las cuentas de ambos bancos.
              </p>
            </div>
          </div>
        )}

        {/* Action Button */}
        <div className="pt-4 border-t flex flex-col gap-2 shrink-0">
          <Button 
            type="submit" 
            className="w-full h-11 bg-indigo-600 hover:bg-indigo-700 text-white font-extrabold text-sm shadow-md transition-all flex items-center justify-center gap-2"
            disabled={loading || (reconcileMode === "match" && (sortedAndMatchedDocs.length === 0 || selectedDocsList.length === 0)) || (reconcileMode === "link_anticipo" && !selectedAnticipoId) || (reconcileMode === "link_payment" && !selectedExistingPaymentId) || (reconcileMode === "transfer" && (!selectedTargetAccountId || !selectedTargetTxId))}
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Conciliando Movimiento...
              </>
            ) : (
              <>
                <FileCheck className="w-4 h-4" />
                Conciliar Movimiento
              </>
            )}
          </Button>
        </div>
      </form>
    </div>
  );
}

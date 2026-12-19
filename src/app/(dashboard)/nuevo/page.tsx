"use client";

import React, { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Camera, Image as ImageIcon, Loader2, Search, CheckCircle2, AlertCircle, Building2, Calendar, Check, X, ShieldCheck, Lock } from "lucide-react";
import { ref, uploadBytes, getDownloadURL } from "firebase/storage";
import { collection, addDoc, serverTimestamp, query as firestoreQuery, orderBy, limit, getDocs, getDoc, where, onSnapshot, doc, updateDoc, increment } from "firebase/firestore";
import { PaymentEvidencePickerModal } from "@/components/evidencias-pago/PaymentEvidencePickerModal";
import { EvidencePreview } from "@/components/evidencias-pago/EvidencePreview";
import {
  isSupportedEvidenceFile,
  isPdfEvidence,
  getEvidenceFileType,
  getEvidenceMimeType,
} from "@/lib/utils/evidenceFile";
import { db, storage } from "@/lib/firebase/client";
import { useAuth } from "@/context/AuthContext";
import { formatMoney } from "@/lib/utils";
import { formatDateDDMMYY, normalizeDate } from "@/lib/services/bankTransactionMatcher";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toValidIsoDate(raw: unknown): string {
  const norm = normalizeDate(raw, "");
  return ISO_DATE_RE.test(norm) ? norm : "";
}

function formatBankTxOptionDate(raw: unknown): string {
  const validIso = toValidIsoDate(raw);
  if (validIso) {
    return formatDateDDMMYY(validIso);
  }
  const clean = raw !== undefined && raw !== null ? String(raw).replace(/,+$/, "").trim() : "";
  return clean ? `[Sin fecha: ${clean}]` : "[Sin fecha]";
}

const PAYMENT_TERMS = [
  { id: "1", name: "Efectivo" },
  { id: "2", name: "Cheque" },
  { id: "3", name: "Transferencia Electrónica" },
  { id: "4", name: "Tarjeta de Crédito" },
  { id: "5", name: "Tarjeta de Débito" }
];

export default function NuevoAnticipoPage() {
  const { user, companyId } = useAuth();
  const router = useRouter();
  
  const [query, setQuery] = useState("");
  const [clients, setClients] = useState<any[]>([]);
  const [selectedClient, setSelectedClient] = useState<any | null>(null);
  
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [receivedAt, setReceivedAt] = useState(new Date().toISOString().split("T")[0]);

  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [selectedEvidence, setSelectedEvidence] = useState<any | null>(null);
  const [isPickerModalOpen, setIsPickerModalOpen] = useState(false);
  
  const [clientEvidences, setClientEvidences] = useState<any[]>([]);
  const [loadingEvidences, setLoadingEvidences] = useState(false);

  const [bankAccounts, setBankAccounts] = useState<any[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [selectedPaymentTerm, setSelectedPaymentTerm] = useState("3");
  
  const [isSearching, setIsSearching] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Reconciliation states
  const [unreconciledTransactions, setUnreconciledTransactions] = useState<any[]>([]);
  const [selectedTransactionId, setSelectedTransactionId] = useState<string>("manual");

  useEffect(() => {
    if (!companyId) return;
    const fetchAccounts = async () => {
      try {
        const q = firestoreQuery(collection(db, "companies", companyId, "bankAccounts"));
        const snapshot = await getDocs(q);
        const data = snapshot.docs.map(doc => ({ id: doc.id, name: doc.data().Name || doc.data().name || "Cuenta sin nombre" }));
        setBankAccounts(data);
        if (data && data.length > 0) setSelectedAccountId(data[0].id);
      } catch (error) {
        console.error("Error loading bank accounts:", error);
      }
    };
    fetchAccounts();
  }, [companyId]);

  // Cargar evidencias disponibles cuando se selecciona un cliente
  useEffect(() => {
    if (!companyId || !selectedClient?.id) {
      setClientEvidences([]);
      setLoadingEvidences(false);
      return;
    }

    setLoadingEvidences(true);
    const qEv = firestoreQuery(
      collection(db, "companies", companyId, "payment_evidences"),
      where("status", "==", "available"),
      where("clientId", "==", selectedClient.id)
    );

    const unsubscribe = onSnapshot(qEv, (snap) => {
      const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      list.sort((a: any, b: any) => {
        const diff = Number(Boolean(b.confirmed)) - Number(Boolean(a.confirmed));
        if (diff !== 0) return diff;
        return (b.date || "").localeCompare(a.date || "");
      });
      setClientEvidences(list);
      setLoadingEvidences(false);
    }, (err) => {
      console.error("Error loading client evidences:", err);
      setLoadingEvidences(false);
    });

    return () => unsubscribe();
  }, [companyId, selectedClient?.id]);

  // Fetch unreconciled transactions when account changes
  useEffect(() => {
    if (!companyId || !selectedAccountId) {
      setUnreconciledTransactions([]);
      return;
    }

    const q = firestoreQuery(
      collection(db, "companies", companyId, "bankAccounts", selectedAccountId, "transactions"),
      orderBy("date", "desc")
    );

    const unsubscribe = onSnapshot(q, (snap) => {
      const txs = snap.docs.map(d => ({ id: d.id, ...d.data() } as any));
      const filtered = txs
        .filter(t => Number(t.amount) > 0 && !t.reconciled)
        .sort((a, b) => {
          const isoA = toValidIsoDate(a.date);
          const isoB = toValidIsoDate(b.date);
          if (isoA && isoB) return isoB.localeCompare(isoA);
          if (isoA && !isoB) return -1;
          if (!isoA && isoB) return 1;
          return 0;
        });
      setUnreconciledTransactions(filtered);
    }, (error) => {
      console.error("Error loading transactions:", error);
    });

    return () => unsubscribe();
  }, [companyId, selectedAccountId]);

  // Auto-fill when a transaction is selected
  useEffect(() => {
    if (selectedTransactionId && selectedTransactionId !== "manual") {
      const matchedTx = unreconciledTransactions.find(t => t.id === selectedTransactionId);
      if (matchedTx) {
        if (matchedTx.reference) setReference(matchedTx.reference);
        const validDate = toValidIsoDate(matchedTx.date);
        if (validDate) setReceivedAt(validDate);
        if (matchedTx.amount) setAmount(String(matchedTx.amount));
      }
    }
  }, [selectedTransactionId, unreconciledTransactions]);

  const handleSearch = async () => {
    if (!query || !companyId) return;
    setIsSearching(true);
    try {
      const q = firestoreQuery(collection(db, "companies", companyId, "clients"));
      const snapshot = await getDocs(q);
      const allClients = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as any));
      
      const searchTerm = query.toLowerCase();
      const results = allClients.filter(c => {
        const nameVal = (c.LegalName || c.CommercialName || c.ClientName || c.legalName || c.name || c.razonSocial || "").toLowerCase();
        const rfcVal = (c.RFC || c.rfc || "").toLowerCase();
        const emailVal = (c.Email || c.email || "").toLowerCase();
        return nameVal.includes(searchTerm) || rfcVal.includes(searchTerm) || emailVal.includes(searchTerm);
      });
      
      const mapped = results.map(c => {
        const nameVal = c.LegalName || c.CommercialName || c.ClientName || c.legalName || c.name || c.razonSocial || "Cliente sin nombre";
        const rfcVal = c.RFC || c.rfc || "";
        return {
          id: c.id,
          legalName: nameVal,
          rfc: rfcVal
        };
      });
      
      setClients(mapped);
    } catch (error) {
      console.error(error);
    } finally {
      setIsSearching(false);
    }
  };

  const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      const file = e.target.files[0];
      if (!isSupportedEvidenceFile(file)) {
        alert("Formato no válido. Solo se permiten imágenes o archivos PDF.");
        e.target.value = "";
        return;
      }
      if (imagePreview?.startsWith("blob:")) {
        URL.revokeObjectURL(imagePreview);
      }
      setImageFile(file);
      setImagePreview(URL.createObjectURL(file));
      setSelectedEvidence(null);
    }
  };

  const handleSelectEvidence = (ev: any) => {
    if (!ev.confirmed) {
      alert("No se puede usar esta evidencia porque aún no está confirmada por Tesorería.");
      return;
    }
    setSelectedEvidence(ev);
    setImagePreview(ev.imageUrl || null);
    setImageFile(null);
    if (ev.amount) {
      setAmount(String(ev.amount));
    }
    if (ev.date) {
      const validDate = toValidIsoDate(ev.date);
      if (validDate) setReceivedAt(validDate);
    }
    if (ev.notes) {
      setReference(ev.notes);
    }
    if (!selectedClient && ev.clientId) {
      setSelectedClient({
        id: ev.clientId,
        legalName: ev.clientName || "Cliente",
        rfc: ""
      });
    }
    setIsPickerModalOpen(false);
  };

  const handleClearEvidence = () => {
    if (imagePreview?.startsWith("blob:")) {
      URL.revokeObjectURL(imagePreview);
    }
    setSelectedEvidence(null);
    setImagePreview(null);
    setImageFile(null);
  };

  const handleCancel = () => {
    try {
      window.close();
    } catch (e) {
      // ignore
    }
    setTimeout(() => {
      if (typeof window !== "undefined" && window.history.length > 1) {
        router.back();
      } else {
        router.push("/anticipos");
      }
    }, 100);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClient || !amount || parseFloat(amount) <= 0) return;
    if (!selectedAccountId) {
      alert("Debes seleccionar una cuenta bancaria.");
      return;
    }
    if (selectedEvidence && !selectedEvidence.confirmed) {
      alert("No se puede crear un anticipo a partir de una evidencia que no está confirmada por Tesorería.");
      return;
    }
    
    setIsSubmitting(true);
    try {
      if (selectedEvidence && companyId) {
        const freshEvSnap = await getDoc(doc(db, "companies", companyId, "payment_evidences", selectedEvidence.id));
        if (!freshEvSnap.exists() || !freshEvSnap.data().confirmed) {
          alert("La evidencia seleccionada aún no está confirmada por Tesorería. No se puede crear el anticipo.");
          setIsSubmitting(false);
          return;
        }
        if (freshEvSnap.data().status === "linked") {
          alert("La evidencia seleccionada ya está vinculada a otro anticipo.");
          setIsSubmitting(false);
          return;
        }
      }
      let finalImageUrl = "";
      let finalFileType: string | null = null;
      let finalFileName: string | null = null;
      let finalMimeType: string | null = null;

      if (imageFile) {
        const mimeType = getEvidenceMimeType(imageFile);
        const storageRef = ref(storage, `anticipos/${Date.now()}_${imageFile.name}`);
        const snapshot = await uploadBytes(storageRef, imageFile, { contentType: mimeType });
        finalImageUrl = await getDownloadURL(snapshot.ref);
        finalFileType = getEvidenceFileType(imageFile);
        finalFileName = imageFile.name;
        finalMimeType = mimeType;
      } else if (selectedEvidence?.imageUrl) {
        finalImageUrl = selectedEvidence.imageUrl;
        finalFileType = isPdfEvidence(selectedEvidence) ? "pdf" : "image";
        finalFileName = selectedEvidence.fileName || null;
        finalMimeType = selectedEvidence.mimeType || null;
      }

      // 1. Obtener último Folio
      if (!companyId) return;
      let nextFolio = 1;
      const qFolio = firestoreQuery(collection(db, "companies", companyId, "anticipos"), orderBy("folio", "desc"), limit(1));
      const folioSnap = await getDocs(qFolio);
      if (!folioSnap.empty) {
        nextFolio = ((folioSnap.docs[0].data() as any).folio || 0) + 1;
      }

      const finalAmount = parseFloat(amount);
      let finalBankTransactionId = "";

      // 2. Conciliación Bancaria
      if (selectedTransactionId && selectedTransactionId !== "manual") {
        finalBankTransactionId = selectedTransactionId;
        await updateDoc(doc(db, "companies", companyId, "bankAccounts", selectedAccountId, "transactions", selectedTransactionId), {
          reconciled: true,
          matchedAt: new Date().toISOString(),
          reconcileType: "match",
          matchedDocumentId: `ANT-${nextFolio}`
        });
      } else if (selectedPaymentTerm === "1") { // 1 = Efectivo
        // Registro manual: crear transacción conciliada SOLO para Efectivo (para evitar duplicados en bancos)
        const txData = {
          amount: finalAmount,
          date: receivedAt,
          concept: `Anticipo de Cliente (Efectivo): ${selectedClient.legalName} - Ref: ${reference || "Sin Ref"}`,
          reference: reference || "",
          reconciled: true,
          matchedAt: new Date().toISOString(),
          reconcileType: "direct",
          matchedDocumentId: `ANT-${nextFolio}`,
          createdAt: new Date().toISOString(),
        };
        const txRef = await addDoc(collection(db, "companies", companyId, "bankAccounts", selectedAccountId, "transactions"), txData);
        finalBankTransactionId = txRef.id;

        // Actualizar saldo de la cuenta bancaria (Caja/Efectivo)
        await updateDoc(doc(db, "companies", companyId, "bankAccounts", selectedAccountId), {
          balance: increment(finalAmount)
        });
      } else {
        // Registro manual para otros métodos: NO crear movimiento, queda pendiente de conciliar para evitar duplicados
        finalBankTransactionId = "";
      }

      const termName = PAYMENT_TERMS.find(p => p.id === selectedPaymentTerm)?.name || "Efectivo";

      // 3. Guardar Anticipo en Firestore
      const anticipoData: any = {
        folio: nextFolio,
        clientId: selectedClient.id,
        clientName: selectedClient.legalName,
        locationId: selectedEvidence?.locationId || "",
        locationName: selectedEvidence?.locationName || "",
        amount: finalAmount,
        balance: finalAmount,
        reference,
        bankAccountId: selectedAccountId,
        bankAccountName: bankAccounts.find(b => b.id === selectedAccountId)?.name || "",
        bankTransactionId: finalBankTransactionId || null,
        paymentTermId: parseInt(selectedPaymentTerm),
        paymentTermName: termName,
        imageUrl: finalImageUrl,
        ...(finalFileType ? { fileType: finalFileType } : {}),
        ...(finalFileName ? { fileName: finalFileName } : {}),
        ...(finalMimeType ? { mimeType: finalMimeType } : {}),
        paymentEvidenceId: selectedEvidence ? selectedEvidence.id : null,
        receivedAt,
        createdBy: user?.email,
        createdAt: serverTimestamp(),
        status: "pending" // pending -> partially_applied -> applied
      };

      const anticipoRef = await addDoc(collection(db, "companies", companyId, "anticipos"), anticipoData);

      // 4. Si proviene de una evidencia de pago, vincularla
      if (selectedEvidence) {
        await updateDoc(doc(db, "companies", companyId, "payment_evidences", selectedEvidence.id), {
          status: "linked",
          amount: finalAmount,
          linkedTo: {
            anticipoId: anticipoRef.id,
            anticipoFolio: nextFolio,
            linkedAt: new Date().toISOString(),
            linkedBy: user?.email || "Usuario"
          },
          updatedAt: serverTimestamp()
        });
      }

      router.push("/anticipos");

    } catch (error) {
      console.error("Error creating anticipo", error);
      alert("Hubo un error al guardar el anticipo.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="max-w-2xl mx-auto space-y-8">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Nuevo Anticipo</h1>
        <p className="text-muted-foreground">
          Captura un nuevo anticipo y sube evidencia o selecciona un comprobante existente.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-6 bg-card p-6 rounded-lg shadow-sm border">
        
        {/* Selección de Cliente */}
        <div className="space-y-3">
          <label className="text-sm font-medium">1. Buscar Cliente (ERP)</label>
          {selectedClient ? (
            <div className="flex items-center justify-between p-3 border rounded-md bg-muted/30">
              <span className="font-medium text-primary">{selectedClient.legalName}</span>
              <Button 
                type="button" 
                variant="ghost" 
                size="sm" 
                onClick={() => { 
                  setSelectedClient(null); 
                  setSelectedEvidence(null); 
                  setImagePreview(null); 
                  setImageFile(null); 
                }}
              >
                Cambiar
              </Button>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex gap-2">
                <Input 
                  value={query} 
                  onChange={(e) => setQuery(e.target.value)} 
                  placeholder="Nombre o RFC..." 
                />
                <Button type="button" onClick={handleSearch} disabled={isSearching} variant="secondary">
                  {isSearching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                </Button>
              </div>
              {clients.length > 0 && (
                <div className="border rounded-md divide-y max-h-40 overflow-y-auto">
                  {clients.map(c => (
                    <div 
                      key={c.id} 
                      className="p-3 hover:bg-muted cursor-pointer text-sm"
                      onClick={() => {
                        setSelectedClient(c);
                        setClients([]);
                        setQuery("");
                      }}
                    >
                      {c.legalName}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Panel de Evidencias Disponibles del Cliente */}
          {selectedClient && (
            <div className="mt-3 p-4 border rounded-xl bg-slate-50/70 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Camera className="w-4 h-4 text-indigo-600" />
                  <span className="text-sm font-semibold text-slate-800">
                    Evidencias Disponibles
                  </span>
                  {clientEvidences.length > 0 && (
                    <span className="bg-indigo-100 text-indigo-700 text-xs px-2 py-0.5 rounded-full font-bold">
                      {clientEvidences.length} {clientEvidences.length === 1 ? "disponible" : "disponibles"}
                    </span>
                  )}
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setIsPickerModalOpen(true)}
                  className="text-xs h-7 text-indigo-600 border-indigo-200 hover:bg-indigo-50"
                >
                  Ver todas
                </Button>
              </div>

              {loadingEvidences ? (
                <div className="p-3 bg-white border rounded-lg flex items-center justify-center gap-2 text-xs text-slate-500">
                  <Loader2 className="w-4 h-4 animate-spin text-indigo-600" />
                  Buscando evidencias disponibles del cliente...
                </div>
              ) : clientEvidences.length > 0 ? (
                <div className="space-y-2">
                  <p className="text-[11px] text-muted-foreground">
                    Selecciona una evidencia para precargar automáticamente monto, fecha, comprobante y referencia:
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {clientEvidences.map((ev) => {
                      const isSelected = selectedEvidence?.id === ev.id;
                      const isConfirmed = Boolean(ev.confirmed);
                      return (
                        <div
                          key={ev.id}
                          onClick={() => isConfirmed && handleSelectEvidence(ev)}
                          title={isConfirmed ? "Seleccionar evidencia confirmada" : "Pendiente de confirmación por Tesorería"}
                          className={`p-2.5 rounded-xl border transition-all flex items-center gap-3 ${
                            !isConfirmed
                              ? "bg-slate-100/80 border-slate-200 opacity-70 cursor-not-allowed"
                              : isSelected
                              ? "bg-indigo-50 border-indigo-500 ring-2 ring-indigo-200 shadow-sm cursor-pointer"
                              : "bg-white hover:bg-slate-50 border-slate-200 hover:border-indigo-300 cursor-pointer"
                          }`}
                        >
                          <div className="w-14 h-14 rounded-lg overflow-hidden bg-slate-900 shrink-0 border border-slate-200">
                            <EvidencePreview
                              src={ev.imageUrl}
                              evidence={ev}
                              mode="thumbnail"
                              alt="Comprobante"
                            />
                          </div>
                          <div className="flex-1 min-w-0 text-xs space-y-0.5">
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-bold text-slate-800">
                                {ev.amount ? formatMoney(ev.amount) : "Sin monto"}
                              </span>
                              {isSelected ? (
                                <span className="bg-indigo-600 text-white text-[10px] px-1.5 py-0.5 rounded-md font-semibold flex items-center gap-1">
                                  <Check className="w-3 h-3" /> Usando
                                </span>
                              ) : isConfirmed ? (
                                <span className="bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] px-1.5 py-0.5 rounded-md font-semibold flex items-center gap-1">
                                  <ShieldCheck className="w-3 h-3" /> Confirmada
                                </span>
                              ) : (
                                <span className="bg-amber-50 text-amber-700 border border-amber-200 text-[10px] px-1.5 py-0.5 rounded-md font-semibold flex items-center gap-1">
                                  <Lock className="w-3 h-3" /> Por confirmar
                                </span>
                              )}
                            </div>
                            <p className="text-slate-500 text-[11px] flex items-center gap-1 truncate">
                              <Building2 className="w-3 h-3 shrink-0 text-slate-400" />
                              <span className="truncate">{ev.locationName || "Sucursal"}</span>
                            </p>
                            <p className="text-slate-500 text-[11px] flex items-center gap-1">
                              <Calendar className="w-3 h-3 shrink-0 text-slate-400" />
                              <span>{ev.date || "Sin fecha"}</span>
                            </p>
                            {ev.notes && (
                              <p className="text-slate-600 text-[11px] truncate italic" title={ev.notes}>
                                &quot;{ev.notes}&quot;
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="p-3 bg-white border border-dashed rounded-lg text-xs text-slate-500 flex items-center justify-between">
                  <span>No hay evidencias pendientes registradas para este cliente.</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setIsPickerModalOpen(true)}
                    className="text-xs h-6 text-indigo-600 hover:text-indigo-700 p-0"
                  >
                    Buscar otra
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Detalles del Anticipo */}
        <div className="space-y-3">
          <label className="text-sm font-medium">2. Detalles del Monto</label>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">Monto (MXN)</span>
              <Input 
                type="number" 
                min="0.01" 
                step="0.01" 
                required 
                value={amount} 
                onChange={e => setAmount(e.target.value)} 
                placeholder="0.00" 
              />
            </div>
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">Fecha de Recepción</span>
              <Input 
                type="date" 
                required 
                value={receivedAt} 
                onChange={e => setReceivedAt(e.target.value)} 
              />
            </div>
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">Referencia (Opcional)</span>
              <Input 
                value={reference} 
                onChange={e => setReference(e.target.value)} 
                placeholder="Transferencia #00123" 
              />
            </div>
          </div>
        </div>

        {/* Método y Cuenta de Pago */}
        <div className="space-y-3">
          <label className="text-sm font-medium">3. Forma de Pago y Depósito</label>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">Forma de Pago</span>
              <select 
                required
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
                value={selectedPaymentTerm}
                onChange={e => setSelectedPaymentTerm(e.target.value)}
              >
                {PAYMENT_TERMS.map(term => (
                   <option key={term.id} value={term.id}>{term.name}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">Cuenta de Depósito (ERP)</span>
              <select 
                required
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
                value={selectedAccountId}
                onChange={e => {
                  setSelectedAccountId(e.target.value);
                  setSelectedTransactionId("manual");
                }}
              >
                <option value="" disabled>Seleccione una cuenta...</option>
                {bankAccounts.map(b => (
                   <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Sugerencia de Conciliación */}
          {selectedAccountId && (
            <div className="mt-4 p-4 border rounded-lg bg-indigo-50/50 border-indigo-100 space-y-3">
              <div className="flex items-center justify-between">
                <label className="text-sm font-semibold text-indigo-900 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4" />
                  Vincular con Movimiento Bancario
                </label>
                <span className="text-[10px] bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded-full font-bold uppercase">
                  Recomendado
                </span>
              </div>
              
              <div className="space-y-2">
                <select
                  className="flex h-10 w-full rounded-md border border-indigo-200 bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-indigo-500"
                  value={selectedTransactionId}
                  onChange={(e) => setSelectedTransactionId(e.target.value)}
                >
                  <option value="manual">-- Crear registro manual (No sugerido) --</option>
                  {unreconciledTransactions.map((tx) => (
                    <option key={tx.id} value={tx.id}>
                      {formatBankTxOptionDate(tx.date)} - ${Number(tx.amount || 0).toLocaleString('es-MX')} - {tx.concept || tx.reference || 'Sin concepto'}
                    </option>
                  ))}
                </select>
                
                {selectedTransactionId === "manual" ? (
                  <p className="text-[11px] text-amber-700 flex items-center gap-1.5 px-1">
                    <AlertCircle className="w-3.5 h-3.5" />
                    {selectedPaymentTerm === "1" 
                      ? "Se creará un registro en Caja (Efectivo) y quedará autoconciliado." 
                      : "El anticipo quedará pendiente de conciliar para evitar duplicados al importar estados de cuenta."}
                  </p>
                ) : (
                  <p className="text-[11px] text-green-700 flex items-center gap-1.5 px-1 font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    ¡Excelente! El anticipo quedará conciliado con el movimiento seleccionado.
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Evidencia: Foto/Cámara */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium">4. Evidencia del Anticipo</label>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsPickerModalOpen(true)}
              className="text-xs h-8 text-indigo-600 border-indigo-200 hover:bg-indigo-50 flex items-center gap-1.5"
            >
              <Camera className="w-3.5 h-3.5" />
              Elegir de Evidencias
            </Button>
          </div>
          
          <div className="flex flex-col gap-4">
            {imagePreview && (
              <div className="relative w-full h-56 rounded-xl overflow-hidden border bg-slate-900 flex items-center justify-center">
                <EvidencePreview
                  src={imagePreview}
                  file={imageFile}
                  evidence={selectedEvidence}
                  mode="preview"
                  alt="Evidencia"
                  className={
                    isPdfEvidence(imageFile ?? selectedEvidence ?? imagePreview)
                      ? "w-full h-full"
                      : "object-contain w-full h-full"
                  }
                />
                
                <div className="z-10 absolute top-2 left-2">
                  {selectedEvidence ? (
                    <span className="bg-indigo-600 text-white text-xs px-2.5 py-1 rounded-full font-medium shadow flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5" /> Evidencia vinculada
                    </span>
                  ) : (
                    <span className="bg-slate-800/80 text-white text-xs px-2.5 py-1 rounded-full font-medium shadow">
                      {isPdfEvidence(imageFile ?? imagePreview) ? "PDF cargado" : "Imagen cargada"}
                    </span>
                  )}
                </div>

                <Button 
                  type="button"
                  variant="destructive" 
                  size="sm" 
                  onClick={handleClearEvidence}
                  className="z-10 absolute top-2 right-2 shadow"
                >
                  Quitar
                </Button>
              </div>
            )}

            {!imagePreview && (
              <div className="flex gap-4">
                <label className="flex-1 flex flex-col items-center justify-center border-2 border-dashed rounded-md p-6 cursor-pointer hover:bg-muted/50 transition-colors">
                  <Camera className="h-8 w-8 text-muted-foreground mb-2" />
                  <span className="text-sm font-medium">Tomar Foto</span>
                  <input 
                    type="file" 
                    accept="image/*" 
                    capture="environment" 
                    className="hidden" 
                    onChange={handleImageChange}
                  />
                </label>

                <label className="flex-1 flex flex-col items-center justify-center border-2 border-dashed rounded-md p-6 cursor-pointer hover:bg-muted/50 transition-colors">
                  <ImageIcon className="h-8 w-8 text-muted-foreground mb-2" />
                  <span className="text-sm font-medium">Subir Imagen o PDF</span>
                  <input 
                    type="file" 
                    accept="image/*,application/pdf,.pdf" 
                    className="hidden" 
                    onChange={handleImageChange}
                  />
                </label>
              </div>
            )}
          </div>
        </div>

        <div className="pt-4 flex justify-end gap-4 border-t">
          <Button type="button" variant="ghost" onClick={handleCancel} disabled={isSubmitting}>
            Cancelar
          </Button>
          <Button type="submit" disabled={!selectedClient || !amount || isSubmitting}>
            {isSubmitting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Guardar Anticipo
          </Button>
        </div>
      </form>

      {/* Modal de Selección de Evidencias */}
      <PaymentEvidencePickerModal
        isOpen={isPickerModalOpen}
        onClose={() => setIsPickerModalOpen(false)}
        clientId={selectedClient?.id}
        requireConfirmed={true}
        onSelectEvidence={handleSelectEvidence}
      />
    </div>
  );
}

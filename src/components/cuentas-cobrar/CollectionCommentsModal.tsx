"use client";

import React, { useEffect, useMemo, useState } from "react";
import { addDoc, collection, deleteDoc, doc } from "firebase/firestore";
import { db } from "@/lib/firebase/client";
import { useAuth } from "@/context/AuthContext";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Calendar, Loader2, MessageSquare, Send, Trash2, User } from "lucide-react";

export type CollectionCommentCategory =
  | "seguimiento"
  | "acuerdo_pago"
  | "llamada_whatsapp"
  | "aclaracion";

export interface CollectionComment {
  id: string;
  clientId: string;
  clientName: string;
  documentId?: string | null;
  documentType?: "pedido" | "remision" | "factura" | "anticipo" | null;
  documentNumber?: string | null;
  category: CollectionCommentCategory;
  promisedDate?: string | null;
  comment: string;
  createdAt: string;
  createdBy: string;
  createdByUid?: string | null;
}

export interface CollectionCommentTarget {
  clientId: string;
  clientName: string;
  totalSaldo: number;
  document?: {
    id: string;
    type: "pedido" | "remision" | "factura" | "anticipo";
    number: string;
    saldo: number;
  } | null;
}

interface CollectionCommentsModalProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  target: CollectionCommentTarget | null;
  comments: CollectionComment[];
}

const CATEGORY_OPTIONS: Array<{
  value: CollectionCommentCategory;
  label: string;
  badgeClass: string;
}> = [
  {
    value: "seguimiento",
    label: "Seguimiento",
    badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
  },
  {
    value: "acuerdo_pago",
    label: "Acuerdo / Promesa de pago",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  {
    value: "llamada_whatsapp",
    label: "Llamada / WhatsApp",
    badgeClass: "bg-indigo-50 text-indigo-700 border-indigo-200",
  },
  {
    value: "aclaracion",
    label: "Aclaración",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
  },
];

const DOC_TYPE_LABELS: Record<string, string> = {
  pedido: "Pedido",
  remision: "Remisión",
  factura: "Factura",
  anticipo: "Anticipo",
};

function formatTimestamp(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("es-MX", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function CollectionCommentsModal({
  isOpen,
  onOpenChange,
  target,
  comments,
}: CollectionCommentsModalProps) {
  const { companyId, user } = useAuth();
  const [commentText, setCommentText] = useState("");
  const [category, setCategory] = useState<CollectionCommentCategory>("seguimiento");
  const [promisedDate, setPromisedDate] = useState("");
  const [linkToDocument, setLinkToDocument] = useState(true);
  const [scopeFilter, setScopeFilter] = useState<"all" | "document">("all");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setCommentText("");
      setCategory("seguimiento");
      setPromisedDate("");
      setLinkToDocument(Boolean(target?.document));
      setScopeFilter("all");
    }
  }, [isOpen, target?.clientId, target?.document?.id]);

  const clientComments = useMemo(() => {
    if (!target) return [];
    return comments
      .filter((c) => c.clientId === target.clientId)
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  }, [comments, target]);

  const documentComments = useMemo(() => {
    if (!target?.document) return [];
    return clientComments.filter(
      (c) => c.documentId === target.document?.id && c.documentType === target.document?.type
    );
  }, [clientComments, target]);

  const visibleComments =
    scopeFilter === "document" && target?.document ? documentComments : clientComments;

  const handleSave = async () => {
    if (!companyId || !target) return;
    const trimmed = commentText.trim();
    if (!trimmed) {
      alert("Escribe un comentario antes de guardar.");
      return;
    }

    setSaving(true);
    try {
      const attachDoc = Boolean(target.document && linkToDocument);
      await addDoc(collection(db, "companies", companyId, "collection_comments"), {
        clientId: target.clientId,
        clientName: target.clientName,
        documentId: attachDoc ? target.document!.id : null,
        documentType: attachDoc ? target.document!.type : null,
        documentNumber: attachDoc ? target.document!.number : null,
        category,
        promisedDate: promisedDate || null,
        comment: trimmed,
        createdAt: new Date().toISOString(),
        createdBy: user?.email || "Usuario",
        createdByUid: user?.uid || null,
      });

      setCommentText("");
      setPromisedDate("");
    } catch (error) {
      console.error("Error saving collection comment:", error);
      alert("No se pudo guardar el comentario de cobranza.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (commentId: string) => {
    if (!companyId) return;
    if (!window.confirm("¿Deseas eliminar este comentario de cobranza?")) return;
    setDeletingId(commentId);
    try {
      await deleteDoc(doc(db, "companies", companyId, "collection_comments", commentId));
    } catch (error) {
      console.error("Error deleting collection comment:", error);
      alert("No se pudo eliminar el comentario.");
    } finally {
      setDeletingId(null);
    }
  };

  if (!target) return null;

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-lg">
            <MessageSquare className="w-5 h-5 text-indigo-600 shrink-0" />
            <span>Bitácora de Cobranza — {target.clientName}</span>
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-2 pt-1">
            <span>
              Saldo cliente:{" "}
              <strong className="text-slate-800">
                ${target.totalSaldo.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
              </strong>
            </span>
            {target.document && (
              <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                {DOC_TYPE_LABELS[target.document.type] || target.document.type} {target.document.number} · $
                {target.document.saldo.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        {/* New Comment Form */}
        <div className="space-y-3 bg-slate-50 p-4 rounded-xl border">
          <div className="flex flex-wrap gap-1.5">
            {CATEGORY_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setCategory(opt.value)}
                className={`px-2.5 py-1 rounded-full text-xs font-semibold border transition-colors ${
                  category === opt.value
                    ? "bg-indigo-600 text-white border-indigo-600 shadow-xs"
                    : "bg-white text-slate-600 border-slate-200 hover:bg-slate-100"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <textarea
            rows={3}
            className="w-full rounded-lg border border-input bg-white px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 resize-y"
            placeholder="Registra conversaciones con el cliente, acuerdos, promesas de pago, seguimiento..."
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                handleSave();
              }
            }}
            disabled={saving}
          />

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-slate-500" />
                <span className="text-xs text-slate-600 font-medium">Fecha compromiso:</span>
                <Input
                  type="date"
                  value={promisedDate}
                  onChange={(e) => setPromisedDate(e.target.value)}
                  className="h-8 w-36 text-xs bg-white"
                  disabled={saving}
                />
              </div>

              {target.document && (
                <label className="flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={linkToDocument}
                    onChange={(e) => setLinkToDocument(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>Ligar a {target.document.number}</span>
                </label>
              )}
            </div>

            <Button
              type="button"
              onClick={handleSave}
              disabled={saving || !commentText.trim()}
              size="sm"
              className="gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white"
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              Guardar comentario
            </Button>
          </div>
        </div>

        {/* Scope Filter (when opened from a document row) */}
        {target.document && (
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => setScopeFilter("all")}
              className={`px-3 py-1 rounded-lg text-xs font-semibold border transition-colors ${
                scopeFilter === "all"
                  ? "bg-slate-800 text-white border-slate-800"
                  : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
              }`}
            >
              Todo el cliente ({clientComments.length})
            </button>
            <button
              type="button"
              onClick={() => setScopeFilter("document")}
              className={`px-3 py-1 rounded-lg text-xs font-semibold border transition-colors ${
                scopeFilter === "document"
                  ? "bg-indigo-600 text-white border-indigo-600"
                  : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
              }`}
            >
              Solo {target.document.number} ({documentComments.length})
            </button>
          </div>
        )}

        {/* Comments Timeline */}
        <div className="flex-1 overflow-y-auto space-y-2.5 pr-1 min-h-[180px] max-h-[340px]">
          {visibleComments.length === 0 ? (
            <div className="text-center py-10 text-slate-400 border border-dashed rounded-xl bg-slate-50/40">
              <MessageSquare className="w-8 h-8 mx-auto mb-2 opacity-40" />
              <p className="text-sm font-medium text-slate-600">Sin comentarios de cobranza todavía</p>
              <p className="text-xs text-muted-foreground">
                Agrega arriba el primer registro de llamada, acuerdo o seguimiento.
              </p>
            </div>
          ) : (
            visibleComments.map((item) => {
              const catMeta =
                CATEGORY_OPTIONS.find((c) => c.value === item.category) || CATEGORY_OPTIONS[0];
              return (
                <div
                  key={item.id}
                  className="p-3.5 rounded-xl border bg-white shadow-xs space-y-2 hover:border-slate-300 transition-colors"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-bold ${catMeta.badgeClass}`}
                      >
                        {catMeta.label}
                      </span>
                      {item.documentNumber && (
                        <span className="inline-flex items-center px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 text-[10px] font-bold">
                          {DOC_TYPE_LABELS[item.documentType || ""] || ""} {item.documentNumber}
                        </span>
                      )}
                      {item.promisedDate && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 text-[10px] font-semibold">
                          <Calendar className="w-3 h-3" />
                          Compromiso:{" "}
                          {new Date(item.promisedDate + "T12:00:00").toLocaleDateString("es-MX", {
                            day: "2-digit",
                            month: "short",
                            year: "numeric",
                          })}
                        </span>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => handleDelete(item.id)}
                      disabled={deletingId === item.id}
                      className="h-6 w-6 text-slate-400 hover:text-rose-600 hover:bg-rose-50 shrink-0"
                      title="Eliminar comentario"
                    >
                      {deletingId === item.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                    </Button>
                  </div>

                  <p className="text-sm text-slate-800 whitespace-pre-wrap leading-relaxed">
                    {item.comment}
                  </p>

                  <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1 border-t border-slate-100">
                    <span className="inline-flex items-center gap-1">
                      <User className="w-3 h-3" />
                      {item.createdBy}
                    </span>
                    <span>{formatTimestamp(item.createdAt)}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <DialogFooter className="border-t pt-3">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cerrar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

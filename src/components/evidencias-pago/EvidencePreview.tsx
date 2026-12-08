"use client";

import React from "react";
import { FileText } from "lucide-react";
import { cn } from "@/lib/utils";
import { isPdfEvidence, type EvidenceFileMeta } from "@/lib/utils/evidenceFile";

interface EvidencePreviewProps {
  src: string;
  alt?: string;
  mode?: "thumbnail" | "preview";
  file?: File | null;
  evidence?: EvidenceFileMeta | null;
  fileName?: string | null;
  className?: string;
  imgClassName?: string;
  onClick?: () => void;
}

/**
 * Renders either an image or a PDF preview/thumbnail depending on the evidence metadata or URL.
 */
export function EvidencePreview({
  src,
  alt = "Comprobante",
  mode = "thumbnail",
  file,
  evidence,
  fileName,
  className,
  imgClassName,
  onClick,
}: EvidencePreviewProps) {
  const isPdf = isPdfEvidence(file ?? evidence ?? src);
  const resolvedName = fileName ?? file?.name ?? evidence?.fileName ?? null;

  if (mode === "thumbnail") {
    if (isPdf) {
      return (
        <div
          onClick={onClick}
          className={cn(
            "w-full h-full flex flex-col items-center justify-center bg-rose-50 text-rose-700 select-none gap-0.5",
            className
          )}
          title={resolvedName ? `PDF: ${resolvedName}` : "Comprobante PDF"}
        >
          <FileText className="w-5 h-5 shrink-0 text-rose-600" />
          <span className="text-[9px] font-black tracking-wider uppercase leading-none">
            PDF
          </span>
        </div>
      );
    }

    return (
      /* eslint-disable-next-line @next/next/no-img-element */
      <img
        src={src}
        alt={alt}
        onClick={onClick}
        className={cn("w-full h-full object-cover", imgClassName, className)}
      />
    );
  }

  if (isPdf) {
    return (
      <div
        className={cn(
          "relative w-full h-full flex flex-col bg-slate-100 overflow-hidden",
          className
        )}
      >
        <iframe
          src={src}
          title={resolvedName || alt}
          className="w-full h-full min-h-[14rem] border-0 bg-white"
        />
      </div>
    );
  }

  return (
    /* eslint-disable-next-line @next/next/no-img-element */
    <img
      src={src}
      alt={alt}
      onClick={onClick}
      className={cn("w-full h-auto max-h-full object-contain", imgClassName, className)}
    />
  );
}

import React from "react";
import { formatClientNumber } from "@/lib/utils/clientNumber";

interface ClientNameWithNumberProps {
  name?: string | null;
  clientNumber?: string | number | null;
  client?: { number?: string; clientNumber?: number | string } | null;
  fallbackName?: string;
  className?: string;
  nameClassName?: string;
  badgeClassName?: string;
}

/**
 * Muestra el número consecutivo del cliente (`CLI-XXXXX`) junto a su nombre de forma consistente.
 */
export function ClientNameWithNumber({
  name,
  clientNumber,
  client,
  fallbackName = "Cliente",
  className = "inline-flex items-center gap-1.5 flex-wrap",
  nameClassName = "",
  badgeClassName = "inline-flex items-center px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 font-mono text-[10px] font-bold shrink-0",
}: ClientNameWithNumberProps) {
  const num = formatClientNumber(clientNumber) ?? formatClientNumber(client);
  const displayName = name || fallbackName;

  return (
    <span className={className}>
      {num && <span className={badgeClassName}>{num}</span>}
      <span className={nameClassName}>{displayName}</span>
    </span>
  );
}

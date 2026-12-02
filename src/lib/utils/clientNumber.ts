/**
 * Normaliza el número consecutivo del cliente al formato estándar `CLI-00000`.
 * Acepta tanto objetos cliente/documento (`{ number, clientNumber }`) como valores individuales.
 */
export function formatClientNumber(source: any): string | null {
  if (source === null || source === undefined) return null;

  if (typeof source === "number") {
    if (!Number.isFinite(source) || source <= 0) return null;
    return `CLI-${String(Math.trunc(source)).padStart(5, "0")}`;
  }

  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const parsed = parseInt(trimmed, 10);
      if (parsed <= 0) return null;
      return `CLI-${trimmed.padStart(5, "0")}`;
    }
    return trimmed;
  }

  if (typeof source === "object") {
    return (
      formatClientNumber(source.number) ??
      formatClientNumber(source.clientNumber) ??
      null
    );
  }

  return null;
}

/**
 * Resuelve el número consecutivo desde el documento o, como respaldo, desde el objeto cliente.
 */
export function resolveClientNumber(docOrValue: any, fallbackClient?: any): string | null {
  return formatClientNumber(docOrValue) ?? formatClientNumber(fallbackClient);
}

/**
 * Devuelve una representación en texto plano con número consecutivo + nombre del cliente.
 */
export function formatClientWithNumber(name?: string | null, numberOrSource?: any): string {
  const cleanName = (name || "Cliente").trim() || "Cliente";
  const num = formatClientNumber(numberOrSource);
  return num ? `${num} - ${cleanName}` : cleanName;
}

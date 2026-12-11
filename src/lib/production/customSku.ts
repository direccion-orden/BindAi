const IGNORED_LEGAL_TOKENS = new Set([
  "SA",
  "S.A",
  "SACV",
  "CV",
  "C.V",
  "DE",
  "DEL",
  "LA",
  "LAS",
  "LOS",
  "Y",
  "E",
  "SRL",
  "S.R.L",
  "SC",
  "S.C",
  "SAPI",
  "SAPICV",
  "SAS",
  "INC",
  "LLC",
  "LTD",
  "CO",
  "CORP",
]);

/**
 * Extracts normalized uppercase initials from a client name (2-4 characters when available).
 * Falls back to "CLI" when no usable characters exist.
 */
export function extractClientInitials(clientName: string): string {
  const normalized = clientName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .trim();

  if (!normalized) return "CLI";

  const rawWords = normalized
    .split(/[\s,/\\-_&]+/)
    .map((w) => w.replace(/[^A-Z0-9]/g, ""))
    .filter(Boolean);

  if (rawWords.length === 0) return "CLI";

  const meaningfulWords = rawWords.filter((w) => !IGNORED_LEGAL_TOKENS.has(w));
  const words = meaningfulWords.length > 0 ? meaningfulWords : rawWords;

  if (words.length === 1) {
    return words[0].slice(0, 3) || "CLI";
  }

  const initials = words
    .map((w) => w[0])
    .join("")
    .slice(0, 4);

  return initials || "CLI";
}

/**
 * Generates a custom SKU combining the client's initials and the production order number.
 * Example: client "Humberto Vargas Aguilar", order "PROD-00012" -> "HVA-PROD-00012".
 */
export function generateCustomProductSku(
  clientName: string,
  orderNumber: string
): string {
  const initials = extractClientInitials(clientName);
  const cleanOrder = orderNumber.trim().toUpperCase() || "PROD-00001";
  return `${initials}-${cleanOrder}`;
}

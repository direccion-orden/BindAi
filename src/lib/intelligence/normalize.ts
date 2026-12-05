export function normalizeText(val: unknown): string {
  if (val === null || val === undefined) return "";
  let s = "";
  if (typeof val === "string") {
    s = val;
  } else if (typeof val === "number" || typeof val === "boolean") {
    s = String(val);
  } else if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const candidate = obj.name ?? obj.label ?? obj.value ?? obj.concept ?? "";
    s = typeof candidate === "string" ? candidate : String(candidate || "");
  }
  if (!s || typeof s !== "string") return "";
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

export function toNumber(val: unknown, fallback = 0): number {
  if (typeof val === "number") {
    return Number.isFinite(val) ? val : fallback;
  }
  if (typeof val === "string") {
    const cleaned = val.replace(/[$,\s]/g, "");
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

export function roundMoney(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

export function roundPct(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 10) / 10;
}

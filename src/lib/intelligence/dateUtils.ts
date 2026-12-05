import type { AgingBuckets, PeriodFilter, ResolvedDateRange } from "./types";

export const MEXICO_TIMEZONE = "America/Mexico_City" as const;

const mexicoDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: MEXICO_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export const MONTH_NAMES_ES = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
] as const;

export const MONTH_SHORT_ES = [
  "Ene",
  "Feb",
  "Mar",
  "Abr",
  "May",
  "Jun",
  "Jul",
  "Ago",
  "Sep",
  "Oct",
  "Nov",
  "Dic",
] as const;

export function getMexicoTodayISO(now: Date = new Date()): string {
  return mexicoDateFormatter.format(now);
}

/**
 * Normalizes Firestore Timestamp, Date, epoch ms, or date string into YYYY-MM-DD
 * in America/Mexico_City without UTC off-by-one shifts for date-only strings.
 */
export function normalizeDateToMexicoISO(val: unknown): string {
  if (val === null || val === undefined || val === "") return "";

  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return "";
    // Date-only or midnight ISO string that starts with YYYY-MM-DD:
    // If purely YYYY-MM-DD (length 10), treat as calendar date directly.
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    // If YYYY-MM-DDT00:00:00... (often stored by UI date pickers), preserve calendar prefix
    // unless it has an explicit non-midnight time or offset where timezone conversion matters.
    if (/^\d{4}-\d{2}-\d{2}T00:00:00/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return mexicoDateFormatter.format(parsed);
    }
    // Fallback for YYYY-MM-DD prefix
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    return "";
  }

  if (typeof val === "number" && Number.isFinite(val)) {
    return mexicoDateFormatter.format(new Date(val));
  }

  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return mexicoDateFormatter.format(val);
  }

  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.toDate === "function") {
      const d = (obj.toDate as () => Date)();
      if (d instanceof Date && !Number.isNaN(d.getTime())) {
        return mexicoDateFormatter.format(d);
      }
    }
    const secs =
      typeof obj.seconds === "number"
        ? obj.seconds
        : typeof obj._seconds === "number"
          ? obj._seconds
          : null;
    if (secs !== null) {
      return mexicoDateFormatter.format(new Date(secs * 1000));
    }
  }

  return "";
}

export function parseISODateParts(
  isoDate: string
): { year: number; monthZero: number; monthOne: number; day: number } | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}/.test(isoDate)) return null;
  const year = parseInt(isoDate.slice(0, 4), 10);
  const monthOne = parseInt(isoDate.slice(5, 7), 10);
  const day = parseInt(isoDate.slice(8, 10), 10);
  if (
    Number.isNaN(year) ||
    Number.isNaN(monthOne) ||
    Number.isNaN(day) ||
    monthOne < 1 ||
    monthOne > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  return { year, monthZero: monthOne - 1, monthOne, day };
}

export function addDaysISO(isoDate: string, days: number): string {
  const parts = parseISODateParts(isoDate);
  if (!parts) return "";
  const d = new Date(Date.UTC(parts.year, parts.monthZero, parts.day + days));
  return d.toISOString().slice(0, 10);
}

export function daysBetweenISO(fromISO: string, toISO: string): number {
  const p1 = parseISODateParts(fromISO);
  const p2 = parseISODateParts(toISO);
  if (!p1 || !p2) return 0;
  const t1 = Date.UTC(p1.year, p1.monthZero, p1.day);
  const t2 = Date.UTC(p2.year, p2.monthZero, p2.day);
  return Math.floor((t2 - t1) / (1000 * 60 * 60 * 24));
}

export function lastDayOfMonthISO(year: number, monthOne: number): string {
  const d = new Date(Date.UTC(year, monthOne, 0));
  return d.toISOString().slice(0, 10);
}

export function resolvePeriodRange(
  filter?: PeriodFilter,
  defaultPreset: PeriodFilter["preset"] = "this_month",
  referenceDate: Date = new Date()
): ResolvedDateRange {
  const todayISO = getMexicoTodayISO(referenceDate);
  const todayParts = parseISODateParts(todayISO)!;
  const currentYear = todayParts.year;
  const currentMonth = todayParts.monthOne;

  if (filter?.startDate || filter?.endDate) {
    const startDate = filter.startDate ? normalizeDateToMexicoISO(filter.startDate) : undefined;
    const endDate = filter.endDate ? normalizeDateToMexicoISO(filter.endDate) : undefined;
    return {
      startDate,
      endDate,
      label: `Rango ${startDate || "inicio"} a ${endDate || "hoy"}`,
      timezone: MEXICO_TIMEZONE,
    };
  }

  if (filter?.year !== undefined) {
    const y = filter.year;
    if (filter.month !== undefined && filter.month >= 1 && filter.month <= 12) {
      const mStr = String(filter.month).padStart(2, "0");
      return {
        startDate: `${y}-${mStr}-01`,
        endDate: lastDayOfMonthISO(y, filter.month),
        label: `${MONTH_NAMES_ES[filter.month - 1]} ${y}`,
        timezone: MEXICO_TIMEZONE,
      };
    }
    if (filter.quarter !== undefined && filter.quarter >= 1 && filter.quarter <= 4) {
      const startM = (filter.quarter - 1) * 3 + 1;
      const endM = startM + 2;
      return {
        startDate: `${y}-${String(startM).padStart(2, "0")}-01`,
        endDate: lastDayOfMonthISO(y, endM),
        label: `Q${filter.quarter} ${y}`,
        timezone: MEXICO_TIMEZONE,
      };
    }
    return {
      startDate: `${y}-01-01`,
      endDate: `${y}-12-31`,
      label: `Año ${y}`,
      timezone: MEXICO_TIMEZONE,
    };
  }

  const preset = filter?.preset ?? defaultPreset;

  switch (preset) {
    case "all":
      return {
        label: "Histórico completo",
        timezone: MEXICO_TIMEZONE,
      };
    case "today":
      return {
        startDate: todayISO,
        endDate: todayISO,
        label: `Hoy (${todayISO})`,
        timezone: MEXICO_TIMEZONE,
      };
    case "yesterday": {
      const yest = addDaysISO(todayISO, -1);
      return {
        startDate: yest,
        endDate: yest,
        label: `Ayer (${yest})`,
        timezone: MEXICO_TIMEZONE,
      };
    }
    case "last_30_days": {
      const start = addDaysISO(todayISO, -30);
      return {
        startDate: start,
        endDate: todayISO,
        label: `Últimos 30 días (${start} a ${todayISO})`,
        timezone: MEXICO_TIMEZONE,
      };
    }
    case "last_month": {
      const prevM = currentMonth === 1 ? 12 : currentMonth - 1;
      const prevY = currentMonth === 1 ? currentYear - 1 : currentYear;
      const mStr = String(prevM).padStart(2, "0");
      return {
        startDate: `${prevY}-${mStr}-01`,
        endDate: lastDayOfMonthISO(prevY, prevM),
        label: `${MONTH_NAMES_ES[prevM - 1]} ${prevY}`,
        timezone: MEXICO_TIMEZONE,
      };
    }
    case "this_quarter": {
      const q = Math.floor((currentMonth - 1) / 3) + 1;
      const startM = (q - 1) * 3 + 1;
      return {
        startDate: `${currentYear}-${String(startM).padStart(2, "0")}-01`,
        endDate: todayISO,
        label: `Q${q} ${currentYear} (a la fecha)`,
        timezone: MEXICO_TIMEZONE,
      };
    }
    case "this_year":
    case "ytd":
      return {
        startDate: `${currentYear}-01-01`,
        endDate: todayISO,
        label: `Año ${currentYear} (YTD a ${todayISO})`,
        timezone: MEXICO_TIMEZONE,
      };
    case "last_6_months": {
      const d = new Date(Date.UTC(currentYear, currentMonth - 6, 1));
      const start = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
      return {
        startDate: start,
        endDate: todayISO,
        label: `Últimos 6 meses (${start} a ${todayISO})`,
        timezone: MEXICO_TIMEZONE,
      };
    }
    case "last_12_months": {
      const d = new Date(Date.UTC(currentYear, currentMonth - 12, 1));
      const start = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
      return {
        startDate: start,
        endDate: todayISO,
        label: `Últimos 12 meses (${start} a ${todayISO})`,
        timezone: MEXICO_TIMEZONE,
      };
    }
    case "this_month":
    default: {
      const mStr = String(currentMonth).padStart(2, "0");
      return {
        startDate: `${currentYear}-${mStr}-01`,
        endDate: todayISO,
        label: `${MONTH_NAMES_ES[currentMonth - 1]} ${currentYear} (a la fecha)`,
        timezone: MEXICO_TIMEZONE,
      };
    }
  }
}

export function isISODateInRange(isoDate: string, range: ResolvedDateRange): boolean {
  if (!range.startDate && !range.endDate) return true;
  if (!isoDate) return false;
  if (range.startDate && isoDate < range.startDate) return false;
  if (range.endDate && isoDate > range.endDate) return false;
  return true;
}

export function createEmptyAgingBuckets(): AgingBuckets {
  return {
    vigente: 0,
    days_1_30: 0,
    days_31_60: 0,
    days_61_90: 0,
    over_90: 0,
    total: 0,
    counts: {
      vigente: 0,
      days_1_30: 0,
      days_31_60: 0,
      days_61_90: 0,
      over_90: 0,
    },
  };
}

export function classifyAgingBucket(
  dueDateISO: string,
  referenceISO: string
): keyof AgingBuckets["counts"] {
  if (!dueDateISO) return "vigente";
  const overdueDays = daysBetweenISO(dueDateISO, referenceISO);
  if (overdueDays <= 0) return "vigente";
  if (overdueDays <= 30) return "days_1_30";
  if (overdueDays <= 60) return "days_31_60";
  if (overdueDays <= 90) return "days_61_90";
  return "over_90";
}

export function addToAgingBuckets(
  buckets: AgingBuckets,
  bucket: keyof AgingBuckets["counts"],
  amount: number
): void {
  buckets[bucket] = Math.round((buckets[bucket] + amount) * 100) / 100;
  buckets.total = Math.round((buckets.total + amount) * 100) / 100;
  buckets.counts[bucket] += 1;
}

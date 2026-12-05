export type PeriodPreset =
  | "today"
  | "yesterday"
  | "this_month"
  | "last_month"
  | "last_30_days"
  | "this_quarter"
  | "this_year"
  | "ytd"
  | "last_6_months"
  | "last_12_months"
  | "all";

export interface PeriodFilter {
  preset?: PeriodPreset;
  startDate?: string; // YYYY-MM-DD
  endDate?: string; // YYYY-MM-DD
  year?: number;
  month?: number; // 1-12
  quarter?: number; // 1-4
}

export interface ResolvedDateRange {
  startDate?: string; // YYYY-MM-DD inclusive
  endDate?: string; // YYYY-MM-DD inclusive
  label: string;
  timezone: "America/Mexico_City";
}

export interface IntelligenceMetadata {
  companyId: string;
  currency: "MXN";
  appliedRange: ResolvedDateRange;
  taxCriteria: string;
  warnings: string[];
  scannedDocsCount: number;
  generatedAt: string;
}

export interface IntelligenceResult<T> {
  data: T;
  metadata: IntelligenceMetadata;
}

export interface AgingBuckets {
  vigente: number;
  days_1_30: number;
  days_31_60: number;
  days_61_90: number;
  over_90: number;
  total: number;
  counts: {
    vigente: number;
    days_1_30: number;
    days_31_60: number;
    days_61_90: number;
    over_90: number;
  };
}

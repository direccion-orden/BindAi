/**
 * Utilidades para normalización y deduplicación inteligente de movimientos bancarios
 * entre diferentes fuentes (Syncfy, cargas masivas CSV, extractos PDF, movimientos manuales).
 */

const MONTH_NAME_MAP: Record<string, string> = {
  ene: '01', enero: '01', jan: '01', january: '01',
  feb: '02', febrero: '02', february: '02',
  mar: '03', marzo: '03', march: '03',
  abr: '04', abril: '04', apr: '04', april: '04',
  may: '05', mayo: '05',
  jun: '06', junio: '06', june: '06',
  jul: '07', julio: '07', july: '07',
  ago: '08', agosto: '08', aug: '08', august: '08',
  sep: '09', sept: '09', septiembre: '09', september: '09',
  oct: '10', octubre: '10', october: '10',
  nov: '11', noviembre: '11', november: '11',
  dic: '12', diciembre: '12', dec: '12', december: '12',
};

function expandTwoDigitYear(yearStr: string): string {
  if (yearStr.length === 2) {
    return `20${yearStr}`;
  }
  return yearStr;
}

/**
 * Normaliza cualquier formato de fecha a 'YYYY-MM-DD'.
 * Soporta ISO 8601, 'YYYY-MM-DD HH:mm:ss', 'DD/MM/YYYY', 'DD/MM/AA',
 * 'DD-mes-YYYY', fechas largas en español (ej. 'viernes, 4 de diciembre de 2026'),
 * timestamps numéricos, objetos Firestore Timestamp y objetos Date.
 */
export function normalizeDate(raw: unknown, fallbackStr: string = new Date().toISOString().split('T')[0]): string {
  if (!raw) return fallbackStr;

  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? fallbackStr : raw.toISOString().split('T')[0];
  }

  if (typeof raw === 'object') {
    const obj = raw as { toDate?: () => unknown; seconds?: unknown };
    if (typeof obj.toDate === 'function') {
      const d = obj.toDate();
      return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().split('T')[0] : fallbackStr;
    }
    if (typeof obj.seconds === 'number') {
      return new Date(obj.seconds * 1000).toISOString().split('T')[0];
    }
  }

  if (typeof raw === 'number') {
    const ms = raw < 10000000000 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? fallbackStr : d.toISOString().split('T')[0];
  }

  const original = String(raw).trim();
  if (!original) return fallbackStr;

  const lowerClean = original
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  // 1. Fechas largas en español/texto: "viernes, 11 de diciembre de 2026", "4 de diciembre de 2026", "21 diciembre 2026, 10:12"
  const longTextMatch = lowerClean.match(
    /^(?:[a-z]+[,\s]+)?(\d{1,2})\s*(?:de\s+|[-/]\s*|\s+)([a-z]{3,12})\s*(?:de\s+|del\s+|[-/,]\s*|\s+)(\d{2,4})(?:[,\s].*)?$/
  );
  if (longTextMatch) {
    const month = MONTH_NAME_MAP[longTextMatch[2]];
    if (month) {
      const day = longTextMatch[1].padStart(2, '0');
      const year = expandTwoDigitYear(longTextMatch[3]);
      return `${year}-${month}-${day}`;
    }
  }

  // 2. Fechas tipo inglés: "Friday, December 11, 2026" o "Dec 11, 2026"
  const engTextMatch = lowerClean.match(
    /^(?:[a-z]+[,\s]+)?([a-z]{3,12})\s+(\d{1,2}),?\s+(\d{2,4})(?:[,\s].*)?$/
  );
  if (engTextMatch) {
    const month = MONTH_NAME_MAP[engTextMatch[1]];
    if (month) {
      const day = engTextMatch[2].padStart(2, '0');
      const year = expandTwoDigitYear(engTextMatch[3]);
      return `${year}-${month}-${day}`;
    }
  }

  // Extraer fecha si viene acompañada de hora ("YYYY-MM-DDTHH:mm:ss" o "DD/MM/YYYY HH:mm")
  let s = original;
  if (/^\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}[T\s]/.test(s) || /^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\s/.test(s)) {
    s = s.split(/[T\s]/)[0];
  }

  // 3. Formato DD-mmm-YYYY o DD/mmm/YY (ej: 28-jul-2026 o 18-jun-26)
  const spanishMatch = s.toLowerCase().match(/^(\d{1,2})[\/\-]([a-z]{3,12})[\/\-](\d{2,4})$/);
  if (spanishMatch) {
    const month = MONTH_NAME_MAP[spanishMatch[2]];
    if (month) {
      const day = spanishMatch[1].padStart(2, '0');
      const year = expandTwoDigitYear(spanishMatch[3]);
      return `${year}-${month}-${day}`;
    }
  }

  // 4. Formato DD/MM/YYYY, DD-MM-YYYY, DD/MM/AA o DD-MM-AA
  const dmyMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmyMatch) {
    const year = expandTwoDigitYear(dmyMatch[3]);
    return `${year}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
  }

  // 5. Formato YYYY/MM/DD o YYYY-MM-DD
  const ymdMatch = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (ymdMatch) {
    return `${ymdMatch[1]}-${ymdMatch[2].padStart(2, '0')}-${ymdMatch[3].padStart(2, '0')}`;
  }

  return original || fallbackStr;
}

/**
 * Formatea una fecha bancaria para mostrarla en formato DD/MM/AA (ej. "11/12/26").
 * Si el valor almacenado no corresponde a una fecha válida (por ejemplo texto truncado),
 * devuelve el texto original limpio o "—".
 */
export function formatDateDDMMYY(raw: unknown): string {
  const iso = normalizeDate(raw, '');
  const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    return `${match[3]}/${match[2]}/${match[1].slice(-2)}`;
  }
  const clean = raw !== undefined && raw !== null ? String(raw).trim() : '';
  return clean || '—';
}

/**
 * Limpia y normaliza cadenas de texto para comparaciones robustas
 * (mayúsculas, sin acentos, sin puntuación ni espacios redundantes)
 */
export function cleanText(str: any): string {
  if (!str) return '';
  return String(str)
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9]/g, '');
}

export interface MinimalTransaction {
  id?: string;
  docId?: string;
  date: any;
  amount: number | string;
  concept?: string;
  reference?: string;
  syncfyTransactionId?: string;
  syncProvider?: string;
  reconciled?: boolean;
}

/**
 * Determina si dos movimientos bancarios representan la misma transacción física
 */
export function transactionsMatch(
  t1: MinimalTransaction,
  t2: MinimalTransaction,
  isCredit: boolean = false
): boolean {
  // 1. Coincidencia de Fecha (ambas normalizadas a YYYY-MM-DD)
  const d1 = normalizeDate(t1.date);
  const d2 = normalizeDate(t2.date);
  if (d1 !== d2) {
    return false;
  }

  // 2. Coincidencia de Importe (con tolerancia de 1 centavo)
  const a1 = Number(t1.amount) || 0;
  const a2 = Number(t2.amount) || 0;
  const sameAmount = Math.abs(a1 - a2) < 0.01;
  const invertedCreditAmount = isCredit && Math.abs(a1 + a2) < 0.01;

  if (!sameAmount && !invertedCreditAmount) {
    return false;
  }

  // 3. Similitud de Texto (Concepto y Referencia)
  const c1 = cleanText(t1.concept);
  const c2 = cleanText(t2.concept);
  const r1 = cleanText(t1.reference);
  const r2 = cleanText(t2.reference);

  // Si alguno no tiene concepto, la fecha e importe exacto son suficientes
  if (!c1 || !c2) return true;
  if (c1 === c2) return true;

  // Si un concepto contiene al otro (común por truncamiento de bancos o agregados de terminal)
  if (c1.includes(c2) || c2.includes(c1)) return true;

  // Si los primeros 10 caracteres alfanuméricos coinciden
  if (c1.length >= 10 && c2.length >= 10 && c1.substring(0, 10) === c2.substring(0, 10)) {
    return true;
  }

  // Si las referencias bancarias coinciden o una contiene a la otra
  if (r1 && r2 && (r1 === r2 || r1.includes(r2) || r2.includes(r1))) return true;
  if (r1 && (c2.includes(r1) || r1.includes(c2))) return true;
  if (r2 && (c1.includes(r2) || r2.includes(c1))) return true;

  return false;
}

/**
 * Busca en una lista de transacciones existentes la primera coincidencia no utilizada
 */
export function findMatchingTransaction<T extends MinimalTransaction>(
  incoming: MinimalTransaction,
  existingList: T[],
  usedIds: Set<string>,
  isCredit: boolean = false
): T | null {
  for (const existing of existingList) {
    const id = existing.id || existing.docId || '';
    if (id && usedIds.has(id)) continue;

    if (transactionsMatch(incoming, existing, isCredit)) {
      return existing;
    }
  }
  return null;
}

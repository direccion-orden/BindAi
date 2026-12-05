import type { Firestore } from "firebase-admin/firestore";

export interface RawRecord {
  id: string;
  [key: string]: unknown;
}

interface CacheEntry {
  expiresAt: number;
  data: RawRecord[];
}

const DEFAULT_CACHE_TTL_MS = 90_000; // 90 seconds per companyId + collection
const collectionCache = new Map<string, CacheEntry>();

export function clearIntelligenceCache(companyId?: string): void {
  if (!companyId) {
    collectionCache.clear();
    return;
  }
  const prefix = `${companyId}::`;
  for (const key of collectionCache.keys()) {
    if (key.startsWith(prefix)) {
      collectionCache.delete(key);
    }
  }
}

export async function fetchCompanyCollection(
  db: Firestore,
  companyId: string,
  collectionName: string,
  ttlMs: number = DEFAULT_CACHE_TTL_MS
): Promise<RawRecord[]> {
  if (!db) {
    throw new Error("Firestore Admin instance is not initialized.");
  }
  if (!companyId) {
    throw new Error("companyId is required.");
  }

  const cacheKey = `${companyId}::${collectionName}`;
  const now = Date.now();
  const cached = collectionCache.get(cacheKey);
  if (ttlMs > 0 && cached && cached.expiresAt > now) {
    return cached.data;
  }

  const snap = await db
    .collection("companies")
    .doc(companyId)
    .collection(collectionName)
    .get();

  const records: RawRecord[] = snap.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  }));

  if (ttlMs > 0) {
    collectionCache.set(cacheKey, {
      expiresAt: now + ttlMs,
      data: records,
    });
  }

  return records;
}

export async function fetchBankAccountTransactions(
  db: Firestore,
  companyId: string,
  bankAccountId: string,
  ttlMs: number = DEFAULT_CACHE_TTL_MS
): Promise<RawRecord[]> {
  if (!db) {
    throw new Error("Firestore Admin instance is not initialized.");
  }
  const cacheKey = `${companyId}::bankAccounts/${bankAccountId}/transactions`;
  const now = Date.now();
  const cached = collectionCache.get(cacheKey);
  if (ttlMs > 0 && cached && cached.expiresAt > now) {
    return cached.data;
  }

  const snap = await db
    .collection("companies")
    .doc(companyId)
    .collection("bankAccounts")
    .doc(bankAccountId)
    .collection("transactions")
    .get();

  const records: RawRecord[] = snap.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  }));

  if (ttlMs > 0) {
    collectionCache.set(cacheKey, {
      expiresAt: now + ttlMs,
      data: records,
    });
  }

  return records;
}

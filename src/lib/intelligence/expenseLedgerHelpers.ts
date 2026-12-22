import type { Firestore } from "firebase-admin/firestore";
import type { RawRecord } from "./firestoreLoader";
import { roundMoney, toNumber } from "./normalize";

export type AdminSequenceType = "gastos" | "vendors";

const SEQUENCE_PREFIX: Record<AdminSequenceType, string> = {
  gastos: "GAS",
  vendors: "PROV",
};

/**
 * Allocates the next ERP sequence number inside `companies/{companyId}/counters/sequences`
 * using an Admin SDK Firestore transaction.
 */
export async function allocateNextAdminSequence(
  db: Firestore,
  companyId: string,
  sequenceType: AdminSequenceType
): Promise<{ formatted: string; number: number }> {
  const counterRef = db
    .collection("companies")
    .doc(companyId)
    .collection("counters")
    .doc("sequences");

  return db.runTransaction(async (transaction) => {
    const snap = await transaction.get(counterRef);
    const data = snap.exists ? snap.data() || {} : {};
    const currentVal = data[sequenceType] !== undefined ? Number(data[sequenceType] || 0) : 0;
    const nextVal = currentVal + 1;
    transaction.set(counterRef, { [sequenceType]: nextVal }, { merge: true });
    const prefix = SEQUENCE_PREFIX[sequenceType];
    return {
      formatted: `${prefix}-${String(nextVal).padStart(5, "0")}`,
      number: nextVal,
    };
  });
}

export async function adjustDocNumericField(
  docRef: FirebaseFirestore.DocumentReference,
  fieldName: string,
  delta: number
): Promise<boolean> {
  if (!Number.isFinite(delta) || delta === 0) return false;
  const snap = await docRef.get();
  if (!snap.exists) return false;
  const current = toNumber(snap.data()?.[fieldName], 0);
  await docRef.update({
    [fieldName]: roundMoney(current + delta),
  });
  return true;
}

export function findVatInputAccount(accountingAccounts: RawRecord[]): RawRecord | null {
  const match = accountingAccounts.find(
    (a) => String(a.code || "").startsWith("118") && toNumber(a.level, 0) >= 2
  );
  return match || null;
}

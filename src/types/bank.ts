export interface BankTransaction {
  id: string;
  date: string; // YYYY-MM-DD
  concept: string;
  reference?: string;
  amount: number; // positive = INCOME, negative = EXPENSE
  type: 'INCOME' | 'EXPENSE' | 'TRANSFER' | 'ADJUSTMENT';
  balanceAfter?: number; // optional tracking, calculated client-side mostly
  createdAt: number;
  reconciled?: boolean;
  reconcileType?: 'match' | 'direct' | 'transfer' | 'refund' | 'tpv_batch' | string;
  matchedDocumentId?: string;
  matchedDocumentIds?: string[];
  matchedDocumentNumbers?: string[];
  matchedDocumentType?: string;
  matchedAccountId?: string;
  accountingAccountId?: string;
  matchedAt?: string;
  syncProvider?: string;
  syncfyAccountId?: string;
  syncfyTransactionId?: string;
  isSplitPart?: boolean;
  splitParentId?: string;
  splitParentConcept?: string;
  splitParentAmount?: number;
  splitParentData?: any;
  aiConfidenceScore?: number;
  aiReasoning?: string;
  aiMatchReason?: string;
  aiSuggestedAction?: string;
  aiSuggestedDocId?: string | null;
  requiresHumanReview?: boolean;
}

export interface BankAccount {
  id: string;
  name: string;
  type: "cash" | "bank" | "terminal" | string;
  currency: string;
  initialBalance: number;
  Name?: string;
  CurrencyCode?: string;
  isCredit?: boolean;
  Type?: number;
  TypeText?: string;
  syncProvider?: string;
  syncfyAccountId?: string;
  syncfyCredentialId?: string;
  syncfyAccountName?: string;
  lastSync?: string;
}

export function isCreditAccount(acc: any): boolean {
  if (!acc) return false;
  if (acc.isCredit === true) return true;
  if (acc.type === "credit" || acc.type === "card") return true;
  if (acc.Type === 1) return true;
  if (typeof acc.TypeText === "string" && /cr[eé]dito/i.test(acc.TypeText)) return true;
  if (typeof acc.name === "string" && /\b(tc|tarjeta|cr[eé]dito)\b/i.test(acc.name)) return true;
  if (typeof acc.Name === "string" && /\b(tc|tarjeta|cr[eé]dito)\b/i.test(acc.Name)) return true;
  return false;
}

/**
 * Resolves the ledger accounting account (`102`/`101` bank or `205`/`201` credit)
 * mapped to a physical bank/credit account.
 */
export function findBankAccountingAccount(physicalBankAccount: any, accountingAccountsAll: any[]): any {
  if (!physicalBankAccount) return null;
  const bankAccountingId = physicalBankAccount.accountId;
  if (bankAccountingId && bankAccountingId !== "undefined") {
    const acc = accountingAccountsAll.find((a) => a.id === bankAccountingId);
    if (acc) return acc;
  }

  const isCredit = isCreditAccount(physicalBankAccount);
  const bankName = String(physicalBankAccount.Name || physicalBankAccount.name || "")
    .toLowerCase()
    .trim();

  if (bankName) {
    if (isCredit) {
      let matchedAcc = accountingAccountsAll.find(
        (a) =>
          (a.code?.startsWith("205") || a.code?.startsWith("201")) &&
          String(a.name || "").toLowerCase().trim() === bankName
      );
      if (matchedAcc) return matchedAcc;

      matchedAcc = accountingAccountsAll.find(
        (a) =>
          (a.code?.startsWith("205") || a.code?.startsWith("201")) &&
          (bankName.includes(String(a.name || "").toLowerCase().trim()) ||
            String(a.name || "").toLowerCase().trim().includes(bankName))
      );
      if (matchedAcc) return matchedAcc;

      matchedAcc = accountingAccountsAll.find((a) => a.code?.startsWith("205"));
      if (matchedAcc) return matchedAcc;
    }

    let matchedAcc = accountingAccountsAll.find(
      (a) =>
        (a.code?.startsWith("102") || a.code?.startsWith("101")) &&
        String(a.name || "").toLowerCase().trim() === bankName
    );
    if (matchedAcc) return matchedAcc;

    matchedAcc = accountingAccountsAll.find(
      (a) =>
        (a.code?.startsWith("102") || a.code?.startsWith("101")) &&
        (bankName.includes(String(a.name || "").toLowerCase().trim()) ||
          String(a.name || "").toLowerCase().trim().includes(bankName))
    );
    if (matchedAcc) return matchedAcc;
  }

  if (isCredit) {
    return (
      accountingAccountsAll.find((a) => a.code?.startsWith("205")) || {
        id: "acc-205-01",
        code: "205.01",
        name: "Tarjetas de Crédito",
      }
    );
  }
  return (
    accountingAccountsAll.find((a) => a.code?.startsWith("102")) || {
      id: "acc-102-01",
      code: "102.01",
      name: "Bancos",
    }
  );
}


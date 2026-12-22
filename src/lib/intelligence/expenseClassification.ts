import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { cleanText } from "../services/bankTransactionMatcher";
import { getMexicoTodayISO } from "./dateUtils";
import { adjustDocNumericField } from "./expenseLedgerHelpers";
import { clearIntelligenceCache, fetchCompanyCollection, type RawRecord } from "./firestoreLoader";
import { normalizeText, roundMoney, toNumber } from "./normalize";
import type { IntelligenceResult } from "./types";

const TOP_LEVEL_SUMMARY_CODES = new Set(["100", "200", "300", "400", "500", "600", "700"]);
const CANCELLED_STATUSES = new Set(["cancelado", "cancelada", "cancelled"]);

export interface AccountingCatalogAccountRow {
  id: string;
  code: string;
  name: string;
  type: string;
  level: number;
  balance: number;
}

export interface CostCenterCatalogRow {
  id: string;
  code: string;
  name: string;
  classification: string;
}

export interface LocationCatalogRow {
  id: string;
  name: string;
  channelType: string;
}

export interface ListAccountingCatalogsOptions {
  accountScope?: "all" | "egresos";
  search?: string;
}

export interface ListAccountingCatalogsData {
  accounts: AccountingCatalogAccountRow[];
  costCenters: CostCenterCatalogRow[];
  locations: LocationCatalogRow[];
}

export interface UpdateExpenseClassificationInput {
  expenseId?: string;
  documentNumber?: string;
  satInvoiceId?: string;
  invoiceUuid?: string;
  collection?: "expenses" | "expenses_inbox";
  accountingAccountId?: string;
  accountingAccountCode?: string;
  accountingAccountName?: string;
  costCenterId?: string | null;
  costCenterCode?: string;
  costCenterName?: string;
  locationId?: string;
  locationName?: string;
  updateAllItems?: boolean;
  learnRule?: boolean;
  dryRun?: boolean;
}

export interface ClassificationActor {
  uid: string;
  email: string;
}

export interface UpdateExpenseClassificationData {
  dryRun: boolean;
  targetCollection: "expenses" | "expenses_inbox";
  expenseId: string | null;
  satInvoiceId: string | null;
  folio: string;
  vendorName: string;
  previous: {
    accountId: string | null;
    accountCode: string | null;
    accountName: string | null;
    costCenterId: string | null;
    costCenterName: string | null;
    locationId: string | null;
    locationName: string | null;
  };
  updated: {
    accountId: string | null;
    accountCode: string | null;
    accountName: string | null;
    costCenterId: string | null;
    costCenterName: string | null;
    locationId: string | null;
    locationName: string | null;
  };
  updatedJournalEntryIds: string[];
  adjustedAccountBalances: Array<{ accountId: string; accountCode: string; delta: number }>;
  learnedRuleSaved: boolean;
}

function buildResult<T>(
  companyId: string,
  data: T,
  scannedDocsCount: number,
  warnings: string[] = [],
  label = "Clasificación Contable de Gastos"
): IntelligenceResult<T> {
  const today = getMexicoTodayISO();
  return {
    data,
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: {
        startDate: today,
        endDate: today,
        label,
        timezone: "America/Mexico_City",
      },
      taxCriteria:
        "Actualización de cuenta contable y centro de costos con ajuste síncrono de pólizas y saldos en accounts.",
      warnings,
      scannedDocsCount,
      generatedAt: new Date().toISOString(),
    },
  };
}

function isOperativeAccount(acc: RawRecord): boolean {
  const code = String(acc.code || "").trim();
  if (TOP_LEVEL_SUMMARY_CODES.has(code)) return false;
  return toNumber(acc.level, 1) >= 1;
}

function isEgresoAccount(acc: RawRecord): boolean {
  const code = String(acc.code || "").trim();
  const type = String(acc.type || "").trim().toUpperCase();
  return (
    type === "GASTOS" ||
    type === "COSTOS" ||
    code.startsWith("5") ||
    code.startsWith("6") ||
    code.startsWith("7")
  );
}

function isCancelled(status: unknown): boolean {
  return CANCELLED_STATUSES.has(String(status || "").trim().toLowerCase());
}

/**
 * Lists operative accounting accounts, cost centers, and locations so MCP clients
 * can look up valid IDs/codes before creating or reclassifying expenses.
 */
export async function listAccountingCatalogs(
  db: Firestore,
  companyId: string,
  options: ListAccountingCatalogsOptions = {}
): Promise<IntelligenceResult<ListAccountingCatalogsData>> {
  const [rawAccounts, rawCostCenters, rawLocations] = await Promise.all([
    fetchCompanyCollection(db, companyId, "accounts"),
    fetchCompanyCollection(db, companyId, "cost_centers"),
    fetchCompanyCollection(db, companyId, "locations"),
  ]);

  const scope = options.accountScope || "all";
  const searchNorm = options.search ? normalizeText(options.search) : "";

  let accounts: AccountingCatalogAccountRow[] = rawAccounts
    .filter(isOperativeAccount)
    .filter((a) => (scope === "egresos" ? isEgresoAccount(a) : true))
    .map((a) => ({
      id: a.id,
      code: String(a.code || "").trim(),
      name: String(a.name || a.Name || a.id).trim(),
      type: String(a.type || "").trim(),
      level: toNumber(a.level, 1),
      balance: roundMoney(toNumber(a.balance, 0)),
    }))
    .filter((a) => {
      if (!searchNorm) return true;
      return (
        normalizeText(a.code).includes(searchNorm) ||
        normalizeText(a.name).includes(searchNorm)
      );
    })
    .sort((a, b) => a.code.localeCompare(b.code, "es") || a.name.localeCompare(b.name, "es"));

  const costCenters: CostCenterCatalogRow[] = rawCostCenters
    .map((cc) => ({
      id: cc.id,
      code: String(cc.code || "").trim(),
      name: String(cc.name || cc.Name || cc.id).trim(),
      classification: String(cc.classification || "gasto").trim(),
    }))
    .filter((cc) => {
      if (!searchNorm) return true;
      return (
        normalizeText(cc.code).includes(searchNorm) ||
        normalizeText(cc.name).includes(searchNorm) ||
        normalizeText(cc.classification).includes(searchNorm)
      );
    })
    .sort((a, b) => a.name.localeCompare(b.name, "es"));

  const locations: LocationCatalogRow[] = rawLocations
    .map((loc) => ({
      id: loc.id,
      name: String(loc.name || loc.Name || loc.id).trim(),
      channelType: String(loc.channelType || "traditional").trim(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "es"));

  return buildResult(
    companyId,
    { accounts, costCenters, locations },
    rawAccounts.length + rawCostCenters.length + rawLocations.length,
    [],
    "Catálogos Contables y Centros de Costos"
  );
}

function resolveTargetAccount(
  rawAccounts: RawRecord[],
  input: UpdateExpenseClassificationInput
): RawRecord | null {
  const operative = rawAccounts.filter(isOperativeAccount);

  if (input.accountingAccountId?.trim()) {
    const found = operative.find((a) => a.id === input.accountingAccountId!.trim());
    if (!found) {
      throw new Error(`No se encontró la cuenta contable '${input.accountingAccountId}'.`);
    }
    return found;
  }

  if (input.accountingAccountCode?.trim()) {
    const targetCode = input.accountingAccountCode.trim();
    const found = operative.find((a) => String(a.code || "").trim() === targetCode);
    if (!found) {
      throw new Error(`No se encontró ninguna cuenta contable con código '${targetCode}'.`);
    }
    return found;
  }

  if (input.accountingAccountName?.trim()) {
    const targetNorm = normalizeText(input.accountingAccountName);
    const exact = operative.filter((a) => normalizeText(a.name || a.Name || "") === targetNorm);
    if (exact.length === 1) return exact[0];
    const matches = operative.filter((a) =>
      normalizeText(a.name || a.Name || "").includes(targetNorm)
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Múltiples cuentas contables coinciden con '${input.accountingAccountName}': ${matches
          .slice(0, 6)
          .map((m) => `${String(m.code || "")} ${String(m.name || m.id)} (${m.id})`)
          .join(", ")}. Especifica accountingAccountId o accountingAccountCode.`
      );
    }
    throw new Error(`No se encontró ninguna cuenta contable coincidente con '${input.accountingAccountName}'.`);
  }

  return null;
}

function resolveTargetCostCenter(
  rawCostCenters: RawRecord[],
  input: UpdateExpenseClassificationInput
): { provided: boolean; cleared: boolean; costCenter: RawRecord | null } {
  if (input.costCenterId === null || input.costCenterId === "") {
    return { provided: true, cleared: true, costCenter: null };
  }

  if (input.costCenterId?.trim()) {
    const found = rawCostCenters.find((c) => c.id === input.costCenterId!.trim());
    if (!found) {
      throw new Error(`No se encontró el centro de costos '${input.costCenterId}'.`);
    }
    return { provided: true, cleared: false, costCenter: found };
  }

  if (input.costCenterCode?.trim()) {
    const targetCode = input.costCenterCode.trim().toLowerCase();
    const found = rawCostCenters.find(
      (c) => String(c.code || "").trim().toLowerCase() === targetCode
    );
    if (!found) {
      throw new Error(`No se encontró centro de costos con código '${input.costCenterCode}'.`);
    }
    return { provided: true, cleared: false, costCenter: found };
  }

  if (input.costCenterName?.trim()) {
    const targetNorm = normalizeText(input.costCenterName);
    const exact = rawCostCenters.filter(
      (c) => normalizeText(c.name || c.Name || "") === targetNorm
    );
    if (exact.length === 1) {
      return { provided: true, cleared: false, costCenter: exact[0] };
    }
    const matches = rawCostCenters.filter((c) =>
      normalizeText(c.name || c.Name || "").includes(targetNorm)
    );
    if (matches.length === 1) {
      return { provided: true, cleared: false, costCenter: matches[0] };
    }
    if (matches.length > 1) {
      throw new Error(
        `Múltiples centros de costos coinciden con '${input.costCenterName}': ${matches
          .map((m) => `${String(m.name || m.Name || m.id)} (${m.id})`)
          .join(", ")}. Especifica costCenterId.`
      );
    }
    throw new Error(`No se encontró centro de costos coincidente con '${input.costCenterName}'.`);
  }

  return { provided: false, cleared: false, costCenter: null };
}

function resolveOptionalLocation(
  rawLocations: RawRecord[],
  input: UpdateExpenseClassificationInput
): RawRecord | null {
  if (input.locationId?.trim()) {
    const found = rawLocations.find((l) => l.id === input.locationId!.trim());
    if (!found) {
      throw new Error(`No se encontró la sucursal '${input.locationId}'.`);
    }
    return found;
  }
  if (input.locationName?.trim()) {
    const targetNorm = normalizeText(input.locationName);
    const exact = rawLocations.find(
      (l) => normalizeText(l.name || l.Name || "") === targetNorm
    );
    if (exact) return exact;
    const matches = rawLocations.filter((l) =>
      normalizeText(l.name || l.Name || "").includes(targetNorm)
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Múltiples sucursales coinciden con '${input.locationName}'. Especifica locationId.`
      );
    }
    throw new Error(`No se encontró ninguna sucursal coincidente con '${input.locationName}'.`);
  }
  return null;
}

function resolveExpensePair(
  expenses: RawRecord[],
  inbox: RawRecord[],
  input: UpdateExpenseClassificationInput
): {
  primaryCollection: "expenses" | "expenses_inbox";
  expenseDoc: RawRecord | null;
  inboxDoc: RawRecord | null;
} {
  const idLookup = (input.expenseId || "").trim();
  const folioLookup = (input.documentNumber || "").trim().toLowerCase();
  const satLookup = (input.satInvoiceId || input.invoiceUuid || "").trim().toLowerCase();

  if (!idLookup && !folioLookup && !satLookup) {
    throw new Error(
      "Debes indicar cómo localizar el gasto: 'expenseId', 'documentNumber' (ej. GAS-00012), 'satInvoiceId' o 'invoiceUuid'."
    );
  }

  let expenseDoc: RawRecord | null = null;
  let inboxDoc: RawRecord | null = null;

  const findInExpenses = (): RawRecord | null => {
    if (idLookup) {
      const byId = expenses.find((e) => e.id === idLookup);
      if (byId) return byId;
    }
    if (folioLookup) {
      const matches = expenses.filter(
        (e) =>
          !isCancelled(e.status) &&
          (String(e.documentNumber || "").trim().toLowerCase() === folioLookup ||
            String(e.folio || "").trim().toLowerCase() === folioLookup ||
            String(e.invoiceNumber || "").trim().toLowerCase() === folioLookup)
      );
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        throw new Error(
          `Múltiples gastos coinciden con '${input.documentNumber}'. Especifica expenseId.`
        );
      }
    }
    if (satLookup) {
      const matches = expenses.filter(
        (e) =>
          !isCancelled(e.status) &&
          (String(e.satInvoiceId || "").trim().toLowerCase() === satLookup ||
            String(e.uuid || "").trim().toLowerCase() === satLookup)
      );
      if (matches.length === 1) return matches[0];
    }
    return null;
  };

  const findInInbox = (): RawRecord | null => {
    const key = satLookup || idLookup.toLowerCase();
    if (key) {
      const byIdOrUuid = inbox.find(
        (i) =>
          i.id.toLowerCase() === key ||
          String(i.uuid || "").trim().toLowerCase() === key
      );
      if (byIdOrUuid) return byIdOrUuid;
    }
    if (folioLookup) {
      const matches = inbox.filter(
        (i) =>
          !isCancelled(i.status) &&
          (String(i.folio || "").trim().toLowerCase() === folioLookup ||
            String(i.invoiceNumber || "").trim().toLowerCase() === folioLookup)
      );
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        throw new Error(
          `Múltiples facturas SAT coinciden con '${input.documentNumber}'. Especifica satInvoiceId o invoiceUuid.`
        );
      }
    }
    return null;
  };

  if (input.collection === "expenses_inbox") {
    inboxDoc = findInInbox();
  } else if (input.collection === "expenses") {
    expenseDoc = findInExpenses();
  } else {
    expenseDoc = findInExpenses();
    if (!expenseDoc || satLookup) {
      inboxDoc = findInInbox();
    }
  }

  // Cross-link sibling document if one side points to the other
  if (expenseDoc && !inboxDoc && (expenseDoc.satInvoiceId || expenseDoc.uuid)) {
    const linkedKey = String(expenseDoc.satInvoiceId || expenseDoc.uuid || "").toLowerCase();
    inboxDoc =
      inbox.find(
        (i) => i.id.toLowerCase() === linkedKey || String(i.uuid || "").toLowerCase() === linkedKey
      ) || null;
  }

  if (inboxDoc && !expenseDoc) {
    const linkedExpId = String(inboxDoc.linkedExpenseId || inboxDoc.expenseId || "").trim();
    if (linkedExpId) {
      expenseDoc = expenses.find((e) => e.id === linkedExpId) || null;
    }
    if (!expenseDoc) {
      expenseDoc =
        expenses.find(
          (e) =>
            !isCancelled(e.status) &&
            (String(e.satInvoiceId || "").toLowerCase() === inboxDoc!.id.toLowerCase() ||
              (inboxDoc!.uuid &&
                String(e.uuid || "").toLowerCase() === String(inboxDoc!.uuid).toLowerCase()))
        ) || null;
    }
  }

  if (!expenseDoc && !inboxDoc) {
    throw new Error(
      `No se encontró ningún gasto o CFDI con el criterio proporcionado.`
    );
  }

  const primary = expenseDoc || inboxDoc!;
  if (isCancelled(primary.status)) {
    throw new Error(`El documento '${primary.id}' está cancelado y no se puede reclasificar.`);
  }

  return {
    primaryCollection: expenseDoc ? "expenses" : "expenses_inbox",
    expenseDoc,
    inboxDoc,
  };
}

/**
 * Updates the accounting account (`accountId`) and/or cost center (`costCenterId`)
 * of an existing expense in `expenses` and/or `expenses_inbox`, synchronizing
 * linked `journal_entries` + `accounts` balances and optional learning rules.
 */
export async function updateExpenseClassification(
  db: Firestore,
  companyId: string,
  input: UpdateExpenseClassificationInput,
  actor: ClassificationActor
): Promise<IntelligenceResult<UpdateExpenseClassificationData>> {
  const [expenses, inbox, rawAccounts, rawCostCenters, rawLocations] = await Promise.all([
    fetchCompanyCollection(db, companyId, "expenses", 0),
    fetchCompanyCollection(db, companyId, "expenses_inbox", 0),
    fetchCompanyCollection(db, companyId, "accounts"),
    fetchCompanyCollection(db, companyId, "cost_centers"),
    fetchCompanyCollection(db, companyId, "locations"),
  ]);

  const targetAccount = resolveTargetAccount(rawAccounts, input);
  const ccResolution = resolveTargetCostCenter(rawCostCenters, input);
  const targetLocation = resolveOptionalLocation(rawLocations, input);

  if (!targetAccount && !ccResolution.provided && !targetLocation) {
    throw new Error(
      "Debes especificar al menos una cuenta contable, un centro de costos o una sucursal para actualizar."
    );
  }

  const { primaryCollection, expenseDoc, inboxDoc } = resolveExpensePair(expenses, inbox, input);
  const primary = expenseDoc || inboxDoc!;

  const prevAccountId = primary.accountId ? String(primary.accountId) : null;
  const prevAccountObj = prevAccountId
    ? rawAccounts.find((a) => a.id === prevAccountId)
    : primary.accountCode
    ? rawAccounts.find((a) => String(a.code || "").trim() === String(primary.accountCode).trim())
    : undefined;
  const prevAccountCode =
    (primary.accountCode ? String(primary.accountCode) : prevAccountObj?.code ? String(prevAccountObj.code) : null) ||
    null;
  const prevAccountName =
    (primary.accountName ? String(primary.accountName) : prevAccountObj?.name ? String(prevAccountObj.name) : null) ||
    null;

  const prevCostCenterId = primary.costCenterId ? String(primary.costCenterId) : null;
  const prevCostCenterObj = prevCostCenterId
    ? rawCostCenters.find((c) => c.id === prevCostCenterId)
    : undefined;
  const prevCostCenterName =
    (primary.costCenterName
      ? String(primary.costCenterName)
      : prevCostCenterObj
      ? String(prevCostCenterObj.name || prevCostCenterObj.Name || "")
      : null) || null;

  const prevLocationId = primary.locationId ? String(primary.locationId) : null;
  const prevLocationObj = prevLocationId
    ? rawLocations.find((l) => l.id === prevLocationId)
    : undefined;
  const prevLocationName =
    (primary.locationName
      ? String(primary.locationName)
      : prevLocationObj
      ? String(prevLocationObj.name || prevLocationObj.Name || "")
      : null) || null;

  const nextAccountId = targetAccount ? targetAccount.id : prevAccountId;
  const nextAccountCode = targetAccount ? String(targetAccount.code || "").trim() : prevAccountCode;
  const nextAccountName = targetAccount
    ? String(targetAccount.name || targetAccount.Name || "").trim()
    : prevAccountName;

  const nextCostCenterId = ccResolution.provided
    ? ccResolution.cleared
      ? null
      : ccResolution.costCenter!.id
    : prevCostCenterId;
  const nextCostCenterName = ccResolution.provided
    ? ccResolution.cleared
      ? null
      : String(ccResolution.costCenter!.name || ccResolution.costCenter!.Name || "").trim()
    : prevCostCenterName;

  const nextLocationId = targetLocation ? targetLocation.id : prevLocationId;
  const nextLocationName = targetLocation
    ? String(targetLocation.name || targetLocation.Name || "").trim()
    : prevLocationName;

  const accountChanged = Boolean(targetAccount && targetAccount.id !== prevAccountId);
  const folio = String(
    primary.documentNumber || primary.folio || primary.invoiceNumber || primary.uuid || primary.id
  );
  const vendorName = String(
    primary.vendorName || primary.emisorName || primary.providerName || "Proveedor"
  ).trim();

  // Locate linked journal entries across documentId, journalEntryId, outflows, and linkedBankTransactionId
  const companyRef = db.collection("companies").doc(companyId);
  const linkedDocIds = Array.from(
    new Set([expenseDoc?.id, inboxDoc?.id].filter((v): v is string => Boolean(v)))
  );
  const refIdsToCheck = new Set<string>();
  if (expenseDoc?.linkedBankTransactionId) {
    refIdsToCheck.add(String(expenseDoc.linkedBankTransactionId));
  }
  if (Array.isArray(expenseDoc?.linkedBankTransactionIds)) {
    for (const id of expenseDoc!.linkedBankTransactionIds) {
      if (id) refIdsToCheck.add(String(id));
    }
  }

  const outSnaps = await Promise.all(
    linkedDocIds.map((docId) =>
      companyRef.collection("outflows").where("documentId", "==", docId).get()
    )
  );
  for (const snap of outSnaps) {
    for (const oDoc of snap.docs) {
      refIdsToCheck.add(oDoc.id);
    }
  }

  const journalDocsMap = new Map<string, { ref: FirebaseFirestore.DocumentReference; data: RawRecord }>();
  const directJeId = expenseDoc?.journalEntryId ? String(expenseDoc.journalEntryId) : "";
  if (directJeId) {
    const directSnap = await companyRef.collection("journal_entries").doc(directJeId).get();
    if (directSnap.exists) {
      journalDocsMap.set(directSnap.id, {
        ref: directSnap.ref,
        data: { id: directSnap.id, ...(directSnap.data() || {}) },
      });
    }
  }

  const docJeSnaps = await Promise.all(
    linkedDocIds.map((docId) =>
      companyRef.collection("journal_entries").where("documentId", "==", docId).get()
    )
  );
  for (const snap of docJeSnaps) {
    for (const jDoc of snap.docs) {
      journalDocsMap.set(jDoc.id, {
        ref: jDoc.ref,
        data: { id: jDoc.id, ...(jDoc.data() || {}) },
      });
    }
  }

  const refJeSnaps = await Promise.all(
    Array.from(refIdsToCheck).map((refId) =>
      companyRef.collection("journal_entries").where("referenceId", "==", refId).get()
    )
  );
  for (const snap of refJeSnaps) {
    for (const jDoc of snap.docs) {
      journalDocsMap.set(jDoc.id, {
        ref: jDoc.ref,
        data: { id: jDoc.id, ...(jDoc.data() || {}) },
      });
    }
  }

  // Filter active journal entries & preview/compute balance deltas
  const activeJournals = Array.from(journalDocsMap.values()).filter(
    ({ data }) => String(data.status || "activa").toLowerCase() !== "cancelada"
  );

  const plannedBalanceDeltas = new Map<string, number>();
  const plannedJournalUpdates: Array<{
    id: string;
    ref: FirebaseFirestore.DocumentReference;
    entries: Array<Record<string, unknown>>;
  }> = [];

  for (const { ref, data } of activeJournals) {
    const entries = Array.isArray(data.entries)
      ? (data.entries as Array<Record<string, unknown>>)
      : [];
    if (entries.length === 0) continue;

    let touched = false;
    const newEntries = entries.map((entry) => {
      const debitAmt = roundMoney(toNumber(entry.debit, 0));
      const creditAmt = roundMoney(toNumber(entry.credit, 0));
      if (debitAmt <= 0 || creditAmt > 0) return entry;

      const entryCode = String(entry.accountCode || "").trim();
      const entryAccId = entry.accountId ? String(entry.accountId) : "";
      const isVatLine =
        entryCode.startsWith("118") && entryAccId !== prevAccountId;
      if (isVatLine) return entry;

      // Matches old expense account or is an egreso/costo line (5xx/6xx/7xx)
      const isTargetExpenseDebit =
        (prevAccountId && entryAccId === prevAccountId) ||
        (prevAccountCode && entryCode === prevAccountCode) ||
        entryCode.startsWith("5") ||
        entryCode.startsWith("6") ||
        entryCode.startsWith("7");

      if (!isTargetExpenseDebit) return entry;

      touched = true;
      const updatedLine: Record<string, unknown> = { ...entry };
      if (targetAccount) {
        if (entryAccId && entryAccId !== targetAccount.id) {
          plannedBalanceDeltas.set(
            entryAccId,
            roundMoney((plannedBalanceDeltas.get(entryAccId) || 0) - debitAmt)
          );
          plannedBalanceDeltas.set(
            targetAccount.id,
            roundMoney((plannedBalanceDeltas.get(targetAccount.id) || 0) + debitAmt)
          );
        }
        updatedLine.accountId = targetAccount.id;
        updatedLine.accountCode = String(targetAccount.code || "");
        updatedLine.accountName = String(targetAccount.name || targetAccount.Name || "");
      }
      if (ccResolution.provided) {
        updatedLine.costCenterId = nextCostCenterId;
      }
      return updatedLine;
    });

    if (touched) {
      plannedJournalUpdates.push({ id: ref.id, ref, entries: newEntries });
    }
  }

  const adjustedAccountBalances = Array.from(plannedBalanceDeltas.entries())
    .filter(([, delta]) => Math.abs(delta) >= 0.005)
    .map(([accountId, delta]) => {
      const accObj = rawAccounts.find((a) => a.id === accountId);
      return {
        accountId,
        accountCode: String(accObj?.code || ""),
        delta,
      };
    });

  if (input.dryRun) {
    return buildResult(
      companyId,
      {
        dryRun: true,
        targetCollection: primaryCollection,
        expenseId: expenseDoc ? expenseDoc.id : null,
        satInvoiceId: inboxDoc ? inboxDoc.id : null,
        folio,
        vendorName,
        previous: {
          accountId: prevAccountId,
          accountCode: prevAccountCode,
          accountName: prevAccountName,
          costCenterId: prevCostCenterId,
          costCenterName: prevCostCenterName,
          locationId: prevLocationId,
          locationName: prevLocationName,
        },
        updated: {
          accountId: nextAccountId,
          accountCode: nextAccountCode,
          accountName: nextAccountName,
          costCenterId: nextCostCenterId,
          costCenterName: nextCostCenterName,
          locationId: nextLocationId,
          locationName: nextLocationName,
        },
        updatedJournalEntryIds: plannedJournalUpdates.map((j) => j.id),
        adjustedAccountBalances,
        learnedRuleSaved: false,
      },
      expenses.length + inbox.length + rawAccounts.length + rawCostCenters.length
    );
  }

  const nowIso = new Date().toISOString();

  // Build shared classification patch
  const buildClassificationPatch = (existingDoc: RawRecord): Record<string, unknown> => {
    const patch: Record<string, unknown> = {
      updatedAt: nowIso,
      updatedBy: actor.email,
      updatedVia: "mcp",
    };
    if (targetAccount) {
      patch.accountId = targetAccount.id;
      patch.accountCode = String(targetAccount.code || "").trim();
      patch.accountName = String(targetAccount.name || targetAccount.Name || "").trim();
    }
    if (ccResolution.provided) {
      patch.costCenterId = nextCostCenterId;
      patch.costCenterName = nextCostCenterName;
    }
    if (targetLocation) {
      patch.locationId = targetLocation.id;
      patch.locationName = nextLocationName;
    }

    if (input.updateAllItems !== false && Array.isArray(existingDoc.items) && existingDoc.items.length > 0) {
      patch.items = (existingDoc.items as Array<Record<string, unknown>>).map((item) => ({
        ...item,
        ...(targetAccount ? { accountId: targetAccount.id } : {}),
        ...(ccResolution.provided ? { costCenterId: nextCostCenterId } : {}),
        ...(targetLocation ? { locationId: targetLocation.id } : {}),
      }));
    }
    return patch;
  };

  if (expenseDoc) {
    await companyRef
      .collection("expenses")
      .doc(expenseDoc.id)
      .update({
        ...buildClassificationPatch(expenseDoc),
        updatedAtServer: FieldValue.serverTimestamp(),
      });
  }

  if (inboxDoc) {
    await companyRef
      .collection("expenses_inbox")
      .doc(inboxDoc.id)
      .update(buildClassificationPatch(inboxDoc));
  }

  // Update linked journal entries and adjust account balances
  for (const jUpd of plannedJournalUpdates) {
    await jUpd.ref.update({
      entries: jUpd.entries,
      updatedAt: nowIso,
      updatedBy: actor.email,
    });
  }

  for (const adj of adjustedAccountBalances) {
    await adjustDocNumericField(companyRef.collection("accounts").doc(adj.accountId), "balance", adj.delta);
  }

  // Persist optional classification learning rule for vendor
  let learnedRuleSaved = false;
  const vendorId = primary.vendorId ? String(primary.vendorId).trim() : "";
  if (input.learnRule !== false && (nextAccountId || ccResolution.provided)) {
    if (vendorId) {
      const vendorSnap = await companyRef.collection("vendors").doc(vendorId).get();
      if (vendorSnap.exists) {
        const vendorPatch: Record<string, unknown> = {};
        if (nextAccountId) vendorPatch.defaultAccountId = nextAccountId;
        if (ccResolution.provided) vendorPatch.defaultCostCenterId = nextCostCenterId;
        await vendorSnap.ref.set(vendorPatch, { merge: true });
        learnedRuleSaved = true;
      }
    }

    if (nextAccountId) {
      const firstItem = Array.isArray(primary.items) && primary.items.length > 0
        ? (primary.items[0] as Record<string, unknown>)
        : undefined;
      const productName = String(firstItem?.productName || primary.concept || "").trim();
      const claveProdServ = String(firstItem?.claveProdServ || "").trim();

      if (vendorId && productName) {
        const cleanPName = cleanText(productName);
        if (cleanPName) {
          const ruleId = `vi_${vendorId}_${cleanPName.slice(0, 40).replace(/\s+/g, "_")}`;
          await companyRef
            .collection("expense_classification_rules")
            .doc(ruleId)
            .set(
              {
                id: ruleId,
                targetType: "vendor_item",
                vendorId,
                vendorName,
                productName,
                accountId: nextAccountId,
                accountCode: nextAccountCode || "",
                accountName: nextAccountName || "",
                costCenterId: nextCostCenterId,
                costCenterName: nextCostCenterName,
                confidence: 0.95,
                usageCount: 1,
                lastUsedAt: nowIso,
                source: "user_edit",
              },
              { merge: true }
            );
          learnedRuleSaved = true;
        }
      }

      if (claveProdServ.length >= 4) {
        const ruleId = `sat_${claveProdServ}`;
        await companyRef
          .collection("expense_classification_rules")
          .doc(ruleId)
          .set(
            {
              id: ruleId,
              targetType: "sat_clave",
              claveProdServ,
              vendorId: vendorId || null,
              productName: productName || null,
              accountId: nextAccountId,
              accountCode: nextAccountCode || "",
              accountName: nextAccountName || "",
              costCenterId: nextCostCenterId,
              costCenterName: nextCostCenterName,
              confidence: 0.95,
              usageCount: 1,
              lastUsedAt: nowIso,
              source: "user_edit",
            },
            { merge: true }
          );
        learnedRuleSaved = true;
      }
    }
  }

  clearIntelligenceCache(companyId);

  const warnings: string[] = [];
  if (!accountChanged && targetAccount) {
    warnings.push("La cuenta contable indicada ya coincidía con la asignada actualmente.");
  }

  return buildResult(
    companyId,
    {
      dryRun: false,
      targetCollection: primaryCollection,
      expenseId: expenseDoc ? expenseDoc.id : null,
      satInvoiceId: inboxDoc ? inboxDoc.id : null,
      folio,
      vendorName,
      previous: {
        accountId: prevAccountId,
        accountCode: prevAccountCode,
        accountName: prevAccountName,
        costCenterId: prevCostCenterId,
        costCenterName: prevCostCenterName,
        locationId: prevLocationId,
        locationName: prevLocationName,
      },
      updated: {
        accountId: nextAccountId,
        accountCode: nextAccountCode,
        accountName: nextAccountName,
        costCenterId: nextCostCenterId,
        costCenterName: nextCostCenterName,
        locationId: nextLocationId,
        locationName: nextLocationName,
      },
      updatedJournalEntryIds: plannedJournalUpdates.map((j) => j.id),
      adjustedAccountBalances,
      learnedRuleSaved,
    },
    expenses.length + inbox.length + rawAccounts.length + rawCostCenters.length,
    warnings
  );
}

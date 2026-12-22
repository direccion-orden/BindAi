export {
  clearIntelligenceCache,
  fetchBankAccountTransactions,
  fetchCompanyCollection,
  type RawRecord,
} from "./firestoreLoader";

export {
  MONTH_NAMES_ES,
  MONTH_SHORT_ES,
  addDaysISO,
  addToAgingBuckets,
  classifyAgingBucket,
  createEmptyAgingBuckets,
  daysBetweenISO,
  getMexicoTodayISO,
  isISODateInRange,
  lastDayOfMonthISO,
  normalizeDateToMexicoISO,
  parseISODateParts,
  resolvePeriodRange,
} from "./dateUtils";

export { normalizeText, roundMoney, roundPct, toNumber } from "./normalize";

export type {
  AgingBuckets,
  IntelligenceMetadata,
  IntelligenceResult,
  PeriodFilter,
  PeriodPreset,
  ResolvedDateRange,
} from "./types";

export {
  computeSalesBreakdown,
  computeSalesDocumentsList,
  computeSalesSummary,
  getSalesBreakdown,
  getSalesSummary,
  listSalesDocuments,
  loadSalesDataset,
  type SalesBreakdownData,
  type SalesBreakdownDimension,
  type SalesBreakdownRow,
  type SalesDocumentItem,
  type SalesDocumentRow,
  type SalesDocumentsListData,
  type SalesFilterOptions,
  type SalesInputDataset,
  type SalesSummaryData,
} from "./sales";

export {
  buildCostCenterLookup,
  classifyExpenseForPnl,
  classifyOpexBucket,
  classifyPostEbitda,
  computePnlStatement,
  deduplicateExpensesAndInbox,
  getPnlStatement,
  isBalanceSheetPassThrough,
  isCostoOperativo,
  loadPnlDataset,
  resolveCostCenterName,
  type CostCenterLookup,
  type PnlClassification,
  type PnlColumnTotals,
  type PnlComparisonMode,
  type PnlCostCenterLine,
  type PnlInputDataset,
  type PnlQueryOptions,
  type PnlStatementData,
} from "./pnl";

export {
  computeRealCashFlow,
  getRealCashFlow,
  loadCashFlowDataset,
  type BankAccountBalanceRow,
  type BankAccountWithTransactions,
  type CashFlowInputDataset,
  type CashFlowQueryOptions,
  type RealCashFlowData,
} from "./cashFlow";

export {
  computeExpensesAndCostsList,
  listExpensesAndCosts,
  type ExpenseRecordRow,
  type ExpensesInputDataset,
  type ExpensesListData,
  type ExpensesListOptions,
} from "./expenses";

export {
  computeAccountsReceivableSummary,
  computeClientReceivableDetail,
  getAccountsReceivableReportData,
  getAccountsReceivableSummary,
  getClientReceivableDetail,
  isDocumentPaymentMatch,
  loadAccountsReceivableDataset,
  type AccountsReceivableFilterOptions,
  type AccountsReceivableInputDataset,
  type AccountsReceivableReportData,
  type AccountsReceivableReportOptions,
  type AccountsReceivableSummaryData,
  type ClientReceivableDetailData,
  type ClientReceivableGroup,
  type ReceivableDocRow,
} from "./accountsReceivable";

export {
  generateAccountsReceivablePdf,
  renderAccountsReceivablePdfBuffer,
  type GeneratedCxCPdfResult,
} from "./accountsReceivablePdf";

export {
  generateSalesDocumentPdf,
  renderSalesDocumentPdfBuffer,
  resolveSalesDocumentForPdf,
  type GeneratedSalesDocPdfResult,
  type ResolvedSalesPdfDocument,
  type ResolvedSalesPdfItem,
  type SalesPdfDocumentType,
} from "./salesDocumentPdf";

export {
  computeAccountsPayableSummary,
  computeProviderPayableDetail,
  getAccountsPayableSummary,
  getProviderPayableDetail,
  loadAccountsPayableDataset,
  type AccountsPayableFilterOptions,
  type AccountsPayableInputDataset,
  type AccountsPayableSummaryData,
  type PayableDocRow,
  type PayableDocType,
  type ProviderPayableDetailData,
  type ProviderPayableGroup,
} from "./accountsPayable";

export {
  EDITABLE_ORDER_STATUSES,
  createSalesOrder,
  getSalesOrder,
  searchOrderCatalog,
  updateSalesOrder,
  type CreateSalesOrderInput,
  type OrderActor,
  type OrderCatalogClientRow,
  type OrderCatalogLocationRow,
  type OrderCatalogProductRow,
  type OrderCatalogProjectRow,
  type OrderCatalogScope,
  type OrderCatalogWarehouseRow,
  type OrderLineInput,
  type SalesOrderDetailData,
  type SalesOrderMutationData,
  type SearchOrderCatalogData,
  type SearchOrderCatalogOptions,
  type SerializedOrderItem,
  type UpdateSalesOrderInput,
} from "./salesOrders";

export {
  createPaymentEvidence,
  detectEvidenceFormat,
  validateDownloadUrl,
  type CreatePaymentEvidenceData,
  type CreatePaymentEvidenceInput,
  type CreatePaymentEvidenceRuntimeOptions,
  type DetectedEvidenceFormat,
  type EvidenceActor,
  type EvidenceBucketFileLike,
  type EvidenceStorageLike,
  type McpUploadedFileInput,
  type PaymentEvidenceDetailData,
} from "./paymentEvidences";

export {
  findReconciliationCandidates,
  listBankAccounts,
  listBankTransactions,
  reconcileBankTransaction,
  unreconcileBankTransactionServer,
  type BankAccountSummaryRow,
  type BankTransactionRow,
  type CandidateMatchItem,
  type FindReconciliationCandidatesData,
  type ListBankAccountsData,
  type ListBankTransactionsData,
  type ListBankTransactionsOptions,
  type ReconcileBankTransactionInput,
  type ReconcileBankTransactionResultData,
  type UnreconcileBankTransactionResultData,
} from "./bankReconciliation";

export {
  registerExpenseFromTransfer,
  type BankTransactionCandidateSummary,
  type FiscalInvoiceCandidateSummary,
  type RegisterExpenseFromTransferData,
  type RegisterExpenseFromTransferInput,
  type RegisterExpenseFromTransferRuntimeOptions,
  type TransferActor,
} from "./transferExpenses";

export {
  listAccountingCatalogs,
  updateExpenseClassification,
  type AccountingCatalogAccountRow,
  type ClassificationActor,
  type CostCenterCatalogRow,
  type ListAccountingCatalogsData,
  type ListAccountingCatalogsOptions,
  type LocationCatalogRow,
  type UpdateExpenseClassificationData,
  type UpdateExpenseClassificationInput,
} from "./expenseClassification";

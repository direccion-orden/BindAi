import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import {
  createPaymentEvidence,
  createSalesOrder,
  findReconciliationCandidates,
  getAccountsPayableSummary,
  getAccountsReceivableReportData,
  getAccountsReceivableSummary,
  getClientReceivableDetail,
  getMexicoTodayISO,
  getPnlStatement,
  getProviderPayableDetail,
  getRealCashFlow,
  getSalesBreakdown,
  getSalesOrder,
  getSalesSummary,
  listAccountingCatalogs,
  listBankAccounts,
  listBankTransactions,
  listExpensesAndCosts,
  listSalesDocuments,
  reconcileBankTransaction,
  registerExpenseFromTransfer,
  resolveSalesDocumentForPdf,
  searchOrderCatalog,
  unreconcileBankTransactionServer,
  updateExpenseClassification,
  updateSalesOrder,
  type EvidenceStorageLike,
  type IntelligenceResult,
  type PeriodFilter,
} from "../../src/lib/intelligence/index.js";
import type { ServerConfig } from "./config.js";
import type { UserAuthorizer } from "./firebase.js";
import { logEvent } from "./logger.js";
import {
  createCxCPdfDownloadToken,
  createSalesDocPdfDownloadToken,
} from "./reportTokens.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const ORDER_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const OpenAIUploadedFileSchema = z
  .object({
    download_url: z.string().describe("URL temporal HTTPS inyectada por ChatGPT para descargar el archivo."),
    file_id: z.string().describe("Identificador del archivo en ChatGPT."),
    mime_type: z.string().optional().describe("Tipo MIME reportado (ej. image/jpeg, application/pdf)."),
    file_name: z.string().optional().describe("Nombre original del archivo."),
  })
  .strict();

const OrderLineInputSchema = z.object({
  productId: z.string().optional().describe("ID del producto obtenido vía search_order_catalog."),
  variantId: z.string().optional().describe("ID de la variante obtenido vía search_order_catalog."),
  sku: z.string().optional().describe("SKU exacto de la variante si no se envía variantId."),
  quantity: z.number().positive().describe("Cantidad solicitada (> 0)."),
  unitPrice: z
    .number()
    .min(0)
    .optional()
    .describe("Precio unitario sin IVA (opcional; por defecto usa el precio de catálogo)."),
  discountPercentage: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("Porcentaje de descuento manual en la partida (0-100)."),
  comment: z.string().max(500).optional().describe("Nota o comentario de la partida."),
  description: z.string().max(1000).optional().describe("Descripción adicional (útil para servicios)."),
});

const PeriodFilterSchema = z
  .object({
    preset: z
      .enum([
        "today",
        "yesterday",
        "this_month",
        "last_month",
        "last_30_days",
        "this_quarter",
        "this_year",
        "ytd",
        "last_6_months",
        "last_12_months",
        "all",
      ])
      .optional()
      .describe(
        "Preset de periodo (ej. this_month, last_month, this_quarter, this_year, last_30_days, all)."
      ),
    startDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("Fecha inicial YYYY-MM-DD (America/Mexico_City)."),
    endDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("Fecha final YYYY-MM-DD (America/Mexico_City)."),
    year: z.number().int().min(2000).max(2100).optional().describe("Año calendario (ej. 2026)."),
    month: z.number().int().min(1).max(12).optional().describe("Mes calendario 1-12."),
    quarter: z.number().int().min(1).max(4).optional().describe("Trimestre 1-4."),
  })
  .optional();

function extractAuthContext(authInfo?: AuthInfo): {
  companyId: string;
  uid: string;
  email: string;
} {
  const extra = (authInfo?.extra || {}) as Record<string, unknown>;
  const companyId = typeof extra.companyId === "string" ? extra.companyId : "";
  const uid = typeof extra.uid === "string" ? extra.uid : "";
  const email = typeof extra.email === "string" ? extra.email : "";
  if (!companyId || !uid) {
    throw new Error("Contexto de autenticación OAuth faltante (companyId/uid).");
  }
  return { companyId, uid, email };
}

function toToolResponse<T>(result: IntelligenceResult<T>) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
}

export interface McpServerOptions {
  config?: ServerConfig;
  authorizer?: UserAuthorizer;
  storage?: EvidenceStorageLike;
  evidenceFetcher?: typeof fetch;
}

export function createEodcMcpServer(db: Firestore, options: McpServerOptions = {}): McpServer {
  const server = new McpServer({
    name: "eodc-intelligence-mcp",
    version: "1.2.0",
  });

  const assertWriteAuthorized = async (
    ctx: { companyId: string; uid: string; email: string },
    authInfo: AuthInfo | undefined,
    policy: {
      enabled: boolean;
      disabledMessage: string;
      requiredScope: string;
      allowedEmails: string[];
      allowedRoles?: string[];
      deniedMessage: string;
    }
  ) => {
    if (!policy.enabled) {
      throw new Error(policy.disabledMessage);
    }
    const scopes = Array.isArray(authInfo?.scopes) ? authInfo.scopes : [];
    if (!scopes.includes(policy.requiredScope)) {
      throw new Error(
        `El token actual no incluye el permiso '${policy.requiredScope}'. Reconecta o reautoriza el conector MCP en ChatGPT.`
      );
    }

    let currentRole: string | undefined;
    let currentEmail = ctx.email.toLowerCase();
    if (options.authorizer) {
      const profile = await options.authorizer.revalidateUid(ctx.uid);
      currentEmail = profile.email.toLowerCase();
      currentRole = profile.role?.trim().toLowerCase();
    }

    if (policy.allowedEmails.length > 0 && !policy.allowedEmails.includes(currentEmail)) {
      throw new Error(policy.deniedMessage);
    }

    const allowedRoles = policy.allowedRoles || [];
    if (allowedRoles.length > 0 && (!currentRole || !allowedRoles.includes(currentRole))) {
      throw new Error(policy.deniedMessage);
    }
  };

  const withWriteAudit = async <T>(
    toolName: string,
    payload: unknown,
    authInfo: AuthInfo | undefined,
    policy: Parameters<typeof assertWriteAuthorized>[2],
    runner: (ctx: { companyId: string; uid: string; email: string }) => Promise<IntelligenceResult<T>>
  ) => {
    const start = Date.now();
    const ctx = extractAuthContext(authInfo);
    try {
      await assertWriteAuthorized(ctx, authInfo, policy);
      const result = await runner(ctx);
      logEvent("INFO", "mcp_write_tool_call", {
        tool: toolName,
        uid: ctx.uid,
        email: ctx.email,
        companyId: ctx.companyId,
        payload,
        durationMs: Date.now() - start,
        status: "ok",
      });
      return toToolResponse(result);
    } catch (err) {
      logEvent("ERROR", "mcp_write_tool_error", {
        tool: toolName,
        uid: ctx.uid,
        email: ctx.email,
        companyId: ctx.companyId,
        payload,
        durationMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };

  const orderWritePolicy = () => ({
    enabled: options.config ? options.config.enableSalesOrderWrite : true,
    disabledMessage: "La creación y edición de pedidos vía MCP está deshabilitada.",
    requiredScope: "erp:orders:write",
    allowedEmails: options.config?.salesOrderWriteAllowedEmails || [],
    allowedRoles: options.config?.salesOrderWriteAllowedRoles || [],
    deniedMessage: "Tu usuario no tiene permisos para crear o editar pedidos desde el MCP.",
  });

  const evidenceWritePolicy = () => ({
    enabled: options.config ? options.config.enablePaymentEvidenceWrite : true,
    disabledMessage: "La carga de evidencias de pago vía MCP está deshabilitada.",
    requiredScope: "erp:evidences:write",
    allowedEmails: options.config?.paymentEvidenceWriteAllowedEmails || [],
    deniedMessage: "Tu usuario no tiene permisos para subir evidencias de pago desde el MCP.",
  });

  const reconciliationWritePolicy = () => ({
    enabled: options.config ? options.config.enableBankReconciliationWrite : true,
    disabledMessage: "La conciliación bancaria vía MCP está deshabilitada.",
    requiredScope: "erp:reconciliation:write",
    allowedEmails: options.config?.bankReconciliationWriteAllowedEmails || [],
    allowedRoles: options.config?.bankReconciliationWriteAllowedRoles || [],
    deniedMessage: "Tu usuario no tiene permisos para conciliar o desconciliar movimientos bancarios desde el MCP.",
  });

  const withAudit = async <T>(
    toolName: string,
    filters: unknown,
    authInfo: AuthInfo | undefined,
    runner: (ctx: { companyId: string; uid: string; email: string }) => Promise<IntelligenceResult<T>>
  ) => {
    const start = Date.now();
    const ctx = extractAuthContext(authInfo);
    try {
      const result = await runner(ctx);
      logEvent("INFO", "mcp_tool_call", {
        tool: toolName,
        uid: ctx.uid,
        companyId: ctx.companyId,
        filters,
        durationMs: Date.now() - start,
        scannedDocsCount: result.metadata.scannedDocsCount,
        warningsCount: result.metadata.warnings.length,
        status: "ok",
      });
      return toToolResponse(result);
    } catch (err) {
      logEvent("ERROR", "mcp_tool_error", {
        tool: toolName,
        uid: ctx.uid,
        companyId: ctx.companyId,
        filters,
        durationMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };

  // 1. get_sales_summary
  server.registerTool(
    "get_sales_summary",
    {
      title: "Resumen de Ventas (Con IVA + Sin IVA)",
      description:
        "Obtiene las ventas totales en MXN (con IVA como métrica principal y subtotalSinIva complementario), documentos, unidades vendidas, ticket promedio, cumplimiento contra metas (sales_goals) y pedidos pendientes (backlog).",
      inputSchema: {
        period: PeriodFilterSchema,
        locationId: z.string().optional().describe("ID de sucursal específico."),
        locationName: z.string().optional().describe("Nombre de sucursal."),
        businessLineId: z.string().optional().describe("ID de línea de negocio."),
        businessLineName: z.string().optional().describe("Nombre de línea de negocio."),
        channel: z.enum(["all", "traditional", "digital"]).optional().describe("Canal comercial."),
        segment: z
          .enum(["all", "proyectos", "independiente"])
          .optional()
          .describe("Segmento Proyectos (Mty + CDMX) vs Venta Independiente."),
        category: z.string().optional().describe("ID o nombre de categoría de producto."),
        clientSearch: z.string().optional().describe("Filtro parcial por nombre de cliente."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_sales_summary", args, extra.authInfo, ({ companyId }) =>
        getSalesSummary(db, companyId, {
          ...args,
          period: args.period as PeriodFilter | undefined,
        })
      )
  );

  // 2. get_sales_breakdown
  server.registerTool(
    "get_sales_breakdown",
    {
      title: "Desglose de Ventas por Dimensión",
      description:
        "Desglosa las ventas en MXN (con IVA y sin IVA) por sucursal, línea de negocio, canal (Tradicional/Digital), proyectos vs venta independiente, categoría, top clientes, top productos o serie mensual.",
      inputSchema: {
        dimension: z
          .enum([
            "sucursal",
            "linea_negocio",
            "canal",
            "proyectos_vs_independiente",
            "categoria",
            "top_clientes",
            "top_productos",
            "mensual",
          ])
          .describe("Dimensión de agrupación."),
        period: PeriodFilterSchema,
        locationId: z.string().optional(),
        businessLineId: z.string().optional(),
        channel: z.enum(["all", "traditional", "digital"]).optional(),
        segment: z.enum(["all", "proyectos", "independiente"]).optional(),
        category: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Máximo de filas (por defecto 15)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_sales_breakdown", args, extra.authInfo, ({ companyId }) =>
        getSalesBreakdown(
          db,
          companyId,
          args.dimension,
          {
            period: args.period as PeriodFilter | undefined,
            locationId: args.locationId,
            businessLineId: args.businessLineId,
            channel: args.channel,
            segment: args.segment,
            category: args.category,
          },
          args.limit ?? 15
        )
      )
  );

  // 3. list_sales_documents
  server.registerTool(
    "list_sales_documents",
    {
      title: "Listado de Documentos de Venta",
      description:
        "Lista remisiones, facturas o pedidos filtrados por periodo, sucursal, cliente y estatus de cobro (incluye saldo pendiente y opcionalmente partidas).",
      inputSchema: {
        docType: z
          .enum(["all", "remision", "factura", "pedido"])
          .optional()
          .describe("Tipo de documento ('all' excluye facturas ya ligadas a remisión/POS)."),
        period: PeriodFilterSchema,
        locationId: z.string().optional(),
        clientSearch: z.string().optional(),
        status: z.string().optional(),
        paymentStatus: z.string().optional(),
        includeItems: z.boolean().optional().describe("Incluir detalle de partidas."),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("list_sales_documents", args, extra.authInfo, ({ companyId }) =>
        listSalesDocuments(db, companyId, {
          ...args,
          period: args.period as PeriodFilter | undefined,
        })
      )
  );

  // 4. get_pnl_statement
  server.registerTool(
    "get_pnl_statement",
    {
      title: "Estado de Resultados (P&L Real Sin IVA)",
      description:
        "Calcula el Estado de Resultados contable SIN IVA en MXN: Ingresos Netos, Costo de Ventas, Utilidad y Margen Bruto reales, OPEX (nómina, renta, marketing, servicios, otros y por centro de costos), EBITDA, Gastos Financieros, Impuestos, Dividendos y Utilidad Neta/Retenida, con comparativos MoM, YoY o QoQ.",
      inputSchema: {
        period: PeriodFilterSchema,
        mode: z
          .enum([
            "period",
            "monthly",
            "quarterly",
            "mom",
            "yoy_month",
            "qoq",
            "yoy_quarter",
            "yoy_year",
          ])
          .optional()
          .describe("Modo de presentación o comparativo (period, monthly, quarterly, mom, yoy_month, qoq, yoy_quarter, yoy_year)."),
        locationId: z.string().optional().describe("Filtrar por sucursal específica."),
        locationName: z.string().optional(),
        includeCostCenterBreakdown: z.boolean().optional(),
        includeBranchBreakdown: z.boolean().optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_pnl_statement", args, extra.authInfo, ({ companyId }) =>
        getPnlStatement(db, companyId, {
          ...args,
          period: args.period as PeriodFilter | undefined,
        })
      )
  );

  // 5. get_real_cash_flow
  server.registerTool(
    "get_real_cash_flow",
    {
      title: "Flujo de Efectivo Histórico Real y Saldos Bancarios",
      description:
        "Calcula el flujo de efectivo histórico real en MXN: Entradas reales (colección payments) menos Salidas reales (colección outflows), flujo neto, desgloses por método/sucursal/tipo/banco/proveedor, serie mensual y saldos actuales en cuentas bancarias (separando tarjetas de crédito).",
      inputSchema: {
        period: PeriodFilterSchema,
        locationId: z.string().optional(),
        method: z.string().optional().describe("Método de pago (Transferencia, Efectivo, Tarjeta, etc.)."),
        inflowDocumentType: z.string().optional(),
        outflowDocumentType: z
          .enum(["all", "orden_compra", "gasto", "recepcion", "gasto_manual"])
          .optional(),
        bankAccountId: z.string().optional(),
        providerSearch: z.string().optional(),
        includeMonthlySeries: z.boolean().optional(),
        includeBankAccounts: z.boolean().optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_real_cash_flow", args, extra.authInfo, ({ companyId }) =>
        getRealCashFlow(db, companyId, {
          ...args,
          period: args.period as PeriodFilter | undefined,
        })
      )
  );

  // 6. list_expenses_and_costs
  server.registerTool(
    "list_expenses_and_costs",
    {
      title: "Detalle de Gastos y Costos (Deduplicado)",
      description:
        "Lista gastos y costos deduplicados entre expenses y expenses_inbox, filtrables por centro de costos, clasificación P&L (costo, gasto, financiero, impuestos, dividendos, balance), proveedor, estatus fiscal y estatus de pago.",
      inputSchema: {
        period: PeriodFilterSchema,
        costCenterId: z.string().optional(),
        costCenterName: z.string().optional(),
        pnlClassification: z
          .enum(["all", "costo", "gasto", "financiero", "impuestos", "dividendos", "balance"])
          .optional(),
        vendorSearch: z.string().optional(),
        locationId: z.string().optional(),
        fiscalStatus: z
          .enum(["all", "provisional", "non_deductible", "pending_fiscal", "formal"])
          .optional(),
        paymentStatus: z.enum(["all", "paid", "partial", "pending"]).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("list_expenses_and_costs", args, extra.authInfo, ({ companyId }) =>
        listExpensesAndCosts(db, companyId, {
          ...args,
          period: args.period as PeriodFilter | undefined,
        })
      )
  );

  // 7. get_accounts_receivable_summary
  server.registerTool(
    "get_accounts_receivable_summary",
    {
      title: "Resumen y Antigüedad de Cuentas por Cobrar (CxC)",
      description:
        "Consolida el saldo real pendiente por cobrar en MXN (pedidos + remisiones + facturas menos payments aplicados y anticipos a favor), con antigüedad de cartera (vigente, 1-30, 31-60, 61-90, +90 días), desglose por sucursal y ranking de clientes deudores.",
      inputSchema: {
        period: PeriodFilterSchema,
        locationId: z.string().optional(),
        clientSearch: z.string().optional(),
        onlyOverdue: z.boolean().optional().describe("Mostrar solo documentos vencidos."),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_accounts_receivable_summary", args, extra.authInfo, ({ companyId }) =>
        getAccountsReceivableSummary(db, companyId, {
          ...args,
          period: args.period as PeriodFilter | undefined,
        })
      )
  );

  // 8. get_client_receivable_detail
  server.registerTool(
    "get_client_receivable_detail",
    {
      title: "Estado de Cuenta de Cliente (CxC)",
      description:
        "Obtiene el estado de cuenta detallado de uno o varios clientes por ID, nombre o RFC: documentos abiertos (pedidos, remisiones, facturas), anticipos disponibles y abonos aplicados.",
      inputSchema: {
        clientId: z.string().optional(),
        clientSearch: z.string().optional().describe("Nombre o RFC del cliente."),
        onlyOverdue: z.boolean().optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_client_receivable_detail", args, extra.authInfo, ({ companyId }) =>
        getClientReceivableDetail(db, companyId, args)
      )
  );

  // 9. get_accounts_payable_summary
  server.registerTool(
    "get_accounts_payable_summary",
    {
      title: "Resumen y Antigüedad de Cuentas por Pagar (CxP)",
      description:
        "Consolida obligaciones pendientes con proveedores en MXN (purchase_orders activas no recepcionadas + purchases + expenses_inbox + expenses deduplicados), con antigüedad de saldos y ranking de proveedores.",
      inputSchema: {
        period: PeriodFilterSchema,
        docType: z
          .enum(["all", "purchase_order", "purchase", "expense_inbox", "expense"])
          .optional(),
        vendorSearch: z.string().optional(),
        onlyOverdue: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_accounts_payable_summary", args, extra.authInfo, ({ companyId }) =>
        getAccountsPayableSummary(db, companyId, {
          ...args,
          period: args.period as PeriodFilter | undefined,
        })
      )
  );

  // 10. get_provider_payable_detail
  server.registerTool(
    "get_provider_payable_detail",
    {
      title: "Detalle de Cuentas por Pagar por Proveedor (CxP)",
      description:
        "Obtiene el desglose de órdenes de compra, recepciones, facturas CFDI SAT y gastos pendientes con un proveedor específico por ID, nombre o RFC.",
      inputSchema: {
        vendorId: z.string().optional(),
        vendorSearch: z.string().optional().describe("Nombre o RFC del proveedor."),
        docType: z
          .enum(["all", "purchase_order", "purchase", "expense_inbox", "expense"])
          .optional(),
        onlyOverdue: z.boolean().optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_provider_payable_detail", args, extra.authInfo, ({ companyId }) =>
        getProviderPayableDetail(db, companyId, args)
      )
  );

  // 11. search_order_catalog (solo lectura para resolver IDs reales antes de crear/editar pedidos)
  server.registerTool(
    "search_order_catalog",
    {
      title: "Buscar Catálogo para Pedidos (Clientes, Productos, Sucursales, Almacenes)",
      description:
        "Busca clientes, productos/variantes con precio y SKU, sucursales, almacenes y proyectos reales del ERP para poder crear o editar pedidos sin inventar IDs.",
      inputSchema: {
        entityType: z
          .enum(["all", "clients", "products", "locations", "warehouses", "projects"])
          .optional()
          .describe("Tipo de catálogo a consultar (por defecto all)."),
        query: z.string().optional().describe("Texto de búsqueda por nombre, RFC, SKU, folio o ID."),
        clientId: z.string().optional().describe("Filtra proyectos por cliente específico."),
        limit: z.number().int().min(1).max(50).optional().describe("Máximo de resultados por catálogo (defecto 15)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("search_order_catalog", args, extra.authInfo, ({ companyId }) =>
        searchOrderCatalog(db, companyId, args)
      )
  );

  // 12. get_sales_order
  server.registerTool(
    "get_sales_order",
    {
      title: "Detalle de Pedido de Venta",
      description:
        "Consulta un pedido de venta completo por orderId o folio (ej. PED-00123), incluyendo partidas, totales, estatus, documentos relacionados y si es editable.",
      inputSchema: {
        orderId: z.string().optional().describe("ID interno del pedido."),
        orderNumber: z.string().optional().describe("Folio del pedido (ej. PED-00123 o 123)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("get_sales_order", args, extra.authInfo, ({ companyId }) =>
        getSalesOrder(db, companyId, args)
      )
  );

  // 13. create_sales_order (escritura acotada a ventas/pedidos)
  server.registerTool(
    "create_sales_order",
    {
      title: "Crear Pedido de Venta",
      description:
        "Crea un nuevo pedido de venta en estatus 'por_surtir' con folio consecutivo PED-XXXXX y cálculo de descuentos e IVA en servidor. Requiere usar IDs reales obtenidos con search_order_catalog.",
      inputSchema: {
        clientId: z.string().min(1).describe("ID del cliente (obligatorio)."),
        locationId: z.string().optional().describe("ID de la sucursal."),
        locationName: z.string().optional().describe("Nombre de la sucursal si no se conoce el ID."),
        warehouseId: z.string().optional().describe("ID del almacén (si se omite, intenta inferir el de la sucursal)."),
        warehouseName: z.string().optional().describe("Nombre del almacén."),
        projectId: z.string().optional().describe("ID de proyecto existente asociado al pedido."),
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Fecha del pedido YYYY-MM-DD (por defecto hoy America/Mexico_City)."),
        items: z.array(OrderLineInputSchema).min(1).describe("Lista de productos/servicios del pedido."),
        promoCode: z.string().optional().describe("Código promocional vigente opcional."),
        globalDiscountType: z
          .enum(["none", "percentage", "fixed_amount"])
          .optional()
          .describe("Tipo de descuento global manual."),
        globalDiscountValue: z.number().min(0).optional().describe("Valor del descuento global manual."),
        notes: z.string().max(2000).optional().describe("Notas internas u observaciones del pedido."),
        idempotencyKey: z
          .string()
          .max(120)
          .optional()
          .describe("Clave única opcional para evitar duplicados si se reintenta la operación."),
      },
      annotations: ORDER_WRITE_ANNOTATIONS,
    },
    async (args, extra) =>
      withWriteAudit("create_sales_order", args, extra.authInfo, orderWritePolicy(), (ctx) =>
        createSalesOrder(db, ctx.companyId, args, { uid: ctx.uid, email: ctx.email })
      )
  );

  // 14. update_sales_order (escritura acotada a pedidos editables)
  server.registerTool(
    "update_sales_order",
    {
      title: "Editar Pedido de Venta",
      description:
        "Edita partidas, cliente, sucursal/almacén, proyecto, fecha, descuentos o notas de un pedido existente ÚNICAMENTE si está en estatus 'por_surtir' o 'pagado' y sin remisiones ni facturas vinculadas. Recalcula totales e IVA en servidor.",
      inputSchema: {
        orderId: z.string().optional().describe("ID interno del pedido a editar."),
        orderNumber: z.string().optional().describe("Folio del pedido a editar (ej. PED-00123)."),
        clientId: z.string().optional().describe("Nuevo ID de cliente."),
        locationId: z.string().optional().describe("Nuevo ID de sucursal."),
        warehouseId: z.string().optional().describe("Nuevo ID de almacén."),
        projectId: z.string().nullable().optional().describe("Nuevo ID de proyecto (o null para quitarlo)."),
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Nueva fecha YYYY-MM-DD."),
        items: z
          .array(OrderLineInputSchema)
          .min(1)
          .optional()
          .describe("Lista completa de partidas actualizada (reemplaza las partidas anteriores del pedido)."),
        promoCode: z.string().nullable().optional().describe("Código promocional (o null para quitarlo)."),
        globalDiscountType: z.enum(["none", "percentage", "fixed_amount"]).optional(),
        globalDiscountValue: z.number().min(0).optional(),
        notes: z.string().max(2000).nullable().optional().describe("Notas actualizadas del pedido."),
      },
      annotations: ORDER_WRITE_ANNOTATIONS,
    },
    async (args, extra) =>
      withWriteAudit("update_sales_order", args, extra.authInfo, orderWritePolicy(), (ctx) =>
        updateSalesOrder(db, ctx.companyId, args, { uid: ctx.uid, email: ctx.email })
      )
  );

  // 15. create_payment_evidence (escritura acotada a evidencias-pago)
  server.registerTool(
    "create_payment_evidence",
    {
      title: "Registrar Evidencia de Pago (Imagen o PDF)",
      description:
        "Recibe una imagen o PDF enviado por el usuario (vía ChatGPT con 'file', o vía Muse/WhatsApp/cliente MCP estándar con 'fileUrl' HTTPS o 'fileBase64'), lo valida y guarda en Firebase Storage y crea una nueva evidencia de pago (payment_evidences) pendiente de confirmación de Tesorería (confirmed=false). Usa search_order_catalog antes para resolver clientId y locationId reales.",
      inputSchema: {
        file: OpenAIUploadedFileSchema.optional().describe(
          "Archivo (imagen o PDF) inyectado por ChatGPT en la conversación."
        ),
        fileUrl: z
          .string()
          .optional()
          .describe("URL pública HTTPS de la imagen o PDF del comprobante (útil para Muse / WhatsApp / clientes MCP estándar)."),
        fileBase64: z
          .string()
          .optional()
          .describe("Contenido base64 (o data URI 'data:image/jpeg;base64,...') del comprobante cuando no se envía URL."),
        fileName: z.string().optional().describe("Nombre original del archivo si se usa fileUrl o fileBase64."),
        mimeType: z.string().optional().describe("Tipo MIME opcional (se valida por firma real del archivo)."),
        idempotencyKey: z
          .string()
          .optional()
          .describe("Llave opcional para evitar duplicados al reintentar el mismo comprobante."),
        clientId: z.string().min(1).describe("ID del cliente obtenido con search_order_catalog (obligatorio)."),
        locationId: z.string().optional().describe("ID de la sucursal."),
        locationName: z.string().optional().describe("Nombre de la sucursal si no se conoce el ID."),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Fecha del comprobante YYYY-MM-DD (por defecto hoy America/Mexico_City)."),
        amount: z
          .number()
          .positive()
          .optional()
          .describe("Monto del pago detectado en el comprobante (opcional)."),
        notes: z
          .string()
          .max(2000)
          .optional()
          .describe("Notas o referencia bancaria detectada en el comprobante."),
      },
      annotations: ORDER_WRITE_ANNOTATIONS,
      _meta: {
        "openai/fileParams": ["file"],
      },
    },
    async (args, extra) =>
      withWriteAudit("create_payment_evidence", args, extra.authInfo, evidenceWritePolicy(), (ctx) => {
        if (!options.storage) {
          throw new Error("El servicio de Firebase Storage no está inicializado en el servidor MCP.");
        }
        return createPaymentEvidence(
          db,
          options.storage,
          ctx.companyId,
          args,
          { uid: ctx.uid, email: ctx.email },
          {
            storageBucket: options.config?.firebaseStorageBucket,
            fetcher: options.evidenceFetcher,
          }
        );
      })
  );

  // 16. export_accounts_receivable_pdf (solo lectura: enlace firmado de descarga PDF CxC)
  server.registerTool(
    "export_accounts_receivable_pdf",
    {
      title: "Exportar Reporte PDF de Cuentas por Cobrar (CxC)",
      description:
        "Genera el reporte detallado en PDF de Cuentas por Cobrar (idéntico al de la sección Cuentas por Cobrar del ERP: tarjetas KPI + detalle por cliente de facturas, remisiones, pedidos y anticipos) y devuelve un enlace temporal HTTPS (downloadUrl) listo para descargar.",
      inputSchema: {
        period: PeriodFilterSchema,
        locationId: z.string().optional().describe("ID de sucursal específico."),
        locationName: z.string().optional().describe("Nombre de sucursal."),
        clientId: z.string().optional().describe("ID específico de cliente."),
        clientSearch: z.string().optional().describe("Filtro parcial por nombre o RFC del cliente."),
        onlyOverdue: z.boolean().optional().describe("Si true, incluye solo documentos vencidos."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("export_accounts_receivable_pdf", args, extra.authInfo, async (ctx) => {
        if (!options.config) {
          throw new Error("Configuración del servidor faltante para generar enlace de descarga.");
        }
        const filters = {
          period: args.period as PeriodFilter | undefined,
          locationId: args.locationId,
          locationName: args.locationName,
          clientId: args.clientId,
          clientSearch: args.clientSearch,
          onlyOverdue: args.onlyOverdue,
        };
        const reportData = await getAccountsReceivableReportData(db, ctx.companyId, filters);
        const { downloadUrl, expiresAt } = await createCxCPdfDownloadToken(options.config, {
          uid: ctx.uid,
          companyId: ctx.companyId,
          filters,
        });
        const fileName = `detallado_cuentas_cobrar_${getMexicoTodayISO()}.pdf`;
        const documentsCount = reportData.clientGroups.reduce(
          (sum, g) => sum + g.documentsCount,
          0
        );

        return {
          data: {
            downloadUrl,
            fileName,
            mimeType: "application/pdf",
            expiresAt,
            filterSummary: reportData.filterSummary,
            kpis: reportData.kpis,
            clientsCount: reportData.clientGroups.length,
            documentsCount,
            clientsPreview: reportData.clientGroups.slice(0, 10).map((g) => ({
              clientId: g.clientId,
              clientName: g.clientName,
              documentsCount: g.documentsCount,
              totalSaldo: g.totalSaldo,
            })),
          },
          metadata: {
            companyId: ctx.companyId,
            currency: "MXN",
            appliedRange: reportData.appliedRange,
            taxCriteria:
              "Reporte PDF Detalle de Cuentas por Cobrar en MXN con IVA (facturas, remisiones, pedidos y anticipos).",
            warnings: reportData.warnings,
            scannedDocsCount: reportData.scannedDocsCount,
            generatedAt: new Date().toISOString(),
          },
        };
      })
  );

  // 17. export_sales_document_pdf (solo lectura: enlace firmado para descargar PDF de pedido o remisión)
  server.registerTool(
    "export_sales_document_pdf",
    {
      title: "Exportar PDF de Pedido o Remisión",
      description:
        "Genera el PDF oficial de un Pedido ('pedido') o Remisión ('remision') por ID o folio (ej. 'PED-02950', 'REM-37214') y devuelve un enlace temporal HTTPS (downloadUrl) listo para descargar o compartir con el cliente.",
      inputSchema: {
        documentType: z
          .enum(["pedido", "remision"])
          .describe("Tipo de documento a exportar: 'pedido' o 'remision'."),
        documentId: z.string().optional().describe("ID interno del documento en Firestore."),
        documentNumber: z
          .string()
          .optional()
          .describe("Folio legible del documento (ej. 'PED-02950', 'REM-37214' o '37214')."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("export_sales_document_pdf", args, extra.authInfo, async (ctx) => {
        if (!options.config) {
          throw new Error("Configuración del servidor faltante para generar enlace de descarga.");
        }
        const document = await resolveSalesDocumentForPdf(db, ctx.companyId, {
          documentType: args.documentType,
          documentId: args.documentId,
          documentNumber: args.documentNumber,
        });
        const { downloadUrl, expiresAt } = await createSalesDocPdfDownloadToken(options.config, {
          uid: ctx.uid,
          companyId: ctx.companyId,
          documentType: document.documentType,
          documentId: document.id,
        });
        const cleanNum =
          document.documentNumber.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") ||
          document.documentType;
        const fileName = `${cleanNum}.pdf`;

        const today = getMexicoTodayISO();
        return {
          data: {
            downloadUrl,
            fileName,
            mimeType: "application/pdf",
            expiresAt,
            documentType: document.documentType,
            documentId: document.id,
            documentNumber: document.documentNumber,
            clientId: document.clientId,
            clientName: document.clientName,
            clientNumber: document.clientNumber,
            status: document.statusLabel,
            issuedDate: document.issuedDate,
            itemsCount: document.items.length,
            subtotal: document.subtotal,
            discount: document.discount,
            tax: document.tax,
            total: document.total,
            paidAmount: document.paidAmount,
            pendingAmount: document.pendingAmount,
          },
          metadata: {
            companyId: ctx.companyId,
            currency: "MXN",
            appliedRange: {
              startDate: today,
              endDate: today,
              label: document.documentNumber,
              timezone: "America/Mexico_City",
            },
            taxCriteria:
              "Documento de venta con totales e impuestos recalculados de forma segura (incluyendo sanitización de descuentos heredados).",
            warnings: [],
            scannedDocsCount: 1,
            generatedAt: new Date().toISOString(),
          },
        };
      })
  );

  // 17. list_bank_accounts
  server.registerTool(
    "list_bank_accounts",
    {
      title: "Listar Cuentas Bancarias y Saldos",
      description:
        "Lista todas las cuentas bancarias, cajas y tarjetas de crédito de la empresa con su saldo calculado, conteo de movimientos pendientes vs. conciliados y totales de efectivo líquido vs. crédito.",
      inputSchema: {
        includeCredit: z
          .boolean()
          .optional()
          .describe("Incluye cuentas de tarjeta de crédito (defecto true)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("list_bank_accounts", args, extra.authInfo, ({ companyId }) =>
        listBankAccounts(db, companyId, args)
      )
  );

  // 18. list_bank_transactions
  server.registerTool(
    "list_bank_transactions",
    {
      title: "Consultar Movimientos Bancarios",
      description:
        "Consulta los movimientos bancarios pendientes o conciliados por cuenta (o en todas las cuentas), filtrables por estatus (pending/reconciled/all), dirección (income/expense/all), periodo, rango de montos y texto.",
      inputSchema: {
        bankAccountId: z.string().optional().describe("ID exacto de la cuenta bancaria."),
        bankAccountName: z.string().optional().describe("Nombre parcial de la cuenta si no se conoce el ID."),
        status: z
          .enum(["pending", "reconciled", "all"])
          .optional()
          .describe("Estado de conciliación (defecto pending)."),
        direction: z
          .enum(["income", "expense", "all"])
          .optional()
          .describe("Abonos (income), cargos (expense) o todos (defecto all)."),
        period: PeriodFilterSchema,
        search: z.string().optional().describe("Búsqueda parcial por concepto, referencia, folio o monto."),
        minAmount: z.number().min(0).optional().describe("Monto absoluto mínimo."),
        maxAmount: z.number().min(0).optional().describe("Monto absoluto máximo."),
        limit: z.number().int().min(1).max(200).optional().describe("Máximo de movimientos a devolver (defecto 50)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("list_bank_transactions", args, extra.authInfo, ({ companyId }) =>
        listBankTransactions(db, companyId, {
          ...args,
          period: args.period as PeriodFilter | undefined,
        })
      )
  );

  // 19. find_reconciliation_candidates
  server.registerTool(
    "find_reconciliation_candidates",
    {
      title: "Buscar Candidatos de Conciliación Bancaria",
      description:
        "Dado un movimiento bancario (bankAccountId + transactionId), busca y rankea documentos por cobrar, anticipos preexistentes (aplicados o disponibles), cobros previos sin conciliar en banco, evidencias disponibles (informativas: deben convertirse a anticipo antes de aplicarse), gastos/CFDIs por pagar, liquidaciones de pasarela/TPV por lote y posibles traspasos contraparte.",
      inputSchema: {
        bankAccountId: z.string().min(1).describe("ID de la cuenta bancaria."),
        transactionId: z.string().min(1).describe("ID del movimiento bancario."),
        candidateLimit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Máximo de documentos candidatos (defecto 15)."),
        includeCatalogs: z
          .boolean()
          .optional()
          .describe("Incluye cuentas contables, sucursales y proveedores (defecto true)."),
        includeWeakCandidates: z
          .boolean()
          .optional()
          .describe("Si true, incluye coincidencias débiles sin contraparte ni folio o con fecha lejana (defecto false)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("find_reconciliation_candidates", args, extra.authInfo, ({ companyId }) =>
        findReconciliationCandidates(db, companyId, args)
      )
  );

  // 20. reconcile_bank_transaction
  server.registerTool(
    "reconcile_bank_transaction",
    {
      title: "Conciliar Movimiento Bancario",
      description:
        "Ejecuta la conciliación bancaria de uno o más movimientos del mismo signo: 'match' (documento/CFDI/lote TPV), 'link_anticipo' (vincular un anticipo preexistente ya aplicado o aplicarlo primero a documentIds sin duplicar cobro), 'link_payment' (vincular cobro(s) ya capturados en payments), 'direct' (clasificación directa) o 'transfer' (traspaso entre cuentas). Las evidencias disponibles deben convertirse a anticipo antes de usarse como pago.",
      inputSchema: {
        bankAccountId: z.string().min(1).describe("ID de la cuenta bancaria del movimiento."),
        transactionIds: z
          .array(z.string().min(1))
          .min(1)
          .describe("IDs de movimiento(s) bancario(s) pendientes del mismo signo."),
        mode: z
          .enum(["match", "direct", "transfer", "link_anticipo", "link_payment"])
          .describe("Modo de conciliación: match, link_anticipo, link_payment, direct o transfer."),
        documentIds: z
          .array(z.string().min(1))
          .optional()
          .describe("Para mode='match' (o destino opcional en 'link_anticipo' si el anticipo aún tiene saldo pendiente): ID(s) de factura, remisión, pedido, gasto o CFDI."),
        documentCollection: z
          .enum(["facturas", "remisiones", "expenses", "expenses_inbox", "anticipos", "payments"])
          .optional()
          .describe("Colección explícita del documento (opcional)."),
        anticipoId: z
          .string()
          .optional()
          .describe("Para mode='link_anticipo': ID del anticipo preexistente (ANT-XXXX) a vincular/aplicar sin crear otro ingreso."),
        existingPaymentIds: z
          .array(z.string().min(1))
          .optional()
          .describe("Para mode='link_payment': ID(s) de pagos preexistentes en payments sin conciliación bancaria."),
        allowNewPaymentIfPreexisting: z
          .boolean()
          .optional()
          .describe("Solo true si confirmas explícitamente registrar un pago nuevo aunque exista anticipo/pago/evidencia previa coincidente (defecto false)."),
        accountingAccountId: z
          .string()
          .optional()
          .describe("ID de cuenta contable (obligatorio en mode='direct' y en cargos mode='match' sin cuenta previa)."),
        locationId: z
          .string()
          .optional()
          .describe("ID de sucursal (requerido en gastos si hay más de una sucursal)."),
        costCenterId: z.string().nullable().optional().describe("ID de centro de costos opcional."),
        vendorId: z.string().optional().describe("ID de proveedor opcional en gasto directo."),
        description: z.string().max(500).optional().describe("Descripción o concepto del gasto/ingreso directo."),
        vatRate: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Tasa de IVA decimal para gastos (ej. 0.16 o 0; defecto 0.16)."),
        expenseDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Fecha contable del gasto YYYY-MM-DD (opcional)."),
        targetBankAccountId: z
          .string()
          .optional()
          .describe("Para mode='transfer': ID de la cuenta bancaria contraparte."),
        targetTransactionId: z
          .string()
          .optional()
          .describe("Para mode='transfer': ID del movimiento contraparte con signo opuesto."),
        idempotencyKey: z
          .string()
          .max(120)
          .optional()
          .describe("Clave opcional para evitar duplicados ante reintentos."),
      },
      annotations: ORDER_WRITE_ANNOTATIONS,
    },
    async (args, extra) =>
      withWriteAudit("reconcile_bank_transaction", args, extra.authInfo, reconciliationWritePolicy(), (ctx) =>
        reconcileBankTransaction(db, ctx.companyId, args, { uid: ctx.uid, email: ctx.email })
      )
  );

  // 21. unreconcile_bank_transaction
  server.registerTool(
    "unreconcile_bank_transaction",
    {
      title: "Desconciliar Movimiento Bancario",
      description:
        "Revierte la conciliación de un movimiento bancario: devuelve facturas/remisiones/gastos/CFDIs a su estado pendiente, cancela pagos/pólizas vinculados para evitar saldos fantasma o deshace traspasos entre cuentas.",
      inputSchema: {
        bankAccountId: z.string().min(1).describe("ID de la cuenta bancaria."),
        transactionId: z.string().min(1).describe("ID del movimiento bancario conciliado."),
        reason: z.string().max(500).optional().describe("Motivo opcional de la desconciliación."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) =>
      withWriteAudit("unreconcile_bank_transaction", args, extra.authInfo, reconciliationWritePolicy(), (ctx) =>
        unreconcileBankTransactionServer(db, ctx.companyId, args, { uid: ctx.uid, email: ctx.email })
      )
  );

  // 22. register_expense_from_transfer
  server.registerTool(
    "register_expense_from_transfer",
    {
      title: "Registrar Gasto desde Comprobante de Transferencia",
      description:
        "Registra un gasto operativo en el ERP a partir de los datos (y archivo opcional) de un comprobante de transferencia bancaria (BBVA, Banregio, SPEI, etc.). Busca y vincula automáticamente una factura fiscal SAT compatible en expenses_inbox si existe, y si el movimiento bancario ya fue cargado al ERP lo concilia creando su egreso y póliza contable; si aún no existe en bancos, deja el gasto registrado como pendiente para futura conciliación.",
      inputSchema: {
        amount: z
          .number()
          .positive()
          .describe("Importe total de la transferencia en MXN tal como aparece en el comprobante (sin sumar comisión separada)."),
        date: z
          .string()
          .optional()
          .describe("Fecha de la transferencia (YYYY-MM-DD o fecha legible como '21 diciembre 2026')."),
        beneficiaryName: z
          .string()
          .max(200)
          .optional()
          .describe("Nombre del beneficiario / cuenta destino mostrado en el comprobante (ej. 'GG CONSULTORIA LEGAL')."),
        concept: z
          .string()
          .max(500)
          .optional()
          .describe("Concepto de pago del comprobante (ej. 'NOTARIO')."),
        reference: z
          .string()
          .max(120)
          .optional()
          .describe("Referencia numérica o alfanumérica de la transferencia."),
        operationFolio: z
          .string()
          .max(120)
          .optional()
          .describe("Folio de operación bancaria (ej. '0045425330')."),
        trackingKey: z
          .string()
          .max(160)
          .optional()
          .describe("Clave de rastreo SPEI/bancaria (ej. 'BNET01002612210045425330')."),
        sourceBankName: z
          .string()
          .max(100)
          .optional()
          .describe("Banco origen del comprobante (ej. 'BBVA', 'Banregio')."),
        sourceAccountLast4: z
          .string()
          .max(20)
          .optional()
          .describe("Últimos dígitos de la cuenta origen (ej. '97444' o '7444')."),
        destinationAccountLast4: z
          .string()
          .max(20)
          .optional()
          .describe("Últimos dígitos de la cuenta destino (ej. '00105')."),
        transferCommission: z
          .number()
          .min(0)
          .optional()
          .describe("Comisión por transferencia informada en el comprobante (opcional, ej. 6.50)."),
        notes: z.string().max(1000).optional().describe("Notas adicionales del gasto."),
        file: OpenAIUploadedFileSchema.optional().describe(
          "Comprobante (imagen o PDF) inyectado por ChatGPT si está disponible."
        ),
        fileUrl: z
          .string()
          .optional()
          .describe("URL pública HTTPS opcional del comprobante (útil en Muse / clientes MCP estándar)."),
        fileBase64: z
          .string()
          .optional()
          .describe("Contenido base64 (o data URI) opcional del comprobante."),
        fileName: z.string().optional().describe("Nombre de archivo opcional si se envía fileUrl o fileBase64."),
        mimeType: z.string().optional().describe("Tipo MIME opcional si se envía fileUrl o fileBase64."),
        satInvoiceId: z
          .string()
          .optional()
          .describe("ID de factura fiscal en expenses_inbox (opcional; si se omite se busca automáticamente)."),
        invoiceUuid: z
          .string()
          .optional()
          .describe("UUID fiscal SAT para enlazar explícitamente una factura en expenses_inbox."),
        autoMatchFiscalInvoice: z
          .boolean()
          .optional()
          .describe("Si true (defecto), busca y enlaza automáticamente un CFDI compatible en expenses_inbox."),
        bankAccountId: z
          .string()
          .optional()
          .describe("ID de cuenta bancaria para conciliar manualmente (opcional)."),
        transactionId: z
          .string()
          .optional()
          .describe("ID específico de movimiento bancario pendiente a conciliar (opcional)."),
        autoReconcileBank: z
          .boolean()
          .optional()
          .describe("Si true (defecto), busca y concilia automáticamente el cargo bancario ya cargado en el ERP."),
        vendorId: z.string().optional().describe("ID explícito del proveedor en vendors (opcional)."),
        createVendorIfMissing: z
          .boolean()
          .optional()
          .describe("Si true (defecto), crea el proveedor con secuencia PROV-XXXXX si no existe."),
        accountingAccountId: z
          .string()
          .optional()
          .describe("ID de cuenta contable del gasto (opcional; se resuelve por reglas/historial si se omite)."),
        accountingAccountCode: z
          .string()
          .optional()
          .describe("Código de cuenta contable del gasto (ej. '601.01' o '602.01') si no se conoce el ID."),
        costCenterId: z.string().nullable().optional().describe("ID de centro de costos opcional."),
        locationId: z.string().optional().describe("ID de sucursal opcional."),
        locationName: z.string().optional().describe("Nombre de sucursal opcional."),
        vatRate: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Tasa de IVA decimal (ej. 0.16 o 0; por defecto usa la del CFDI o 0.16)."),
        markAsNonDeductible: z
          .boolean()
          .optional()
          .describe("Si true y no existe factura SAT, marca el gasto como no deducible en lugar de pendiente de CFDI."),
        dryRun: z
          .boolean()
          .optional()
          .describe("Si true, previsualiza factura SAT, proveedor, clasificación contable y movimiento bancario candidatos sin escribir cambios."),
        idempotencyKey: z
          .string()
          .max(120)
          .optional()
          .describe("Clave opcional para evitar duplicados ante reintentos."),
      },
      annotations: ORDER_WRITE_ANNOTATIONS,
      _meta: {
        "openai/fileParams": ["file"],
      },
    },
    async (args, extra) =>
      withWriteAudit("register_expense_from_transfer", args, extra.authInfo, reconciliationWritePolicy(), (ctx) =>
        registerExpenseFromTransfer(
          db,
          options.storage,
          ctx.companyId,
          args,
          { uid: ctx.uid, email: ctx.email },
          {
            storageBucket: options.config?.firebaseStorageBucket,
            fetcher: options.evidenceFetcher,
          }
        )
      )
  );

  // 23. list_accounting_catalogs
  server.registerTool(
    "list_accounting_catalogs",
    {
      title: "Listar Catálogo de Cuentas Contables y Centros de Costos",
      description:
        "Lista las cuentas contables operativas (accounts), centros de costos (cost_centers con su clasificación P&L) y sucursales (locations) de la empresa para consultar IDs, códigos y nombres antes de crear o reclasificar un gasto.",
      inputSchema: {
        accountScope: z
          .enum(["all", "egresos"])
          .optional()
          .describe("'egresos' filtra cuentas de Gastos/Costos (5xx/6xx/7xx) o 'all' para todas las cuentas operativas (defecto 'all')."),
        search: z
          .string()
          .max(120)
          .optional()
          .describe("Filtro opcional por código o nombre de cuenta contable o centro de costos."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) =>
      withAudit("list_accounting_catalogs", args, extra.authInfo, ({ companyId }) =>
        listAccountingCatalogs(db, companyId, args)
      )
  );

  // 24. update_expense_classification
  server.registerTool(
    "update_expense_classification",
    {
      title: "Actualizar Cuenta Contable y Centro de Costos de Gasto",
      description:
        "Actualiza la cuenta contable y/o centro de costos (y sucursal opcional) de un gasto o CFDI existente en expenses o expenses_inbox (por ID, folio GAS-XXXXX, satInvoiceId o UUID). Sincroniza ambas colecciones, ajusta pólizas contables activas y saldos en accounts si ya estaba contabilizado, y opcionalmente guarda la regla de clasificación del proveedor.",
      inputSchema: {
        expenseId: z
          .string()
          .optional()
          .describe("ID del gasto en expenses (o en expenses_inbox si aplica)."),
        documentNumber: z
          .string()
          .optional()
          .describe("Folio legible del gasto o factura SAT (ej. 'GAS-00012' o 'F-9021')."),
        satInvoiceId: z
          .string()
          .optional()
          .describe("ID del documento CFDI en expenses_inbox (opcional)."),
        invoiceUuid: z
          .string()
          .optional()
          .describe("UUID fiscal SAT del gasto/CFDI (opcional)."),
        collection: z
          .enum(["expenses", "expenses_inbox"])
          .optional()
          .describe("Colección explícita si hay duda entre expenses y expenses_inbox."),
        accountingAccountId: z
          .string()
          .optional()
          .describe("ID de la nueva cuenta contable obtenida de list_accounting_catalogs."),
        accountingAccountCode: z
          .string()
          .optional()
          .describe("Código de la nueva cuenta contable (ej. '602.01')."),
        accountingAccountName: z
          .string()
          .optional()
          .describe("Nombre exacto o único de la nueva cuenta contable."),
        costCenterId: z
          .string()
          .nullable()
          .optional()
          .describe("ID del nuevo centro de costos (envía null para quitarlo)."),
        costCenterCode: z
          .string()
          .optional()
          .describe("Código del nuevo centro de costos."),
        costCenterName: z
          .string()
          .optional()
          .describe("Nombre exacto o único del nuevo centro de costos."),
        locationId: z.string().optional().describe("ID de sucursal opcional."),
        locationName: z.string().optional().describe("Nombre de sucursal opcional."),
        updateAllItems: z
          .boolean()
          .optional()
          .describe("Si true (defecto), actualiza también accountId/costCenterId en las partidas del gasto."),
        learnRule: z
          .boolean()
          .optional()
          .describe("Si true (defecto), guarda esta clasificación como regla aprendida del proveedor."),
        dryRun: z
          .boolean()
          .optional()
          .describe("Si true, previsualiza el gasto, pólizas y saldos que cambiarían sin escribir en Firestore."),
      },
      annotations: ORDER_WRITE_ANNOTATIONS,
    },
    async (args, extra) =>
      withWriteAudit("update_expense_classification", args, extra.authInfo, reconciliationWritePolicy(), (ctx) =>
        updateExpenseClassification(db, ctx.companyId, args, { uid: ctx.uid, email: ctx.email })
      )
  );

  return server;
}

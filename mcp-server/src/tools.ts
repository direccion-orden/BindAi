import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import {
  createPaymentEvidence,
  createSalesOrder,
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
  listExpensesAndCosts,
  listSalesDocuments,
  searchOrderCatalog,
  updateSalesOrder,
  type EvidenceStorageLike,
  type IntelligenceResult,
  type PeriodFilter,
} from "../../src/lib/intelligence/index.js";
import type { ServerConfig } from "./config.js";
import type { UserAuthorizer } from "./firebase.js";
import { logEvent } from "./logger.js";
import { createCxCPdfDownloadToken } from "./reportTokens.js";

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
        "Recibe una imagen o PDF enviado por el usuario en ChatGPT, lo valida y guarda en Firebase Storage y crea una nueva evidencia de pago (payment_evidences) pendiente de confirmación de Tesorería (confirmed=false). Usa search_order_catalog antes para resolver clientId y locationId reales.",
      inputSchema: {
        file: OpenAIUploadedFileSchema.describe(
          "Archivo (imagen o PDF) enviado por el usuario en la conversación."
        ),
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

  return server;
}

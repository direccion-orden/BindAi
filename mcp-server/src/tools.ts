import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import {
  getAccountsPayableSummary,
  getAccountsReceivableSummary,
  getClientReceivableDetail,
  getPnlStatement,
  getProviderPayableDetail,
  getRealCashFlow,
  getSalesBreakdown,
  getSalesSummary,
  listExpensesAndCosts,
  listSalesDocuments,
  type IntelligenceResult,
  type PeriodFilter,
} from "../../src/lib/intelligence/index.js";
import { logEvent } from "./logger.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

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

export function createEodcMcpServer(db: Firestore): McpServer {
  const server = new McpServer({
    name: "eodc-intelligence-mcp",
    version: "1.0.0",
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

  return server;
}

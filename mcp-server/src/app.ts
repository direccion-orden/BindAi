import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import type { Firestore } from "firebase-admin/firestore";
import type { EvidenceStorageLike } from "../../src/lib/intelligence/index.js";
import type { ServerConfig } from "./config.js";
import type { UserAuthorizer } from "./firebase.js";
import { logEvent } from "./logger.js";
import {
  type AuthenticatedMcpRequest,
  createBearerAuthMiddleware,
  createOAuthRouter,
} from "./oauth.js";
import { createRateLimiter } from "./rateLimit.js";
import { createEodcMcpServer } from "./tools.js";

export interface AppDependencies {
  config: ServerConfig;
  db: Firestore;
  storage?: EvidenceStorageLike;
  authorizer: UserAuthorizer;
}

export function createApp(deps: AppDependencies): Express {
  const { config, db, storage, authorizer } = deps;
  const app = express();

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(
    cors({
      origin: true,
      credentials: false,
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Accept",
        "Mcp-Session-Id",
        "MCP-Protocol-Version",
      ],
      exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
    })
  );

  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false }));

  // Healthcheck (/health is not reserved by Cloud Run GFE; keep /healthz for local probes)
  const sendHealth = (_req: Request, res: Response) => {
    const writableModules = [
      ...(config.enableSalesOrderWrite ? ["ventas.pedidos"] : []),
      ...(config.enablePaymentEvidenceWrite ? ["ventas.evidencias_pago"] : []),
    ];
    res.json({
      status: "ok",
      service: "eodc-intelligence-mcp",
      readOnly: writableModules.length === 0,
      writableModules,
      timestamp: new Date().toISOString(),
    });
  };
  app.get("/health", sendHealth);
  app.get("/healthz", sendHealth);

  // OAuth 2.1 PKCE + Discovery + Dynamic Client Registration
  app.use(createOAuthRouter(config, authorizer));

  // Bearer Auth + Rate Limit for MCP endpoint
  const bearerAuth = createBearerAuthMiddleware(config);
  const mcpLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 60,
    keyGenerator: (req) => {
      const authReq = req as AuthenticatedMcpRequest;
      const uid = authReq.auth?.extra?.uid;
      return typeof uid === "string" ? `uid:${uid}` : `ip:${req.ip || "unknown"}`;
    },
  });

  app.post("/mcp", bearerAuth, mcpLimiter, async (req: AuthenticatedMcpRequest, res: Response) => {
    const server = createEodcMcpServer(db, { config, authorizer, storage });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // Stateless mode for Cloud Run multi-instance scaling
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logEvent("ERROR", "mcp_transport_error", {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  // Stateless Streamable HTTP does not keep long-lived GET SSE streams or sessions
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed in stateless MCP mode.",
      },
      id: null,
    });
  };
  app.get("/mcp", bearerAuth, methodNotAllowed);
  app.delete("/mcp", bearerAuth, methodNotAllowed);

  return app;
}

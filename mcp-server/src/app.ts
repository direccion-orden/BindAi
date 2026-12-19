import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import type { Firestore } from "firebase-admin/firestore";
import {
  generateAccountsReceivablePdf,
  generateSalesDocumentPdf,
  type EvidenceStorageLike,
} from "../../src/lib/intelligence/index.js";
import type { ServerConfig } from "./config.js";
import type { UserAuthorizer } from "./firebase.js";
import { logEvent } from "./logger.js";
import {
  type AuthenticatedMcpRequest,
  createBearerAuthMiddleware,
  createOAuthRouter,
} from "./oauth.js";
import { createRateLimiter } from "./rateLimit.js";
import {
  verifyCxCPdfDownloadToken,
  verifySalesDocPdfDownloadToken,
} from "./reportTokens.js";
import { createEodcMcpServer } from "./tools.js";

export interface AppDependencies {
  config: ServerConfig;
  db: Firestore;
  storage?: EvidenceStorageLike;
  authorizer: UserAuthorizer;
  authProxyFetcher?: typeof fetch;
}

function createFirebaseAuthProxyHandler(authDomain: string, fetcher: typeof fetch = fetch) {
  return async (req: Request, res: Response) => {
    if (!authDomain) {
      res.status(502).send("Firebase authDomain is not configured.");
      return;
    }

    try {
      const targetUrl = `https://${authDomain}${req.originalUrl}`;
      const forwardHeaders = new Headers();
      const skipRequestHeaders = new Set([
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "accept-encoding",
      ]);

      for (const [k, v] of Object.entries(req.headers)) {
        if (!v || skipRequestHeaders.has(k.toLowerCase())) continue;
        forwardHeaders.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      if (req.headers.host) {
        forwardHeaders.set("x-forwarded-host", req.headers.host);
      }
      forwardHeaders.set("x-forwarded-proto", "https");

      let bodyBuffer: Uint8Array | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (chunks.length > 0) {
          bodyBuffer = Buffer.concat(chunks);
        }
      }

      const upstream = await fetcher(targetUrl, {
        method: req.method,
        headers: forwardHeaders,
        body: bodyBuffer ? (bodyBuffer as unknown as RequestInit["body"]) : undefined,
        redirect: "manual",
      });

      const skipResponseHeaders = new Set([
        "content-encoding",
        "content-length",
        "transfer-encoding",
        "connection",
        "x-frame-options",
      ]);

      res.status(upstream.status);
      upstream.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (skipResponseHeaders.has(lower) || lower === "set-cookie") return;
        res.setHeader(key, value);
      });

      const getSetCookie = (upstream.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
      const setCookies = typeof getSetCookie === "function" ? getSetCookie.call(upstream.headers) : [];
      if (setCookies.length > 0) {
        res.setHeader("set-cookie", setCookies);
      }

      const respBuf = Buffer.from(await upstream.arrayBuffer());
      res.send(respBuf);
    } catch (err) {
      logEvent("ERROR", "firebase_auth_proxy_error", {
        path: req.originalUrl,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        res.status(502).send("Error al conectar con el proveedor de autenticación.");
      }
    }
  };
}

export function createApp(deps: AppDependencies): Express {
  const { config, db, storage, authorizer, authProxyFetcher } = deps;
  const app = express();

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    const isAuthFramePath = req.path.startsWith("/__/auth/") || req.path.startsWith("/__/firebase/");
    res.setHeader("X-Frame-Options", isAuthFramePath ? "SAMEORIGIN" : "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  // Same-origin Firebase Auth proxy for Safari / iOS (eliminates cross-domain ITP redirect loops)
  const firebaseAuthProxy = createFirebaseAuthProxyHandler(
    config.firebaseWeb.authDomain,
    authProxyFetcher || fetch
  );
  app.use("/__/auth", firebaseAuthProxy);
  app.use("/__/firebase", firebaseAuthProxy);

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

  app.use(express.json({ limit: "22mb" }));
  app.use(express.urlencoded({ extended: false }));

  // Healthcheck (/health is not reserved by Cloud Run GFE; keep /healthz for local probes)
  const sendHealth = (_req: Request, res: Response) => {
    const writableModules = [
      ...(config.enableSalesOrderWrite ? ["ventas.pedidos"] : []),
      ...(config.enablePaymentEvidenceWrite ? ["ventas.evidencias_pago"] : []),
      ...(config.enableBankReconciliationWrite ? ["bancos.conciliacion"] : []),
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
    const rawBody = req.body as
      | { method?: unknown; params?: { name?: unknown } }
      | Array<{ method?: unknown }>
      | undefined;
    const rpcMethods = Array.isArray(rawBody)
      ? rawBody.map((item) => String(item?.method || "unknown"))
      : [String(rawBody?.method || "unknown")];
    const toolName =
      !Array.isArray(rawBody) && rawBody?.params?.name
        ? String(rawBody.params.name)
        : undefined;

    logEvent("INFO", "mcp_http_request", {
      methods: rpcMethods,
      ...(toolName ? { toolName } : {}),
      uid: req.auth?.extra?.uid,
      email: req.auth?.extra?.email,
      scopes: req.auth?.scopes || [],
      hasSessionHeader: Boolean(req.headers["mcp-session-id"]),
      protocolVersion: req.headers["mcp-protocol-version"],
      accept: req.headers.accept,
    });

    const server = createEodcMcpServer(db, { config, authorizer, storage });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // Stateless mode for Cloud Run multi-instance scaling
    });

    res.on("finish", () => {
      logEvent("INFO", "mcp_http_response", {
        methods: rpcMethods,
        ...(toolName ? { toolName } : {}),
        statusCode: res.statusCode,
        uid: req.auth?.extra?.uid,
      });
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
        methods: rpcMethods,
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
  const methodNotAllowed = (req: Request, res: Response) => {
    logEvent("INFO", "mcp_http_method_not_allowed", {
      method: req.method,
      accept: req.headers.accept,
    });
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

  // Signed temporary download endpoints for PDFs requested via MCP
  const reportDownloadLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
  });

  const handleSignedPdfDownload = async <TPayload extends { uid: string; companyId: string }>(
    req: Request,
    res: Response,
    verifyToken: (token: string) => Promise<TPayload>,
    buildPdf: (payload: TPayload, actorEmail: string) => Promise<{ buffer: Buffer; fileName: string }>,
    deniedEvent: string
  ) => {
    const token = String(req.query.token || "").trim();
    if (!token) {
      res.status(400).json({ error: "missing_token", message: "Token de descarga requerido." });
      return;
    }

    try {
      const payload = await verifyToken(token);
      const profile = await authorizer.revalidateUid(payload.uid);
      if (profile.companyId !== payload.companyId) {
        res.status(403).json({ error: "forbidden", message: "Empresa no autorizada." });
        return;
      }

      const { buffer, fileName } = await buildPdf(payload, profile.email);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", String(buffer.byteLength));
      res.send(buffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Token inválido o expirado.";
      logEvent("WARNING", deniedEvent, { error: msg });
      res.status(401).json({ error: "invalid_download_token", message: msg });
    }
  };

  app.get("/reports/cxc-pdf", reportDownloadLimiter, (req: Request, res: Response) =>
    handleSignedPdfDownload(
      req,
      res,
      (token) => verifyCxCPdfDownloadToken(config, token),
      async (payload, email) => {
        const { buffer, fileName, reportData } = await generateAccountsReceivablePdf(
          db,
          payload.companyId,
          payload.filters
        );
        logEvent("INFO", "cxc_pdf_downloaded", {
          uid: payload.uid,
          email,
          companyId: payload.companyId,
          clientsCount: reportData.clientGroups.length,
          totalCuentasCobrar: reportData.kpis.totalCuentasCobrar,
        });
        return { buffer, fileName };
      },
      "cxc_pdf_download_denied"
    )
  );

  app.get("/reports/document-pdf", reportDownloadLimiter, (req: Request, res: Response) =>
    handleSignedPdfDownload(
      req,
      res,
      (token) => verifySalesDocPdfDownloadToken(config, token),
      async (payload, email) => {
        const { buffer, fileName, document } = await generateSalesDocumentPdf(db, payload.companyId, {
          documentType: payload.documentType,
          documentId: payload.documentId,
        });
        logEvent("INFO", "sales_doc_pdf_downloaded", {
          uid: payload.uid,
          email,
          companyId: payload.companyId,
          documentType: payload.documentType,
          documentId: document.id,
          documentNumber: document.documentNumber,
        });
        return { buffer, fileName };
      },
      "sales_doc_pdf_download_denied"
    )
  );

  return app;
}

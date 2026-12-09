import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createFirebaseUserAuthorizer, initFirebaseAdmin } from "./firebase.js";
import { logEvent } from "./logger.js";

const config = loadConfig();
const { auth, db, storage } = initFirebaseAdmin(config);
const authorizer = createFirebaseUserAuthorizer(auth, db, config);
const app = createApp({ config, db, storage, authorizer });

const server = app.listen(config.port, "0.0.0.0", () => {
  logEvent("INFO", "mcp_server_started", {
    port: config.port,
    baseUrl: config.baseUrl,
    allowedEmailDomain: config.allowedEmailDomain,
  });
});

const shutdown = (signal: string) => {
  logEvent("INFO", "mcp_server_stopping", { signal });
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

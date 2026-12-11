import { createApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { recordAudit } from "./ctx.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  const message = err instanceof ConfigError ? err.message : String(err);
  console.error(`FATAL: invalid configuration: ${message}`);
  process.exit(1);
}

const handle = createApp({ config });
await recordAudit(handle.ctx, {
  type: "server_started",
  actor: { kind: "system" },
  outcome: "success",
  detail: { authMode: config.authMode, version: config.version, ...(config.authMode === "dev" ? { devLoginEnabled: true } : {}) },
});
handle.server.listen(config.port, () => {
  console.log(`session-service listening on :${config.port} (auth: ${config.authMode})`);
});

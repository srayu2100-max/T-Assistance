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
// Dev mode accepts anyone who can reach the socket as a chosen user, so it listens on the loopback interface only.
// A reverse proxy or tunnel on this machine would otherwise make every remote request look local.
const host = config.authMode === "dev" ? "127.0.0.1" : undefined;
const onListening = () => console.log(`session-service listening on ${host ?? ""}:${config.port} (auth: ${config.authMode})`);
if (host) handle.server.listen(config.port, host, onListening);
else handle.server.listen(config.port, onListening);

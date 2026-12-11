import { ConfigError, loadConfig } from "./config.js";
import { createApp } from "./app.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  const message = err instanceof ConfigError ? err.message : String(err);
  console.error(`FATAL: invalid configuration: ${message}`);
  process.exit(1);
}

const { server } = createApp({ config });
server.listen(config.port, () => {
  console.log(`session-service listening on :${config.port}`);
});

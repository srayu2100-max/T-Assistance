import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      "packages/protocol",
      "packages/rtc-client",
      "services/session-service",
      "agents/node-agent",
      "scripts",
      "apps/console",
      "apps/web-endpoint",
    ],
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { name: "node-agent", include: ["test/**/*.test.ts"], testTimeout: 20000 },
});

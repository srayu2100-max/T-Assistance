import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { name: "web-endpoint", include: ["test/**/*.test.ts"], testTimeout: 20000 },
});

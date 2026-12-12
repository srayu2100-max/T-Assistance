import { defineConfig } from "vite";

const target = process.env.TASSIST_DEV_SERVER ?? "http://127.0.0.1:8080";

export default defineConfig({
  server: {
    port: Number(process.env.TASSIST_DEV_PORT ?? 5174),
    strictPort: process.env.TASSIST_DEV_PORT !== undefined,
    proxy: {
      "/sessions": target,
      "/signal": { target: target.replace(/^http/, "ws"), ws: true },
    },
  },
});

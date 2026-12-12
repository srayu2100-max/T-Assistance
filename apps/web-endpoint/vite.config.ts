import { defineConfig } from "vite";

const target = process.env.TASSIST_DEV_SERVER ?? "http://127.0.0.1:8080";

// The built page is served by the session service at /help/ (same origin as the API); the dev server stays at /.
export default defineConfig(({ command }) => ({
  base: command === "build" ? "/help/" : "/",
  server: {
    port: Number(process.env.TASSIST_DEV_PORT ?? 5174),
    strictPort: process.env.TASSIST_DEV_PORT !== undefined,
    proxy: {
      "/sessions": target,
      "/signal": { target: target.replace(/^http/, "ws"), ws: true },
    },
  },
}));

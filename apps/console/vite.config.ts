import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const target = process.env.TASSIST_DEV_SERVER ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.TASSIST_DEV_PORT ?? 5173),
    strictPort: process.env.TASSIST_DEV_PORT !== undefined,
    proxy: {
      "/auth": target,
      "/sessions": target,
      "/invitations": target,
      "/directory": target,
      "/audit": target,
      "/signal": { target: target.replace(/^http/, "ws"), ws: true },
    },
  },
});

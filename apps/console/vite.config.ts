import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const target = process.env.TASSIST_DEV_SERVER ?? "http://localhost:8080";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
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

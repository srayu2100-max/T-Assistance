import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/sessions": "http://localhost:8080",
      "/signal": { target: "ws://localhost:8080", ws: true },
    },
  },
});

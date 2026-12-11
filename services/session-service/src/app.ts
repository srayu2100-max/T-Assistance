import { createServer, type Server } from "node:http";
import express, { type Express } from "express";
import type { Config } from "./config.js";

export interface AppDeps {
  config: Config;
}

export interface AppHandle {
  app: Express;
  server: Server;
  close(): Promise<void>;
}

/** Builds the Express app and HTTP server. Does not listen; callers do. */
export function createApp(deps: AppDeps): AppHandle {
  const app = express();
  app.disable("x-powered-by");
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", version: deps.config.version });
  });
  const server = createServer(app);
  return {
    app,
    server,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

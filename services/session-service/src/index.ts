import { createServer } from "node:http";
import express from "express";
import { ConsoleAuditLog } from "./audit/log.js";
import { config } from "./config.js";
import { sessionRoutes } from "./routes/sessions.js";
import { InMemorySessionStore } from "./sessions/store.js";
import { attachSignalingHub } from "./signaling/hub.js";

const store = new InMemorySessionStore(config.sessionCodeTtlSeconds);
const audit = new ConsoleAuditLog();

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.use("/sessions", sessionRoutes(store, audit));

const server = createServer(app);
attachSignalingHub(server, store, audit);

server.listen(config.port, () => {
  console.log(`session-service listening on :${config.port}`);
});

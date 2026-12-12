import path from "node:path";
import { defineConfig } from "@playwright/test";
import { PORTS, URLS, dataDir, findChrome, serviceEnv } from "./env.js";

const chrome = findChrome();
const data = dataDir();
const root = path.resolve(import.meta.dirname, "..");
const dev = (name: string) => ({ NODE_ENV: "development", TASSIST_DEV_SERVER: URLS.service, TASSIST_DEV_PORT: name });

export default defineConfig({
  testDir: "./specs",
  projects: [
    { name: "dev", testIgnore: /prod-smoke/ },
    { name: "prod", testMatch: /prod-smoke/, use: { baseURL: URLS.prod } },
  ],
  outputDir: path.join(data, "results"),
  timeout: 120_000,
  expect: { timeout: 15_000 },
  workers: 1,
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    baseURL: URLS.console,
    trace: "off",
    launchOptions: {
      ...(chrome ? { executablePath: chrome } : {}),
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--auto-select-desktop-capture-source=Entire",
        "--no-sandbox",
      ],
    },
  },
  // Nothing is started when there is no Chrome: every spec skips itself.
  webServer: chrome
    ? [
        {
          command: "npm run start --workspace @t-assistance/session-service",
          cwd: root,
          url: `${URLS.service}/health`,
          env: serviceEnv(PORTS.service, [URLS.console, URLS.web], path.join(data, "audit.jsonl")),
          reuseExistingServer: false,
          timeout: 60_000,
        },
        {
          // Vite 8 refuses a second dev server for the same project; --bypass-lock lets this run beside a developer's own.
          command: "npm run dev --workspace @t-assistance/console -- --bypass-lock",
          cwd: root,
          url: URLS.console,
          env: dev(String(PORTS.console)),
          reuseExistingServer: false,
          timeout: 60_000,
        },
        {
          command: "npm run dev --workspace @t-assistance/web-endpoint -- --bypass-lock",
          cwd: root,
          url: URLS.web,
          env: dev(String(PORTS.web)),
          reuseExistingServer: false,
          timeout: 60_000,
        },
        {
          // H1: the built apps served by the service itself, one origin. Builds first, so it uses the real output.
          command: "npm run build && npm run start --workspace @t-assistance/session-service",
          cwd: root,
          url: `${URLS.prod}/health`,
          env: serviceEnv(PORTS.prod, [URLS.prod], path.join(data, "audit-prod.jsonl")),
          reuseExistingServer: false,
          timeout: 240_000,
        },
      ]
    : undefined,
});

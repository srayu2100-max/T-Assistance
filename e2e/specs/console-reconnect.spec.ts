// M1: the console after the session service goes away and comes back. This spec runs its own service and
// console on separate ports so that it can stop and restart the service.
import path from "node:path";
import { PORTS, dataDir } from "../env.js";
import { type Proc, startConsole, startService } from "../proc.js";
import { expect, test } from "../fixtures.js";

test("service outage: the console tells the technician what happened and recovers", async ({ watched }) => {
  test.setTimeout(180_000);
  const consoleUrl = `http://localhost:${PORTS.reconnectConsole}`;
  const serviceUrl = `http://127.0.0.1:${PORTS.reconnectService}`;
  const audit = path.join(dataDir(), "audit-reconnect.jsonl");
  watched.allow(/./); // the outage produces failed requests on purpose
  const procs: Proc[] = [];
  let service = await startService(PORTS.reconnectService, [consoleUrl], audit);
  try {
    procs.push(await startConsole(PORTS.reconnectConsole, serviceUrl));
    const page = await watched.open(consoleUrl);
    await page.goto("/");
    await page.getByLabel("Test user").selectOption("bob");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("button", { name: "Create session and code" }).click();
    await page.getByRole("button", { name: "Open session" }).click();
    await page.getByText("Waiting for the employee to start").waitFor();

    await service.stop();
    await expect(page.getByText(/Cannot reach the support server, retrying in \d+ s/)).toBeVisible({ timeout: 35_000 });
    await expect(page.getByRole("button", { name: "Reconnect now" })).toBeVisible();
    // V2-3: no stale session-state text under the connection banner.
    await expect(page.getByText("Waiting for the employee to start")).toHaveCount(0);
    // Dev sign-in secrets are ephemeral: after a restart the old cookie is no longer valid.
    service = await startService(PORTS.reconnectService, [consoleUrl], audit);
    procs.push(service);
    await expect(page.getByText(/sign.?in expired|Sign in again/i).first()).toBeVisible({ timeout: 35_000 });
    await expect(page.getByText("Trying again...")).toHaveCount(0);
  } finally {
    for (const p of procs) await p.stop();
    await service.stop();
  }
});

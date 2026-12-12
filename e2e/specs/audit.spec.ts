// The auditor's view of the audit log, and the technician's lack of it.
import { expect, test } from "../fixtures.js";

test("auditor reads and verifies the log; technician is refused", async ({ watched }) => {
  const dave = await watched.signIn("dave");
  await dave.getByRole("button", { name: "Audit log" }).click();
  // L8: the first page is there without clicking Search.
  await expect(dave.locator("tbody tr").first()).toBeVisible();
  // A type that has no records says so, and a known type filters.
  await dave.getByLabel("Event type").selectOption("auth_login_failed");
  await dave.getByRole("button", { name: "Search" }).click();
  await expect(dave.getByText("0 records match.")).toBeVisible();
  await dave.getByLabel("Event type").selectOption("server_started");
  await dave.getByRole("button", { name: "Search" }).click();
  await expect(dave.locator("tbody tr").first()).toContainText("server_started");
  await dave.getByLabel("Event type").selectOption("");
  await dave.getByLabel("From").fill("2000-01-01T00:00");
  await dave.getByRole("button", { name: "Search" }).click();
  await expect(dave.locator("tbody tr").first()).toBeVisible();
  await dave.getByRole("button", { name: "Verify chain" }).click();
  await expect(dave.locator(".banner.ok")).toContainText("Chain intact");

  watched.allow(/403/); // the refusal is the point of the check
  const alice = await watched.signIn("alice");
  await expect(alice.locator("nav")).not.toContainText("Audit");
  expect(await alice.evaluate(async () => (await fetch("/audit?limit=1")).status)).toBe(403);
});

// The browser endpoint with the console: real generateCertificate, commit-before-reveal, SAS, screen, chat, stop sharing.
import type { Page } from "@playwright/test";
import { URLS } from "../env.js";
import { digits, expect, test } from "../fixtures.js";

async function startSession(bob: Page): Promise<string> {
  await bob.getByText("View screen").locator("input").check();
  await bob.getByRole("button", { name: "Create session and code" }).click();
  const code = digits(await bob.getByLabel("Join code").textContent());
  await bob.getByRole("button", { name: "Open session" }).click();
  return code;
}

async function employeeJoins(employee: Page, code: string): Promise<void> {
  await employee.goto("/");
  await employee.locator("#code").fill(code);
  await employee.getByRole("button", { name: "Continue" }).click();
  await employee.getByRole("button", { name: "Allow" }).click();
}

test("web endpoint: SAS, screen, chat, stop sharing, end", async ({ watched }) => {
  const bob = await watched.signIn("bob");
  const code = await startSession(bob);
  const employee = await watched.open(URLS.web);
  const fingerprints = await employee.evaluate(async () => {
    const cert = await RTCPeerConnection.generateCertificate({ name: "ECDSA", namedCurve: "P-256" } as EcKeyGenParams);
    return cert.getFingerprints();
  });
  expect(fingerprints[0]?.algorithm).toBe("sha-256");
  await employeeJoins(employee, code);
  await employee.locator("#banner.on").waitFor();

  const sas = digits(await bob.getByLabel("Security code").textContent({ timeout: 30_000 }));
  await employee.getByLabel("Security code").fill(sas);
  await employee.getByRole("button", { name: "Check" }).click();
  // L2: the console is told the employee typed the code correctly.
  await expect(bob.getByText("The employee typed this code correctly")).toBeVisible();
  await expect(bob.getByRole("row", { name: /Allowed now/ })).toContainText("View screen");

  await bob.getByRole("tab", { name: /^Screen/ }).click();
  const video = bob.locator("video.screen");
  await video.waitFor();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);

  await bob.getByRole("tab", { name: /^Chat/ }).click();
  await bob.getByLabel("Message", { exact: true }).fill("hello employee");
  await bob.getByRole("button", { name: "Send" }).click();
  await expect(employee.locator("#chatlog")).toContainText("hello employee");
  await employee.getByLabel("Message").fill("hello tech");
  await employee.getByRole("button", { name: "Send" }).click();
  await expect(bob.getByText("Employee: hello tech")).toHaveCount(1);

  await employee.getByRole("button", { name: "Stop sharing" }).click();
  await bob.getByRole("tab", { name: /^Screen/ }).click();
  // M2: the frozen frame goes away and "View screen" is no longer allowed.
  await expect(bob.getByText("The employee has not started sharing their screen.")).toBeVisible({ timeout: 5000 });
  await expect(bob.locator("video.screen")).toHaveCount(0);
  await expect(bob.getByRole("row", { name: /Allowed now/ })).not.toContainText("View screen", { timeout: 5000 });

  await bob.getByRole("button", { name: "End session" }).click();
  await expect(employee.getByText(/The session is over/)).toBeVisible();
});

test("web endpoint: a wrong code clears the stale code, a new round recovers", async ({ watched }) => {
  const bob = await watched.signIn("bob");
  const code = await startSession(bob);
  const employee = await watched.open(URLS.web);
  await employeeJoins(employee, code);
  const first = digits(await bob.getByLabel("Security code").textContent({ timeout: 30_000 }));
  await employee.getByLabel("Security code").fill(first === "000000" ? "111111" : "000000");
  await employee.getByRole("button", { name: "Check" }).click();

  // L3: the old code is not shown as current while the new check starts.
  await expect(bob.getByText("The code did not match; starting a new check...")).toBeVisible();
  await expect(bob.getByLabel("Security code")).toHaveCount(0);
  await expect(bob.getByLabel("Security code")).not.toHaveText(first, { timeout: 30_000 });
  const second = digits(await bob.getByLabel("Security code").textContent());
  expect(second).not.toBe(first);
  await employee.getByLabel("Security code").fill(second);
  await employee.getByRole("button", { name: "Check" }).click();
  await expect(bob.getByText("The employee typed this code correctly")).toBeVisible();
  await bob.getByRole("tab", { name: /^Screen/ }).click();
  await expect.poll(() => bob.locator("video.screen").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
});

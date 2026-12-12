// H1: the built console and web endpoint, served by the session service on a single origin.
import { URLS } from "../env.js";
import { digits, expect, test } from "../fixtures.js";

test("single origin: sign in, create a session, and the employee page is served at /help/", async ({ watched }) => {
  const bob = await watched.signIn("bob", URLS.prod);
  await bob.getByRole("button", { name: "Create session and code" }).click();
  const code = digits(await bob.getByLabel("Join code").textContent());
  expect(code).toHaveLength(9);
  await bob.getByRole("button", { name: "Open session" }).click();
  // The live page shows the join code while it waits for the employee (and the page loaded without CSP errors).
  await expect(bob.getByRole("heading", { name: "Join code" })).toBeVisible();
  await expect(bob.getByText("Waiting for the employee to start")).toBeVisible();

  const response = await bob.request.get("/");
  expect(response.headers()["content-security-policy"]).toContain("script-src 'self'");

  const employee = await watched.open(URLS.prod);
  await employee.goto("/help/");
  await employee.locator("#code").fill(code);
  await employee.getByRole("button", { name: "Continue" }).click();
  await expect(employee.getByRole("button", { name: "Allow" })).toBeVisible();
});

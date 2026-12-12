// Two technicians on one agent session: invitation, per-person approval and SAS, ownership transfer, removal.
import { agentUnavailable, startAgent } from "../agent.js";
import { digits, expect, test } from "../fixtures.js";

test.beforeEach(() => {
  const why = agentUnavailable();
  test.skip(!!why, why ?? "");
});

test("invite a colleague, transfer ownership, remove", async ({ watched }) => {
  const bob = await watched.signIn("bob");
  const carol = await watched.signIn("carol");
  for (const box of await bob.locator('[role=group][aria-label=Capabilities] input').all()) if (!(await box.isChecked())) await box.check();
  await bob.getByText("View screen").locator("input").uncheck();
  await bob.getByRole("button", { name: "Create session and code" }).click();
  const code = digits(await bob.getByLabel("Join code").textContent());
  await bob.getByRole("button", { name: "Open session" }).click();

  const agent = startAgent();
  const approveAll = async () => {
    await agent.expect(/(Let|Review) .* (help you|request)\? \[y\/N\]/, 30_000);
    agent.send("y");
    for (;;) {
      const m = await agent.expect(/(Allow: .*?\? \[y\/N\]|Ask me before each command\? \[y\/N\]|Security code:)/, 30_000);
      if (m[0].startsWith("Security")) return;
      agent.send(m[0].startsWith("Ask me") ? "n" : "y");
    }
  };
  try {
    await agent.expect(/Enter the code IT gave you:/);
    agent.send(code);
    await approveAll();
    agent.send(digits(await bob.getByLabel("Security code").textContent({ timeout: 30_000 })));
    await expect(bob.getByText("This connection is verified")).toBeVisible();

    await bob.getByText("Invite a colleague").click();
    await bob.getByLabel("Search colleagues").fill("car");
    await bob.getByRole("button", { name: /Carol/ }).click();
    // L6: the boxes start as what Bob was allowed, so nothing needs ticking for Carol to be able to use the shell.
    await expect(bob.locator("details[open] label", { hasText: "Command shell" }).locator("input")).toBeChecked();
    await bob.getByRole("button", { name: "Send invitation" }).click();
    await expect(bob.getByText(/pending/)).toBeVisible();
    await expect(bob.locator("details li", { hasText: "pending" })).toContainText("Carol");
    await expect(bob.locator("details li", { hasText: "pending" })).not.toContainText("dev:carol");

    await carol.getByRole("button", { name: "Invitations" }).click();
    await carol.getByRole("button", { name: "Accept" }).click();
    await carol.getByRole("heading", { name: "Live session" }).waitFor();
    await approveAll();
    agent.send(digits(await carol.getByLabel("Security code").textContent({ timeout: 30_000 })));
    await expect(carol.getByText("This connection is verified")).toBeVisible();

    await carol.getByRole("tab", { name: /^Shell/ }).click();
    await carol.getByLabel("Command", { exact: true }).fill("echo carol-was-here");
    await carol.getByRole("button", { name: /Run/ }).click();
    await expect(carol.getByText(/Exit code 0/)).toBeVisible();

    await bob.getByRole("button", { name: "Make owner" }).click();
    await expect(carol.getByRole("button", { name: "End session" })).toBeVisible();
    await expect(bob.getByRole("button", { name: "Leave" })).toBeVisible();

    await carol.getByRole("button", { name: "Remove" }).click();
    await agent.expect(/Bob.*(no longer|removed)/i, 15_000);
    // L1: the removed technician is told so, and gets no way to reconnect.
    await expect(bob.getByText("You were removed from this session")).toBeVisible();
    await expect(bob.getByRole("button", { name: /Reconnect/ })).toHaveCount(0);
    await expect(bob.getByRole("tab")).toHaveCount(0);

    await carol.getByLabel("Command", { exact: true }).fill("echo carol-after");
    await carol.getByRole("button", { name: /Run/ }).click();
    await expect(carol.getByText(/Exit code 0/)).toBeVisible();
    await carol.getByRole("button", { name: "End session" }).click();
    await agent.expect(/Session ended/i, 15_000);

    // V2-2: an ended session opened from Recent says so, asks for no ticket and never shows "Connecting...".
    let tickets = 0;
    carol.on("request", (r) => r.url().includes("/auth/ws-ticket") && tickets++);
    await carol.getByRole("heading", { name: "Recent" }).waitFor();
    await carol.getByRole("button", { name: "View" }).first().click();
    await expect(carol.getByText(/This session ended/)).toBeVisible();
    await expect(carol.getByText("Connecting...")).toHaveCount(0);
    await expect(carol.getByText(/no longer have access/)).toHaveCount(0);
    expect(tickets).toBe(0);
  } catch (err) {
    console.log(`--- agent output ---\n${agent.output()}`);
    throw err;
  } finally {
    agent.stop();
  }
});

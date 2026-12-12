// C1, M4: a technician console in dev mode (React StrictMode on) works with a real agent over real WebRTC.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { agentHome, agentUnavailable, startAgent } from "../agent.js";
import { digits, expect, test } from "../fixtures.js";

test.beforeEach(() => {
  const why = agentUnavailable();
  test.skip(!!why, why ?? "");
});

test("console and agent: SAS, shell, sysinfo, files, chat, revoke, end", async ({ watched }) => {
  const home = agentHome();
  const pullFile = path.join(home, "e2e-pullme.txt");
  const pushed = path.join(home, "Downloads", "T-Assistance", "e2e-push.bin");
  const pushSource = path.join(process.env.TASSIST_E2E_DATA ?? "/tmp", "e2e-push.bin");
  const payload = Buffer.alloc(300_000, 7);
  writeFileSync(pushSource, payload);
  writeFileSync(pullFile, "pull me please\n".repeat(100), { mode: 0o644 });
  rmSync(pushed, { force: true });

  const bob = await watched.signIn("bob");
  for (const box of await bob.locator('[role=group][aria-label=Capabilities] input').all()) if (!(await box.isChecked())) await box.check();
  await bob.getByText("View screen").locator("input").uncheck();
  await bob.getByRole("button", { name: "Create session and code" }).click();
  const code = digits(await bob.getByLabel("Join code").textContent());
  await bob.getByRole("button", { name: "Open session" }).click();

  const agent = startAgent();
  try {
    await agent.expect(/Enter the code IT gave you:/);
    agent.send(code);
    await agent.expect(/Let .* help you\? \[y\/N\]/);
    agent.send("y");
    for (;;) {
      const m = await agent.expect(/(Allow: .*?\? \[y\/N\]|Ask me before each command\? \[y\/N\]|Security code:)/);
      if (m[0].startsWith("Security")) break;
      agent.send(m[0].startsWith("Ask me") ? "n" : "y");
    }

    // The console joins (C1) and shows the code; the employee types it.
    const sas = digits(await bob.getByLabel("Security code").textContent({ timeout: 30_000 }));
    expect(sas).toHaveLength(6);
    agent.send(sas);
    await expect(bob.getByText("This connection is verified")).toBeVisible();

    await bob.getByRole("tab", { name: /System information/ }).click();
    await bob.getByRole("button", { name: "Read system information" }).click();
    await expect(bob.locator("main")).toContainText(/Hostname|Host name|Operating/i);

    await bob.getByRole("tab", { name: /^Shell/ }).click();
    await bob.getByLabel("Command", { exact: true }).fill("echo hello-from-shell; id -un; echo err 1>&2");
    await bob.getByRole("button", { name: /Run/ }).click();
    await expect(bob.getByText(/Exit code 0/)).toBeVisible();
    await expect(bob.getByLabel("Output")).toContainText("hello-from-shell");
    await bob.getByLabel("Command", { exact: true }).fill("sleep 30");
    await bob.getByRole("button", { name: /Run/ }).click();
    await bob.getByText("Running...").waitFor();
    await bob.getByRole("button", { name: "Cancel" }).click();
    await expect(bob.getByText(/signal|cancel/i).first()).toBeVisible();

    await bob.getByRole("tab", { name: /Files/ }).click();
    await bob.getByLabel("File to send").setInputFiles(pushSource);
    await expect(bob.getByText(/Saved as/)).toBeVisible();
    expect(createHash("sha256").update(readFileSync(pushed)).digest("hex")).toBe(createHash("sha256").update(payload).digest("hex"));

    await bob.getByLabel("Path").fill(pullFile);
    await bob.getByRole("button", { name: "Request" }).click();
    await agent.expect(/Let the agent look for it\?.*\[y\/N\]/s);
    agent.send("y");
    await agent.expect(/Send this one file\? \[y\/N\]/);
    agent.send("y");
    await expect(bob.getByText("Checksum verified")).toBeVisible();

    // M4: each message appears exactly once.
    await bob.getByRole("tab", { name: /Chat/ }).click();
    await bob.getByLabel("Message", { exact: true }).fill("hi from bob");
    await bob.getByRole("button", { name: "Send" }).click();
    await agent.expect(/\[chat\] .*hi from bob/);
    agent.send("say hello from emp");
    await expect(bob.getByText("Employee: hello from emp")).toHaveCount(1);
    await bob.waitForTimeout(500);
    await expect(bob.getByText("Employee: hello from emp")).toHaveCount(1);

    agent.send("revoke shell");
    await expect(bob.getByRole("tab", { name: /Shell \(locked\)/ })).toBeVisible();

    await bob.getByRole("button", { name: "End session" }).click();
    await agent.expect(/ended/i);
  } catch (err) {
    console.log(`--- agent output ---\n${agent.output()}`);
    throw err;
  } finally {
    agent.stop();
    rmSync(pullFile, { force: true });
    rmSync(pushed, { force: true });
    mkdirSync(path.dirname(pushSource), { recursive: true });
    rmSync(pushSource, { force: true });
  }
});

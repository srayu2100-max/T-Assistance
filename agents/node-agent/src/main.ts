#!/usr/bin/env node
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, chooseConfigFile, loadAgentConfig, resolveHelperPath } from "./config.js";
import { LocalLog, defaultLogDir } from "./locallog.js";
import { privilegeProblem, serviceProblem } from "./privilege.js";
import { runService } from "./service/main.js";
import { AgentSession } from "./session.js";
import { bundleResourcesDir, pendingNameFromEnv, TicketStore, userDataDir } from "./ticket.js";
import { TerminalUi } from "./ui/terminal.js";

function fatal(msg: string): never {
  process.stderr.write(`T-Assistance: ${msg}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  // Service mode (design D4): the installer's service host starts `agent service`; nothing else may.
  const bundledConfig = join(dirname(fileURLToPath(import.meta.url)), "..", "agent.config.json");
  if (process.argv[2] === "service") {
    const sp = serviceProblem();
    if (sp) fatal(sp);
    await runService(process.argv.slice(3), bundledConfig);
    return;
  }
  // File I/O for a service-mode session: started by the service as the signed-in person; it refuses to run with elevated rights, so it can never read as SYSTEM or root.
  if (process.argv[2] === "file-worker") {
    const pp = privilegeProblem();
    if (pp) fatal(pp);
    const { runFileWorker } = await import("./service/fileworker.js");
    await runFileWorker(process.stdin, process.stdout);
    process.exit(0);
  }
  // 1. Never run with elevated rights (design 6.4 item 21).
  const problem = privilegeProblem();
  if (problem) fatal(problem);

  // 2. Configuration. Strict is the default: the file IT installed next to the agent is the only source.
  // Nothing the employee's environment says (NODE_ENV, TASSIST_SERVER_URL, a file path) changes that;
  // only an explicit development run (TASSIST_DEV=1, loopback server only) may use --config.
  let file: string;
  try {
    file = chooseConfigFile(process.argv, process.env, bundledConfig);
  } catch (err) {
    fatal(err instanceof ConfigError ? err.message : String(err));
  }
  let config;
  try {
    config = loadAgentConfig({ file });
  } catch (err) {
    fatal(err instanceof ConfigError ? err.message : String(err));
  }

  // 3. The WebRTC implementation (native module).
  const { RTCPeerConnection } = (await import("node-datachannel/polyfill")) as unknown as { RTCPeerConnection: new (c?: RTCConfiguration) => RTCPeerConnection };

  const home = homedir();
  const log = new LocalLog(defaultLogDir({ home }));
  const ui = new TerminalUi();
  if (config.dev) ui.notify({ kind: "warning", text: "DEVELOPMENT MODE: this agent only talks to a server on this computer. Employees must not run it like this." });
  // The download's one-time join ticket (design v2-ways-to-help D-W6): join.json inside the Mac bundle, or pending-join.json written by the
  // Windows launcher. Only the Talio transport uses it; the file can never change a setting.
  const userDir = userDataDir({ home });
  const ticket = config.transport === "talio" ? new TicketStore({ resourcesDir: bundleResourcesDir(bundledConfig), userDir, ...(pendingNameFromEnv() ? { pendingName: pendingNameFromEnv()! } : {}), note: (what) => log.append({ type: "join_ticket_note", detail: { what } }) }) : undefined;
  const session = new AgentSession({ config, ui, home, log, rtc: RTCPeerConnection, helperPath: resolveHelperPath(config, file), extraForbiddenDirs: [...new Set([dirname(file), dirname(bundledConfig), userDir])], ...(ticket ? { ticket } : {}) });

  // Ctrl+C, closing the window (SIGHUP) and `end` all take the same path.
  let signalled = false;
  for (const sig of ["SIGINT", "SIGHUP", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (signalled) process.exit(130);
      signalled = true;
      void session.end("employee");
    });
  }

  const result = await session.run();
  ui.close();
  process.exit(result.reason === "error" ? 1 : 0);
}

main().catch((err) => fatal(err instanceof Error ? err.message : String(err)));

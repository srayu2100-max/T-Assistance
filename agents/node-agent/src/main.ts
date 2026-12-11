#!/usr/bin/env node
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadAgentConfig } from "./config.js";
import { LocalLog, defaultLogDir } from "./locallog.js";
import { privilegeProblem } from "./privilege.js";
import { AgentSession } from "./session.js";
import { TerminalUi } from "./ui/terminal.js";

function fatal(msg: string): never {
  process.stderr.write(`T-Assistance: ${msg}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  // 1. Never run with elevated rights (design 6.4 item 21).
  const problem = privilegeProblem();
  if (problem) fatal(problem);

  // 2. Configuration. In production the file next to the agent is the only source.
  const production = process.env.NODE_ENV === "production";
  const flagIdx = process.argv.indexOf("--config");
  const flagged = flagIdx > 0 ? process.argv[flagIdx + 1] : undefined;
  if (flagged && production) fatal("--config is not accepted in production; IT installs agent.config.json next to the agent.");
  const file = flagged ?? join(dirname(fileURLToPath(import.meta.url)), "..", "agent.config.json");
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
  const session = new AgentSession({ config, ui, home, log, rtc: RTCPeerConnection, extraForbiddenDirs: [dirname(file)] });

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

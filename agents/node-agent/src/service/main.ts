// `agent service`: the entry the installer's service host runs (design D4). It reads the configuration the installer wrote, then runs the DeviceService until it is stopped.
import { join } from "node:path";
import { ConfigError, loadAgentConfig, resolveHelperPath } from "../config.js";
import { LocalLog } from "../locallog.js";
import { DeviceService } from "./service.js";
import { HelperDeviceKey } from "./devkey.js";
import { HelperPresence } from "./presence.js";
import { serviceDataDir, serviceLogDir } from "./state.js";

export async function runService(argv: string[], bundledConfig: string): Promise<void> {
  const fail = (m: string): never => {
    process.stderr.write(`T-Assistance service: ${m}\n`);
    process.exit(1);
  };
  const dataDir = serviceDataDir();
  const i = argv.indexOf("--config");
  const file = i >= 0 && argv[i + 1] && process.env.TASSIST_DEV === "1" ? argv[i + 1]! : bundledConfig;
  let config;
  try {
    config = loadAgentConfig({ file });
  } catch (e) {
    return fail(e instanceof ConfigError ? e.message : String(e));
  }
  if (config.transport !== "talio") return fail("the service needs the talio transport");
  const helperPath = resolveHelperPath(config, file);
  if (!helperPath) return fail("the service needs the helper (helperPath)");
  const { RTCPeerConnection } = (await import("node-datachannel/polyfill")) as unknown as { RTCPeerConnection: new (c?: RTCConfiguration) => RTCPeerConnection };
  const key = new HelperDeviceKey(helperPath);
  // The data folder and the key must be private to SYSTEM/root before anything is read from or written to them; otherwise the service does not start.
  try {
    await key.check();
  } catch (e) {
    return fail(`the data folder is not safe to use: ${e instanceof Error ? e.message : String(e)}`);
  }
  const log = new LocalLog(serviceLogDir());
  const svc = new DeviceService({
    config, configFile: file, dataDir, log, helperPath, key, presence: new HelperPresence(helperPath), rtc: RTCPeerConnection,
  });
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (stopping) process.exit(0);
      stopping = true;
      void svc.stop().finally(() => process.exit(0));
    });
  }
  await svc.start();
  // Talio licence (owner, 23 Dec 2026): tell the Talio Licensing Portal this computer has T-Assistance, once a day (licence.ts).
  const { startLicenceReport } = await import("../licence.js");
  const { AGENT_VERSION } = await import("../session.js");
  startLicenceReport({ version: AGENT_VERSION, dataDir, log: (e) => log.append(e) });
}

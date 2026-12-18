// The universal macOS .pkg of the agent with the unattended service (design D4, M8b). One package for Apple Silicon and Intel (owner requirement),
// macOS 13.3 or newer, unsigned (D11). This file holds the pieces that are plain text so they can be tested anywhere; scripts/build-unattended.mjs
// stages the payload and runs pkgbuild / productbuild on a Mac.
import { BUNDLE_ID, MIN_MACOS } from "./macapp.mjs";

export const DAEMON_LABEL = `${BUNDLE_ID}.service`;
export const AGENT_LABEL = `${BUNDLE_ID}.tray`;
export const PKG_ID = `${BUNDLE_ID}.pkg`;
export const DATA_DIR = "/Library/Application Support/T-Assistance";
export const INSTALL_DIR = `${DATA_DIR}/agent`;
export const LOG_DIR = "/Library/Logs/T-Assistance";
export const DAEMON_PLIST_PATH = `/Library/LaunchDaemons/${DAEMON_LABEL}.plist`;
export const AGENT_PLIST_PATH = `/Library/LaunchAgents/${AGENT_LABEL}.plist`;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const head = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n`;
const str = (k, v) => `  <key>${k}</key>\n  <string>${esc(v)}</string>\n`;
const arr = (k, a) => `  <key>${k}</key>\n  <array>\n${a.map((x) => `    <string>${esc(x)}</string>\n`).join("")}  </array>\n`;

/** The root service: runs the agent in service mode, starts at load and is kept running. */
export function daemonPlist() {
  return (
    head +
    str("Label", DAEMON_LABEL) +
    arr("ProgramArguments", [`${INSTALL_DIR}/node/node`, `${INSTALL_DIR}/app/main.mjs`, "service"]) +
    str("WorkingDirectory", INSTALL_DIR) +
    `  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>10</integer>\n` +
    str("ProcessType", "Background") +
    str("StandardOutPath", `${LOG_DIR}/service.out.log`) +
    str("StandardErrorPath", `${LOG_DIR}/service.err.log`) +
    `</dict>\n</plist>\n`
  );
}

/** Per signed-in person: the menu bar "Get help" item. Only in a graphical (Aqua) session, never at the login window or over ssh. */
export function agentPlist() {
  return (
    head +
    str("Label", AGENT_LABEL) +
    arr("ProgramArguments", [`${INSTALL_DIR}/ta-helper`, "tray"]) +
    `  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n` +
    str("LimitLoadToSessionType", "Aqua") +
    str("ProcessType", "Interactive") +
    `</dict>\n</plist>\n`
  );
}

/** Owner and mode of what the package installs (the build applies them; the postinstall repeats them). */
export const OWNERSHIP = [
  { path: DAEMON_PLIST_PATH, owner: "root", group: "wheel", mode: 0o644 },
  { path: AGENT_PLIST_PATH, owner: "root", group: "wheel", mode: 0o644 },
  { path: INSTALL_DIR, owner: "root", group: "wheel", mode: 0o755 },
  { path: `${INSTALL_DIR}/ta-helper`, owner: "root", group: "wheel", mode: 0o755 },
  { path: `${INSTALL_DIR}/node/node`, owner: "root", group: "wheel", mode: 0o755 },
  { path: `${INSTALL_DIR}/agent.config.json`, owner: "root", group: "wheel", mode: 0o644 },
];

export const postinstall = `#!/bin/sh
# T-Assistance Agent, unattended: runs as root at the end of the installation.
D="${DATA_DIR}"
A="${INSTALL_DIR}"
mkdir -p "$D" "${LOG_DIR}" "$D/help"
chown root:wheel "$D" "${LOG_DIR}" "$D/help"
chmod 755 "$D"
chmod 750 "${LOG_DIR}"
# The help spool: anyone signed in may add a file, nobody may list or read the others' (sticky, write+search only).
chmod 1733 "$D/help"
chown -R root:wheel "$A"
chmod 644 "${DAEMON_PLIST_PATH}" "${AGENT_PLIST_PATH}"
chown root:wheel "${DAEMON_PLIST_PATH}" "${AGENT_PLIST_PATH}"
# Deployment files next to the .pkg (a shared folder or a local copy). With an MDM, push them straight to "$D/enrol.json" and "$A/agent.config.json" instead.
SRC="$(dirname "$1")"
if [ -f "$SRC/agent.config.json" ]; then install -m 644 -o root -g wheel "$SRC/agent.config.json" "$A/agent.config.json"; fi
if [ -f "$SRC/enrol.json" ]; then install -m 600 -o root -g wheel "$SRC/enrol.json" "$D/enrol.json"; fi
# Start the service now, and the tray for whoever is signed in at the console.
/bin/launchctl bootout system/${DAEMON_LABEL} 2>/dev/null
/bin/launchctl bootstrap system "${DAEMON_PLIST_PATH}"
CONSOLE_UID="$(/usr/bin/stat -f %u /dev/console)"
if [ -n "$CONSOLE_UID" ] && [ "$CONSOLE_UID" != "0" ]; then
  /bin/launchctl bootout gui/$CONSOLE_UID/${AGENT_LABEL} 2>/dev/null
  /bin/launchctl bootstrap gui/$CONSOLE_UID "${AGENT_PLIST_PATH}"
fi
exit 0
`;

export const preinstall = `#!/bin/sh
# An update: stop what runs now (the files are replaced next).
/bin/launchctl bootout system/${DAEMON_LABEL} 2>/dev/null
exit 0
`;

/** productbuild distribution: macOS 13.3 or newer, Apple Silicon and Intel in one package, installed system-wide, no hidden options. */
export function distributionXml(version) {
  return `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>T-Assistance Agent</title>
  <options customize="never" require-scripts="true" hostArchitectures="arm64,x86_64" />
  <allowed-os-versions><os-version min="${MIN_MACOS}" /></allowed-os-versions>
  <domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true" />
  <choices-outline><line choice="default"><line choice="${PKG_ID}" /></line></choices-outline>
  <choice id="default" />
  <choice id="${PKG_ID}" visible="false"><pkg-ref id="${PKG_ID}" /></choice>
  <pkg-ref id="${PKG_ID}" version="${esc(version)}" onConclusion="none">component.pkg</pkg-ref>
</installer-gui-script>
`;
}

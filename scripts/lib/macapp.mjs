// Contents of the macOS .app bundle for the universal agent package.
export const APP_NAME = "T-Assistance Agent";
export const BUNDLE_ID = "cloud.talioenterprisesuite.tassist.agent";
export const MIN_MACOS = "13.3";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function infoPlist(version) {
  const entries = [
    ["CFBundleName", APP_NAME],
    ["CFBundleDisplayName", APP_NAME],
    ["CFBundleIdentifier", BUNDLE_ID],
    ["CFBundleExecutable", APP_NAME],
    ["CFBundlePackageType", "APPL"],
    ["CFBundleInfoDictionaryVersion", "6.0"],
    ["CFBundleShortVersionString", version],
    ["CFBundleVersion", version],
    ["LSMinimumSystemVersion", MIN_MACOS],
    ["LSApplicationCategoryType", "public.app-category.utilities"],
    ["NSHumanReadableCopyright", "T-Assistance, unsigned build"],
  ];
  const body = entries.map(([k, v]) => `  <key>${k}</key>\n  <string>${esc(v)}</string>`).join("\n");
  // LSUIElement: no Dock icon or menu bar; the app only hands over to Terminal, where the agent's console UI lives.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

/** Contents/MacOS/<APP_NAME>: started by Finder it opens Terminal on run-agent.command; from a terminal it runs directly. */
export const appExecutable = `#!/bin/sh
RES="$(cd "$(dirname "$0")/../Resources" && pwd)" || exit 1
if [ -t 1 ]; then exec "$RES/run-agent.command" "$@"; fi
exec /usr/bin/open -a Terminal "$RES/run-agent.command"
`;

/** Contents/Resources/run-agent.command (also what the top-level compatibility launcher calls). */
export const runAgentCommand = `#!/bin/sh
cd "$(dirname "$0")" || exit 1
./node/node ./app/main.mjs "$@"
status=$?
echo
printf 'Press Enter to close. '
read _
exit $status
`;

/** Top-level "T-Assistance Agent.command", kept for people who used the old per-CPU zips. */
export const compatCommand = `#!/bin/sh
exec "$(dirname "$0")/${APP_NAME}.app/Contents/Resources/run-agent.command" "$@"
`;

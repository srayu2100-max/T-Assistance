# Deploying the unattended agent with MDM (macOS)

The installer is one universal package, `T-Assistance-Agent-unattended-mac-universal.pkg`, for Apple Silicon and Intel Macs on macOS 13.3 or newer (unsigned test build). It installs to `/Library/Application Support/T-Assistance/agent`, a root LaunchDaemon (`cloud.talioenterprisesuite.tassist.agent.service`, runs at load, kept alive) and a per-user LaunchAgent (`...agent.tray`, graphical sessions only) that shows the menu bar "Get help" item. Both plists are `root:wheel 0644`.

## 1. Files

From the console you get `enrol.json` and `agent.config.json` (see deploy-gpo.md for what they hold). Deliver them to the Mac, as root:

* `/Library/Application Support/T-Assistance/enrol.json`, mode 0600. The service watches for it every minute, enrols, then deletes it.
* `/Library/Application Support/T-Assistance/agent/agent.config.json`, mode 0644 (when you do not want the default).

With Jamf, Kandji, Intune or Mosyle: a second package or a script payload that writes these two files, or, if you run the installer by hand, put them next to the `.pkg` (the postinstall copies them).

## 2. Install

Push the `.pkg` as an app/package deployment (unsigned: upload it as a custom package, or sign it with your Developer ID installer certificate first). The postinstall starts the daemon and the tray for whoever is signed in.

## 3. Privacy permissions (PPPC)

Remote control needs **Accessibility**; screen viewing needs **Screen Recording**. Both are given to `/Library/Application Support/T-Assistance/agent/ta-helper`.

* Accessibility can be pre-approved by MDM with a Privacy Preferences Policy Control profile. Sample payload:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>PayloadType</key><string>com.apple.TCC.configuration-profile-policy</string>
  <key>PayloadIdentifier</key><string>cloud.talioenterprisesuite.tassist.agent.pppc</string>
  <key>PayloadUUID</key><string>0F5C3B7A-2D14-4E8B-9A57-3C1D6E2B8F10</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadDisplayName</key><string>T-Assistance: Accessibility</string>
  <key>Services</key><dict>
    <key>Accessibility</key><array><dict>
      <key>Identifier</key><string>/Library/Application Support/T-Assistance/agent/ta-helper</string>
      <key>IdentifierType</key><string>path</string>
      <key>CodeRequirement</key><string>identifier "ta-helper"</string>
      <key>Allowed</key><true/>
    </dict></array>
  </dict>
</dict></plist>
```
  Wrap it in a configuration profile (`PayloadContent`) as your MDM expects. Because the helper is unsigned, the code requirement above is weak; sign `ta-helper` with your own certificate and use its real requirement (`codesign -d -r- ta-helper`).
* **Screen Recording cannot be pre-granted by MDM.** Apple only lets a person turn it on (standard users cannot even be allowed by profile; the profile can only let them *approve* it). The first time a technician asks to view the screen, the person is shown the system prompt and must approve it in System Settings, Privacy & Security, Screen Recording. Without it, the "view" capability is not available; shell, sysinfo and files keep working.

## 4. Check

* `sudo launchctl print system/cloud.talioenterprisesuite.tassist.agent.service` shows the daemon running. Logs: `/Library/Logs/T-Assistance`.
* In the console the Mac appears pending, then active after approval.
* Update: install a newer pkg over it. Remove: `sudo launchctl bootout system/cloud.talioenterprisesuite.tassist.agent.service`, delete the two plists and the folder `/Library/Application Support/T-Assistance`, and remove the computer in the console.

## Notes

* The unattended rules are enforced on the Mac itself: the server's policy is cut down by `agent.config.json`.
* The package installs the binaries under `/Library/Application Support/T-Assistance/agent` and two launchd jobs (`cloud.talioenterprisesuite.tassist.agent.service` as root and `...agent.tray` per user), not an `.app` in `/Applications`; Screen Recording and Accessibility are therefore granted to the helper binary by the PPPC profile above. (Design D11 sketched an `.app`; this is the accepted layout until the owner decides otherwise.)
* Everything that touches the person (the banner, the consent dialog, screen capture, input, file transfer, shell) runs as the signed-in person (`launchctl asuser <uid> sudo -u <user>`), never as root in the person's session.
* If the server answers "not authorised" (a removed or a disabled computer), the agent keeps its key and asks again every 15 minutes; only 30 days of unbroken refusals clear the enrolment.
* The `agent.config.json` must hold your company's `tenant` key, or the service refuses to start.
* Idle/lock detection, the banner and the consent dialog run in the signed-in person's session; the banner is shown whenever anyone is signed in; with nobody signed in only the policy for "nobody present" applies (and by default it refuses).

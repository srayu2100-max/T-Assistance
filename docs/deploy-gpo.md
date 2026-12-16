# Deploying the unattended agent with Group Policy (Windows)

The unattended installer is a Windows Installer package, `T-Assistance-Agent-unattended.msi` (unsigned test build, see the pull request artifacts or a release). It installs the agent to `C:\Program Files\T-Assistance` and, when asked, the service **TAssistAgent** (LocalSystem, automatic start delayed, restarts after a failure). You can see and stop it in `services.msc`; there is no hidden mode.

## 1. Prepare two files

1. `enrol.json`: in the T-Assistance console (Computers, Installers) create an installer set. It gives you `enrol.json` (holds a one-time enrolment token, valid for a few days, and a policy snapshot) and the `agent.config.json` with your server address and company key. Treat `enrol.json` as a password until it has been used: put it on a share that only the computer accounts you deploy to (and administrators) can read.
2. `agent.config.json`: this is where the computer's own limit lives. The `unattended` block (`maxCaps`, `allowWhenNobody`) is read only here; the server can narrow what is allowed but never widen it. If the block is missing, the first `enrol.json` supplies it, once.

## 2. Assign the MSI (computer configuration)

Group Policy Management, new GPO linked to the computer OU: Computer Configuration, Policies, Software Settings, Software installation, New, Package. Pick the MSI by its UNC path, choose **Advanced**, then on the **Modifications** tab add a transform that sets the properties, or use a startup script instead (simpler):

```
msiexec /i "\\fileserver\deploy\T-Assistance-Agent-unattended.msi" /qn MODE=unattended ENROLFILE="\\fileserver\deploy\enrol.json" CONFIGFILE="\\fileserver\deploy\agent.config.json"
```

Put that line in a computer **Startup** script (Computer Configuration, Policies, Windows Settings, Scripts, Startup). Startup scripts run as SYSTEM, so the computer account must have read access to the share. The MSI copies `enrol.json` to `C:\ProgramData\T-Assistance\enrol.json`, replaces `agent.config.json`, installs and starts the service. The service enrols, waits for an administrator to approve the computer in the console, and then listens.

Properties:

| Property | Meaning |
| --- | --- |
| `MODE=unattended` | Install and start the service. Without it only files are installed. |
| `ENROLFILE=` | Full path to `enrol.json`. Only used with `MODE=unattended`. |
| `CONFIGFILE=` | Full path to `agent.config.json`. Only used with `MODE=unattended`. |

## 3. Check

* `sc query TAssistAgent` shows RUNNING. The computer appears in the console as pending, then active after approval.
* Logs are in `C:\ProgramData\T-Assistance\logs` (readable by administrators only).
* `enrol.json` is deleted by the service after a successful enrolment. A second GPO run does not enrol again.
* Update: assign the newer MSI; the same `UpgradeCode` upgrades in place.
* Remove: uninstall the MSI. In the console, remove the computer so the server forgets its key.

## Notes

* The package is unsigned: SmartScreen warns on a downloaded copy; copies deployed from a share by Group Policy are not blocked by it. Sign the MSI and `ta-helper.exe` with your company's certificate if your policy requires it.
* When someone is signed in, technicians are shown to them by a banner on the screen; whether the person is asked first depends on the policy (`ask` or `notify`). A person can always press **End** on the banner.
* "Get help" appears as a tray icon for the signed-in person.

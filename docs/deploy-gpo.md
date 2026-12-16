# Deploying the unattended agent with Group Policy (Windows)

The unattended installer is a Windows Installer package, `T-Assistance-Agent-unattended.msi` (unsigned test build, see the pull request artifacts or a release). It installs the agent to `C:\Program Files\T-Assistance` and, when asked, the service **TAssistAgent** (LocalSystem, automatic start delayed, restarts after a failure). You can see and stop it in `services.msc`; there is no hidden mode.

## 1. Prepare two files

1. `enrol.json`: in the T-Assistance console (Computers, Installers) create an installer set. It gives you `enrol.json` (holds a one-time enrolment token, valid for a few days, and a policy snapshot) and the `agent.config.json` with your server address and company key. Treat `enrol.json` as a password until it has been used: put it on a share that only the computer accounts you deploy to (and administrators) can read.
2. `agent.config.json`: this is where the computer's own limit lives. The `unattended` block (`maxCaps`, `allowWhenNobody`) is read only here, and the file must also hold your company's 16 character `tenant` key (the service refuses to start without it); the server can narrow what is allowed but never widen it. If the block is missing, the first `enrol.json` supplies it, once.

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
* Remove: uninstall the MSI. In the console, remove the computer so the server forgets its key. The uninstall removes the program and the service but deliberately leaves `%ProgramData%\T-Assistance` (the device key, the local log, `state.json`) so that a re-install or an upgrade keeps the computer's identity. When a computer is retired, delete that folder as well (an administrator can; the folder is closed to everybody else).

## Notes

* The package is unsigned: SmartScreen warns on a downloaded copy; copies deployed from a share by Group Policy are not blocked by it. Sign the MSI and `ta-helper.exe` with your company's certificate if your policy requires it.
* When someone is signed in, technicians are shown to them by a banner on the screen; whether the person is asked first depends on the policy (`ask` or `notify`). A person can always press **End** on the banner.
* "Get help" appears as a tray icon for the signed-in person. When a technician accepts that request, the person is always asked (consent dialog, then the security code they type), whatever the unattended policy says.
* The data folder `%ProgramData%\T-Assistance` is created closed: owner SYSTEM or Administrators, access for SYSTEM and Administrators only, no inheritance. The service checks this every time it starts and before every use of the device key, and refuses to start (and to sign) if the folder was made by someone else or can be written by anyone else, or if `device.key` was not made by the service.
* If the server answers "not authorised" to a computer (it does this for a removed computer and also for one that an administrator disabled), the computer stops any session, keeps its key and asks again every 15 minutes: re-enabling it in the console is enough. Only 30 days of unbroken refusals (counted with a monotonic clock, so a clock change does not matter) clear the enrolment and the key.
* File transfers run as the signed-in person, inside their home folder (never as SYSTEM). The agent's own folders are never offered, and a technician cannot reach other users' files.
* Idle time comes from the Windows session (WTS `LastInputTime` of the console session). **[HW] This has not been checked on hardware**: the value can be 0 or stale on some builds, and the agent then treats presence as "unknown", which counts as someone being there (the stricter side). The banner does not depend on it: it is shown whenever anyone is signed in, even with the screen locked or idle.

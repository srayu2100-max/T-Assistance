# Windows agent (stub)

Planned shape:

- `service/`: Windows service running as LocalSystem. Launches the helper into the
  signed-in user's session and handles the UAC secure desktop and lock screen.
- `helper/`: per-user process. Consent prompt, session banner, capture
  (Desktop Duplication API) and input (`SendInput`), linked against `agents/core`.
- The service accepts commands only from its paired helper over an authenticated local pipe.
- Packaging: signed MSI, deployed through the MDM.

Nothing is implemented yet.

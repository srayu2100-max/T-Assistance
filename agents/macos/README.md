# macOS agent (stub)

Planned shape:

- Swift app wrapping `agents/core` as a static library.
- Capture with ScreenCaptureKit; input by posting CGEvents.
- Permissions: Screen Recording (the user must grant it; MDM cannot pre-approve it)
  and Accessibility (can be pre-approved through an MDM privacy profile).
- First-run onboarding that checks both permissions at every session start and
  walks the employee through restoring one that was switched off.
- Packaging: signed and notarized pkg, deployed through the MDM.

Nothing is implemented yet.

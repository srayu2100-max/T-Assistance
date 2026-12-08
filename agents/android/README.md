# Android agent (stub)

Planned shape:

- Kotlin app, `agents/core` through JNI.
- Capture with MediaProjection; the system consent dialog appears for every session.
- Control is limited and optional: an AccessibilityService for taps, swipes and text
  where policy allows it, or an OEM API (for example Samsung Knox) on managed devices.
  Where neither is available the session is view only.
- Distribution: private app in managed Google Play.

Nothing is implemented yet.

# Device agents

Native agents that run on the employee's device. All of them are stubs.

| Folder | Platform | Screen view | Remote control | Notes |
| --- | --- | --- | --- | --- |
| `core/` | shared (Rust) | n/a | n/a | Session logic, signaling client, WebRTC, data channels |
| `windows/` | Windows | Yes | Full | SYSTEM service plus per-user helper; needed for UAC prompts |
| `macos/` | macOS | Yes | Full | Screen Recording must be granted by the user; Accessibility via MDM |
| `android/` | Android | Yes | Limited | MediaProjection consent per session; control via accessibility service or OEM API |
| `ios/` | iOS / iPadOS | Yes | None | View only; the OS has no API for third-party control |

Rules every agent must follow:

1. Nothing is captured or sent before the employee approves the session on the device.
2. A visible indicator stays on screen for the whole session and cannot be hidden remotely.
3. The employee can pause or end the session at any time.
4. The agent connects only to this organization's session service and opens no listening ports.
5. Binaries are signed (and notarized on macOS) and distributed through MDM or managed stores.

OS permission rules change with each release. Re-check the platform notes in the
architecture doc against the OS versions in the fleet before starting an agent.

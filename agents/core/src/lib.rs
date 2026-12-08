//! Shared agent core. STUB: types and traits only, no behaviour.
//!
//! Platform shells (Windows, macOS, Android, iOS) implement [`ScreenSource`]
//! and [`InputSink`] and hand them to the core, which owns the session state
//! machine, the signaling client and the WebRTC peer connection.

/// What the employee granted for this session. View is implied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Permissions {
    pub control: bool,
    pub file_transfer: bool,
    pub clipboard: bool,
}

/// Session lifecycle on the device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    Idle,
    /// Code redeemed; waiting for the employee to approve or decline.
    AwaitingConsent,
    Connecting,
    Active(Permissions),
    Paused(Permissions),
    Ended,
}

/// Captures the screen. Implemented per platform.
pub trait ScreenSource {
    /// Starts capture. Must only be called after consent.
    fn start(&mut self) -> Result<(), AgentError>;
    fn stop(&mut self);
}

/// Injects input. Implemented per platform; a no-op where the OS forbids it.
pub trait InputSink {
    fn supports_control(&self) -> bool;
    fn inject(&mut self, event: InputEvent) -> Result<(), AgentError>;
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum InputEvent {
    MouseMove { x: f32, y: f32 },
    MouseButton { button: u8, down: bool, x: f32, y: f32 },
    Wheel { dx: f32, dy: f32 },
    Key { code: u32, down: bool },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentError {
    NotImplemented,
    PermissionMissing(&'static str),
    ConsentRequired,
}

/// Returns whether an input event may be injected in the given state.
pub fn may_inject(state: SessionState) -> bool {
    matches!(state, SessionState::Active(p) if p.control)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_is_blocked_without_control_permission() {
        assert!(!may_inject(SessionState::AwaitingConsent));
        assert!(!may_inject(SessionState::Active(Permissions::default())));
        assert!(!may_inject(SessionState::Paused(Permissions { control: true, ..Default::default() })));
        assert!(may_inject(SessionState::Active(Permissions { control: true, ..Default::default() })));
    }
}

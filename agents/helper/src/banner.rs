//! The banner rules (design D10 and checklist 29): nothing is captured unless the banner is confirmed visible, and
//! capture stops the moment it is not. A pure state machine; the OS window itself is a `platform::Banner`.

use crate::platform::BannerEvent;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// No banner window.
    Hidden,
    /// Asked for; the OS has not yet said it is visible. Nothing may stream.
    Pending,
    /// Confirmed visible (`banner.shown`).
    Visible,
}

/// What the desk loop must do after an event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    None,
    /// Tell the agent `banner.shown`, echoing the number of the update.
    Announce(u32),
    /// The banner went away by itself: stop capture, tell the agent `banner.closed`, release input.
    Lost,
    /// A button was pressed; forward it.
    Button,
}

#[derive(Debug)]
pub struct Gate {
    phase: Phase,
}

impl Default for Gate {
    fn default() -> Self {
        Gate { phase: Phase::Hidden }
    }
}

impl Gate {
    #[cfg(test)]
    pub fn phase(&self) -> Phase {
        self.phase
    }

    /// The only condition under which a frame may be produced.
    pub fn may_stream(&self) -> bool {
        self.phase == Phase::Visible
    }

    /// `banner.show` arrived. An update of a visible banner stays visible (the window is changed in place).
    pub fn show_requested(&mut self) {
        if self.phase == Phase::Hidden {
            self.phase = Phase::Pending;
        }
    }

    /// `banner.hide` arrived (a requested hide is not a loss).
    pub fn hide_requested(&mut self) {
        self.phase = Phase::Hidden;
    }

    pub fn on_event(&mut self, ev: &BannerEvent) -> Effect {
        match ev {
            BannerEvent::Shown(seq) => match self.phase {
                // A `Shown` for a banner nobody asked for is ignored: it must never open the gate.
                Phase::Hidden => Effect::None,
                Phase::Pending => {
                    self.phase = Phase::Visible;
                    Effect::Announce(*seq)
                }
                Phase::Visible => Effect::Announce(*seq),
            },
            BannerEvent::Closed => {
                let was = self.phase;
                self.phase = Phase::Hidden;
                if was == Phase::Hidden {
                    Effect::None
                } else {
                    Effect::Lost
                }
            }
            // Only a banner the person can see can be clicked.
            BannerEvent::Button(_) => {
                if self.phase == Phase::Visible {
                    Effect::Button
                } else {
                    Effect::None
                }
            }
        }
    }
}

/// Names the agent may see in `banner.button`.
pub fn is_known_button(name: &str) -> bool {
    matches!(name, "stop" | "stop_control" | "end" | "chat")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_streams_until_the_banner_is_confirmed() {
        let mut g = Gate::default();
        assert!(!g.may_stream());
        g.show_requested();
        assert_eq!(g.phase(), Phase::Pending);
        assert!(!g.may_stream(), "asking for the banner is not the banner");
        assert_eq!(g.on_event(&BannerEvent::Shown(7)), Effect::Announce(7));
        assert!(g.may_stream());
    }

    #[test]
    fn closing_the_banner_closes_the_gate_and_reports_a_loss() {
        let mut g = Gate::default();
        g.show_requested();
        g.on_event(&BannerEvent::Shown(1));
        assert_eq!(g.on_event(&BannerEvent::Closed), Effect::Lost);
        assert!(!g.may_stream());
        // A second close, or a close with no banner, is not news.
        assert_eq!(g.on_event(&BannerEvent::Closed), Effect::None);
        // Closed while still pending is also a loss: the agent is waiting for `shown`.
        g.show_requested();
        assert_eq!(g.on_event(&BannerEvent::Closed), Effect::Lost);
    }

    #[test]
    fn an_unrequested_shown_cannot_open_the_gate() {
        let mut g = Gate::default();
        assert_eq!(g.on_event(&BannerEvent::Shown(1)), Effect::None);
        assert!(!g.may_stream());
    }

    #[test]
    fn a_requested_hide_is_not_a_loss_and_an_update_keeps_the_banner() {
        let mut g = Gate::default();
        g.show_requested();
        g.on_event(&BannerEvent::Shown(1));
        g.show_requested(); // update in place
        assert!(g.may_stream());
        g.hide_requested();
        assert!(!g.may_stream());
        assert_eq!(g.phase(), Phase::Hidden);
    }

    #[test]
    fn buttons_only_count_while_a_banner_exists() {
        let mut g = Gate::default();
        assert_eq!(g.on_event(&BannerEvent::Button("stop".into())), Effect::None);
        g.show_requested();
        assert_eq!(g.on_event(&BannerEvent::Button("stop".into())), Effect::None, "not visible yet");
        g.on_event(&BannerEvent::Shown(1));
        assert_eq!(g.on_event(&BannerEvent::Button("stop".into())), Effect::Button);
        assert!(is_known_button("stop") && is_known_button("stop_control") && is_known_button("chat") && is_known_button("end"));
        assert!(!is_known_button("rm"));
    }
}

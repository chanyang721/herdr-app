//! Single-table window UI/mod health FSM:
//! - Tracks healthy / recovering / degraded / dismissed phases in one place.
//! - Caps automatic VM recovery to 1 attempt per 60s window across OOM and interrupt/timeout storms.
//! - Shows a full-window modal recovery cover (`Reload` / `Show anyway`) after 8 seconds of
//!   unrecovered degradation, guarding background actions via `is_inert()` and backdrop occlusion
//!   while restoring focus cleanly upon recovery.

use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::time::{Duration, Instant};

/// Minimum interval between automatic VM recovery attempts.
pub const RECOVERY_COOLDOWN: Duration = Duration::from_secs(60);
/// Delay before showing the full-window recovery cover after unrecovered degradation starts.
pub const COVER_DELAY: Duration = Duration::from_secs(8);
/// Maximum automatic recovery attempts allowed within one cooldown window.
pub const MAX_AUTO_RECOVERIES: u32 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Phase {
    Healthy,
    Recovering,
    Degraded { reason: String, since: Instant },
    Dismissed { reason: String },
}

#[derive(Clone, Debug)]
pub struct WindowHealth {
    pub phase: Phase,
    pub restarting: bool,
    pub last_recovery: Option<Instant>,
    pub failed_loads: BTreeSet<String>,
    pub auto_recoveries: u32,
}

impl Default for WindowHealth {
    fn default() -> Self {
        Self {
            phase: Phase::Healthy,
            restarting: false,
            last_recovery: None,
            failed_loads: BTreeSet::new(),
            auto_recoveries: 0,
        }
    }
}

impl WindowHealth {
    /// True when an automatic VM restart is permitted for `names` at `now`.
    pub fn can_auto_recover(&self, names: &BTreeSet<String>, now: Instant) -> bool {
        if self.restarting {
            return false;
        }
        if !names.is_empty() && names.iter().all(|name| self.failed_loads.contains(name)) {
            return false;
        }
        if let Some(last) = self.last_recovery
            && now.saturating_duration_since(last) < RECOVERY_COOLDOWN
            && self.auto_recoveries >= MAX_AUTO_RECOVERIES
        {
            return false;
        }
        true
    }

    /// True when a proactive healthy refresh (e.g. high memory on edit) is outside cooldown.
    pub fn cooldown_elapsed(&self, now: Instant) -> bool {
        self.last_recovery
            .is_none_or(|last| now.saturating_duration_since(last) >= RECOVERY_COOLDOWN)
    }

    /// Transitions into `Recovering` before swapping the script runtime VM.
    pub fn begin_restart(&mut self) {
        self.restarting = true;
        self.phase = Phase::Recovering;
    }

    /// Completes a VM restart attempt. If `failed` is empty, returns to `Healthy`;
    /// otherwise records the failure, increments the recovery counter, and enters `Degraded`.
    pub fn finish_restart(
        &mut self,
        failed: BTreeSet<String>,
        reason: Option<String>,
        now: Instant,
        automatic: bool,
    ) {
        self.restarting = false;
        let record_window = automatic || !failed.is_empty();
        if record_window {
            let in_window = self
                .last_recovery
                .is_some_and(|last| now.saturating_duration_since(last) < RECOVERY_COOLDOWN);
            self.auto_recoveries = if in_window {
                self.auto_recoveries.saturating_add(1).min(MAX_AUTO_RECOVERIES)
            } else {
                1
            };
            self.last_recovery = Some(now);
        }
        if failed.is_empty() {
            self.failed_loads.clear();
            self.phase = Phase::Healthy;
        } else {
            self.failed_loads.extend(failed);
            let msg = reason.unwrap_or_else(|| "one or more mods failed to recover".to_owned());
            self.enter_degraded(msg, now);
        }
    }

    /// Records a failure that could not be auto-recovered (cooldown or repeated failure).
    /// Returns true if this call newly entered `Degraded` (so the caller can schedule the 8s cover wakeup).
    pub fn record_unrecovered(&mut self, names: BTreeSet<String>, reason: String, now: Instant) -> bool {
        self.failed_loads.extend(names);
        self.enter_degraded(reason, now)
    }

    /// Records a failed VM replacement (e.g. `ShellRuntime::replace_default` returned `Err`).
    /// Consumes the cooldown window so repeated failures do not spin, and enters `Degraded`.
    pub fn record_failed_restart(&mut self, reason: String, now: Instant) -> bool {
        self.restarting = false;
        let in_window = self
            .last_recovery
            .is_some_and(|last| now.saturating_duration_since(last) < RECOVERY_COOLDOWN);
        self.auto_recoveries = if in_window {
            self.auto_recoveries.saturating_add(1).min(MAX_AUTO_RECOVERIES)
        } else {
            1
        };
        self.last_recovery = Some(now);
        self.enter_degraded(reason, now)
    }

    fn enter_degraded(&mut self, reason: String, now: Instant) -> bool {
        match &self.phase {
            Phase::Degraded { since, .. } => {
                let earliest = *since;
                self.phase = Phase::Degraded { reason, since: earliest };
                false
            }
            Phase::Dismissed { .. } => {
                self.phase = Phase::Dismissed { reason };
                false
            }
            Phase::Healthy | Phase::Recovering => {
                self.phase = Phase::Degraded { reason, since: now };
                true
            }
        }
    }

    /// Clears edited mods from `failed_loads` so a fixed file can recover again.
    pub fn clear_edited(&mut self, edited: &BTreeSet<String>) {
        self.failed_loads.retain(|name| !edited.contains(name));
    }

    /// Returns to `Healthy` once all live copies have no errors.
    pub fn mark_healthy(&mut self) {
        self.failed_loads.clear();
        self.phase = Phase::Healthy;
    }

    /// Returns the degradation reason once the 8-second cover delay has elapsed.
    pub fn cover_reason(&self, now: Instant) -> Option<&str> {
        match &self.phase {
            Phase::Degraded { reason, since } if now.saturating_duration_since(*since) >= COVER_DELAY => {
                Some(reason.as_str())
            }
            _ => None,
        }
    }

    /// True while the recovery cover is blocking the background window (`inert`).
    pub fn is_inert(&self, now: Instant) -> bool {
        self.cover_reason(now).is_some()
    }

    /// User clicked "Show anyway": dismisses the cover while keeping failure status visible in `status`.
    pub fn dismiss_cover(&mut self) {
        if let Phase::Degraded { reason, .. } = &self.phase {
            self.phase = Phase::Dismissed { reason: reason.clone() };
        }
    }

    /// Snapshot exposed in `herdr-app status`.
    pub fn status_json(&self, now: Instant) -> Value {
        let (phase_name, reason) = match &self.phase {
            Phase::Healthy => ("healthy", None),
            Phase::Recovering => ("recovering", None),
            Phase::Degraded { reason, .. } => ("degraded", Some(reason.as_str())),
            Phase::Dismissed { reason } => ("dismissed", Some(reason.as_str())),
        };
        json!({
            "phase": phase_name,
            "cover_shown": self.is_inert(now),
            "reason": reason,
            "failed_mods": self.failed_loads.iter().collect::<Vec<_>>(),
        })
    }
}

/// True when a runtime error represents an interrupt/timeout stall that warrants a single VM recovery.
pub fn is_interrupt_or_timeout(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}").to_ascii_lowercase();
    text.contains("interrupted") || text.contains("execution time limit") || text.contains("timed out")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_recovery_caps_at_once_per_window_and_shows_cover_after_8s() {
        let t0 = Instant::now();
        let mut h = WindowHealth::default();
        let mod_a = BTreeSet::from(["alpha".to_owned()]);
        let mod_b = BTreeSet::from(["beta".to_owned()]);

        assert!(h.can_auto_recover(&mod_a, t0));
        h.begin_restart();
        assert!(!h.can_auto_recover(&mod_a, t0), "restarting blocks re-entry");

        // First automatic recovery still fails mod_a -> enters Degraded and uses up the 1-per-60s budget.
        h.finish_restart(mod_a.clone(), Some("alpha timed out".into()), t0, true);
        assert!(!h.can_auto_recover(&mod_a, t0 + Duration::from_secs(1)));
        assert!(!h.can_auto_recover(&mod_b, t0 + Duration::from_secs(10)), "cooldown blocks second auto-recovery");
        assert_eq!(h.cover_reason(t0 + Duration::from_secs(7)), None, "cover stays hidden before 8s");
        assert_eq!(h.cover_reason(t0 + Duration::from_secs(8)), Some("alpha timed out"));
        assert!(h.is_inert(t0 + Duration::from_secs(8)));

        // "Show anyway" dismisses the cover and clears inert.
        h.dismiss_cover();
        assert!(!h.is_inert(t0 + Duration::from_secs(9)));
        assert_eq!(h.status_json(t0 + Duration::from_secs(9))["phase"], json!("dismissed"));

        // After 60s cooldown, an unrelated mod_b may auto-recover again, while unedited mod_a stays blocked.
        let t_later = t0 + RECOVERY_COOLDOWN + Duration::from_secs(1);
        assert!(!h.can_auto_recover(&mod_a, t_later));
        assert!(h.can_auto_recover(&mod_b, t_later));
        h.clear_edited(&mod_a);
        assert!(h.can_auto_recover(&mod_a, t_later));

        // Clean recovery resets back to Healthy.
        h.begin_restart();
        h.finish_restart(BTreeSet::new(), None, t_later, false);
        assert_eq!(h.phase, Phase::Healthy);
        assert!(!h.is_inert(t_later + Duration::from_secs(10)));
    }

    #[test]
    fn failed_restart_and_automatic_proactive_restart_both_enforce_cooldown() {
        let t0 = Instant::now();
        let mut h = WindowHealth::default();
        let mod_a = BTreeSet::from(["alpha".to_owned()]);

        // Failed VM creation consumes cooldown budget and enters Degraded.
        assert!(h.record_failed_restart("could not start runtime".into(), t0));
        assert!(!h.can_auto_recover(&mod_a, t0 + Duration::from_secs(5)));
        assert!(!h.cooldown_elapsed(t0 + Duration::from_secs(5)));
        assert_eq!(h.cover_reason(t0 + Duration::from_secs(8)), Some("could not start runtime"));

        // After cooldown, a proactive automatic high-memory restart also sets cooldown even on clean success.
        let t1 = t0 + RECOVERY_COOLDOWN + Duration::from_secs(1);
        assert!(h.cooldown_elapsed(t1));
        h.begin_restart();
        h.finish_restart(BTreeSet::new(), None, t1, true);
        assert_eq!(h.phase, Phase::Healthy);
        assert!(!h.cooldown_elapsed(t1 + Duration::from_secs(10)));
        assert!(!h.can_auto_recover(&mod_a, t1 + Duration::from_secs(10)));
    }
}

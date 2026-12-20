//! heart_rate.rs — cardiac elevation window (parity with
//! `src/services/sensorBus/heartRateWindow.ts:62-93`).
//!
//! Contract copied from the TypeScript kernel (which stays the shipped path):
//!   * `cutoff = sample.atMs - windowMs`; a stored reading is fresh iff
//!     `r.atMs > cutoff` (strict — the boundary reading is pruned).
//!   * a sample below `elevatedAboveBpm` NEVER escalates and resets the window
//!     to empty (`severity = info`).
//!   * otherwise `next = fresh ++ [sample]`; a single sample at/above
//!     `criticalAboveBpm` escalates `critical` immediately (a real cardiac
//!     crisis must not wait for confirmation).
//!   * otherwise `elevatedCount >= minConfirmations` → `warning`, else `info`
//!     (still published so the correlation engine sees the trend).

use crate::{BUFFER_TOO_SMALL, INVALID_INPUT, MAX_HR_WINDOW, OK};

/// SensorSeverity wire codes (must match the TS `SensorSeverity` union order
/// as remapped by the caller: info / warning / critical).
pub const SEV_INFO: u32 = 0;
pub const SEV_WARNING: u32 = 1;
pub const SEV_CRITICAL: u32 = 2;

/// TS-mirroring evaluation. `fresh` is the filtered window (oldest first, as
/// in the TS array). Returns (severity, stored-window slice of `next`).
pub fn evaluate(
    window: &[(f64, f32)],
    sample_bpm: f32,
    sample_at_ms: f64,
    window_ms: f64,
    min_confirmations: u32,
    elevated_bpm: f32,
    critical_bpm: f32,
) -> (u32, Vec<(f64, f32)>) {
    let cutoff = sample_at_ms - window_ms;

    // Fresh readings: finite timestamp strictly inside the window. A stored
    // reading with a non-finite timestamp is dropped (TS: `NaN > cutoff`
    // is false, so the filter drops it too).
    let mut next: Vec<(f64, f32)> = Vec::new();
    for &(at, bpm) in window {
        if at.is_finite() && at > cutoff && bpm.is_finite() {
            next.push((at, bpm));
        }
    }

    if sample_bpm < elevated_bpm {
        // Normal reading: no escalation, window resets (TS returns window: []).
        return (SEV_INFO, Vec::new());
    }

    next.push((sample_at_ms, sample_bpm));

    // Count over the FULL next set (parity with the TS filter+length). The
    // stored window is capped below, never the count.
    let elevated_count = next.iter().filter(|(_, b)| *b >= elevated_bpm).count();

    let severity = if sample_bpm >= critical_bpm {
        SEV_CRITICAL
    } else if elevated_count >= min_confirmations as usize {
        SEV_WARNING
    } else {
        SEV_INFO
    };

    // Hard cap on STORED readings: keep the newest MAX_HR_WINDOW. The TS
    // kernel is unbounded; a 100 Hz BLE source fills 6 000 slots in a minute
    // (measured). Severity above is already computed over the full set.
    if next.len() > MAX_HR_WINDOW {
        let drop = next.len() - MAX_HR_WINDOW;
        next.drain(0..drop);
    }

    (severity, next)
}

/// ABI entry point. Reads `in_len` (at, bpm) pairs, writes the new window to
/// `out_ts`/`out_bpm` (capacity `out_cap`), the count to `out_len` and the
/// severity code to `out_severity`.
///
/// Status: 0 OK · 1 INVALID_INPUT (null pointer, non-finite scalar) ·
/// 2 BUFFER_TOO_SMALL (out_cap < stored window length).
///
/// `in_len` above MAX_HR_WINDOW is NOT an error: the TS window can exceed it
/// (measured 6 000 at 100 Hz); we accept up to `MAX_EVIDENCE_READINGS` and
/// cap the STORED result.
#[no_mangle]
pub unsafe extern "C" fn eval_heart_rate_window(
    in_ts: *const f64,
    in_bpm: *const f32,
    in_len: usize,
    sample_bpm: f32,
    sample_at_ms: f64,
    window_ms: f64,
    min_confirmations: u32,
    elevated_bpm: f32,
    critical_bpm: f32,
    out_ts: *mut f64,
    out_bpm: *mut f32,
    out_cap: usize,
    out_len: *mut u32,
    out_severity: *mut u32,
) -> u32 {
    if in_len > 0 && (in_ts.is_null() || in_bpm.is_null()) {
        return INVALID_INPUT;
    }
    if out_ts.is_null() || out_bpm.is_null() || out_len.is_null() || out_severity.is_null() {
        return INVALID_INPUT;
    }
    if in_len > MAX_HR_WINDOW * 8 {
        return INVALID_INPUT;
    }
    if !sample_bpm.is_finite()
        || !sample_at_ms.is_finite()
        || !window_ms.is_finite()
        || window_ms <= 0.0
        || !elevated_bpm.is_finite()
        || !critical_bpm.is_finite()
        || critical_bpm < elevated_bpm
    {
        return INVALID_INPUT;
    }

    let mut window: Vec<(f64, f32)> = Vec::with_capacity(in_len);
    if in_len > 0 {
        let ts = core::slice::from_raw_parts(in_ts, in_len);
        let bpms = core::slice::from_raw_parts(in_bpm, in_len);
        for i in 0..in_len {
            window.push((ts[i], bpms[i]));
        }
    }

    let (severity, next) = evaluate(
        &window,
        sample_bpm,
        sample_at_ms,
        window_ms,
        min_confirmations,
        elevated_bpm,
        critical_bpm,
    );

    if next.len() > out_cap {
        return BUFFER_TOO_SMALL;
    }
    if !next.is_empty() {
        let out_ts_s = core::slice::from_raw_parts_mut(out_ts, next.len());
        let out_bpm_s = core::slice::from_raw_parts_mut(out_bpm, next.len());
        for (i, (at, bpm)) in next.iter().enumerate() {
            out_ts_s[i] = *at;
            out_bpm_s[i] = *bpm;
        }
    }
    *out_len = next.len() as u32;
    *out_severity = severity;
    OK
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: f64 = 1_700_000_000_000.0;
    const DEFAULTS: (f64, u32, f32, f32) = (60_000.0, 3, 120.0, 180.0);

    fn step(w: &[(f64, f32)], bpm: f32, off: f64) -> (u32, Vec<(f64, f32)>) {
        evaluate(w, bpm, T0 + off, DEFAULTS.0, DEFAULTS.1, DEFAULTS.2, DEFAULTS.3)
    }

    #[test]
    fn single_elevated_reading_is_not_confirmed() {
        let (sev, w) = step(&[], 130.0, 0.0);
        assert_eq!(sev, SEV_INFO);
        assert_eq!(w.len(), 1);
    }

    #[test]
    fn three_sustained_readings_confirm_warning() {
        let (_, w) = step(&[], 130.0, 0.0);
        let (_, w) = step(&w, 132.0, 10_000.0);
        let (sev, w) = step(&w, 135.0, 20_000.0);
        assert_eq!(sev, SEV_WARNING);
        assert_eq!(w.len(), 3);
    }

    #[test]
    fn single_critical_ceiling_escalates_immediately() {
        let (sev, _) = step(&[], 195.0, 0.0);
        assert_eq!(sev, SEV_CRITICAL);
    }

    #[test]
    fn normal_reading_resets_the_window() {
        let (_, w) = step(&[], 130.0, 0.0);
        let (_, w) = step(&w, 132.0, 10_000.0);
        let (sev, w) = step(&w, 72.0, 20_000.0);
        assert_eq!(sev, SEV_INFO);
        assert!(w.is_empty());
    }

    #[test]
    fn stale_readings_are_pruned_outside_the_window() {
        let (_, w) = step(&[], 130.0, 0.0);
        let (_, w) = step(&w, 132.0, 30_000.0);
        let (sev, w) = step(&w, 135.0, 120_000.0);
        assert_eq!(sev, SEV_INFO);
        assert_eq!(w.len(), 1);
    }

    #[test]
    fn boundary_of_window_is_exclusive_cutoff() {
        let (_, w) = step(&[], 130.0, 0.0);
        let (_, w) = step(&w, 132.0, 60_000.0);
        let (sev, w) = step(&w, 135.0, 61_000.0);
        assert_eq!(sev, SEV_INFO);
        assert_eq!(w.len(), 2);
    }

    #[test]
    fn exactly_at_threshold_counts() {
        let (_, w) = step(&[], 120.0, 0.0);
        let (_, w) = step(&w, 120.0, 10_000.0);
        let (sev, _) = step(&w, 120.0, 20_000.0);
        assert_eq!(sev, SEV_WARNING);
    }

    #[test]
    fn stored_window_is_capped_at_max_but_severity_uses_full_set() {
        let mut w: Vec<(f64, f32)> = Vec::new();
        for i in 0..2000 {
            let (sev, next) = step(&w, 130.0, i as f64 * 10.0);
            assert!(next.len() <= MAX_HR_WINDOW);
            let expected = if i < 2 { SEV_INFO } else { SEV_WARNING };
            assert_eq!(sev, expected, "step {i}");
            w = next;
        }
        assert_eq!(w.len(), MAX_HR_WINDOW);
    }

    #[test]
    fn non_finite_inputs_are_dropped_not_panicking() {
        let w = vec![(f64::NAN, 130.0f32), (T0, 130.0)];
        let (sev, next) = step(&w, 130.0, 0.0);
        assert_eq!(sev, SEV_INFO);
        assert_eq!(next.len(), 2);
    }
}

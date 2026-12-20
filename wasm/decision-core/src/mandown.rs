//! mandown.rs — multi-sensor man-down evidence (parity with
//! `src/services/sensorBus/manDownCorrelation.ts:149-199`).
//!
//! Boundary: the TS kernel also does worker/project SCOPING (string uid and
//! projectId filters). That stays in TypeScript on purpose — strings do not
//! cross this ABI. The caller passes already-scoped readings; this kernel
//! reproduces the evidence math exactly:
//!
//!   * `latestOf(kind, window)` — most recent reading of that kind with
//!     `0 <= now - at <= window` (future timestamps rejected, clock-skew guard).
//!   * no `fall` within IMPACT window → level 'none', no reasons (the engine is
//!     impact-anchored by design).
//!   * otherwise suspicion starts at 'suspect' (reason impact_detected),
//!     'critical' iff sustained immobility AND (BLE disconnected OR battery
//!     critical), with the ordered reason codes appended.

use crate::{INVALID_INPUT, MAX_EVIDENCE_READINGS, OK};

/// Reading kind codes (caller maps SensorKind → code).
pub const KIND_FALL: u32 = 0;
pub const KIND_INACTIVITY: u32 = 1;
pub const KIND_BLE_PROXIMITY: u32 = 2;
pub const KIND_BATTERY: u32 = 3;

/// Severity codes (caller maps SensorSeverity → code).
pub const SEV_INFO: u32 = 0;
pub const SEV_WARNING: u32 = 1;
pub const SEV_CRITICAL: u32 = 2;

/// Evidence levels.
pub const LEVEL_NONE: u32 = 0;
pub const LEVEL_SUSPECT: u32 = 1;
pub const LEVEL_CRITICAL: u32 = 2;

/// Reason bit flags (ordered: impact, immobility, ble, battery).
pub const REASON_BIT_IMPACT: u32 = 1 << 0;
pub const REASON_BIT_IMMOBILITY: u32 = 1 << 1;
pub const REASON_BIT_BLE_DISCONNECTED: u32 = 1 << 2;
pub const REASON_BIT_BATTERY_CRITICAL: u32 = 1 << 3;

/// Window constants, identical to the TS exports.
pub const IMPACT_WINDOW_MS: f64 = 60_000.0;
pub const IMMOBILITY_WINDOW_MS: f64 = 60_000.0;
pub const BLE_WINDOW_MS: f64 = 120_000.0;
pub const BATTERY_WINDOW_MS: f64 = 300_000.0;

#[derive(Clone, Copy)]
pub struct Reading {
    pub kind: u32,
    pub at_ms: f64,
    pub severity: u32,
}

/// TS `isWithin`: parseable, not future, inside window (inclusive).
fn is_within(r: &Reading, now_ms: f64, window_ms: f64) -> bool {
    if !r.at_ms.is_finite() {
        return false;
    }
    let age = now_ms - r.at_ms;
    age.is_finite() && age >= 0.0 && age <= window_ms
}

/// TS `latestOf`: most recent in-window reading of `kind` (ties keep the
/// first seen, matching the strict `>` in TS).
pub fn latest_of(readings: &[Reading], kind: u32, now_ms: f64, window_ms: f64) -> Option<Reading> {
    let mut latest: Option<Reading> = None;
    for r in readings {
        if r.kind != kind {
            continue;
        }
        if !is_within(r, now_ms, window_ms) {
            continue;
        }
        match latest {
            None => latest = Some(*r),
            Some(cur) if r.at_ms > cur.at_ms => latest = Some(*r),
            _ => {}
        }
    }
    latest
}

/// Pure evaluation → (level, reason_bits).
pub fn evaluate(readings: &[Reading], now_ms: f64) -> (u32, u32) {
    let impact = match latest_of(readings, KIND_FALL, now_ms, IMPACT_WINDOW_MS) {
        Some(_) => true,
        None => return (LEVEL_NONE, 0),
    };

    let immobility = latest_of(readings, KIND_INACTIVITY, now_ms, IMMOBILITY_WINDOW_MS).is_some();
    let ble = latest_of(readings, KIND_BLE_PROXIMITY, now_ms, BLE_WINDOW_MS);
    let battery = latest_of(readings, KIND_BATTERY, now_ms, BATTERY_WINDOW_MS);

    let ble_disconnected = match ble {
        Some(r) => r.severity != SEV_INFO,
        None => false,
    };
    let battery_critical = match battery {
        Some(r) => r.severity == SEV_CRITICAL,
        None => false,
    };

    let mut bits = 0u32;
    if impact {
        bits |= REASON_BIT_IMPACT;
    }
    if immobility {
        bits |= REASON_BIT_IMMOBILITY;
    }
    if ble_disconnected {
        bits |= REASON_BIT_BLE_DISCONNECTED;
    }
    if battery_critical {
        bits |= REASON_BIT_BATTERY_CRITICAL;
    }

    let level = if immobility && (ble_disconnected || battery_critical) {
        LEVEL_CRITICAL
    } else {
        LEVEL_SUSPECT
    };
    (level, bits)
}

/// ABI entry point. Parallel arrays of `len` readings: `kinds` (u32),
/// `at_ms` (f64), `severities` (u32). Writes level/reason bits.
///
/// Status: 0 OK · 1 INVALID_INPUT (null pointers, non-finite now_ms, len over
/// cap, or an unknown kind code).
#[no_mangle]
pub unsafe extern "C" fn eval_mandown_evidence(
    kinds: *const u32,
    at_ms: *const f64,
    severities: *const u32,
    len: usize,
    now_ms: f64,
    out_level: *mut u32,
    out_reasons: *mut u32,
) -> u32 {
    if kinds.is_null() || at_ms.is_null() || severities.is_null()
        || out_level.is_null() || out_reasons.is_null()
    {
        return INVALID_INPUT;
    }
    if len > MAX_EVIDENCE_READINGS || !now_ms.is_finite() {
        return INVALID_INPUT;
    }

    let kind_s = core::slice::from_raw_parts(kinds, len);
    let at_s = core::slice::from_raw_parts(at_ms, len);
    let sev_s = core::slice::from_raw_parts(severities, len);

    let mut readings: Vec<Reading> = Vec::with_capacity(len);
    for i in 0..len {
        let k = kind_s[i];
        if k > KIND_BATTERY {
            return INVALID_INPUT; // unknown kind code — fail closed
        }
        readings.push(Reading {
            kind: k,
            at_ms: at_s[i],
            severity: sev_s[i],
        });
    }

    let (level, bits) = evaluate(&readings, now_ms);
    *out_level = level;
    *out_reasons = bits;
    OK
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: f64 = 1_700_000_000_000.0;

    fn r(kind: u32, off_ms: f64, severity: u32) -> Reading {
        Reading { kind, at_ms: T0 + off_ms, severity }
    }

    #[test]
    fn no_impact_is_none_with_no_reasons() {
        let (level, bits) = evaluate(&[], T0);
        assert_eq!(level, LEVEL_NONE);
        assert_eq!(bits, 0);
    }

    #[test]
    fn impact_alone_is_suspect() {
        let (level, bits) = evaluate(&[r(KIND_FALL, 0.0, SEV_CRITICAL)], T0 + 1000.0);
        assert_eq!(level, LEVEL_SUSPECT);
        assert_eq!(bits, REASON_BIT_IMPACT);
    }

    #[test]
    fn impact_plus_immobility_stays_suspect_with_both_reasons() {
        let rs = [r(KIND_FALL, 0.0, SEV_CRITICAL), r(KIND_INACTIVITY, 500.0, SEV_WARNING)];
        let (level, bits) = evaluate(&rs, T0 + 1000.0);
        assert_eq!(level, LEVEL_SUSPECT);
        assert_eq!(bits, REASON_BIT_IMPACT | REASON_BIT_IMMOBILITY);
    }

    #[test]
    fn impact_immobility_and_ble_loss_is_critical() {
        let rs = [
            r(KIND_FALL, 0.0, SEV_CRITICAL),
            r(KIND_INACTIVITY, 500.0, SEV_WARNING),
            r(KIND_BLE_PROXIMITY, 800.0, SEV_WARNING),
        ];
        let (level, bits) = evaluate(&rs, T0 + 1000.0);
        assert_eq!(level, LEVEL_CRITICAL);
        assert_eq!(bits, REASON_BIT_IMPACT | REASON_BIT_IMMOBILITY | REASON_BIT_BLE_DISCONNECTED);
    }

    #[test]
    fn critical_battery_also_corroborates_critical() {
        let rs = [
            r(KIND_FALL, 0.0, SEV_CRITICAL),
            r(KIND_INACTIVITY, 500.0, SEV_WARNING),
            r(KIND_BATTERY, 700.0, SEV_CRITICAL),
        ];
        let (level, bits) = evaluate(&rs, T0 + 1000.0);
        assert_eq!(level, LEVEL_CRITICAL);
        assert_eq!(bits, REASON_BIT_IMPACT | REASON_BIT_IMMOBILITY | REASON_BIT_BATTERY_CRITICAL);
    }

    #[test]
    fn stale_impact_outside_window_is_none() {
        let rs = [r(KIND_FALL, -90_000.0, SEV_CRITICAL)];
        let (level, bits) = evaluate(&rs, T0);
        assert_eq!(level, LEVEL_NONE);
        assert_eq!(bits, 0);
    }

    #[test]
    fn future_timestamp_is_rejected() {
        let rs = [r(KIND_FALL, 5_000.0, SEV_CRITICAL)];
        let (level, bits) = evaluate(&rs, T0);
        assert_eq!(level, LEVEL_NONE);
        assert_eq!(bits, 0);
    }
}

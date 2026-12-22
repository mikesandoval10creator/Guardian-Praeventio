//! fall_detection.rs — deterministic, zero-allocation fall-detection state
//! machine for Guardian Praeventio (`no_std`-compatible core logic).
//!
//! State machine:
//!   1. `Idle`       — tracks optional pre-impact free-fall (`mag < freefall_threshold`)
//!                     within `FREEFALL_LOOKBACK_MS` before impact.
//!   2. `PostImpact` — entered when `mag >= impact_threshold`. Tracks whether
//!                     post-impact readings settle into sustained immobility
//!                     (`|mag - prev_mag| <= immobility_delta` for at least
//!                     `immobility_window_ms`) or show significant movement
//!                     recovery (`|mag - prev_mag| > immobility_delta`).
//!   3. Verdict:
//!      - `FALL_LEVEL_CONFIRMED` (2): impact + sustained post-impact immobility.
//!      - `FALL_LEVEL_SUSPECT`   (1): impact at tail of window without enough
//!        post-impact time or movement recovery yet.
//!      - `FALL_LEVEL_NONE`      (0): no impact (e.g. machinery vibration), or
//!        impact followed by movement recovery (e.g. pocket bump / movement at 500 ms).
//!
//! Parity reference: `evaluateFallTs` in `src/hooks/useAccelerometer.ts` shares
//! the exact same constants, transitions and calibration vectors.

use crate::{INVALID_INPUT, MAX_FALL_SAMPLES, OK};

/// Verdict levels.
pub const FALL_LEVEL_NONE: u32 = 0;
pub const FALL_LEVEL_SUSPECT: u32 = 1;
pub const FALL_LEVEL_CONFIRMED: u32 = 2;

/// Reason bit flags.
pub const FALL_REASON_FREEFALL: u32 = 1 << 0;
pub const FALL_REASON_IMPACT: u32 = 1 << 1;
pub const FALL_REASON_IMMOBILITY: u32 = 1 << 2;
pub const FALL_REASON_MOVEMENT_RECOVERED: u32 = 1 << 3;

/// Default physical calibration constants (m/s^2 and ms).
pub const DEFAULT_IMPACT_THRESHOLD_MPS2: f64 = 25.0;
pub const DEFAULT_FREEFALL_THRESHOLD_MPS2: f64 = 4.5;
pub const DEFAULT_FREEFALL_LOOKBACK_MS: f64 = 1_000.0;
pub const DEFAULT_IMMOBILITY_DELTA_MPS2: f64 = 1.5;
pub const DEFAULT_IMMOBILITY_WINDOW_MS: f64 = 2_000.0;
pub const DEFAULT_MAX_POST_IMPACT_WINDOW_MS: f64 = 10_000.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Sample {
    pub at_ms: f64,
    pub magnitude: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FallConfig {
    pub impact_threshold_mps2: f64,
    pub freefall_threshold_mps2: f64,
    pub immobility_delta_mps2: f64,
    pub immobility_window_ms: f64,
    pub max_post_impact_window_ms: f64,
}

impl Default for FallConfig {
    fn default() -> Self {
        Self {
            impact_threshold_mps2: DEFAULT_IMPACT_THRESHOLD_MPS2,
            freefall_threshold_mps2: DEFAULT_FREEFALL_THRESHOLD_MPS2,
            immobility_delta_mps2: DEFAULT_IMMOBILITY_DELTA_MPS2,
            immobility_window_ms: DEFAULT_IMMOBILITY_WINDOW_MS,
            max_post_impact_window_ms: DEFAULT_MAX_POST_IMPACT_WINDOW_MS,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FallDecision {
    pub level: u32,
    pub reasons: u32,
}

fn is_valid_config(cfg: &FallConfig) -> bool {
    cfg.impact_threshold_mps2.is_finite()
        && cfg.impact_threshold_mps2 > 0.0
        && cfg.freefall_threshold_mps2.is_finite()
        && cfg.freefall_threshold_mps2 >= 0.0
        && cfg.immobility_delta_mps2.is_finite()
        && cfg.immobility_delta_mps2 >= 0.0
        && cfg.immobility_window_ms.is_finite()
        && cfg.immobility_window_ms > 0.0
        && cfg.max_post_impact_window_ms.is_finite()
        && cfg.max_post_impact_window_ms >= cfg.immobility_window_ms
}

/// Core zero-allocation evaluator over parallel slices (used by both the C ABI
/// and `evaluate_fall`).
pub fn evaluate_fall_slices(
    at_ms: &[f64],
    magnitudes: &[f64],
    cfg: FallConfig,
) -> FallDecision {
    if !is_valid_config(&cfg) || at_ms.len() != magnitudes.len() || at_ms.is_empty() {
        return FallDecision {
            level: FALL_LEVEL_NONE,
            reasons: 0,
        };
    }

    let mut prev_valid_at: Option<f64> = None;
    let mut last_freefall_at: Option<f64> = None;

    let mut impact_at: Option<f64> = None;
    let mut impact_had_freefall = false;
    let mut post_prev_at: f64 = 0.0;
    let mut post_prev_mag: f64 = 0.0;
    let mut has_post_sample = false;
    let mut quiet_start_at: Option<f64> = None;
    let mut movement_recovered = false;

    for i in 0..at_ms.len() {
        let t = at_ms[i];
        let mag = magnitudes[i];

        // Fail-closed sample hygiene: ignore NaN, ±Inf, negative magnitudes,
        // and non-monotonic timestamps without panicking.
        if !t.is_finite() || !mag.is_finite() || mag < 0.0 {
            continue;
        }
        if let Some(prev_t) = prev_valid_at {
            if t < prev_t {
                continue;
            }
        }
        prev_valid_at = Some(t);

        match impact_at {
            None => {
                if mag < cfg.freefall_threshold_mps2 {
                    last_freefall_at = Some(t);
                }
                if mag >= cfg.impact_threshold_mps2 {
                    impact_at = Some(t);
                    impact_had_freefall = match last_freefall_at {
                        Some(ff_t) => (t - ff_t) >= 0.0 && (t - ff_t) <= DEFAULT_FREEFALL_LOOKBACK_MS,
                        None => false,
                    };
                    post_prev_at = t;
                    post_prev_mag = mag;
                    has_post_sample = false;
                    quiet_start_at = None;
                    movement_recovered = false;
                }
            }
            Some(imp_t) => {
                let elapsed = t - imp_t;
                if elapsed > cfg.max_post_impact_window_ms {
                    break;
                }

                let is_resting_level = mag < cfg.impact_threshold_mps2;
                let delta = if has_post_sample {
                    (mag - post_prev_mag).abs()
                } else {
                    // First sample after the impact spike settles from spike → rest.
                    0.0
                };

                if is_resting_level && delta <= cfg.immobility_delta_mps2 {
                    let start = match quiet_start_at {
                        Some(s) => s,
                        None => {
                            let s = if has_post_sample { post_prev_at } else { t };
                            quiet_start_at = Some(s);
                            s
                        }
                    };
                    if (t - start) >= cfg.immobility_window_ms {
                        let mut reasons = FALL_REASON_IMPACT | FALL_REASON_IMMOBILITY;
                        if impact_had_freefall {
                            reasons |= FALL_REASON_FREEFALL;
                        }
                        return FallDecision {
                            level: FALL_LEVEL_CONFIRMED,
                            reasons,
                        };
                    }
                } else {
                    // Significant movement after impact cancels quiet window.
                    quiet_start_at = None;
                    movement_recovered = true;
                }

                post_prev_at = t;
                post_prev_mag = mag;
                has_post_sample = true;
            }
        }
    }

    match impact_at {
        None => FallDecision {
            level: FALL_LEVEL_NONE,
            reasons: 0,
        },
        Some(_) => {
            let mut reasons = FALL_REASON_IMPACT;
            if impact_had_freefall {
                reasons |= FALL_REASON_FREEFALL;
            }
            if movement_recovered {
                reasons |= FALL_REASON_MOVEMENT_RECOVERED;
                FallDecision {
                    level: FALL_LEVEL_NONE,
                    reasons,
                }
            } else {
                FallDecision {
                    level: FALL_LEVEL_SUSPECT,
                    reasons,
                }
            }
        }
    }
}

/// Ergonomic slice-of-`Sample` wrapper (zero-allocation stack loop).
pub fn evaluate_fall(samples: &[Sample], cfg: FallConfig) -> FallDecision {
    if !is_valid_config(&cfg) || samples.is_empty() {
        return FallDecision {
            level: FALL_LEVEL_NONE,
            reasons: 0,
        };
    }

    let mut prev_valid_at: Option<f64> = None;
    let mut last_freefall_at: Option<f64> = None;
    let mut impact_at: Option<f64> = None;
    let mut impact_had_freefall = false;
    let mut post_prev_at: f64 = 0.0;
    let mut post_prev_mag: f64 = 0.0;
    let mut has_post_sample = false;
    let mut quiet_start_at: Option<f64> = None;
    let mut movement_recovered = false;

    for s in samples {
        let t = s.at_ms;
        let mag = s.magnitude;
        if !t.is_finite() || !mag.is_finite() || mag < 0.0 {
            continue;
        }
        if let Some(prev_t) = prev_valid_at {
            if t < prev_t {
                continue;
            }
        }
        prev_valid_at = Some(t);

        match impact_at {
            None => {
                if mag < cfg.freefall_threshold_mps2 {
                    last_freefall_at = Some(t);
                }
                if mag >= cfg.impact_threshold_mps2 {
                    impact_at = Some(t);
                    impact_had_freefall = match last_freefall_at {
                        Some(ff_t) => (t - ff_t) >= 0.0 && (t - ff_t) <= DEFAULT_FREEFALL_LOOKBACK_MS,
                        None => false,
                    };
                    post_prev_at = t;
                    post_prev_mag = mag;
                    has_post_sample = false;
                    quiet_start_at = None;
                    movement_recovered = false;
                }
            }
            Some(imp_t) => {
                if (t - imp_t) > cfg.max_post_impact_window_ms {
                    break;
                }
                let is_resting_level = mag < cfg.impact_threshold_mps2;
                let delta = if has_post_sample {
                    (mag - post_prev_mag).abs()
                } else {
                    0.0
                };
                if is_resting_level && delta <= cfg.immobility_delta_mps2 {
                    let start = match quiet_start_at {
                        Some(st) => st,
                        None => {
                            let st = if has_post_sample { post_prev_at } else { t };
                            quiet_start_at = Some(st);
                            st
                        }
                    };
                    if (t - start) >= cfg.immobility_window_ms {
                        let mut reasons = FALL_REASON_IMPACT | FALL_REASON_IMMOBILITY;
                        if impact_had_freefall {
                            reasons |= FALL_REASON_FREEFALL;
                        }
                        return FallDecision {
                            level: FALL_LEVEL_CONFIRMED,
                            reasons,
                        };
                    }
                } else {
                    quiet_start_at = None;
                    movement_recovered = true;
                }
                post_prev_at = t;
                post_prev_mag = mag;
                has_post_sample = true;
            }
        }
    }

    match impact_at {
        None => FallDecision {
            level: FALL_LEVEL_NONE,
            reasons: 0,
        },
        Some(_) => {
            let mut reasons = FALL_REASON_IMPACT;
            if impact_had_freefall {
                reasons |= FALL_REASON_FREEFALL;
            }
            if movement_recovered {
                reasons |= FALL_REASON_MOVEMENT_RECOVERED;
                FallDecision {
                    level: FALL_LEVEL_NONE,
                    reasons,
                }
            } else {
                FallDecision {
                    level: FALL_LEVEL_SUSPECT,
                    reasons,
                }
            }
        }
    }
}

/// Binary C ABI entry point (zero heap allocations, no strings).
///
/// Status: 0 OK · 1 INVALID_INPUT (null pointers, len > MAX_FALL_SAMPLES,
/// non-finite/non-positive thresholds).
#[no_mangle]
pub unsafe extern "C" fn eval_fall_detection(
    at_ms: *const f64,
    magnitudes: *const f64,
    len: usize,
    impact_threshold: f64,
    immobility_window_ms: f64,
    out_level: *mut u32,
    out_reasons: *mut u32,
) -> u32 {
    if at_ms.is_null() || magnitudes.is_null() || out_level.is_null() || out_reasons.is_null() {
        return INVALID_INPUT;
    }
    if len > MAX_FALL_SAMPLES {
        return INVALID_INPUT;
    }
    let cfg = FallConfig {
        impact_threshold_mps2: impact_threshold,
        immobility_window_ms,
        ..FallConfig::default()
    };
    if !is_valid_config(&cfg) {
        return INVALID_INPUT;
    }

    let at_s = core::slice::from_raw_parts(at_ms, len);
    let mag_s = core::slice::from_raw_parts(magnitudes, len);
    let decision = evaluate_fall_slices(at_s, mag_s, cfg);
    *out_level = decision.level;
    *out_reasons = decision.reasons;
    OK
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(at_ms: f64, magnitude: f64) -> Sample {
        Sample { at_ms, magnitude }
    }

    #[test]
    fn vector_1_real_fall_impact_plus_immobility_confirms() {
        // Freefall (2.1 m/s^2) -> Impact (42.0 m/s^2) -> 2.5 s immobility at ~9.8 m/s^2.
        let samples = [
            s(0.0, 9.8),
            s(200.0, 2.1),
            s(400.0, 42.0),
            s(700.0, 9.9),
            s(1200.0, 9.8),
            s(1700.0, 9.7),
            s(2200.0, 9.8),
            s(2700.0, 9.8),
            s(3200.0, 9.8),
        ];
        let d = evaluate_fall(&samples, FallConfig::default());
        assert_eq!(d.level, FALL_LEVEL_CONFIRMED);
        assert_eq!(
            d.reasons,
            FALL_REASON_FREEFALL | FALL_REASON_IMPACT | FALL_REASON_IMMOBILITY
        );
    }

    #[test]
    fn vector_2_pocket_bump_isolated_peak_with_movement_is_none() {
        // Isolated 32 m/s^2 spike followed by walking movement (> 1.5 m/s^2 deltas).
        let samples = [
            s(0.0, 9.8),
            s(200.0, 32.0),
            s(500.0, 10.2),
            s(800.0, 13.5),
            s(1100.0, 8.9),
            s(1400.0, 14.0),
            s(1700.0, 9.5),
        ];
        let d = evaluate_fall(&samples, FallConfig::default());
        assert_eq!(d.level, FALL_LEVEL_NONE);
        assert_eq!(d.reasons, FALL_REASON_IMPACT | FALL_REASON_MOVEMENT_RECOVERED);
    }

    #[test]
    fn vector_3_machinery_vibration_sustained_oscillation_is_none() {
        // Sustained 7..16 m/s^2 machinery vibration with no impact >= 25 m/s^2.
        let samples = [
            s(0.0, 11.0),
            s(200.0, 15.5),
            s(400.0, 7.5),
            s(600.0, 16.0),
            s(800.0, 8.0),
            s(1000.0, 15.2),
            s(1200.0, 9.0),
        ];
        let d = evaluate_fall(&samples, FallConfig::default());
        assert_eq!(d.level, FALL_LEVEL_NONE);
        assert_eq!(d.reasons, 0);
    }

    #[test]
    fn vector_4_border_impact_then_movement_at_500ms_is_none() {
        // Impact (35 m/s^2) followed by movement at 500 ms and continued motion.
        let samples = [
            s(0.0, 9.8),
            s(200.0, 35.0),
            s(450.0, 9.9),
            s(700.0, 14.2), // movement 500 ms after impact
            s(1000.0, 9.0),
            s(1300.0, 13.5),
        ];
        let d = evaluate_fall(&samples, FallConfig::default());
        assert_eq!(d.level, FALL_LEVEL_NONE);
        assert_eq!(d.reasons, FALL_REASON_IMPACT | FALL_REASON_MOVEMENT_RECOVERED);
    }

    #[test]
    fn fuzz_nan_inf_negative_and_out_of_order_never_panics() {
        let samples = [
            s(f64::NAN, 50.0),
            s(100.0, f64::NAN),
            s(200.0, f64::INFINITY),
            s(300.0, f64::NEG_INFINITY),
            s(400.0, -30.0),
            s(500.0, 9.8),
            s(100.0, 80.0), // out-of-order timestamp ignored
        ];
        let d = evaluate_fall(&samples, FallConfig::default());
        assert_eq!(d.level, FALL_LEVEL_NONE);
        assert_eq!(d.reasons, 0);
    }

    #[test]
    fn abi_rejects_null_and_over_cap_and_matches_slice_eval() {
        let mut level = 99u32;
        let mut reasons = 99u32;
        unsafe {
            assert_eq!(
                eval_fall_detection(
                    core::ptr::null(),
                    core::ptr::null(),
                    0,
                    25.0,
                    2000.0,
                    &mut level,
                    &mut reasons
                ),
                INVALID_INPUT
            );
            let at = [0.0, 200.0, 400.0, 700.0, 1700.0, 2700.0, 3200.0];
            let mag = [9.8, 2.1, 42.0, 9.9, 9.8, 9.8, 9.8];
            assert_eq!(
                eval_fall_detection(
                    at.as_ptr(),
                    mag.as_ptr(),
                    MAX_FALL_SAMPLES + 1,
                    25.0,
                    2000.0,
                    &mut level,
                    &mut reasons
                ),
                INVALID_INPUT
            );
            assert_eq!(
                eval_fall_detection(
                    at.as_ptr(),
                    mag.as_ptr(),
                    at.len(),
                    25.0,
                    2000.0,
                    &mut level,
                    &mut reasons
                ),
                OK
            );
        }
        assert_eq!(level, FALL_LEVEL_CONFIRMED);
        assert_eq!(
            reasons,
            FALL_REASON_FREEFALL | FALL_REASON_IMPACT | FALL_REASON_IMMOBILITY
        );
    }
}

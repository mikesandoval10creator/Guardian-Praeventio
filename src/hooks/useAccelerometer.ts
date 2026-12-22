import { useState, useEffect, useCallback, useRef } from 'react';
import { Motion } from '@capacitor/motion';
import { Capacitor } from '@capacitor/core';
import { logger } from '../utils/logger';

// ────────────────────────────────────────────────────────────────────────
// Fall-detection state machine (TS parity reference for
// `wasm/decision-core/src/fall_detection.rs`).
// ────────────────────────────────────────────────────────────────────────

export const FALL_LEVEL_NONE = 0;
export const FALL_LEVEL_SUSPECT = 1;
export const FALL_LEVEL_CONFIRMED = 2;

export const FALL_REASON_FREEFALL = 1 << 0;
export const FALL_REASON_IMPACT = 1 << 1;
export const FALL_REASON_IMMOBILITY = 1 << 2;
export const FALL_REASON_MOVEMENT_RECOVERED = 1 << 3;

export const DEFAULT_FREEFALL_LOOKBACK_MS = 1_000;

export interface FallSample {
  atMs: number;
  magnitude: number;
}

export interface FallConfig {
  impactThresholdMps2: number;
  freefallThresholdMps2: number;
  immobilityDeltaMps2: number;
  immobilityWindowMs: number;
  maxPostImpactWindowMs: number;
}

export interface FallDecision {
  level: number;
  reasons: number;
}

export const DEFAULT_FALL_CONFIG: FallConfig = {
  impactThresholdMps2: 25.0,
  freefallThresholdMps2: 4.5,
  immobilityDeltaMps2: 1.5,
  immobilityWindowMs: 2_000.0,
  maxPostImpactWindowMs: 10_000.0,
};

/**
 * Shared physical calibration vectors (identical to the Rust unit tests in
 * `wasm/decision-core/src/fall_detection.rs`).
 */
export const FALL_CALIBRATION_VECTORS: ReadonlyArray<{
  name: string;
  samples: readonly FallSample[];
  expectedLevel: number;
  expectedReasons: number;
}> = [
  {
    name: 'real_fall_impact_plus_immobility',
    samples: [
      { atMs: 0, magnitude: 9.8 },
      { atMs: 200, magnitude: 2.1 },
      { atMs: 400, magnitude: 42.0 },
      { atMs: 700, magnitude: 9.9 },
      { atMs: 1200, magnitude: 9.8 },
      { atMs: 1700, magnitude: 9.7 },
      { atMs: 2200, magnitude: 9.8 },
      { atMs: 2700, magnitude: 9.8 },
      { atMs: 3200, magnitude: 9.8 },
    ],
    expectedLevel: FALL_LEVEL_CONFIRMED,
    expectedReasons: FALL_REASON_FREEFALL | FALL_REASON_IMPACT | FALL_REASON_IMMOBILITY,
  },
  {
    name: 'pocket_bump_isolated_peak_with_movement',
    samples: [
      { atMs: 0, magnitude: 9.8 },
      { atMs: 200, magnitude: 32.0 },
      { atMs: 500, magnitude: 10.2 },
      { atMs: 800, magnitude: 13.5 },
      { atMs: 1100, magnitude: 8.9 },
      { atMs: 1400, magnitude: 14.0 },
      { atMs: 1700, magnitude: 9.5 },
    ],
    expectedLevel: FALL_LEVEL_NONE,
    expectedReasons: FALL_REASON_IMPACT | FALL_REASON_MOVEMENT_RECOVERED,
  },
  {
    name: 'machinery_vibration_sustained_oscillation',
    samples: [
      { atMs: 0, magnitude: 11.0 },
      { atMs: 200, magnitude: 15.5 },
      { atMs: 400, magnitude: 7.5 },
      { atMs: 600, magnitude: 16.0 },
      { atMs: 800, magnitude: 8.0 },
      { atMs: 1000, magnitude: 15.2 },
      { atMs: 1200, magnitude: 9.0 },
    ],
    expectedLevel: FALL_LEVEL_NONE,
    expectedReasons: 0,
  },
  {
    name: 'border_impact_then_movement_at_500ms',
    samples: [
      { atMs: 0, magnitude: 9.8 },
      { atMs: 200, magnitude: 35.0 },
      { atMs: 450, magnitude: 9.9 },
      { atMs: 700, magnitude: 14.2 },
      { atMs: 1000, magnitude: 9.0 },
      { atMs: 1300, magnitude: 13.5 },
    ],
    expectedLevel: FALL_LEVEL_NONE,
    expectedReasons: FALL_REASON_IMPACT | FALL_REASON_MOVEMENT_RECOVERED,
  },
];

function isValidFallConfig(cfg: FallConfig): boolean {
  return (
    Number.isFinite(cfg.impactThresholdMps2) &&
    cfg.impactThresholdMps2 > 0 &&
    Number.isFinite(cfg.freefallThresholdMps2) &&
    cfg.freefallThresholdMps2 >= 0 &&
    Number.isFinite(cfg.immobilityDeltaMps2) &&
    cfg.immobilityDeltaMps2 >= 0 &&
    Number.isFinite(cfg.immobilityWindowMs) &&
    cfg.immobilityWindowMs > 0 &&
    Number.isFinite(cfg.maxPostImpactWindowMs) &&
    cfg.maxPostImpactWindowMs >= cfg.immobilityWindowMs
  );
}

/**
 * Deterministic TypeScript fallback mirroring `fall_detection::evaluate_fall`.
 */
export function evaluateFallTs(
  samples: readonly FallSample[],
  config: FallConfig = DEFAULT_FALL_CONFIG,
): FallDecision {
  if (!isValidFallConfig(config) || samples.length === 0) {
    return { level: FALL_LEVEL_NONE, reasons: 0 };
  }

  let prevValidAt: number | null = null;
  let lastFreefallAt: number | null = null;

  let impactAt: number | null = null;
  let impactHadFreefall = false;
  let postPrevAt = 0;
  let postPrevMag = 0;
  let hasPostSample = false;
  let quietStartAt: number | null = null;
  let movementRecovered = false;

  for (let i = 0; i < samples.length; i++) {
    const t = samples[i].atMs;
    const mag = samples[i].magnitude;
    if (!Number.isFinite(t) || !Number.isFinite(mag) || mag < 0) {
      continue;
    }
    if (prevValidAt !== null && t < prevValidAt) {
      continue;
    }
    prevValidAt = t;

    if (impactAt === null) {
      if (mag < config.freefallThresholdMps2) {
        lastFreefallAt = t;
      }
      if (mag >= config.impactThresholdMps2) {
        impactAt = t;
        impactHadFreefall =
          lastFreefallAt !== null &&
          t - lastFreefallAt >= 0 &&
          t - lastFreefallAt <= DEFAULT_FREEFALL_LOOKBACK_MS;
        postPrevAt = t;
        postPrevMag = mag;
        hasPostSample = false;
        quietStartAt = null;
        movementRecovered = false;
      }
    } else {
      if (t - impactAt > config.maxPostImpactWindowMs) {
        break;
      }
      const isRestingLevel = mag < config.impactThresholdMps2;
      const delta = hasPostSample ? Math.abs(mag - postPrevMag) : 0;

      if (isRestingLevel && delta <= config.immobilityDeltaMps2) {
        const start =
          quietStartAt !== null
            ? quietStartAt
            : (quietStartAt = hasPostSample ? postPrevAt : t);
        if (t - start >= config.immobilityWindowMs) {
          let reasons = FALL_REASON_IMPACT | FALL_REASON_IMMOBILITY;
          if (impactHadFreefall) reasons |= FALL_REASON_FREEFALL;
          return { level: FALL_LEVEL_CONFIRMED, reasons };
        }
      } else {
        quietStartAt = null;
        movementRecovered = true;
      }

      postPrevAt = t;
      postPrevMag = mag;
      hasPostSample = true;
    }
  }

  if (impactAt === null) {
    return { level: FALL_LEVEL_NONE, reasons: 0 };
  }

  let reasons = FALL_REASON_IMPACT;
  if (impactHadFreefall) reasons |= FALL_REASON_FREEFALL;
  if (movementRecovered) {
    reasons |= FALL_REASON_MOVEMENT_RECOVERED;
    return { level: FALL_LEVEL_NONE, reasons };
  }
  return { level: FALL_LEVEL_SUSPECT, reasons };
}

// ────────────────────────────────────────────────────────────────────────
// Hook
// ────────────────────────────────────────────────────────────────────────

const MAX_BUFFERED_SAMPLES = 128;

interface AccelerometerData {
  x: number;
  y: number;
  z: number;
  acceleration: number;
}

export type FallKernelEvaluator = (
  samples: readonly FallSample[],
  config: FallConfig,
) => FallDecision;

export interface FallDetectionOptions {
  threshold?: number; // Acceleration threshold (m/s^2) to trigger a fall (default 25)
  timeWindow?: number; // Time window in ms to check for impact
  onFallDetected?: () => void;
  /**
   * Opt-in: enable the multi-stage state machine (impact → immobility) instead
   * of the legacy single-threshold trigger. Default `false` preserves the
   * existing shipped path as fallback.
   */
  useFallStateMachine?: boolean;
  /**
   * Optional WASM/custom kernel evaluator invoked when `useFallStateMachine` is
   * enabled; automatically falls back to `evaluateFallTs` on error.
   */
  fallKernel?: FallKernelEvaluator;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

export function useAccelerometer(options: FallDetectionOptions = {}) {
  const {
    threshold = 25,
    onFallDetected,
    useFallStateMachine = false,
    fallKernel,
    now,
  } = options;
  const [data, setData] = useState<AccelerometerData | null>(null);
  const [isSupported, setIsSupported] = useState<boolean>(true);
  const [isActive, setIsActive] = useState<boolean>(false);
  const [permissionGranted, setPermissionGranted] = useState<boolean>(false);
  const [listenerId, setListenerId] = useState<any>(null);

  const onFallRef = useRef(onFallDetected);
  const thresholdRef = useRef(threshold);
  const useStateMachineRef = useRef(useFallStateMachine);
  const fallKernelRef = useRef(fallKernel);
  const nowRef = useRef(now);
  const sampleBufferRef = useRef<FallSample[]>([]);

  useEffect(() => { onFallRef.current = onFallDetected; }, [onFallDetected]);
  useEffect(() => { thresholdRef.current = threshold; }, [threshold]);
  useEffect(() => { useStateMachineRef.current = useFallStateMachine; }, [useFallStateMachine]);
  useEffect(() => { fallKernelRef.current = fallKernel; }, [fallKernel]);
  useEffect(() => { nowRef.current = now; }, [now]);

  const handleMotion = useCallback((event: any) => {
    const accel = event?.accelerationIncludingGravity || event?.acceleration;
    if (!accel) return;

    const { x, y, z } = accel;

    if (
      typeof x === 'number' &&
      typeof y === 'number' &&
      typeof z === 'number' &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(z)
    ) {
      const acceleration = Math.sqrt(x * x + y * y + z * z);
      if (!Number.isFinite(acceleration)) return;

      setData({ x, y, z, acceleration });

      if (useStateMachineRef.current) {
        const ts = nowRef.current ? nowRef.current() : Date.now();
        const buf = sampleBufferRef.current;
        buf.push({ atMs: ts, magnitude: acceleration });
        if (buf.length > MAX_BUFFERED_SAMPLES) {
          buf.splice(0, buf.length - MAX_BUFFERED_SAMPLES);
        }
        const cfg: FallConfig = {
          ...DEFAULT_FALL_CONFIG,
          impactThresholdMps2: thresholdRef.current,
        };
        let decision: FallDecision;
        const kernel = fallKernelRef.current;
        if (kernel) {
          try {
            decision = kernel(buf, cfg);
          } catch (err) {
            logger.warn('useAccelerometer: fallKernel failed, falling back to TS', { err: String(err) });
            decision = evaluateFallTs(buf, cfg);
          }
        } else {
          decision = evaluateFallTs(buf, cfg);
        }
        if (decision.level === FALL_LEVEL_CONFIRMED) {
          sampleBufferRef.current = [];
          onFallRef.current?.();
        }
      } else if (acceleration > thresholdRef.current) {
        onFallRef.current?.();
      }
    }
  }, []);

  const requestPermission = async () => {
    if (typeof (DeviceMotionEvent as any).requestPermission === 'function') {
      try {
        const permissionState = await (DeviceMotionEvent as any).requestPermission();
        if (permissionState === 'granted') {
          setPermissionGranted(true);
          return true;
        } else {
          setPermissionGranted(false);
          return false;
        }
      } catch (error) {
        logger.error('Error requesting DeviceMotion permission:', error);
        return false;
      }
    } else {
      setPermissionGranted(true);
      return true;
    }
  };

  const start = useCallback(async () => {
    if (Capacitor.isNativePlatform()) {
      try {
        const listener = await Motion.addListener('accel', handleMotion);
        setListenerId(listener);
        setIsActive(true);
        setPermissionGranted(true);
      } catch (error) {
        logger.error("Error starting native motion listener:", error);
        setIsSupported(false);
      }
    } else {
      if (!window.DeviceMotionEvent) {
        setIsSupported(false);
        return;
      }

      const granted = await requestPermission();
      if (granted) {
        window.addEventListener('devicemotion', handleMotion);
        setIsActive(true);
      }
    }
  }, [handleMotion]);

  const stop = useCallback(async () => {
    if (Capacitor.isNativePlatform()) {
      if (listenerId) {
        try {
          await listenerId.remove();
        } catch (err) {
          logger.warn('useAccelerometer: handle.remove() failed, falling back to removeAllListeners', { err: String(err) });
          await Motion.removeAllListeners();
        }
        setListenerId(null);
      }
    } else {
      window.removeEventListener('devicemotion', handleMotion);
    }
    sampleBufferRef.current = [];
    setIsActive(false);
  }, [handleMotion, listenerId]);

  useEffect(() => {
    return () => {
      void stop();
    };
  }, [stop]);

  return {
    data,
    isSupported,
    isActive,
    permissionGranted,
    start,
    stop,
    requestPermission
  };
}

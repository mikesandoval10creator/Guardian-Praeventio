// @vitest-environment jsdom
//
// Fall-detection kernel calibration, parity & opt-in tests for `useAccelerometer`
// and `evaluateFallTs` (parity with `wasm/decision-core/src/fall_detection.rs`).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  useAccelerometer,
  evaluateFallTs,
  DEFAULT_FALL_CONFIG,
  FALL_CALIBRATION_VECTORS,
  FALL_LEVEL_NONE,
  FALL_LEVEL_CONFIRMED,
} from './useAccelerometer';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
}));

vi.mock('@capacitor/motion', () => ({
  Motion: { addListener: vi.fn(), removeAllListeners: vi.fn() },
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => {
  if (typeof window !== 'undefined' && !('DeviceMotionEvent' in window)) {
    Object.defineProperty(window, 'DeviceMotionEvent', {
      configurable: true,
      value: class FakeDeviceMotionEvent extends Event {},
    });
  }
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('evaluateFallTs — shared physical calibration vectors (Rust/TS parity)', () => {
  it.each(FALL_CALIBRATION_VECTORS)(
    'vector $name matches expected level and reason bitmask',
    ({ samples, expectedLevel, expectedReasons }) => {
      const decision = evaluateFallTs(samples, DEFAULT_FALL_CONFIG);
      expect(decision.level).toBe(expectedLevel);
      expect(decision.reasons).toBe(expectedReasons);
    },
  );

  it('ignores NaN, ±Infinity, negative magnitudes and out-of-order timestamps without false positives', () => {
    const decision = evaluateFallTs([
      { atMs: Number.NaN, magnitude: 50 },
      { atMs: 100, magnitude: Number.NaN },
      { atMs: 200, magnitude: Number.POSITIVE_INFINITY },
      { atMs: 300, magnitude: Number.NEGATIVE_INFINITY },
      { atMs: 400, magnitude: -30 },
      { atMs: 500, magnitude: 9.8 },
      { atMs: 100, magnitude: 80 },
    ]);
    expect(decision.level).toBe(FALL_LEVEL_NONE);
    expect(decision.reasons).toBe(0);
  });
});

describe('useAccelerometer — opt-in fall state machine, kernel fallback & NaN hygiene', () => {
  it('never triggers onFallDetected on NaN or undefined axes', async () => {
    const onFallDetected = vi.fn();
    const { result } = renderHook(() =>
      useAccelerometer({ threshold: 25, onFallDetected }),
    );
    await act(async () => {
      await result.current.start();
    });

    act(() => {
      const ev1 = new Event('devicemotion');
      Object.defineProperty(ev1, 'accelerationIncludingGravity', {
        value: { x: Number.NaN, y: 0, z: 0 },
      });
      window.dispatchEvent(ev1);

      const ev2 = new Event('devicemotion');
      Object.defineProperty(ev2, 'accelerationIncludingGravity', {
        value: { x: undefined, y: 30, z: 30 },
      });
      window.dispatchEvent(ev2);
    });

    expect(onFallDetected).not.toHaveBeenCalled();
  });

  it('opt-in state machine confirms real fall and falls back to TS if injected kernel throws', async () => {
    const onFallDetected = vi.fn();
    const throwingKernel = vi.fn(() => {
      throw new Error('wasm_trap');
    });
    let clock = 0;

    const { result } = renderHook(() =>
      useAccelerometer({
        threshold: 25,
        onFallDetected,
        useFallStateMachine: true,
        fallKernel: throwingKernel,
        now: () => clock,
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    const realFall = FALL_CALIBRATION_VECTORS[0].samples;
    for (const sample of realFall) {
      clock = sample.atMs;
      act(() => {
        const ev = new Event('devicemotion');
        Object.defineProperty(ev, 'accelerationIncludingGravity', {
          value: { x: sample.magnitude, y: 0, z: 0 },
        });
        window.dispatchEvent(ev);
      });
    }

    expect(throwingKernel).toHaveBeenCalled();
    expect(onFallDetected).toHaveBeenCalledTimes(1);
    expect(evaluateFallTs(realFall).level).toBe(FALL_LEVEL_CONFIRMED);
  });

  // [P1][VIDA] false-positive guard: the old single-threshold heuristic fired on
  // ANY reading > 25 m/s². With the state machine on, the non-fall calibration
  // vectors (pocket bump, machinery vibration, impact-with-recovery) must NOT
  // reach the consumer's callback — that is the whole point of the fix.
  const NON_FALL_VECTORS = FALL_CALIBRATION_VECTORS.filter(
    (v) => v.expectedLevel !== FALL_LEVEL_CONFIRMED,
  );

  it.each(NON_FALL_VECTORS)(
    'state machine does NOT fire onFallDetected for the non-fall vector "$name"',
    async (vector) => {
      const onFallDetected = vi.fn();
      let clock = 0;

      const { result } = renderHook(() =>
        useAccelerometer({
          threshold: 25,
          onFallDetected,
          useFallStateMachine: true,
          now: () => clock,
        }),
      );

      await act(async () => {
        await result.current.start();
      });

      for (const sample of vector.samples) {
        clock = sample.atMs;
        act(() => {
          const ev = new Event('devicemotion');
          Object.defineProperty(ev, 'accelerationIncludingGravity', {
            value: { x: sample.magnitude, y: 0, z: 0 },
          });
          window.dispatchEvent(ev);
        });
      }

      expect(onFallDetected).not.toHaveBeenCalled();
    },
  );

  it('legacy single-threshold path (opt-in OFF) still fires on a lone spike', async () => {
    const onFallDetected = vi.fn();
    let clock = 0;

    const { result } = renderHook(() =>
      useAccelerometer({
        threshold: 25,
        onFallDetected,
        now: () => clock,
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    // Same physical shape the state machine rejects: one isolated peak.
    const pocketBump = FALL_CALIBRATION_VECTORS.find(
      (v) => v.expectedLevel !== FALL_LEVEL_CONFIRMED,
    )!;
    for (const sample of pocketBump.samples) {
      clock = sample.atMs;
      act(() => {
        const ev = new Event('devicemotion');
        Object.defineProperty(ev, 'accelerationIncludingGravity', {
          value: { x: sample.magnitude, y: 0, z: 0 },
        });
        window.dispatchEvent(ev);
      });
    }

    // Documents the behaviour the opt-in replaces: without the state machine a
    // single peak over the threshold still prompts the worker.
    expect(onFallDetected).toHaveBeenCalled();
  });
});

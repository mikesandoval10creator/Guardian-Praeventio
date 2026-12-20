// SPDX-License-Identifier: MIT
//
// Device capability probes for the decision engine router.
//
// Mirrors the fail-soft probing pattern from `src/services/slm/slmPreflight.ts`
// (`probeDeviceMemory` at :121-131, `probeWasmLatency` at :138), adapted for
// the lightweight Rust/WASM decision kernels (`heart-rate`, `man-down`).

/** Minimum reported device RAM (GB) required to opt into WASM execution. */
export const MIN_DEVICE_MEMORY_GB = 1;

/** Default number of iterations for the startup micro-benchmark. */
export const DEFAULT_BENCH_ITERATIONS = 1000;

/** Default latency budget per call (nanoseconds) for the micro-benchmark. */
export const DEFAULT_BUDGET_NS_PER_CALL = 50_000;

/** Minimal valid WASM module (magic + version 1, 8 bytes). */
const MINIMAL_WASM_BYTES = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

export interface WasmSupportProbe {
  available: boolean;
  supported: boolean;
}

export type MicroBenchProbeResult =
  | { ok: true; nsPerCall: number; elapsedMs: number }
  | { ok: false; error: unknown };

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Checks whether the runtime exposes `WebAssembly` and can validate the
 * minimal 8-byte WASM header (pattern from `slmPreflight.ts:138`).
 */
export function probeWasmSupport(): WasmSupportProbe {
  if (typeof WebAssembly === 'undefined') {
    return { available: false, supported: false };
  }
  try {
    const supported =
      typeof WebAssembly.validate === 'function' && WebAssembly.validate(MINIMAL_WASM_BYTES);
    return { available: true, supported };
  } catch {
    return { available: true, supported: false };
  }
}

/**
 * Approximate device RAM in GB via `navigator.deviceMemory` (Chromium/Edge).
 * Returns `null` when unavailable or unreliable (`< 0.5`), matching
 * `slmPreflight.ts:121-131` (fail-soft: `null` never blocks).
 */
export function probeDeviceMemory(): number | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as Navigator & { deviceMemory?: number };
  if (typeof nav.deviceMemory !== 'number' || !Number.isFinite(nav.deviceMemory) || nav.deviceMemory <= 0) {
    return null;
  }
  if (nav.deviceMemory < 0.5) return null;
  return nav.deviceMemory;
}

/**
 * Logical CPU core count (`navigator.hardwareConcurrency`).
 * Informational only — never blocks engine selection.
 */
export function probeHardwareConcurrency(): number | null {
  if (typeof navigator === 'undefined') return null;
  const cores = navigator.hardwareConcurrency;
  if (typeof cores !== 'number' || !Number.isFinite(cores) || cores <= 0) {
    return null;
  }
  return cores;
}

/**
 * Lightweight deterministic arithmetic workload used when no custom bench
 * callback is injected. Exercises numeric operations representative of a
 * single decision-window tick without allocating.
 */
function defaultBenchTick(i: number): number {
  const bpm = 110 + (i % 80);
  return bpm >= 180 ? 2 : bpm >= 120 ? 1 : 0;
}

/**
 * Runs a synchronous startup micro-benchmark of `iterations` invocations
 * (default 1000) and reports nanoseconds per call. Never throws.
 */
export function runMicroBench(
  iterations: number = DEFAULT_BENCH_ITERATIONS,
  benchFn?: () => void,
): MicroBenchProbeResult {
  const count = Number.isFinite(iterations) && iterations > 0 ? Math.floor(iterations) : DEFAULT_BENCH_ITERATIONS;
  try {
    let sink = 0;
    const start = nowMs();
    if (benchFn) {
      for (let i = 0; i < count; i++) {
        benchFn();
      }
    } else {
      for (let i = 0; i < count; i++) {
        sink += defaultBenchTick(i);
      }
    }
    const end = nowMs();
    // Prevent dead-code elimination of the default loop.
    if (sink === -1) return { ok: false, error: new Error('unreachable') };
    const elapsedMs = Math.max(0, end - start);
    const nsPerCall = (elapsedMs * 1_000_000) / count;
    if (!Number.isFinite(nsPerCall)) {
      return { ok: false, error: new Error('non_finite_bench_timing') };
    }
    return { ok: true, nsPerCall, elapsedMs };
  } catch (error) {
    return { ok: false, error };
  }
}

// SPDX-License-Identifier: MIT
//
// Device capability probes and startup micro-bench for `engineRouter`.
//
// Follows the fail-soft device-probing pattern established in
// `src/services/slm/slmPreflight.ts:121-131,138`:
//   - `navigator.deviceMemory` unavailable → `null` (fail-soft, never blocks).
//   - `navigator.hardwareConcurrency` → informational only, never blocks.
//   - `WebAssembly.validate` on the 8-byte minimal WASM header confirms runtime
//     support synchronously without allocating a Worker.

/** Minimum device RAM (GB) required to allow the WASM decision engine. */
export const MIN_DEVICE_MEMORY_GB = 1;

/** Default number of iterations for the startup micro-bench. */
export const DEFAULT_BENCH_ITERATIONS = 1000;

/** Default latency budget (ns/call) above which the device stays on TypeScript. */
export const DEFAULT_BUDGET_NS_PER_CALL = 50_000;

/** 8-byte minimal valid WebAssembly module (`\0asm` + version 1 LE). */
const MINIMAL_WASM_MODULE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);

export type WasmSupportStatus = 'ok' | 'wasm_unavailable' | 'wasm_unsupported';

export type MicroBenchOutcome =
  | { ok: true; nsPerCall: number }
  | { ok: false; reason: 'bench_failed' };

/**
 * Validate a release-configured 64-char lowercase hex SHA-256 digest.
 * Matches `createOptInDecisionClient` (`src/workers/decisionWasmOptIn.ts:5`).
 */
export function isValidWasmDigest(digest: unknown): digest is string {
  return (
    typeof digest === 'string' &&
    digest.length === 64 &&
    /^[a-f0-9]+$/.test(digest)
  );
}

/**
 * Approximate device RAM in GB via `navigator.deviceMemory`.
 * Returns `null` when unavailable (Firefox, Safari, older WebViews) or `< 0.5`
 * (matching `slmPreflight.ts:121-131`).
 */
export function probeDeviceMemory(): number | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as Navigator & { deviceMemory?: number };
  if (typeof nav.deviceMemory !== 'number' || nav.deviceMemory <= 0) {
    return null;
  }
  if (nav.deviceMemory < 0.5) return null;
  return nav.deviceMemory;
}

/**
 * Logical CPU core count via `navigator.hardwareConcurrency`.
 * Informational only — never blocks WASM selection.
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
 * Synchronous WebAssembly capability probe (pattern: `slmPreflight.ts:138`).
 */
export function probeWasmSupport(): WasmSupportStatus {
  if (typeof WebAssembly === 'undefined') {
    return 'wasm_unavailable';
  }
  try {
    if (typeof WebAssembly.validate !== 'function') {
      return 'wasm_unsupported';
    }
    return WebAssembly.validate(MINIMAL_WASM_MODULE) ? 'ok' : 'wasm_unsupported';
  } catch {
    return 'wasm_unsupported';
  }
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/** Default lightweight numeric kernel for the 1000-iter startup micro-bench. */
function defaultBenchStep(i: number): number {
  const bpm = 115 + (i & 63);
  const cutoff = i * 1000 - 60_000;
  return bpm >= 120 && i * 1000 > cutoff ? bpm : 0;
}

/**
 * Run a deterministic startup micro-bench (`iterations` calls, default 1000).
 * Never throws; returns `{ ok: false, reason: 'bench_failed' }` on error.
 */
export function runStartupMicroBench(
  iterations: number = DEFAULT_BENCH_ITERATIONS,
  benchFn?: () => void,
): MicroBenchOutcome {
  if (!Number.isFinite(iterations) || iterations <= 0) {
    return { ok: false, reason: 'bench_failed' };
  }
  try {
    const start = nowMs();
    let acc = 0;
    if (benchFn) {
      for (let i = 0; i < iterations; i += 1) {
        benchFn();
      }
    } else {
      for (let i = 0; i < iterations; i += 1) {
        acc += defaultBenchStep(i);
      }
    }
    const end = nowMs();
    // Prevent dead-code elimination of the default loop.
    if (acc === -1) {
      return { ok: false, reason: 'bench_failed' };
    }
    const elapsedMs = Math.max(0, end - start);
    const nsPerCall = (elapsedMs * 1_000_000) / iterations;
    if (!Number.isFinite(nsPerCall)) {
      return { ok: false, reason: 'bench_failed' };
    }
    return { ok: true, nsPerCall };
  } catch {
    return { ok: false, reason: 'bench_failed' };
  }
}

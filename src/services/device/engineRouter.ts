// SPDX-License-Identifier: MIT
//
// Device-aware decision engine router (WASM vs TypeScript) with session
// memoization, startup micro-bench, and non-blocking shadow comparison.
//
// Closes ticket 43caa66d-73fe-8100-a782-f34088c6f023.
//
// Design notes:
//   - Unlike `forceGraphClient.ts:84-86` (static build-time opt-in), this
//     router combines release-configured digest validation with runtime device
//     probing modeled after `slmPreflight.ts:121-131,138` (5-minute session
//     cache + fail-soft `deviceMemory`).
//   - The underlying `DecisionDualClient` already owns transparent fallback to
//     the shipped TypeScript kernels; this module chooses WHICH engine to
//     prefer per device and records shadow divergences without altering the
//     returned decision.

import { logger } from '../../utils/logger';
import { createOptInDecisionClient } from '../../workers/decisionWasmOptIn';
import type { DecisionDualClient } from '../../workers/decisionWasmClient';
import type {
  DecisionKernel,
  DecisionResult,
  HeartRateResult,
  ManDownResult,
} from '../../workers/decisionWasmProtocol';
import {
  DEFAULT_BENCH_ITERATIONS,
  DEFAULT_BUDGET_NS_PER_CALL,
  MIN_DEVICE_MEMORY_GB,
  probeDeviceMemory,
  probeHardwareConcurrency,
  probeWasmSupport,
  runMicroBench,
} from './engineRouterProbe';

export type { DecisionKernel };

export interface EngineDecision {
  engine: 'wasm' | 'typescript';
  reason: string;
  engineVersion?: string;
}

export interface EngineRouterOptions {
  /** Maximum ns/call allowed in the startup micro-benchmark (default 50_000). */
  budgetNsPerCall?: number;
  /** Number of iterations for the startup micro-benchmark (default 1000). */
  benchIterations?: number;
  /** Optional custom benchmark body (primarily for deterministic testing). */
  benchFn?: () => void;
  /** Bypass the 5-minute session cache and re-evaluate. */
  forceRefresh?: boolean;
  /** Optional digest override for tests; production always reads build env. */
  digest?: unknown;
}

/** Session memoization TTL: 5 minutes (mirrors `slmPreflight.ts:92`). */
export const ENGINE_ROUTER_CACHE_TTL_MS = 5 * 60 * 1000;

/** Floating-point parity tolerance used in shadow comparisons. */
export const SHADOW_FLOAT_TOLERANCE = 1e-5;

const HEX_SHA256_RE = /^[a-f0-9]{64}$/;

interface CachedEntry {
  decision: EngineDecision;
  expiresAt: number;
  cores: number | null;
}

const decisionCache = new Map<DecisionKernel, CachedEntry>();
const clientCache = new Map<string, DecisionDualClient>();

function readEnv(): Record<string, unknown> | undefined {
  return (import.meta as ImportMeta & { env?: Record<string, unknown> }).env;
}

/**
 * Release configuration only: reads `VITE_DECISION_WASM_SHA256` from build env.
 * Never reads URL query parameters to select a WASM artifact.
 */
function readConfiguredDigest(): unknown {
  return readEnv()?.VITE_DECISION_WASM_SHA256;
}

export function isValidWasmDigest(digest: unknown): digest is string {
  return typeof digest === 'string' && HEX_SHA256_RE.test(digest);
}

/**
 * Shadow mode flag (`VITE_ENGINE_SHADOW === '1'`).
 * When enabled alongside an active WASM engine, callers execute both WASM and
 * TS and log divergences without changing the returned decision.
 */
export function isShadowModeEnabled(override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  return readEnv()?.VITE_ENGINE_SHADOW === '1';
}

function getOrCreateOptInClient(kernel: DecisionKernel, digest: string): DecisionDualClient | undefined {
  const key = `${kernel}:${digest}`;
  const existing = clientCache.get(key);
  if (existing) return existing;
  const created = createOptInDecisionClient(digest);
  if (created) {
    clientCache.set(key, created);
  }
  return created;
}

function storeDecision(kernel: DecisionKernel, decision: EngineDecision, cores: number | null): EngineDecision {
  decisionCache.set(kernel, {
    decision,
    expiresAt: Date.now() + ENGINE_ROUTER_CACHE_TTL_MS,
    cores,
  });
  return decision;
}

/**
 * Decides whether `kernel` should run on `'wasm'` or `'typescript'` on the
 * current device. Memoized for 5 minutes per session.
 */
export function decideEngine(
  kernel: DecisionKernel,
  options: EngineRouterOptions = {},
): EngineDecision {
  if (!options.forceRefresh) {
    const cached = decisionCache.get(kernel);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.decision;
    }
  }

  // Rule 4: hardwareConcurrency is informational only — never blocks.
  const cores = probeHardwareConcurrency();

  // Rule 1: WebAssembly capability.
  const wasm = probeWasmSupport();
  if (!wasm.available) {
    return storeDecision(kernel, { engine: 'typescript', reason: 'wasm_unavailable' }, cores);
  }
  if (!wasm.supported) {
    return storeDecision(kernel, { engine: 'typescript', reason: 'wasm_unsupported' }, cores);
  }

  // Rule 2: release-configured SHA-256 digest (never from query params).
  const digest = options.digest !== undefined ? options.digest : readConfiguredDigest();
  if (!isValidWasmDigest(digest)) {
    return storeDecision(kernel, { engine: 'typescript', reason: 'digest_not_configured' }, cores);
  }

  // Rule 3: device memory (fail-soft when API unavailable, < 1 GB blocks).
  const deviceMemoryGb = probeDeviceMemory();
  if (deviceMemoryGb !== null && deviceMemoryGb < MIN_DEVICE_MEMORY_GB) {
    return storeDecision(kernel, { engine: 'typescript', reason: 'memory_low' }, cores);
  }

  // Rule 5: startup micro-bench (1000 invocations, default 50_000 ns/call budget).
  const budgetNsPerCall = options.budgetNsPerCall ?? DEFAULT_BUDGET_NS_PER_CALL;
  const benchIterations = options.benchIterations ?? DEFAULT_BENCH_ITERATIONS;
  const bench = runMicroBench(benchIterations, options.benchFn);
  if (!bench.ok) {
    return storeDecision(kernel, { engine: 'typescript', reason: 'bench_failed' }, cores);
  }
  if (bench.nsPerCall > budgetNsPerCall) {
    return storeDecision(kernel, { engine: 'typescript', reason: 'bench_slow' }, cores);
  }

  // Rule 8: opt-in client availability.
  const client = getOrCreateOptInClient(kernel, digest);
  if (!client) {
    return storeDecision(kernel, { engine: 'typescript', reason: 'optin_unavailable' }, cores);
  }

  return storeDecision(
    kernel,
    { engine: 'wasm', reason: 'wasm_ready', engineVersion: digest },
    cores,
  );
}

/**
 * Async wrapper around `decideEngine` for callers that prefer a Promise-based
 * routing interface.
 */
export async function decideEngineAsync(
  kernel: DecisionKernel,
  options: EngineRouterOptions = {},
): Promise<EngineDecision> {
  return decideEngine(kernel, options);
}

/**
 * Resolves the active `EngineDecision` and, when `engine === 'wasm'`, returns
 * the memoized `DecisionDualClient` built via `createOptInDecisionClient`.
 * Falls back to `{ engine: 'typescript', reason: 'optin_unavailable' }` if the
 * client cannot be constructed.
 */
export function getDecisionClientForKernel(
  kernel: DecisionKernel,
  options: EngineRouterOptions = {},
): { decision: EngineDecision; client?: DecisionDualClient } {
  const decision = decideEngine(kernel, options);
  if (decision.engine !== 'wasm' || !decision.engineVersion) {
    return { decision };
  }
  const client = getOrCreateOptInClient(kernel, decision.engineVersion);
  if (!client) {
    const fallback: EngineDecision = { engine: 'typescript', reason: 'optin_unavailable' };
    storeDecision(kernel, fallback, probeHardwareConcurrency());
    return { decision: fallback };
  }
  return { decision, client };
}

function floatsClose(a: number, b: number, tolerance: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= tolerance;
}

/**
 * Compares WASM and TypeScript kernel outputs for parity:
 *   - Exact match on severity / level / reasons.
 *   - Float tolerance `<= 1e-5` on numeric window entries.
 */
export function compareShadowResults(
  kernel: DecisionKernel,
  wasmResult: DecisionResult,
  tsResult: DecisionResult,
  tolerance: number = SHADOW_FLOAT_TOLERANCE,
): boolean {
  if (wasmResult.kernel !== kernel || tsResult.kernel !== kernel) {
    return false;
  }
  if (kernel === 'heart-rate') {
    const w = wasmResult as HeartRateResult;
    const t = tsResult as HeartRateResult;
    if (w.severity !== t.severity) return false;
    if (w.window.length !== t.window.length) return false;
    for (let i = 0; i < w.window.length; i++) {
      if (!floatsClose(w.window[i].bpm, t.window[i].bpm, tolerance)) return false;
      if (!floatsClose(w.window[i].atMs, t.window[i].atMs, tolerance)) return false;
    }
    return true;
  }
  const w = wasmResult as ManDownResult;
  const t = tsResult as ManDownResult;
  if (w.level !== t.level) return false;
  if (w.reasons.length !== t.reasons.length) return false;
  for (let i = 0; i < w.reasons.length; i++) {
    if (w.reasons[i] !== t.reasons[i]) return false;
  }
  return true;
}

/**
 * Rule 6 (Shadow mode): compares WASM and TS outputs and emits
 * `logger.warn('engineRouter: shadow divergence', { kernel, wasm, ts })` when
 * they diverge. Always returns the original WASM decision untouched.
 */
export function observeShadowComparison<R extends DecisionResult>(
  kernel: DecisionKernel,
  wasmResult: R,
  tsResult: R,
  options: { shadow?: boolean; tolerance?: number } = {},
): R {
  if (!isShadowModeEnabled(options.shadow)) {
    return wasmResult;
  }
  const equal = compareShadowResults(
    kernel,
    wasmResult,
    tsResult,
    options.tolerance ?? SHADOW_FLOAT_TOLERANCE,
  );
  if (!equal) {
    logger.warn('engineRouter: shadow divergence', {
      kernel,
      wasm: wasmResult,
      ts: tsResult,
    });
  }
  return wasmResult;
}

/**
 * Clears cached decisions and opt-in clients between tests
 * (mirrors `__resetPreflightCacheForTests` in `slmPreflight.ts:284`).
 */
export function __resetEngineRouterForTests(): void {
  decisionCache.clear();
  clientCache.clear();
}

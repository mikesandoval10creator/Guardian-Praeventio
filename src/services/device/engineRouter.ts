// SPDX-License-Identifier: MIT
//
// Device-aware engine router for the dual Rust/WASM + TypeScript decision
// kernels (`heart-rate` and `man-down`).
//
// Closes [Arch-2026-12-20][P1][Rust][Device] Router de motor por dispositivo
// (43caa66d-73fe-8100-a782-f34088c6f023).
//
// Design:
//   - Consumes the already-shipped `DecisionDualClient` (`src/workers/decisionWasmClient.ts`)
//     and `createOptInDecisionClient` (`src/workers/decisionWasmOptIn.ts`).
//     Does NOT duplicate the worker/TS fallback.
//   - Never selects a WASM artifact from URL query parameters: release digest
//     comes exclusively from `import.meta.env.VITE_DECISION_WASM_SHA256`.
//   - Memoizes the per-kernel decision for 5 minutes per session (matching
//     `src/services/slm/slmPreflight.ts:92,284`).
//   - Shadow mode (`import.meta.env.VITE_ENGINE_SHADOW === '1'`): when WASM is
//     active, runs both WASM and TS, compares severity/level exactly and floats
//     within 1e-5, logs divergences via `logger.warn`, and NEVER alters the
//     returned decision.

import { logger } from '../../utils/logger';
import { createOptInDecisionClient } from '../../workers/decisionWasmOptIn';
import type { DecisionDualClient } from '../../workers/decisionWasmClient';
import type {
  DecisionRequest,
  DecisionResult,
  HeartRateResult,
  ManDownResult,
} from '../../workers/decisionWasmProtocol';
import {
  DEFAULT_HR_WINDOW_OPTIONS,
  evaluateHeartRateWindow,
} from '../sensorBus/heartRateWindow';
import { evaluateManDownEvidence } from '../sensorBus/manDownCorrelation';
import type { SensorReading } from '../sensorBus/sensorBus';
import {
  DEFAULT_BENCH_ITERATIONS,
  DEFAULT_BUDGET_NS_PER_CALL,
  MIN_DEVICE_MEMORY_GB,
  isValidWasmDigest,
  probeDeviceMemory,
  probeHardwareConcurrency,
  probeWasmSupport,
  runStartupMicroBench,
} from './engineRouterProbe';

export type DecisionKernel = 'heart-rate' | 'man-down';

export interface EngineDecision {
  engine: 'wasm' | 'typescript';
  reason: string;
  /** Release SHA-256 digest of `decision-core` when `engine === 'wasm'`. */
  engineVersion?: string;
}

export interface EngineRouterOptions {
  /** Override `VITE_DECISION_WASM_SHA256` (primarily for unit tests). */
  digest?: unknown;
  /** Override `VITE_ENGINE_SHADOW === '1'` (primarily for unit tests). */
  shadow?: boolean;
  /** Max allowed ns/call in the startup micro-bench (default 50 000 ns). */
  budgetNsPerCall?: number;
  /** Iterations for the startup micro-bench (default 1000). */
  benchIterations?: number;
  /** Custom step function for the micro-bench (primarily for unit tests). */
  benchFn?: () => void;
  /** Custom opt-in client factory (primarily for unit tests). */
  createClient?: (digest: unknown) => DecisionDualClient | undefined;
  /** Bypass the 5-minute session cache. */
  forceRefresh?: boolean;
}

export interface RoutedDecisionOutcome<R extends DecisionResult = DecisionResult> {
  engine: 'wasm' | 'typescript';
  reason: string;
  engineVersion?: string;
  result: R;
}

/** Session memoization TTL: 5 minutes (mirrors `slmPreflight.ts:92`). */
const CACHE_TTL_MS = 5 * 60 * 1000;

/** Numeric parity tolerance for shadow-mode float comparisons. */
const SHADOW_FLOAT_TOLERANCE = 1e-5;

interface CacheEntry {
  decision: EngineDecision;
  client?: DecisionDualClient;
  expiresAt: number;
}

const decisionCache = new Map<DecisionKernel, CacheEntry>();

function readEnv(key: string): unknown {
  const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
  return env ? env[key] : undefined;
}

/**
 * True when shadow mode is enabled (`VITE_ENGINE_SHADOW === '1'`).
 * In shadow mode, WASM runs alongside TypeScript for parity telemetry without
 * changing the returned decision.
 */
export function isShadowModeEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  return readEnv('VITE_ENGINE_SHADOW') === '1';
}

function evaluateEntry(
  kernel: DecisionKernel,
  options: EngineRouterOptions = {},
): CacheEntry {
  const now = Date.now();
  const cached = decisionCache.get(kernel);
  if (!options.forceRefresh && cached && cached.expiresAt > now) {
    return cached;
  }

  const store = (
    decision: EngineDecision,
    client?: DecisionDualClient,
  ): CacheEntry => {
    const entry: CacheEntry = {
      decision,
      client,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
    decisionCache.set(kernel, entry);
    return entry;
  };

  // 1. WebAssembly capability check.
  const wasmStatus = probeWasmSupport();
  if (wasmStatus !== 'ok') {
    return store({ engine: 'typescript', reason: wasmStatus });
  }

  // 2. Release digest check (never read from query params).
  const digest =
    options.digest !== undefined
      ? options.digest
      : readEnv('VITE_DECISION_WASM_SHA256');
  if (!isValidWasmDigest(digest)) {
    return store({ engine: 'typescript', reason: 'digest_not_configured' });
  }

  // 3. Device memory check (fail-soft when API is unavailable).
  const deviceMemoryGb = probeDeviceMemory();
  if (deviceMemoryGb !== null && deviceMemoryGb < MIN_DEVICE_MEMORY_GB) {
    return store({ engine: 'typescript', reason: 'memory_low' });
  }

  // 4. Core count (informational only; never blocks).
  void probeHardwareConcurrency();

  // 5. Startup micro-bench (1000 iterations against budgetNsPerCall).
  const budgetNs = options.budgetNsPerCall ?? DEFAULT_BUDGET_NS_PER_CALL;
  const iterations = options.benchIterations ?? DEFAULT_BENCH_ITERATIONS;
  const bench = runStartupMicroBench(iterations, options.benchFn);
  if (!bench.ok) {
    return store({ engine: 'typescript', reason: bench.reason });
  }
  if (bench.nsPerCall > budgetNs) {
    return store({ engine: 'typescript', reason: 'bench_slow' });
  }

  // 8. Build opt-in client for the configured digest.
  const factory = options.createClient ?? createOptInDecisionClient;
  let client: DecisionDualClient | undefined;
  try {
    client = factory(digest);
  } catch {
    client = undefined;
  }
  if (!client) {
    return store({ engine: 'typescript', reason: 'optin_unavailable' });
  }

  return store(
    { engine: 'wasm', reason: 'wasm_selected', engineVersion: digest },
    client,
  );
}

/**
 * Decide which engine (`wasm` or `typescript`) should serve `kernel` on this
 * device. Memoized for 5 minutes per session.
 */
export function decideEngine(
  kernel: DecisionKernel,
  options?: EngineRouterOptions,
): EngineDecision {
  return evaluateEntry(kernel, options).decision;
}

/**
 * Async variant of `decideEngine` for callers that await engine resolution.
 */
export function decideEngineAsync(
  kernel: DecisionKernel,
  options?: EngineRouterOptions,
): Promise<EngineDecision> {
  return Promise.resolve(decideEngine(kernel, options));
}

/**
 * Return the memoized opt-in `DecisionDualClient` when `decideEngine(kernel)`
 * selected `wasm`, or `undefined` when TypeScript is active.
 */
export function getDecisionClient(
  kernel: DecisionKernel,
  options?: EngineRouterOptions,
): DecisionDualClient | undefined {
  const entry = evaluateEntry(kernel, options);
  return entry.decision.engine === 'wasm' ? entry.client : undefined;
}

/**
 * Compare WASM and TypeScript decision results under the parity contract:
 * exact match on severity/level/reasons and `<= 1e-5` tolerance on floats.
 */
export function compareDecisionResults(
  wasm: DecisionResult,
  ts: DecisionResult,
  floatTolerance: number = SHADOW_FLOAT_TOLERANCE,
): boolean {
  if (wasm.kernel !== ts.kernel) return false;
  if (wasm.kernel === 'heart-rate' && ts.kernel === 'heart-rate') {
    if (wasm.severity !== ts.severity) return false;
    if (wasm.window.length !== ts.window.length) return false;
    for (let i = 0; i < wasm.window.length; i += 1) {
      if (Math.abs(wasm.window[i].bpm - ts.window[i].bpm) > floatTolerance) {
        return false;
      }
      if (Math.abs(wasm.window[i].atMs - ts.window[i].atMs) > floatTolerance) {
        return false;
      }
    }
    return true;
  }
  if (wasm.kernel === 'man-down' && ts.kernel === 'man-down') {
    if (wasm.level !== ts.level) return false;
    if (wasm.reasons.length !== ts.reasons.length) return false;
    for (let i = 0; i < wasm.reasons.length; i += 1) {
      if (wasm.reasons[i] !== ts.reasons[i]) return false;
    }
    return true;
  }
  return false;
}

/**
 * Log a shadow-mode parity divergence without mutating or overriding the
 * primary decision.
 */
export function reportShadowIfDivergent(
  kernel: DecisionKernel,
  wasm: DecisionResult,
  ts: DecisionResult,
): boolean {
  const matches = compareDecisionResults(wasm, ts);
  if (!matches) {
    logger.warn('engineRouter: shadow divergence', { kernel, wasm, ts });
  }
  return matches;
}

function runTypeScriptKernel(request: DecisionRequest): DecisionResult {
  if (request.kernel === 'heart-rate') {
    const verdict = evaluateHeartRateWindow(
      request.window,
      request.sample,
      request.options ?? DEFAULT_HR_WINDOW_OPTIONS,
    );
    const res: HeartRateResult = {
      kernel: 'heart-rate',
      severity: verdict.severity,
      window: verdict.window,
    };
    return res;
  }
  const readings: SensorReading[] = request.events.map((e, i) => ({
    readingId: `router-${i}`,
    kind: e.kind,
    workerUid: request.scope?.workerUid ?? 'decision-worker',
    projectId: request.scope?.projectId ?? 'decision-project',
    severity: e.severity,
    at: new Date(e.atMs).toISOString(),
  }));
  const { level, reasons } = evaluateManDownEvidence(
    readings,
    new Date(request.nowMs),
    {
      ...(request.scope?.workerUid ? { workerUid: request.scope.workerUid } : {}),
      ...(request.scope?.projectId ? { projectId: request.scope.projectId } : {}),
    },
  );
  const res: ManDownResult = {
    kernel: 'man-down',
    level,
    reasons,
  };
  return res;
}

/**
 * Evaluate a decision request using the routed engine, running shadow parity
 * comparison when `VITE_ENGINE_SHADOW === '1'` without altering the decision.
 */
export async function evaluateDecisionWithRouter(
  request: DecisionRequest,
  opts: {
    signal: AbortSignal;
    routerOptions?: EngineRouterOptions;
    runTypeScript?: () => DecisionResult;
  },
): Promise<RoutedDecisionOutcome> {
  const entry = evaluateEntry(request.kernel, opts.routerOptions);
  const runTs = opts.runTypeScript ?? (() => runTypeScriptKernel(request));

  if (entry.decision.engine === 'wasm' && entry.client) {
    try {
      const outcome = await entry.client.evaluate(request, {
        signal: opts.signal,
      });
      if (
        isShadowModeEnabled(opts.routerOptions?.shadow) &&
        outcome.engine === 'wasm'
      ) {
        const tsResult = runTs();
        reportShadowIfDivergent(request.kernel, outcome.result, tsResult);
      }
      return {
        engine: outcome.engine,
        reason: outcome.fallbackReason ?? entry.decision.reason,
        engineVersion: outcome.engineVersion,
        result: outcome.result,
      };
    } catch (err) {
      if (opts.signal.aborted) {
        throw err;
      }
      return {
        engine: 'typescript',
        reason: 'wasm_eval_failed',
        result: runTs(),
      };
    }
  }

  return {
    engine: 'typescript',
    reason: entry.decision.reason,
    result: runTs(),
  };
}

/**
 * Clear memoized per-kernel decisions and clients. Tests call this between
 * cases so each scenario observes a fresh evaluation.
 */
export function __resetEngineRouterForTests(): void {
  decisionCache.clear();
}

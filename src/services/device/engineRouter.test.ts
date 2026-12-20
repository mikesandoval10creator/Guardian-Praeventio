// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../utils/logger';
import { createDecisionDualClient } from '../../workers/decisionWasmClient';
import type { DecisionDualClient } from '../../workers/decisionWasmClient';
import type { HeartRateRequest, HeartRateResult } from '../../workers/decisionWasmProtocol';
import {
  __resetEngineRouterForTests,
  compareDecisionResults,
  decideEngine,
  decideEngineAsync,
  evaluateDecisionWithRouter,
} from './engineRouter';

const VALID_DIGEST = 'a'.repeat(64);

function makeFakeClient(result: HeartRateResult): DecisionDualClient {
  const worker = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: Event) => void) | null,
    terminate: vi.fn(),
    postMessage: vi.fn(() => {
      queueMicrotask(() => {
        worker.onmessage?.({
          data: { type: 'done', result },
        } as MessageEvent);
      });
    }),
  };
  return createDecisionDualClient({
    wasmEnabled: true,
    createWasmWorker: () => worker as unknown as Worker,
    engineVersions: { wasm: VALID_DIGEST },
  });
}

function setDeviceMemory(value: number | undefined): void {
  Object.defineProperty(navigator, 'deviceMemory', {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  __resetEngineRouterForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setDeviceMemory(undefined);
});

describe('engineRouter', () => {
  it('(a) selects wasm with engineVersion when WASM is available and wins the micro-bench', async () => {
    setDeviceMemory(4);
    const clientFactory = vi.fn(() =>
      makeFakeClient({
        kernel: 'heart-rate',
        severity: 'info',
        window: [],
      }),
    );

    const decision = decideEngine('heart-rate', {
      digest: VALID_DIGEST,
      budgetNsPerCall: 10_000_000,
      benchFn: () => {},
      createClient: clientFactory,
    });

    expect(decision).toEqual({
      engine: 'wasm',
      reason: 'wasm_selected',
      engineVersion: VALID_DIGEST,
    });
    expect(clientFactory).toHaveBeenCalledExactlyOnceWith(VALID_DIGEST);

    const asyncDecision = await decideEngineAsync('heart-rate');
    expect(asyncDecision).toEqual(decision);
  });

  it('(b) falls back to typescript with memory_low when deviceMemory is 0.5, and fail-softs when absent', () => {
    const clientFactory = vi.fn(() =>
      makeFakeClient({ kernel: 'heart-rate', severity: 'info', window: [] }),
    );

    setDeviceMemory(0.5);
    const lowMem = decideEngine('heart-rate', {
      digest: VALID_DIGEST,
      budgetNsPerCall: 10_000_000,
      benchFn: () => {},
      createClient: clientFactory,
    });
    expect(lowMem).toEqual({
      engine: 'typescript',
      reason: 'memory_low',
    });
    expect(clientFactory).not.toHaveBeenCalled();

    // Absent deviceMemory must NOT block (fail-soft, same as slmPreflight).
    __resetEngineRouterForTests();
    setDeviceMemory(undefined);
    const missingMem = decideEngine('heart-rate', {
      digest: VALID_DIGEST,
      budgetNsPerCall: 10_000_000,
      benchFn: () => {},
      createClient: clientFactory,
    });
    expect(missingMem).toEqual({
      engine: 'wasm',
      reason: 'wasm_selected',
      engineVersion: VALID_DIGEST,
    });
    expect(clientFactory).toHaveBeenCalledOnce();
  });

  it('(c) returns typescript with wasm_unavailable when WebAssembly is undefined', () => {
    vi.stubGlobal('WebAssembly', undefined);
    const decision = decideEngine('man-down', {
      digest: VALID_DIGEST,
    });
    expect(decision).toEqual({
      engine: 'typescript',
      reason: 'wasm_unavailable',
    });
  });

  it('(c.2) returns typescript with wasm_unsupported when WebAssembly.validate returns false', () => {
    vi.stubGlobal('WebAssembly', {
      validate: () => false,
    });
    const decision = decideEngine('man-down', {
      digest: VALID_DIGEST,
    });
    expect(decision).toEqual({
      engine: 'typescript',
      reason: 'wasm_unsupported',
    });
  });

  it('(d) returns typescript with bench_slow when micro-bench exceeds budget and bench_failed when it throws', () => {
    let tick = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => {
      const current = tick;
      tick += 100; // 100ms for 1000 iterations => 100_000 ns/call > 50_000 ns budget
      return current;
    });

    const slow = decideEngine('heart-rate', {
      digest: VALID_DIGEST,
      budgetNsPerCall: 50_000,
      benchFn: () => {},
    });
    expect(slow).toEqual({
      engine: 'typescript',
      reason: 'bench_slow',
    });

    __resetEngineRouterForTests();
    const failed = decideEngine('heart-rate', {
      digest: VALID_DIGEST,
      benchFn: () => {
        throw new Error('boom');
      },
    });
    expect(failed).toEqual({
      engine: 'typescript',
      reason: 'bench_failed',
    });
  });

  it('(e) shadow mode logs divergence (wasm info vs TS critical) and does NOT alter the decision', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const wasmResult: HeartRateResult = {
      kernel: 'heart-rate',
      severity: 'info',
      window: [{ atMs: 1_700_000_000_000, bpm: 195 }],
    };

    const req: HeartRateRequest = {
      kernel: 'heart-rate',
      window: [],
      sample: { atMs: 1_700_000_000_000, bpm: 195 }, // TS evaluates this as 'critical'
      options: {
        windowMs: 60_000,
        minConfirmations: 3,
        elevatedAboveBpm: 120,
        criticalAboveBpm: 180,
      },
    };

    const outcome = await evaluateDecisionWithRouter(req, {
      signal: new AbortController().signal,
      routerOptions: {
        digest: VALID_DIGEST,
        shadow: true,
        budgetNsPerCall: 10_000_000,
        benchFn: () => {},
        createClient: () => makeFakeClient(wasmResult),
      },
    });

    // Decision is NOT changed by shadow mode.
    expect(outcome.engine).toBe('wasm');
    expect(outcome.engineVersion).toBe(VALID_DIGEST);
    expect(outcome.result).toEqual(wasmResult);

    // Divergence is logged with both results.
    expect(warnSpy).toHaveBeenCalledWith(
      'engineRouter: shadow divergence',
      expect.objectContaining({
        kernel: 'heart-rate',
        wasm: wasmResult,
        ts: expect.objectContaining({
          kernel: 'heart-rate',
          severity: 'critical',
        }),
      }),
    );
  });

  it('(e.2) compareDecisionResults respects 1e-5 float tolerance and exact severity', () => {
    const a: HeartRateResult = {
      kernel: 'heart-rate',
      severity: 'warning',
      window: [{ atMs: 1000, bpm: 125.000001 }],
    };
    const b: HeartRateResult = {
      kernel: 'heart-rate',
      severity: 'warning',
      window: [{ atMs: 1000, bpm: 125.000005 }],
    };
    expect(compareDecisionResults(a, b)).toBe(true);

    const drifted: HeartRateResult = {
      kernel: 'heart-rate',
      severity: 'warning',
      window: [{ atMs: 1000, bpm: 125.01 }],
    };
    expect(compareDecisionResults(a, drifted)).toBe(false);
  });

  it('(f) makes 0 wasm calls and returns typescript when VITE_DECISION_WASM_SHA256 is absent', () => {
    vi.stubEnv('VITE_DECISION_WASM_SHA256', '');
    const clientFactory = vi.fn();

    const decision = decideEngine('heart-rate', {
      createClient: clientFactory,
    });

    expect(decision).toEqual({
      engine: 'typescript',
      reason: 'digest_not_configured',
    });
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it('(g) __resetEngineRouterForTests() clears the session cache', () => {
    const benchFn = vi.fn();
    const clientFactory = vi.fn(() =>
      makeFakeClient({ kernel: 'heart-rate', severity: 'info', window: [] }),
    );

    decideEngine('heart-rate', {
      digest: VALID_DIGEST,
      budgetNsPerCall: 10_000_000,
      benchIterations: 10,
      benchFn,
      createClient: clientFactory,
    });
    expect(benchFn).toHaveBeenCalledTimes(10);

    // Cached call: bench does not re-run.
    decideEngine('heart-rate', {
      digest: VALID_DIGEST,
      budgetNsPerCall: 10_000_000,
      benchIterations: 10,
      benchFn,
      createClient: clientFactory,
    });
    expect(benchFn).toHaveBeenCalledTimes(10);

    // After reset: bench runs again.
    __resetEngineRouterForTests();
    decideEngine('heart-rate', {
      digest: VALID_DIGEST,
      budgetNsPerCall: 10_000_000,
      benchIterations: 10,
      benchFn,
      createClient: clientFactory,
    });
    expect(benchFn).toHaveBeenCalledTimes(20);
  });

  it('falls back to typescript with optin_unavailable when createClient returns undefined', () => {
    const decision = decideEngine('man-down', {
      digest: VALID_DIGEST,
      budgetNsPerCall: 10_000_000,
      benchFn: () => {},
      createClient: () => undefined,
    });
    expect(decision).toEqual({
      engine: 'typescript',
      reason: 'optin_unavailable',
    });
  });
});

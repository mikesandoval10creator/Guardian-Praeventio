// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../utils/logger';
import * as decisionWasmOptIn from '../../workers/decisionWasmOptIn';
import type { HeartRateResult } from '../../workers/decisionWasmProtocol';
import {
  __resetEngineRouterForTests,
  decideEngine,
  decideEngineAsync,
  observeShadowComparison,
} from './engineRouter';

const VALID_DIGEST = 'a'.repeat(64);

function setDeviceMemory(value: number | undefined): void {
  Object.defineProperty(navigator, 'deviceMemory', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('engineRouter', () => {
  beforeEach(() => {
    __resetEngineRouterForTests();
    setDeviceMemory(4);
    vi.stubEnv('VITE_DECISION_WASM_SHA256', VALID_DIGEST);
    vi.stubEnv('VITE_ENGINE_SHADOW', '');
  });

  afterEach(() => {
    __resetEngineRouterForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('(a) selects wasm with engineVersion when WASM is available, digest is set, and bench passes', async () => {
    const syncDecision = decideEngine('heart-rate');
    expect(syncDecision).toEqual({
      engine: 'wasm',
      reason: 'wasm_ready',
      engineVersion: VALID_DIGEST,
    });

    const asyncDecision = await decideEngineAsync('heart-rate');
    expect(asyncDecision).toEqual(syncDecision);
  });

  it('(b) falls back to typescript with memory_low when deviceMemory is 0.5, but does not block when absent', () => {
    setDeviceMemory(0.5);
    const lowMem = decideEngine('heart-rate');
    expect(lowMem.engine).toBe('typescript');
    expect(lowMem.reason).toBe('memory_low');
    expect(lowMem.engineVersion).toBeUndefined();

    __resetEngineRouterForTests();
    setDeviceMemory(undefined);
    const absentMem = decideEngine('heart-rate');
    expect(absentMem).toEqual({
      engine: 'wasm',
      reason: 'wasm_ready',
      engineVersion: VALID_DIGEST,
    });
  });

  it('(c) returns typescript with wasm_unavailable when WebAssembly is undefined', () => {
    vi.stubGlobal('WebAssembly', undefined);
    const decision = decideEngine('man-down');
    expect(decision).toEqual({
      engine: 'typescript',
      reason: 'wasm_unavailable',
    });
  });

  it('(c2) returns typescript with wasm_unsupported when WebAssembly.validate returns false', () => {
    vi.stubGlobal('WebAssembly', { validate: vi.fn(() => false) });
    const decision = decideEngine('man-down');
    expect(decision).toEqual({
      engine: 'typescript',
      reason: 'wasm_unsupported',
    });
  });

  it('(d) returns typescript with bench_slow when micro-bench exceeds budget and bench_failed when it throws', () => {
    let tick = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => {
      // 1000 iterations taking 100ms => 100_000 ns/call > 50_000 ns/call budget.
      const value = tick === 0 ? 10 : 110;
      tick += 1;
      return value;
    });

    const slow = decideEngine('heart-rate');
    expect(slow).toEqual({
      engine: 'typescript',
      reason: 'bench_slow',
    });

    __resetEngineRouterForTests();
    vi.restoreAllMocks();

    const failed = decideEngine('heart-rate', {
      benchFn: () => {
        throw new Error('simulated bench crash');
      },
    });
    expect(failed).toEqual({
      engine: 'typescript',
      reason: 'bench_failed',
    });
  });

  it('(e) shadow mode logs divergence when wasm and TS disagree without changing the returned decision', () => {
    vi.stubEnv('VITE_ENGINE_SHADOW', '1');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const wasmResult: HeartRateResult = {
      kernel: 'heart-rate',
      severity: 'info',
      window: [{ atMs: 1_700_000_000_000, bpm: 130 }],
    };
    const tsResult: HeartRateResult = {
      kernel: 'heart-rate',
      severity: 'critical',
      window: [{ atMs: 1_700_000_000_000, bpm: 130 }],
    };

    const returned = observeShadowComparison('heart-rate', wasmResult, tsResult);
    expect(returned).toBe(wasmResult);
    expect(returned.severity).toBe('info');
    expect(warnSpy).toHaveBeenCalledWith('engineRouter: shadow divergence', {
      kernel: 'heart-rate',
      wasm: wasmResult,
      ts: tsResult,
    });
  });

  it('(e2) shadow mode stays silent when wasm and TS match within 1e-5 float tolerance', () => {
    vi.stubEnv('VITE_ENGINE_SHADOW', '1');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const wasmResult: HeartRateResult = {
      kernel: 'heart-rate',
      severity: 'warning',
      window: [{ atMs: 1_700_000_000_000, bpm: 130.000001 }],
    };
    const tsResult: HeartRateResult = {
      kernel: 'heart-rate',
      severity: 'warning',
      window: [{ atMs: 1_700_000_000_000, bpm: 130.0 }],
    };

    const returned = observeShadowComparison('heart-rate', wasmResult, tsResult);
    expect(returned).toBe(wasmResult);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('(f) makes zero wasm opt-in calls and returns typescript when VITE_DECISION_WASM_SHA256 is absent', () => {
    vi.stubEnv('VITE_DECISION_WASM_SHA256', '');
    const optInSpy = vi.spyOn(decisionWasmOptIn, 'createOptInDecisionClient');

    const decision = decideEngine('heart-rate');
    expect(decision).toEqual({
      engine: 'typescript',
      reason: 'digest_not_configured',
    });
    expect(optInSpy).not.toHaveBeenCalled();
  });

  it('(g) memoizes decisions per kernel and __resetEngineRouterForTests clears the cache', () => {
    const first = decideEngine('heart-rate');
    expect(first.engine).toBe('wasm');

    // Mutate environment: cached result must persist until reset.
    setDeviceMemory(0.5);
    const cached = decideEngine('heart-rate');
    expect(cached).toEqual(first);

    __resetEngineRouterForTests();
    const afterReset = decideEngine('heart-rate');
    expect(afterReset).toEqual({
      engine: 'typescript',
      reason: 'memory_low',
    });
  });

  it('falls back to typescript with optin_unavailable if opt-in client returns undefined', () => {
    vi.spyOn(decisionWasmOptIn, 'createOptInDecisionClient').mockReturnValue(undefined);
    const decision = decideEngine('man-down');
    expect(decision).toEqual({
      engine: 'typescript',
      reason: 'optin_unavailable',
    });
  });
});

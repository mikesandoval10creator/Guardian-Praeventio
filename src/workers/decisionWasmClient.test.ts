import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDecisionDualClient } from './decisionWasmClient';
import { createOptInDecisionClient } from './decisionWasmOptIn';
import type { HeartRateRequest } from './decisionWasmProtocol';

const digest = 'b'.repeat(64);

const hrRequest: HeartRateRequest = {
  kernel: 'heart-rate',
  window: [
    { atMs: 1_700_000_000_000, bpm: 130 },
    { atMs: 1_700_000_010_000, bpm: 132 },
  ],
  sample: { atMs: 1_700_000_020_000, bpm: 135 },
  options: { windowMs: 60_000, minConfirmations: 3, elevatedAboveBpm: 120, criticalAboveBpm: 180 },
};

class Transport {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  terminate = vi.fn();
  postMessage = vi.fn((_message: unknown) =>
    queueMicrotask(() =>
      this.onmessage?.({
        data: {
          type: 'done',
          result: {
            kernel: 'heart-rate',
            severity: 'warning',
            window: [
              { atMs: 1_700_000_000_000, bpm: 130 },
              { atMs: 1_700_000_010_000, bpm: 132 },
              { atMs: 1_700_000_020_000, bpm: 135 },
            ],
          },
        },
      } as MessageEvent),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('decision dual client', () => {
  it('returns engine wasm with the digest version when the worker answers', async () => {
    const t = new Transport();
    const c = createDecisionDualClient({
      wasmEnabled: true,
      createWasmWorker: () => t as unknown as Worker,
      engineVersions: { wasm: digest },
    });
    const r = await c.evaluate(hrRequest, { signal: new AbortController().signal });
    expect(r.engine).toBe('wasm');
    expect(r.engineVersion).toBe(digest);
    expect(r.result).toMatchObject({ kernel: 'heart-rate', severity: 'warning' });
    expect(t.terminate).toHaveBeenCalledOnce();
  });

  it('uses the TypeScript kernel with no wasm call when the digest is absent', async () => {
    const wasm = vi.fn();
    const c = createDecisionDualClient({ wasmEnabled: false, createWasmWorker: wasm });
    const r = await c.evaluate(hrRequest, { signal: new AbortController().signal });
    expect(r.engine).toBe('typescript');
    expect(r.fallbackReason).toBeUndefined();
    expect(wasm).not.toHaveBeenCalled();
    expect(r.result).toMatchObject({ kernel: 'heart-rate', severity: 'warning' });
  });

  it('falls back to TypeScript when integrity fails (module unavailable)', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    const c = createOptInDecisionClient(digest)!;
    const r = await c.evaluate(hrRequest, { signal: new AbortController().signal });
    expect(r.engine).toBe('typescript');
    expect(r.fallbackReason).toBe('decision_module_unavailable');
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `/assets/decision-core-${digest}.wasm`,
      expect.objectContaining({
        mode: 'same-origin',
        credentials: 'omit',
        redirect: 'error',
        integrity: expect.stringMatching(/^sha256-/),
      }),
    );
  });

  it('falls back when the deadline expires and terminates the worker', async () => {
    vi.useFakeTimers();
    const hanging = {
      onmessage: null as ((e: MessageEvent) => void) | null,
      onerror: null as ((e: Event) => void) | null,
      terminate: vi.fn(),
      postMessage: vi.fn(),
    };
    const c = createDecisionDualClient({
      wasmEnabled: true,
      wasmDeadlineMs: 100,
      createWasmWorker: () => hanging as unknown as Worker,
    });
    const p = c.evaluate(hrRequest, { signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(150);
    const r = await p;
    expect(r.engine).toBe('typescript');
    expect(r.fallbackReason).toBe('decision_deadline');
    expect(hanging.terminate).toHaveBeenCalled();
  });

  it('abort does not leave a hung worker and releases the busy slot', async () => {
    const hanging = {
      onmessage: null as ((e: MessageEvent) => void) | null,
      onerror: null as ((e: Event) => void) | null,
      terminate: vi.fn(),
      postMessage: vi.fn(),
    };
    const c = createDecisionDualClient({
      wasmEnabled: true,
      createWasmWorker: () => hanging as unknown as Worker,
    });
    const ac = new AbortController();
    const p = c.evaluate(hrRequest, { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow(/cancelled/i);
    expect(hanging.terminate).toHaveBeenCalled();
    // Slot released: a new request is accepted.
    const c2 = createDecisionDualClient({ wasmEnabled: false });
    const r = await c2.evaluate(hrRequest, { signal: new AbortController().signal });
    expect(r.engine).toBe('typescript');
  });

  it('rejects invalid worker output (fails closed to TS)', async () => {
    const bad = {
      onmessage: null as ((e: MessageEvent) => void) | null,
      onerror: null as ((e: Event) => void) | null,
      terminate: vi.fn(),
      postMessage: vi.fn(() =>
        queueMicrotask(() =>
          bad.onmessage?.({
            data: { type: 'done', result: { kernel: 'heart-rate', severity: 'warning', window: [{ atMs: 'x', bpm: NaN }] } },
          } as MessageEvent),
        ),
      ),
    };
    const c = createDecisionDualClient({
      wasmEnabled: true,
      createWasmWorker: () => bad as unknown as Worker,
    });
    const r = await c.evaluate(hrRequest, { signal: new AbortController().signal });
    expect(r.engine).toBe('typescript');
    expect(r.fallbackReason).toBe('decision_invalid_output');
  });
});

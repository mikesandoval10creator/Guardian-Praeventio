// Audit-2026-12-15 P1 — Offline Storage Quota Manager unit tests:
//   1. `isQuotaExceededError` duck-typing (DOMException, code 22/1014, NS_ERROR, non-quota, null/string).
//   2. `writeWithQuotaGuard('vital')`: persistent quota -> rejects with `StorageQuotaError`,
//      fires `onQuotaExceeded`, sets `getQuotaPressure().saturated = true`.
//   3. `writeWithQuotaGuard('disposable')`: succeeds on retry after eviction; if still full,
//      tolerates failure without throwing or marking saturated.
//   4. Priority eviction order: `praeventio-slm/models` (order 0) evicted first; none of
//      `NEVER_EVICT` are ever touched; explicit veto test even if a `NEVER_EVICT` key is
//      injected at order -1.
//   5. `subscribeQuotaPressure` / `clearQuotaPressure` observable notifications.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  EVICTION_ORDER,
  NEVER_EVICT,
  StorageQuotaError,
  clearQuotaPressure,
  evictDisposable,
  getQuotaPressure,
  isQuotaExceededError,
  subscribeQuotaPressure,
  writeWithQuotaGuard,
  __resetQuotaManagerForTests,
  __setEvictStoreForTests,
} from './quotaManager';

vi.mock('../../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function makeQuotaErr(): Error {
  const err = new Error('The quota has been exceeded.');
  err.name = 'QuotaExceededError';
  return err;
}

beforeEach(() => {
  __resetQuotaManagerForTests();
});

afterEach(() => {
  __resetQuotaManagerForTests();
});

describe('isQuotaExceededError', () => {
  it('detects DOMException QuotaExceededError, Firefox legacy name, and codes 22/1014', () => {
    expect(isQuotaExceededError(new DOMException('full', 'QuotaExceededError'))).toBe(true);
    expect(isQuotaExceededError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError({ code: 1014 })).toBe(true);
  });

  it('returns false without throwing on regular errors, null, undefined or primitives', () => {
    expect(isQuotaExceededError(new Error('boom'))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);
    expect(isQuotaExceededError(undefined)).toBe(false);
    expect(isQuotaExceededError('QuotaExceededError')).toBe(false);
    expect(isQuotaExceededError(22)).toBe(false);
  });
});

describe('evictDisposable — priority order & NEVER_EVICT veto', () => {
  it('evicts praeventio-slm/models first (order 0) and never touches any NEVER_EVICT store', async () => {
    const evictedCalls: string[] = [];
    __setEvictStoreForTests(async (key) => {
      evictedCalls.push(key);
      return true;
    });

    const evicted = await evictDisposable({ requestingTier: 'vital' });
    expect(evicted[0]).toBe('praeventio-slm/models');
    expect(evicted).toEqual(EVICTION_ORDER.map((e) => e.key));
    for (const key of evictedCalls) {
      expect(NEVER_EVICT.has(key)).toBe(false);
    }
  });

  it('strictly vetoes NEVER_EVICT keys even when passed at order -1', async () => {
    const evictedCalls: string[] = [];
    __setEvictStoreForTests(async (key) => {
      evictedCalls.push(key);
      return true;
    });

    await evictDisposable({
      requestingTier: 'vital',
      targets: [
        { key: 'praeventio:sos-outbox:v1', tier: 'disposable', order: -1 },
        { key: 'praeventio-device-kek', tier: 'disposable', order: 0 },
        { key: 'praeventio-slm/offline_sessions', tier: 'disposable', order: 1 },
        { key: 'praeventio-slm/models', tier: 'disposable', order: 2 },
      ],
    });

    expect(evictedCalls).toEqual(['praeventio-slm/models']);
  });
});

describe('writeWithQuotaGuard & quotaPressure observable', () => {
  it('tier vital: retries once after eviction, then throws StorageQuotaError and sets saturated=true', async () => {
    const evicted: string[] = [];
    __setEvictStoreForTests(async (key) => {
      evicted.push(key);
      return true;
    });

    const onQuotaExceeded = vi.fn();
    const pressureEvents: Array<{ saturated: boolean; lastKey?: string }> = [];
    const unsubscribe = subscribeQuotaPressure((s) => pressureEvents.push(s));

    const write = vi.fn(async () => {
      throw makeQuotaErr();
    });

    await expect(
      writeWithQuotaGuard('vital', 'praeventio:incident-outbox:v1', write, {
        onQuotaExceeded,
      }),
    ).rejects.toBeInstanceOf(StorageQuotaError);

    expect(write).toHaveBeenCalledTimes(2);
    expect(onQuotaExceeded).toHaveBeenCalledTimes(1);
    expect(evicted[0]).toBe('praeventio-slm/models');
    expect(getQuotaPressure()).toMatchObject({
      saturated: true,
      lastKey: 'praeventio:incident-outbox:v1',
      lastTier: 'vital',
    });
    expect(pressureEvents).toHaveLength(1);

    clearQuotaPressure();
    expect(getQuotaPressure().saturated).toBe(false);
    unsubscribe();
  });

  it('tier disposable: recovers when retry succeeds after eviction, and tolerates persistent quota failure', async () => {
    const evicted: string[] = [];
    __setEvictStoreForTests(async (key) => {
      evicted.push(key);
      return true;
    });

    let attempts = 0;
    const res = await writeWithQuotaGuard('disposable', 'praeventio-encrypted-kv', async () => {
      attempts += 1;
      if (attempts === 1) throw makeQuotaErr();
      return 'saved-after-evict';
    });
    expect(res).toBe('saved-after-evict');
    expect(evicted).toContain('praeventio-slm/models');
    expect(getQuotaPressure().saturated).toBe(false);

    // Persistent quota failure on disposable cache is tolerated without throwing.
    const dropped = await writeWithQuotaGuard('disposable', 'praeventio-encrypted-kv', async () => {
      throw makeQuotaErr();
    });
    expect(dropped).toBeUndefined();
    expect(getQuotaPressure().saturated).toBe(false);
  });

  it('rethrows non-quota errors unchanged without triggering eviction', async () => {
    const evictSpy = vi.fn(async () => true);
    __setEvictStoreForTests(evictSpy);

    await expect(
      writeWithQuotaGuard('vital', 'praeventio:sos-outbox:v1', async () => {
        throw new Error('transaction_aborted');
      }),
    ).rejects.toThrow('transaction_aborted');

    expect(evictSpy).not.toHaveBeenCalled();
    expect(getQuotaPressure().saturated).toBe(false);
  });
});

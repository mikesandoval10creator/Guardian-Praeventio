// Audit-2026-12-15 P1 — QuotaExceededError handling in `encryptedOfflineQueue`:
// Verifies `offline_sessions` is guarded as tier `vital` (user evidence, NEVER
// silently dropped):
//   - triggers eviction of `praeventio-slm/models` first,
//   - retries `db.put` once,
//   - throws typed `StorageQuotaError` with `tier: 'vital'` if still full.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  StorageQuotaError,
  getQuotaPressure,
  __resetQuotaManagerForTests,
  __setEvictStoreForTests,
} from '../offline/quotaManager';

const H = vi.hoisted(() => ({
  putMock: vi.fn(async (..._args: unknown[]) => undefined as unknown),
  getMock: vi.fn(async (..._args: unknown[]) => undefined as unknown),
  getAllMock: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
}));

vi.mock('idb', () => ({
  openDB: vi.fn(async () => ({
    put: (...args: unknown[]) => H.putMock(...args),
    get: (...args: unknown[]) => H.getMock(...args),
    getAll: (...args: unknown[]) => H.getAllMock(...args),
    delete: vi.fn(),
    close: vi.fn(),
  })),
}));

vi.mock('../security/deviceKek', () => ({
  getOrCreateDeviceKek: vi.fn(async () => ({} as CryptoKey)),
  tryGetDeviceKek: vi.fn(async () => ({} as CryptoKey)),
}));

vi.mock('../security/browserEnvelope', () => ({
  encryptEnvelope: vi.fn(async () => ({ v: 1, iv: 'AA', ct: 'BB' })),
  decryptEnvelope: vi.fn(async () => '{}'),
  validateEnvelope: vi.fn(),
}));

vi.mock('./hmac', () => ({
  signPayload: vi.fn(async () => 'sig-1'),
  currentKeyId: vi.fn(async () => 'kid-1'),
}));

vi.mock('../../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  enqueueSession,
  markReconciled,
  __resetEncryptedOfflineQueueForTests,
} from './encryptedOfflineQueue';

beforeEach(() => {
  __resetQuotaManagerForTests();
  __resetEncryptedOfflineQueueForTests();
  H.putMock.mockReset();
  H.getMock.mockReset();
  H.getAllMock.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  __resetQuotaManagerForTests();
  __resetEncryptedOfflineQueueForTests();
});

describe('encryptedOfflineQueue — QuotaExceededError vital guard', () => {
  it('enqueueSession evicts praeventio-slm/models first and throws StorageQuotaError (vital) if retry still hits quota', async () => {
    const evicted: string[] = [];
    __setEvictStoreForTests(async (key) => {
      evicted.push(key);
      return true;
    });

    H.putMock.mockRejectedValue(new DOMException('Disk full', 'QuotaExceededError'));

    await expect(
      enqueueSession(
        { prompt: 'Protocolo LOTO', context: 'mina' } as never,
        { text: 'Bloquear energía cero' } as never,
        { projectId: 'proj-1' },
      ),
    ).rejects.toBeInstanceOf(StorageQuotaError);

    expect(H.putMock).toHaveBeenCalledTimes(2);
    expect(evicted[0]).toBe('praeventio-slm/models');
    expect(getQuotaPressure()).toMatchObject({
      saturated: true,
      lastKey: 'praeventio-slm/offline_sessions',
      lastTier: 'vital',
    });
  });

  it('markReconciled recovers when retry succeeds after eviction', async () => {
    __setEvictStoreForTests(async () => true);
    H.getMock.mockResolvedValueOnce({ id: 'sess-1', reconciled: false });
    H.putMock
      .mockRejectedValueOnce(new DOMException('Disk full', 'QuotaExceededError'))
      .mockResolvedValueOnce(undefined);

    await expect(markReconciled('sess-1')).resolves.toBeUndefined();
    expect(H.putMock).toHaveBeenCalledTimes(2);
  });
});

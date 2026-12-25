// Audit-2026-12-15 P1 — QuotaExceededError handling in `incidentOutbox`:
// Verifies `createIndexedDbIncidentAdapter().saveEntry` runs under tier `vital`:
//   - triggers eviction (praeventio-slm/models first) and retries once,
//   - if retry still hits quota, rejects with `StorageQuotaError` (never silent drop)
//     and marks `getQuotaPressure().saturated === true`.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  StorageQuotaError,
  getQuotaPressure,
  __resetQuotaManagerForTests,
  __setEvictStoreForTests,
} from '../offline/quotaManager';
import type { OutboxEntry } from '../sync/genericOutboxEngine';
import type { IncidentReportPayload } from './incidentOutbox';

const H = vi.hoisted(() => ({
  getMock: vi.fn(),
  updateMock: vi.fn(),
}));

vi.mock('idb-keyval', () => ({
  get: (...args: unknown[]) => H.getMock(...args),
  update: (...args: unknown[]) => H.updateMock(...args),
}));

vi.mock('../../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { createIndexedDbIncidentAdapter } from './incidentOutbox';

const SAMPLE_ENTRY: OutboxEntry<IncidentReportPayload> = {
  event: {
    clientEventId: 'inc-quota-1',
    kind: 'incident',
    priority: 'normal',
    occurredAt: '2026-12-22T12:00:00.000Z',
    payload: {
      id: 'inc-quota-1',
      projectId: 'proj-1',
      incidentType: 'incident',
      severity: 'high',
      description: 'Desprendimiento de roca en galería 3',
      ts: '2026-12-22T12:00:00.000Z',
    },
  },
  queuedAt: '2026-12-22T12:00:00.000Z',
  retryCount: 0,
  nextRetryAt: 0,
};

beforeEach(() => {
  __resetQuotaManagerForTests();
  H.getMock.mockReset().mockResolvedValue([]);
  H.updateMock.mockReset();
});

afterEach(() => {
  __resetQuotaManagerForTests();
});

describe('incidentOutbox — QuotaExceededError vital guard', () => {
  it('evicts disposable stores and rejects with StorageQuotaError (tier vital) when quota remains full', async () => {
    const evicted: string[] = [];
    __setEvictStoreForTests(async (key) => {
      evicted.push(key);
      return true;
    });

    const quotaErr = new DOMException('Storage full', 'QuotaExceededError');
    H.updateMock.mockRejectedValue(quotaErr);

    const adapter = createIndexedDbIncidentAdapter();
    await expect(adapter.saveEntry(SAMPLE_ENTRY)).rejects.toBeInstanceOf(
      StorageQuotaError,
    );

    expect(H.updateMock).toHaveBeenCalledTimes(2);
    expect(evicted[0]).toBe('praeventio-slm/models');
    expect(getQuotaPressure()).toMatchObject({
      saturated: true,
      lastKey: 'praeventio:incident-outbox:v1',
      lastTier: 'vital',
    });
  });

  it('succeeds on retry after evicting disposable stores', async () => {
    __setEvictStoreForTests(async () => true);
    const quotaErr = new DOMException('Storage full', 'QuotaExceededError');
    H.updateMock
      .mockRejectedValueOnce(quotaErr)
      .mockResolvedValueOnce(undefined);

    const adapter = createIndexedDbIncidentAdapter();
    await expect(adapter.saveEntry(SAMPLE_ENTRY)).resolves.toBeUndefined();
    expect(H.updateMock).toHaveBeenCalledTimes(2);
    expect(getQuotaPressure().saturated).toBe(false);
  });
});

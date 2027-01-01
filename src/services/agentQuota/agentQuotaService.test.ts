// SPDX-License-Identifier: MIT
// AgentOS A1 — Unit tests for agentQuotaService.ts.

import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const store = new Map<string, Record<string, unknown>>();

  const makeDocRef = (path: string) => ({
    path,
    id: path.split('/').pop() ?? '',
    get: async () => {
      const data = store.get(path);
      return {
        exists: data !== undefined,
        id: path.split('/').pop() ?? '',
        data: () => data,
      };
    },
    set: async (data: Record<string, unknown>) => {
      store.set(path, { ...data });
    },
    update: async (data: Record<string, unknown>) => {
      const prev = store.get(path);
      if (!prev) throw new Error(`update on missing doc ${path}`);
      const next: Record<string, unknown> = { ...prev };
      for (const [k, v] of Object.entries(data)) {
        if ((v as { __delete?: boolean })?.__delete) delete next[k];
        else next[k] = v;
      }
      store.set(path, next);
    },
    collection: (sub: string) => makeCollection(`${path}/${sub}`),
  });

  const makeCollection = (colPath: string) => ({
    doc: (id: string) => makeDocRef(`${colPath}/${id}`),
    where: (field: string, op: string, value: unknown) => ({
      limit: (n: number) => ({
        get: async () => {
          const docs: Array<{ id: string; data: () => Record<string, unknown> }> = [];
          for (const [path, data] of store.entries()) {
            if (!path.startsWith(`${colPath}/`)) continue;
            if (path.slice(colPath.length + 1).includes('/')) continue;
            if (op === '==' && data[field] === value) {
              docs.push({ id: path.slice(colPath.length + 1), data: () => data });
              if (docs.length >= n) break;
            }
          }
          return { empty: docs.length === 0, docs };
        },
      }),
    }),
  });

  const firestoreInstance = {
    collection: (name: string) => makeCollection(name),
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: ReturnType<typeof makeDocRef>) => Promise<unknown>;
        set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => void;
        update: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => void;
      }) => Promise<T>,
    ): Promise<T> =>
      fn({
        get: (ref) => ref.get(),
        set: (ref, data) => {
          store.set(ref.path, { ...data });
        },
        update: (ref, data) => {
          const prev = store.get(ref.path) ?? {};
          store.set(ref.path, { ...prev, ...data });
        },
      }),
  };

  const FieldValue = {
    serverTimestamp: () => ({ __ts: true }),
    delete: () => ({ __delete: true }),
  };

  return { store, firestoreInstance, FieldValue };
});

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => mocks.firestoreInstance,
  FieldValue: mocks.FieldValue,
}));

vi.mock('../../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  AGENT_KEYS_COLLECTION,
  QUOTA_ALERTS_COLLECTION,
  createAgentKey,
  verifyAgentKey,
  setAgentKeyStatus,
  checkAgentQuotaLimit,
  recordAgentMinuteHit,
  trackAgentUsage,
} from './agentQuotaService.js';
import type { EmailService } from '../email/resendService.js';

beforeEach(() => {
  mocks.store.clear();
});

describe('agentQuotaService', () => {
  it('creates agk_* key storing only salted hash and resolves via verifyAgentKey', async () => {
    const { key, record } = await createAgentKey({
      tenantId: 'tenant-1',
      ownerUid: 'owner-1',
      ownerEmail: 'owner@example.com',
      scopes: ['normativa.search'],
      dailyRequestCap: 10,
      dailyCostUsdCap: 5,
      ratePerMin: 3,
      env: 'test',
    });

    expect(key.startsWith('agk_test_')).toBe(true);
    const stored = mocks.store.get(`${AGENT_KEYS_COLLECTION}/${record.id}`);
    expect(stored).toBeDefined();
    expect(JSON.stringify(stored)).not.toContain(key);
    expect(stored?.keyPrefix).toBe(key.slice(0, 12));

    const verified = await verifyAgentKey(key);
    expect(verified?.id).toBe(record.id);
    expect(verified?.tenantId).toBe('tenant-1');
    expect(await verifyAgentKey('agk_test_wrong')).toBeNull();
    expect(await verifyAgentKey('pk_test_not_agent')).toBeNull();
  });

  it('isolates runaway agent loop by request cap, cost cap, ratePerMin, and pause without affecting sibling agent', async () => {
    const date = '2026-12-31';
    const nowMs = Date.UTC(2026, 11, 31, 12, 0, 0);

    const a1 = await createAgentKey({
      tenantId: 'tenant-1',
      ownerUid: 'owner-1',
      scopes: ['climate.read'],
      dailyRequestCap: 5,
      dailyCostUsdCap: 2,
      ratePerMin: 2,
    });
    const a2 = await createAgentKey({
      tenantId: 'tenant-1',
      ownerUid: 'owner-1',
      scopes: ['climate.read'],
      dailyRequestCap: 5,
      dailyCostUsdCap: 2,
      ratePerMin: 2,
    });

    // Hit per-minute rate limit on agent 1
    await recordAgentMinuteHit(a1.record.id, nowMs);
    await recordAgentMinuteHit(a1.record.id, nowMs);
    const rateBlocked = await checkAgentQuotaLimit(a1.record, { date, nowMs });
    expect(rateBlocked.allowed).toBe(false);
    expect(rateBlocked.reason).toBe('rate_per_min_exceeded');

    // Sibling agent 2 remains completely unaffected
    const a2Check = await checkAgentQuotaLimit(a2.record, { date, nowMs });
    expect(a2Check.allowed).toBe(true);

    // Exhaust cost cap on agent 1
    await trackAgentUsage(a1.record, 1000, 2.0, { date, emailService: null });
    const costBlocked = await checkAgentQuotaLimit(a1.record, { date, nowMs: nowMs + 120_000 });
    expect(costBlocked.allowed).toBe(false);
    expect(costBlocked.reason).toBe('agent_cost_exceeded');

    // Pause agent 2 and verify agent_paused
    await setAgentKeyStatus(a2.record.id, 'paused', 'manual_kill_switch');
    const pausedRecord = await verifyAgentKey(a2.key);
    expect(pausedRecord?.status).toBe('paused');
    const pausedCheck = await checkAgentQuotaLimit(pausedRecord!, { date, nowMs });
    expect(pausedCheck.allowed).toBe(false);
    expect(pausedCheck.reason).toBe('agent_paused');
  });

  it('dispatches 80% and 100% owner alerts (in-app + Resend email) strictly once per day per threshold', async () => {
    const date = '2026-12-31';
    const sendMock = vi.fn().mockResolvedValue({ ok: true, id: 'email-1' });
    const emailService = { send: sendMock } as unknown as EmailService;

    const { record } = await createAgentKey({
      tenantId: 'tenant-1',
      ownerUid: 'owner-1',
      ownerEmail: 'owner@example.com',
      scopes: ['normativa.search'],
      dailyRequestCap: 10,
      dailyCostUsdCap: 10,
      ratePerMin: 20,
    });

    // 7/10 = 70% → no alert
    await trackAgentUsage(record, 100, 0.1, { date, requests: 7, emailService });
    expect(sendMock).not.toHaveBeenCalled();

    // 8/10 = 80% → fires 80% alert ONCE
    await trackAgentUsage(record, 100, 0.1, { date, requests: 1, emailService });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(mocks.store.has(`${QUOTA_ALERTS_COLLECTION}/${record.id}__${date}__80`)).toBe(true);
    expect(
      mocks.store.has(`users/owner-1/notifications/agent-quota-${record.id}-${date}-80`),
    ).toBe(true);

    // 9/10 = 90% → MUST NOT re-send 80% alert
    await trackAgentUsage(record, 100, 0.1, { date, requests: 1, emailService });
    expect(sendMock).toHaveBeenCalledTimes(1);

    // 10/10 = 100% → fires 100% alert ONCE (total 2 emails: 80% + 100%)
    await trackAgentUsage(record, 100, 0.1, { date, requests: 1, emailService });
    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(mocks.store.has(`${QUOTA_ALERTS_COLLECTION}/${record.id}__${date}__100`)).toBe(true);
    expect(
      mocks.store.has(`users/owner-1/notifications/agent-quota-${record.id}-${date}-100`),
    ).toBe(true);

    // 11/10 = 110% → MUST NOT re-send 100% alert
    await trackAgentUsage(record, 100, 0.1, { date, requests: 1, emailService });
    expect(sendMock).toHaveBeenCalledTimes(2);
  });
});

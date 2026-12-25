// Audit-2026-12-15 (P1) — Serialized batch execution, per-invocation dedup,
// and cross-replica atomic claim tests for `setupSystemEngineTrigger`.

import { describe, expect, it, vi } from 'vitest';
import { setupSystemEngineTrigger } from './systemEngineTrigger';

interface DocRef {
  path: string;
}

interface FakeChange {
  type: 'added' | 'modified' | 'removed';
  doc: {
    id: string;
    ref: DocRef;
    data: () => Record<string, unknown>;
  };
}

function makeWellFormedEvent(id: string) {
  return {
    id,
    tenantId: 'tA',
    projectId: 'pA',
    actorUid: 'u1',
    ts: 1_700_000_000_000,
    idempotencyKey: id,
    type: 'fall_detected',
    payload: {
      workerId: 'u1',
      projectId: 'pA',
      confidence: 0.9,
      accelMagnitude: 30,
    },
  };
}

function makeTransactionalFakeDb() {
  const docs = new Map<string, Record<string, unknown>>();
  const listeners: Array<(snap: { docChanges: () => FakeChange[] }) => void> = [];

  const db = {
    collectionGroup: vi.fn((_name: string) => ({
      onSnapshot: vi.fn((onNext: (snap: { docChanges: () => FakeChange[] }) => void) => {
        listeners.push(onNext);
        return () => {};
      }),
    })),
    collection: vi.fn((name: string) => ({
      doc: (id: string): DocRef => ({ path: `${name}/${id}` }),
    })),
    runTransaction: vi.fn(async <T>(fn: (tx: {
      get: (ref: DocRef) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
      create: (ref: DocRef, val: Record<string, unknown>) => void;
      update: (ref: DocRef, patch: Record<string, unknown>) => void;
      delete: (ref: DocRef) => void;
    }) => Promise<T>) => {
      return fn({
        get: async (ref) => {
          const existing = docs.get(ref.path);
          return {
            exists: existing !== undefined,
            data: () => (existing ? { ...existing } : undefined),
          };
        },
        create: (ref, val) => {
          if (docs.has(ref.path)) {
            throw new Error(`ALREADY_EXISTS: ${ref.path}`);
          }
          docs.set(ref.path, { ...val });
        },
        update: (ref, patch) => {
          const cur = docs.get(ref.path) ?? {};
          docs.set(ref.path, { ...cur, ...patch });
        },
        delete: (ref) => {
          docs.delete(ref.path);
        },
      });
    }),
  };

  return {
    db: db as unknown as Parameters<typeof setupSystemEngineTrigger>[0]['db'],
    docs,
    listeners,
    makeChange(id: string): FakeChange {
      const ev = makeWellFormedEvent(id);
      const path = `projects/pA/system_events/${id}`;
      if (!docs.has(path)) docs.set(path, { ...ev });
      return {
        type: 'added',
        doc: {
          id,
          ref: { path },
          data: () => ev,
        },
      };
    },
  };
}

describe('systemEngineTrigger — serialized batches & cross-replica atomic claim', () => {
  it('processes multiple events in the same snapshot strictly in order (serialized, never parallel)', async () => {
    const fake = makeTransactionalFakeDb();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const onEvent = vi.fn(async (ev: { id: string }) => {
      order.push(`start:${ev.id}`);
      if (ev.id === 'ev-1') {
        await firstGate;
      }
      order.push(`end:${ev.id}`);
    });

    setupSystemEngineTrigger({ db: fake.db, onEvent });
    // Skip initial load
    fake.listeners[0]({ docChanges: () => [] });

    fake.listeners[0]({
      docChanges: () => [fake.makeChange('ev-1'), fake.makeChange('ev-2')],
    });

    await vi.waitFor(() => expect(order).toEqual(['start:ev-1']));
    // Second event MUST NOT start while first is still awaiting.
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['start:ev-1']);

    releaseFirst();
    await vi.waitFor(() =>
      expect(order).toEqual(['start:ev-1', 'end:ev-1', 'start:ev-2', 'end:ev-2']),
    );
  });

  it('continues processing subsequent events in the batch when one onEvent throws', async () => {
    const fake = makeTransactionalFakeDb();
    const processed: string[] = [];
    const onEvent = vi.fn(async (ev: { id: string }) => {
      if (ev.id === 'ev-bad') throw new Error('policy_boom');
      processed.push(ev.id);
    });

    setupSystemEngineTrigger({ db: fake.db, onEvent });
    fake.listeners[0]({ docChanges: () => [] });

    fake.listeners[0]({
      docChanges: () => [fake.makeChange('ev-bad'), fake.makeChange('ev-good')],
    });

    await vi.waitFor(() => expect(processed).toEqual(['ev-good']));
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it('cross-replica idempotency: two trigger instances observing the same event invoke onEvent only once', async () => {
    const fake = makeTransactionalFakeDb();
    const onEventReplicaA = vi.fn(async () => undefined);
    const onEventReplicaB = vi.fn(async () => undefined);

    setupSystemEngineTrigger({ db: fake.db, onEvent: onEventReplicaA });
    setupSystemEngineTrigger({ db: fake.db, onEvent: onEventReplicaB });

    // Initial load on both replicas
    fake.listeners[0]({ docChanges: () => [] });
    fake.listeners[1]({ docChanges: () => [] });

    const change = fake.makeChange('ev-shared');
    fake.listeners[0]({ docChanges: () => [change] });
    await vi.waitFor(() => expect(onEventReplicaA).toHaveBeenCalledTimes(1));

    // Replica B receives the exact same event — claim is already completed, so skipped.
    fake.listeners[1]({ docChanges: () => [change] });
    await new Promise((r) => setTimeout(r, 20));
    expect(onEventReplicaB).not.toHaveBeenCalled();
  });

  it('releases the claim when onEvent throws so a retry / second attempt succeeds', async () => {
    const fake = makeTransactionalFakeDb();
    const onEvent = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient_failure'))
      .mockResolvedValueOnce(undefined);

    setupSystemEngineTrigger({ db: fake.db, onEvent });
    fake.listeners[0]({ docChanges: () => [] });

    const change = fake.makeChange('ev-retry');
    fake.listeners[0]({ docChanges: () => [change] });

    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(1));
    // Lease doc was deleted on release so a retry can reclaim it.
    await vi.waitFor(() =>
      expect(fake.docs.has('system_event_claims/ev-retry')).toBe(false),
    );

    // Second attempt succeeds
    fake.listeners[0]({ docChanges: () => [change] });
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(2));
    expect(
      fake.docs.get('projects/pA/system_events/ev-retry')?._systemEventProcessedAt,
    ).toBeDefined();
  });

  it('isolates seenEventIds per invocation so two triggers without shared claim do not contaminate each other', async () => {
    const listenersA: Array<(snap: { docChanges: () => FakeChange[] }) => void> = [];
    const listenersB: Array<(snap: { docChanges: () => FakeChange[] }) => void> = [];

    const makeMinimalDb = (
      bucket: Array<(snap: { docChanges: () => FakeChange[] }) => void>,
    ) =>
      ({
        collectionGroup: () => ({
          onSnapshot: (cb: (snap: { docChanges: () => FakeChange[] }) => void) => {
            bucket.push(cb);
            return () => {};
          },
        }),
      }) as unknown as Parameters<typeof setupSystemEngineTrigger>[0]['db'];

    const onEventA = vi.fn(async () => undefined);
    const onEventB = vi.fn(async () => undefined);

    setupSystemEngineTrigger({ db: makeMinimalDb(listenersA), onEvent: onEventA });
    setupSystemEngineTrigger({ db: makeMinimalDb(listenersB), onEvent: onEventB });

    listenersA[0]({ docChanges: () => [] });
    listenersB[0]({ docChanges: () => [] });

    const ev = makeWellFormedEvent('ev-isolated');
    const change = {
      type: 'added' as const,
      doc: { id: 'ev-isolated', ref: { path: 'p/ev-isolated' }, data: () => ev },
    };

    listenersA[0]({ docChanges: () => [change] });
    await vi.waitFor(() => expect(onEventA).toHaveBeenCalledTimes(1));

    // Independent trigger instance B has its own seenEventIds Set
    listenersB[0]({ docChanges: () => [change] });
    await vi.waitFor(() => expect(onEventB).toHaveBeenCalledTimes(1));
  });
});

import { describe, it, expect, vi } from 'vitest';
import type { Firestore } from 'firebase-admin/firestore';
import {
  DEFAULT_GRACE_PERIOD_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  buildLostHeartbeatMarkerKey,
  evaluateDeviceHeartbeat,
  resolveEffectiveTimeoutMs,
  resolveTimestampMs,
  runCheckLostHeartbeats,
  type IoTDeviceRecord,
  type LostHeartbeatFinding,
} from './checkLostHeartbeats.js';

// ────────────────────────────────────────────────────────────────────────
// Minimal in-memory Firestore fake supporting pagination + transactions
// ────────────────────────────────────────────────────────────────────────

interface FakeTenantSeed {
  id: string;
  devices: Array<{ id: string; data: IoTDeviceRecord }>;
  failScan?: boolean;
}

function buildFakeDb(opts: {
  tenants: FakeTenantSeed[];
  failMarkDeliveredFor?: Set<string>;
}) {
  const docs = new Map<string, Record<string, unknown>>();
  const tenantIds = opts.tenants.map((t) => t.id).sort();
  const failTenants = new Set(opts.tenants.filter((t) => t.failScan).map((t) => t.id));

  for (const t of opts.tenants) {
    docs.set(`tenants/${t.id}`, { id: t.id });
    for (const d of t.devices) {
      docs.set(`tenants/${t.id}/iot_devices/${d.id}`, { ...d.data });
    }
  }

  function makeDocRef(path: string): Record<string, unknown> {
    const id = path.split('/').pop() ?? '';
    return {
      id,
      path,
      async get() {
        const val = docs.get(path);
        return {
          id,
          exists: val !== undefined,
          data: () => (val ? { ...val } : undefined),
          ref: makeDocRef(path),
        };
      },
      async set(data: Record<string, unknown>, setOpts?: { merge?: boolean }) {
        if (
          opts.failMarkDeliveredFor?.has(id) &&
          data.notified === true
        ) {
          throw new Error('simulated_mark_delivered_failure');
        }
        if (setOpts?.merge) {
          const prev = docs.get(path) ?? {};
          docs.set(path, { ...prev, ...data });
        } else {
          docs.set(path, { ...data });
        }
      },
      collection(sub: string) {
        return makeCollection(`${path}/${sub}`);
      },
    };
  }

  interface QueryState {
    basePath: string;
    statusFilter?: string;
    startAfterId?: string;
    limitVal?: number;
  }

  function makeQuery(state: QueryState): Record<string, unknown> {
    return {
      where(field: string, op: string, value: unknown) {
        if (field === 'status' && op === '==') {
          return makeQuery({ ...state, statusFilter: String(value) });
        }
        return makeQuery(state);
      },
      orderBy(_field: string) {
        return makeQuery(state);
      },
      startAfter(docSnap: { id: string }) {
        return makeQuery({ ...state, startAfterId: docSnap.id });
      },
      limit(n: number) {
        return makeQuery({ ...state, limitVal: n });
      },
      async get() {
        if (state.basePath === 'tenants') {
          let ids = [...tenantIds];
          if (state.startAfterId) {
            const idx = ids.indexOf(state.startAfterId);
            ids = idx >= 0 ? ids.slice(idx + 1) : [];
          }
          if (state.limitVal !== undefined) {
            ids = ids.slice(0, state.limitVal);
          }
          return {
            size: ids.length,
            docs: ids.map((id) => ({
              id,
              data: () => ({ id }),
              ref: makeDocRef(`tenants/${id}`),
            })),
          };
        }

        // tenants/{tenantId}/iot_devices
        const match = /^tenants\/([^/]+)\/iot_devices$/.exec(state.basePath);
        if (match) {
          const tenantId = match[1];
          if (failTenants.has(tenantId)) {
            throw new Error(`simulated_tenant_scan_failure:${tenantId}`);
          }
          const prefix = `tenants/${tenantId}/iot_devices/`;
          let entries = Array.from(docs.entries())
            .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
            .map(([k, v]) => ({ id: k.slice(prefix.length), data: v }))
            .sort((a, b) => a.id.localeCompare(b.id));

          if (state.statusFilter !== undefined) {
            entries = entries.filter((e) => e.data.status === state.statusFilter);
          }
          if (state.startAfterId) {
            const idx = entries.findIndex((e) => e.id === state.startAfterId);
            entries = idx >= 0 ? entries.slice(idx + 1) : [];
          }
          if (state.limitVal !== undefined) {
            entries = entries.slice(0, state.limitVal);
          }
          return {
            size: entries.length,
            docs: entries.map((e) => ({
              id: e.id,
              data: () => ({ ...e.data }),
              ref: makeDocRef(`${prefix}${e.id}`),
            })),
          };
        }

        return { size: 0, docs: [] };
      },
    };
  }

  function makeCollection(basePath: string) {
    return {
      doc(id: string) {
        return makeDocRef(`${basePath}/${id}`);
      },
      where(field: string, op: string, value: unknown) {
        return makeQuery({ basePath }).where(field, op, value);
      },
      orderBy(field: string) {
        return makeQuery({ basePath }).orderBy(field);
      },
      limit(n: number) {
        return makeQuery({ basePath }).limit(n);
      },
    };
  }

  const db = {
    collection: (name: string) => makeCollection(name),
    async runTransaction<T>(fn: (tx: Record<string, unknown>) => Promise<T>): Promise<T> {
      const tx = {
        async get(ref: { path: string; id: string }) {
          const val = docs.get(ref.path);
          return {
            id: ref.id,
            exists: val !== undefined,
            data: () => (val ? { ...val } : undefined),
          };
        },
        create(ref: { path: string }, data: Record<string, unknown>) {
          if (docs.has(ref.path)) {
            const err = new Error('ALREADY_EXISTS') as Error & { code: number };
            err.code = 6;
            throw err;
          }
          docs.set(ref.path, { ...data });
        },
        set(ref: { path: string }, data: Record<string, unknown>, setOpts?: { merge?: boolean }) {
          if (setOpts?.merge) {
            const prev = docs.get(ref.path) ?? {};
            docs.set(ref.path, { ...prev, ...data });
          } else {
            docs.set(ref.path, { ...data });
          }
        },
      };
      return fn(tx);
    },
  };

  return { db: db as unknown as Firestore, docs };
}

// ────────────────────────────────────────────────────────────────────────
// Pure unit tests
// ────────────────────────────────────────────────────────────────────────

describe('checkLostHeartbeats — pure evaluation', () => {
  const baseNow = Date.parse('2026-12-31T12:00:00.000Z');

  it('parses ISO, epoch ms, Date, and Firestore Timestamp-like values', () => {
    expect(resolveTimestampMs('2026-12-31T11:55:00.000Z')).toBe(baseNow - 5 * 60_000);
    expect(resolveTimestampMs(baseNow - 60_000)).toBe(baseNow - 60_000);
    expect(resolveTimestampMs(new Date(baseNow - 30_000))).toBe(baseNow - 30_000);
    expect(resolveTimestampMs({ toMillis: () => baseNow - 10_000 })).toBe(baseNow - 10_000);
    expect(resolveTimestampMs({ toDate: () => new Date(baseNow - 20_000) })).toBe(baseNow - 20_000);
    expect(resolveTimestampMs('not-a-date')).toBeNull();
    expect(resolveTimestampMs(null)).toBeNull();
  });

  it('clamps per-device heartbeat timeout overrides within [1m, 24h]', () => {
    expect(resolveEffectiveTimeoutMs(5_000)).toBe(60_000);
    expect(resolveEffectiveTimeoutMs(120_000)).toBe(120_000);
    expect(resolveEffectiveTimeoutMs(999_999_999)).toBe(24 * 60 * 60_000);
    expect(resolveEffectiveTimeoutMs(undefined)).toBe(DEFAULT_HEARTBEAT_TIMEOUT_MS);
  });

  it('marks active device healthy within threshold and lost once stale', () => {
    const fresh = evaluateDeviceHeartbeat(
      { status: 'active', lastHeartbeatAt: new Date(baseNow - 5 * 60_000).toISOString() },
      baseNow,
    );
    expect(fresh.status).toBe('healthy');

    const stale = evaluateDeviceHeartbeat(
      { status: 'active', lastHeartbeatAt: new Date(baseNow - 20 * 60_000).toISOString() },
      baseNow,
    );
    expect(stale).toMatchObject({
      status: 'lost',
      reason: 'heartbeat_stale',
      silentMs: 20 * 60_000,
    });
  });

  it('honors per-device shorter timeout for critical gas sensors', () => {
    const evalRes = evaluateDeviceHeartbeat(
      {
        status: 'active',
        type: 'gas_sensor',
        heartbeatTimeoutMs: 2 * 60_000,
        lastHeartbeatAt: new Date(baseNow - 3 * 60_000).toISOString(),
      },
      baseNow,
    );
    expect(evalRes).toMatchObject({
      status: 'lost',
      reason: 'heartbeat_stale',
      timeoutMs: 2 * 60_000,
      silentMs: 3 * 60_000,
    });
  });

  it('respects grace period for newly registered sensors and alerts after grace expires', () => {
    const inGrace = evaluateDeviceHeartbeat(
      { status: 'active', createdAt: new Date(baseNow - 5 * 60_000).toISOString() },
      baseNow,
    );
    expect(inGrace).toMatchObject({ status: 'healthy', inGracePeriod: true });

    const pastGrace = evaluateDeviceHeartbeat(
      { status: 'active', createdAt: new Date(baseNow - DEFAULT_GRACE_PERIOD_MS - 1_000).toISOString() },
      baseNow,
    );
    expect(pastGrace).toMatchObject({ status: 'lost', reason: 'never_reported' });
  });

  it('ignores inactive or maintenance devices', () => {
    expect(
      evaluateDeviceHeartbeat({ status: 'inactive', lastHeartbeatAt: '2020-01-01T00:00:00Z' }, baseNow),
    ).toEqual({ status: 'ignored', reason: 'inactive_status' });
  });

  it('changes marker key when lastHeartbeatMs advances after recovery on the same day', () => {
    const k1 = buildLostHeartbeatMarkerKey('gas-01', 1_700_000_000_000, '2026-12-31T10:00:00Z');
    const k2 = buildLostHeartbeatMarkerKey('gas-01', 1_700_003_600_000, '2026-12-31T15:00:00Z');
    expect(k1).not.toBe(k2);
  });
});

// ────────────────────────────────────────────────────────────────────────
// Adversarial integration tests (V1 pagination, V2 at-least-once, V5 reclaim)
// ────────────────────────────────────────────────────────────────────────

describe('runCheckLostHeartbeats — adversarial life-safety invariants', () => {
  it('V1: paginates across >200 active devices without silently dropping tail sensors', async () => {
    const nowMs = Date.parse('2026-12-31T12:00:00.000Z');
    const devices: Array<{ id: string; data: IoTDeviceRecord }> = [];
    for (let i = 1; i <= 250; i++) {
      const id = `dev-${String(i).padStart(3, '0')}`;
      devices.push({
        id,
        data: {
          projectId: 'proj-mine-1',
          type: 'gas_sensor',
          status: 'active',
          // Device #250 is stale (30 min silent); #001..#249 are healthy (1 min ago).
          lastHeartbeatAt: new Date(nowMs - (i === 250 ? 30 * 60_000 : 60_000)).toISOString(),
        },
      });
    }

    const { db } = buildFakeDb({ tenants: [{ id: 't-mining', devices }] });
    const alerts: LostHeartbeatFinding[] = [];

    const res = await runCheckLostHeartbeats({
      db,
      now: () => new Date(nowMs),
      devicePageSize: 100,
      notifyLostHeartbeat: async (f) => {
        alerts.push(f);
      },
    });

    expect(res.tenantsScanned).toBe(1);
    expect(res.devicesScanned).toBe(250);
    expect(res.healthy).toBe(249);
    expect(res.lostDetected).toBe(1);
    expect(res.escalationsEmitted).toBe(1);
    expect(res.errors).toBe(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].deviceId).toBe('dev-250');
  });

  it('V2: retries after notifier failure once claim lease expires, then stays idempotent', async () => {
    let currentMs = Date.parse('2026-12-31T12:00:00.000Z');
    const staleAt = new Date(currentMs - 25 * 60_000).toISOString();

    const { db } = buildFakeDb({
      tenants: [
        {
          id: 't1',
          devices: [
            {
              id: 'co-01',
              data: { projectId: 'p1', type: 'co_meter', status: 'active', lastHeartbeatAt: staleAt },
            },
          ],
        },
      ],
    });

    // Sweep 1: notifier fails → marker remains undelivered (leased).
    const failingNotifier = vi.fn().mockRejectedValueOnce(new Error('fcm_timeout'));
    const r1 = await runCheckLostHeartbeats({
      db,
      now: () => new Date(currentMs),
      claimLeaseMs: 2 * 60_000,
      notifyLostHeartbeat: failingNotifier,
    });
    expect(r1.errors).toBe(1);
    expect(r1.escalationsEmitted).toBe(0);
    expect(failingNotifier).toHaveBeenCalledTimes(1);

    // Sweep 2 (30s later, lease still active): treated as in-flight, no double alert.
    currentMs += 30_000;
    const healthyNotifier = vi.fn().mockResolvedValue(undefined);
    const r2 = await runCheckLostHeartbeats({
      db,
      now: () => new Date(currentMs),
      claimLeaseMs: 2 * 60_000,
      notifyLostHeartbeat: healthyNotifier,
    });
    expect(r2.escalationsInFlight).toBe(1);
    expect(healthyNotifier).not.toHaveBeenCalled();

    // Sweep 3 (3m later, lease expired): re-claims and delivers!
    currentMs += 3 * 60_000;
    const r3 = await runCheckLostHeartbeats({
      db,
      now: () => new Date(currentMs),
      claimLeaseMs: 2 * 60_000,
      notifyLostHeartbeat: healthyNotifier,
    });
    expect(r3.escalationsEmitted).toBe(1);
    expect(healthyNotifier).toHaveBeenCalledTimes(1);

    // Sweep 4 (5m later, same outage): idempotent skip.
    currentMs += 5 * 60_000;
    const r4 = await runCheckLostHeartbeats({
      db,
      now: () => new Date(currentMs),
      claimLeaseMs: 2 * 60_000,
      notifyLostHeartbeat: healthyNotifier,
    });
    expect(r4.escalationsSkippedIdempotent).toBe(1);
    expect(healthyNotifier).toHaveBeenCalledTimes(1);
  });

  it('detects recovery when heartbeat resumes and alerts again on a second same-day outage', async () => {
    let currentMs = Date.parse('2026-12-31T10:00:00.000Z');
    const firstHb = new Date(currentMs - 20 * 60_000).toISOString();

    const { db, docs } = buildFakeDb({
      tenants: [
        {
          id: 't1',
          devices: [
            {
              id: 'wind-01',
              data: { projectId: 'p1', type: 'wind_anemometer', status: 'active', lastHeartbeatAt: firstHb },
            },
          ],
        },
      ],
    });

    const notify = vi.fn().mockResolvedValue(undefined);

    // Outage 1 → alerted + heartbeatState='lost'.
    const r1 = await runCheckLostHeartbeats({
      db,
      now: () => new Date(currentMs),
      notifyLostHeartbeat: notify,
    });
    expect(r1.escalationsEmitted).toBe(1);
    expect(docs.get('tenants/t1/iot_devices/wind-01')?.heartbeatState).toBe('lost');

    // Device sends a fresh heartbeat at 10:05 → recovered!
    currentMs += 5 * 60_000;
    docs.set('tenants/t1/iot_devices/wind-01', {
      ...(docs.get('tenants/t1/iot_devices/wind-01') ?? {}),
      lastHeartbeatAt: new Date(currentMs - 30_000).toISOString(),
    });
    const r2 = await runCheckLostHeartbeats({
      db,
      now: () => new Date(currentMs),
      notifyLostHeartbeat: notify,
    });
    expect(r2.healthy).toBe(1);
    expect(r2.recovered).toBe(1);
    expect(docs.get('tenants/t1/iot_devices/wind-01')?.heartbeatState).toBe('healthy');

    // Same day at 10:30, device has been silent again for 25 min → NEW alert emitted!
    currentMs += 25 * 60_000;
    const r3 = await runCheckLostHeartbeats({
      db,
      now: () => new Date(currentMs),
      notifyLostHeartbeat: notify,
    });
    expect(r3.lostDetected).toBe(1);
    expect(r3.escalationsEmitted).toBe(1);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('V5: records deliverySkipped when no notifier is configured and reclaims immediately once wired', async () => {
    const nowMs = Date.parse('2026-12-31T12:00:00.000Z');
    const { db } = buildFakeDb({
      tenants: [
        {
          id: 't1',
          devices: [
            {
              id: 'gas-99',
              data: {
                projectId: 'p1',
                type: 'gas_sensor',
                status: 'active',
                lastHeartbeatAt: new Date(nowMs - 30 * 60_000).toISOString(),
              },
            },
          ],
        },
      ],
    });

    // Sweep without notifier → observable skip.
    const r1 = await runCheckLostHeartbeats({ db, now: () => new Date(nowMs) });
    expect(r1.escalationsSkippedNoNotifier).toBe(1);
    expect(r1.escalationsEmitted).toBe(0);

    // Immediate next sweep WITH notifier → reclaims and delivers!
    const notify = vi.fn().mockResolvedValue(undefined);
    const r2 = await runCheckLostHeartbeats({
      db,
      now: () => new Date(nowMs + 1_000),
      notifyLostHeartbeat: notify,
    });
    expect(r2.escalationsEmitted).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('isolates per-tenant scan failures so healthy tenants are still protected', async () => {
    const nowMs = Date.parse('2026-12-31T12:00:00.000Z');
    const { db } = buildFakeDb({
      tenants: [
        { id: 't-broken', devices: [], failScan: true },
        {
          id: 't-ok',
          devices: [
            {
              id: 'press-1',
              data: {
                projectId: 'p-ok',
                type: 'pressure_gauge',
                status: 'active',
                lastHeartbeatAt: new Date(nowMs - 40 * 60_000).toISOString(),
              },
            },
          ],
        },
      ],
    });

    const notify = vi.fn().mockResolvedValue(undefined);
    const res = await runCheckLostHeartbeats({
      db,
      now: () => new Date(nowMs),
      notifyLostHeartbeat: notify,
    });

    expect(res.tenantsScanned).toBe(2);
    expect(res.errors).toBe(1);
    expect(res.escalationsEmitted).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

// Praeventio Guard — Sprint 35 Bucket (Audit P1 §1.3).
//
// Tests for `idempotencyKey()` middleware. Six branches mirror the
// behavior contract pinned in idempotencyKey.ts:
//
//   1. Header absent           → handler runs, NO cache write.
//   2. First request with key  → handler runs, response cached.
//   3. Second request same key → cached response replayed, handler NOT called.
//   4. scope='uid' isolation   → uid A's key does NOT serve uid B's request.
//   5. TTL expired             → handler re-runs, cache row refreshed.
//   6. Concurrent first calls  → only ONE write commits (transaction race).
//
// We use vitest + an in-memory Firestore double — same pattern as
// idempotency.test.ts — to keep the tests hermetic. The middleware accepts
// `firestore: () => instance` injection precisely so tests don't need
// firebase-admin running.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import express, { type Express } from 'express';
import request from 'supertest';
import {
  idempotencyKey,
  IDEMPOTENCY_CACHE_COLLECTION,
  IDEMPOTENCY_STATE_IN_FLIGHT,
} from './idempotencyKey.js';

// ── In-memory Firestore double ────────────────────────────────────────────
//
// Mirrors the minimal surface used by idempotencyKey: collection().doc()
// .get()/.set(), plus runTransaction() with tx.get()/tx.set(). We model
// docs as a Map<docId, data> + Map<collectionName, Map<docId, data>>.

interface FakeSnap {
  exists: boolean;
  data: () => any;
}

class FakeDocRef {
  constructor(
    private store: Map<string, any>,
    private id: string,
  ) {}
  async get(): Promise<FakeSnap> {
    const data = this.store.get(this.id);
    return { exists: data !== undefined, data: () => data };
  }
  async set(data: any) {
    this.store.set(this.id, data);
  }
  async delete() {
    this.store.delete(this.id);
  }
}

function makeFakeFirestore() {
  const collections = new Map<string, Map<string, any>>();
  const writeAttempts = { count: 0 };
  const getCol = (name: string) => {
    let c = collections.get(name);
    if (!c) {
      c = new Map();
      collections.set(name, c);
    }
    return c;
  };
  const fs: any = {
    collection: (name: string) => ({
      doc: (id: string) => new FakeDocRef(getCol(name), id),
    }),
    runTransaction: async (fn: (tx: any) => Promise<void>) => {
      writeAttempts.count += 1;
      const tx = {
        get: async (ref: FakeDocRef) => ref.get(),
        set: (ref: FakeDocRef, data: any) => {
          // tx.set is sync in real firestore-admin; emulate.
          (ref as any).store.set((ref as any).id, data);
        },
        create: (ref: FakeDocRef, data: any) => {
          if ((ref as any).store.has((ref as any).id)) {
            const error = new Error(
              `Document already exists: ${(ref as any).id}`,
            ) as Error & { code: number };
            error.code = 6; // ALREADY_EXISTS
            throw error;
          }
          (ref as any).store.set((ref as any).id, data);
        },
        update: (ref: FakeDocRef, data: any) => {
          if (!(ref as any).store.has((ref as any).id)) {
            const error = new Error(
              `Document does not exist: ${(ref as any).id}`,
            ) as Error & { code: number };
            error.code = 5; // NOT_FOUND
            throw error;
          }
          const current = (ref as any).store.get((ref as any).id) ?? {};
          (ref as any).store.set((ref as any).id, { ...current, ...data });
        },
        delete: (ref: FakeDocRef) => {
          (ref as any).store.delete((ref as any).id);
        },
      };
      return await fn(tx);
    },
  };
  return { fs, collections, writeAttempts };
}

// firebase-admin's Timestamp is referenced inside the middleware
// (`admin.firestore.Timestamp.fromMillis`). We mock the admin module so
// that resolves without spinning up real Firestore.
vi.mock('firebase-admin', () => ({
  default: {
    firestore: Object.assign(() => ({}), {
      Timestamp: {
        fromMillis: (ms: number) => ({
          toMillis: () => ms,
        }),
      },
    }),
  },
}));

function buildApp(opts: {
  firestore: () => any;
  ttlSec?: number;
  scope?: 'uid' | 'tenant';
  inFlightStaleMs?: number;
  requiredForAgents?: boolean;
  userExtras?: Record<string, unknown>;
  uid: string;
  handler: (req: express.Request, res: express.Response) => void;
  now?: () => Date;
}): { app: Express; calls: { count: number } } {
  const app = express();
  app.use(express.json());
  const calls = { count: 0 };
  app.post(
    '/test',
    // Stand-in for verifyAuth: hard-wire the uid into req.user.
    (req, _res, next) => {
      req.user = { uid: opts.uid, ...(opts.userExtras ?? {}) } as express.Request['user'];
      next();
    },
    idempotencyKey({
      ttlSec: opts.ttlSec,
      scope: opts.scope,
      inFlightStaleMs: opts.inFlightStaleMs,
      requiredForAgents: opts.requiredForAgents,
      firestore: opts.firestore,
      now: opts.now,
    }),
    (req, res) => {
      calls.count += 1;
      opts.handler(req, res);
    },
  );
  return { app, calls };
}

describe('idempotencyKey middleware', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // ── Test 1 ────────────────────────────────────────────────────────────
  it('passes through with no caching when Idempotency-Key header is absent', async () => {
    const { fs, collections } = makeFakeFirestore();
    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'u1',
      handler: (_req, res) => res.status(200).json({ ok: 1 }),
    });

    const r1 = await request(app).post('/test').send({ x: 1 });
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ ok: 1 });
    expect(calls.count).toBe(1);
    // No cache row written.
    expect(collections.get(IDEMPOTENCY_CACHE_COLLECTION)?.size ?? 0).toBe(0);

    // Second identical request still runs the handler — no idempotency.
    const r2 = await request(app).post('/test').send({ x: 1 });
    expect(r2.status).toBe(200);
    expect(calls.count).toBe(2);
  });

  // ── Test 2 + 3 ────────────────────────────────────────────────────────
  it('first request with key runs handler+caches; second request replays without running handler', async () => {
    const { fs, collections } = makeFakeFirestore();
    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'u1',
      handler: (_req, res) => res.status(200).json({ created: 'crew-42' }),
    });

    const r1 = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'abc-123')
      .send({ name: 'crew' });
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ created: 'crew-42' });
    expect(calls.count).toBe(1);

    // Wait a tick for the fire-and-forget cache write to flush.
    await new Promise((resolve) => setImmediate(resolve));
    expect(collections.get(IDEMPOTENCY_CACHE_COLLECTION)?.size).toBe(1);

    const r2 = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'abc-123')
      .send({ name: 'crew' });
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual({ created: 'crew-42' });
    expect(r2.headers['idempotent-replayed']).toBe('true');
    // Handler did NOT run again — that's the whole point.
    expect(calls.count).toBe(1);
  });

  // ── Test 4 ────────────────────────────────────────────────────────────
  it('scope=uid isolates: same key from a different uid does NOT replay', async () => {
    const { fs, collections } = makeFakeFirestore();

    // First app — uid A.
    const appA = buildApp({
      firestore: () => fs,
      uid: 'uid-A',
      handler: (_req, res) => res.status(200).json({ owner: 'A' }),
    });
    await request(appA.app)
      .post('/test')
      .set('Idempotency-Key', 'shared-key')
      .send({ x: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(collections.get(IDEMPOTENCY_CACHE_COLLECTION)?.size).toBe(1);
    expect(appA.calls.count).toBe(1);

    // Second app — uid B, SAME idempotency key. Must NOT collide.
    const appB = buildApp({
      firestore: () => fs,
      uid: 'uid-B',
      handler: (_req, res) => res.status(200).json({ owner: 'B' }),
    });
    const rB = await request(appB.app)
      .post('/test')
      .set('Idempotency-Key', 'shared-key')
      .send({ x: 1 });
    expect(rB.status).toBe(200);
    expect(rB.body).toEqual({ owner: 'B' });
    expect(appB.calls.count).toBe(1);
    // Two separate cache rows now.
    expect(collections.get(IDEMPOTENCY_CACHE_COLLECTION)?.size).toBe(2);
  });

  // ── Test 5 ────────────────────────────────────────────────────────────
  it('TTL-expired entry causes the handler to run again and cache to refresh', async () => {
    const { fs, collections } = makeFakeFirestore();
    let currentMs = 1_000_000;
    const now = () => new Date(currentMs);

    let runSeq = 0;
    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'u1',
      ttlSec: 60, // 60s TTL
      now,
      handler: (_req, res) => {
        runSeq += 1;
        res.status(200).json({ run: runSeq });
      },
    });

    // First call at t=0.
    const r1 = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'k')
      .send({ x: 1 });
    expect(r1.body).toEqual({ run: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls.count).toBe(1);

    // Advance past TTL.
    currentMs += 120 * 1000;

    const r2 = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'k')
      .send({ x: 1 });
    expect(r2.body).toEqual({ run: 2 });
    expect(calls.count).toBe(2);
    // Cache row count remains 1 (refreshed in place).
    await new Promise((resolve) => setImmediate(resolve));
    expect(collections.get(IDEMPOTENCY_CACHE_COLLECTION)?.size).toBe(1);
  });

  // ── Test 6 ────────────────────────────────────────────────────────────
  it('two near-concurrent requests with same key: only ONE cache write commits', async () => {
    const { fs, collections } = makeFakeFirestore();

    // Use a handler that defers slightly so both calls are genuinely
    // concurrent across the cache lookup.
    let handlerRuns = 0;
    const { app } = buildApp({
      firestore: () => fs,
      uid: 'u1',
      handler: async (_req, res) => {
        handlerRuns += 1;
        // Tiny await so the second request can also miss the cache before
        // we get to writeCache().
        await new Promise((resolve) => setTimeout(resolve, 5));
        res.status(200).json({ run: handlerRuns });
      },
    });

    const [r1, r2] = await Promise.all([
      request(app).post('/test').set('Idempotency-Key', 'race').send({ x: 1 }),
      request(app).post('/test').set('Idempotency-Key', 'race').send({ x: 1 }),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(409);
    // The pre-handler claim prevents the second handler from running. The
    // loser receives a retryable 409; a later retry replays the winner.
    expect(handlerRuns).toBe(1);
    // The CACHE invariant: exactly ONE row exists for this key.
    await new Promise((resolve) => setImmediate(resolve));
    expect(collections.get(IDEMPOTENCY_CACHE_COLLECTION)?.size).toBe(1);
  });

  // ── Bonus: fingerprint mismatch (Stripe-style 422) ────────────────────
  it('returns 422 when same key is reused with different request body', async () => {
    const { fs } = makeFakeFirestore();
    const { app } = buildApp({
      firestore: () => fs,
      uid: 'u1',
      handler: (_req, res) => res.status(200).json({ ok: 1 }),
    });

    await request(app).post('/test').set('Idempotency-Key', 'k').send({ a: 1 });
    await new Promise((resolve) => setImmediate(resolve));

    const r2 = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'k')
      .send({ a: 2 }); // DIFFERENT body
    expect(r2.status).toBe(422);
    expect(r2.body.error).toBe('idempotency_key_reused_with_different_params');
  });

  it('V3: reclaims an abandoned in_flight claim once per-route inFlightStaleMs elapses', async () => {
    const { fs } = makeFakeFirestore();
    const currentMs = 1_000_000;
    const now = () => new Date(currentMs);
    const cacheKey = createHash('sha256').update('u1:stale-5s').digest('hex');
    await fs.collection(IDEMPOTENCY_CACHE_COLLECTION).doc(cacheKey).set({
      state: IDEMPOTENCY_STATE_IN_FLIGHT,
      fingerprint: 'any',
      claimedAtMs: currentMs - 5_500,
      expiresAt: { toMillis: () => currentMs + 60_000 },
    });

    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'u1',
      inFlightStaleMs: 5_000,
      now,
      handler: (_req, res) => res.status(200).json({ recovered: true }),
    });

    const res = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'stale-5s')
      .send({ ok: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ recovered: true });
    expect(calls.count).toBe(1);
  });

  it('V3: preserves default 30s stale lease when inFlightStaleMs is omitted', async () => {
    const { fs } = makeFakeFirestore();
    const currentMs = 1_000_000;
    const now = () => new Date(currentMs);
    const cacheKey = createHash('sha256').update('u1:default-30s').digest('hex');
    await fs.collection(IDEMPOTENCY_CACHE_COLLECTION).doc(cacheKey).set({
      state: IDEMPOTENCY_STATE_IN_FLIGHT,
      fingerprint: 'any',
      claimedAtMs: currentMs - 5_500,
      expiresAt: { toMillis: () => currentMs + 60_000 },
    });

    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'u1',
      now,
      handler: (_req, res) => res.status(200).json({ recovered: true }),
    });

    const res = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'default-30s')
      .send({ ok: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('idempotency_in_flight');
    expect(calls.count).toBe(0);
  });

  it('A8: rejects agent caller without Idempotency-Key with 400 when requiredForAgents is true', async () => {
    const { fs } = makeFakeFirestore();
    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'agent-1',
      requiredForAgents: true,
      userExtras: { isAgent: true, agentKeyId: 'agk-1' },
      handler: (_req, res) => res.status(200).json({ ok: true }),
    });

    const res = await request(app).post('/test').send({ action: 'sync' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('idempotency_key_required_for_agent');
    expect(calls.count).toBe(0);
  });

  it('A8: rejects x-agent-key header without Idempotency-Key when requiredForAgents is true', async () => {
    const { fs } = makeFakeFirestore();
    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'u1',
      requiredForAgents: true,
      handler: (_req, res) => res.status(200).json({ ok: true }),
    });

    const res = await request(app)
      .post('/test')
      .set('x-agent-key', 'agent-header-stub')
      .send({ action: 'sync' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('idempotency_key_required_for_agent');
    expect(calls.count).toBe(0);
  });

  it('A8: allows agent caller with Idempotency-Key and replays cached response', async () => {
    const { fs } = makeFakeFirestore();
    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'agent-1',
      requiredForAgents: true,
      userExtras: { isAgent: true },
      handler: (_req, res) => res.status(200).json({ ok: true, n: calls.count }),
    });

    const first = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'agent-key-1')
      .send({ action: 'sync' });
    expect(first.status).toBe(200);
    expect(calls.count).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));

    const replay = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'agent-key-1')
      .send({ action: 'sync' });
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(calls.count).toBe(1);
  });

  it('A8: keeps human callers optional even when requiredForAgents is true', async () => {
    const { fs } = makeFakeFirestore();
    const { app, calls } = buildApp({
      firestore: () => fs,
      uid: 'human-1',
      requiredForAgents: true,
      handler: (_req, res) => res.status(200).json({ ok: true }),
    });

    const res = await request(app).post('/test').send({ action: 'sync' });
    expect(res.status).toBe(200);
    expect(calls.count).toBe(1);
  });

  it('A8: fails closed (503) for agents on Firestore outage when requiredForAgents is true, while default routes stay fail-open', async () => {
    const brokenFs = {
      collection: () => ({
        doc: () => ({
          get: async () => {
            throw new Error('firestore_down');
          },
        }),
      }),
    };

    const agentApp = buildApp({
      firestore: () => brokenFs,
      uid: 'agent-1',
      requiredForAgents: true,
      userExtras: { isAgent: true },
      handler: (_req, res) => res.status(200).json({ ok: true }),
    });
    const agentRes = await request(agentApp.app)
      .post('/test')
      .set('Idempotency-Key', 'k-outage')
      .send({ action: 'sync' });
    expect(agentRes.status).toBe(503);
    expect(agentRes.body.error).toBe('idempotency_store_unavailable');
    expect(agentApp.calls.count).toBe(0);

    const emergencyApp = buildApp({
      firestore: () => brokenFs,
      uid: 'u1',
      handler: (_req, res) => res.status(200).json({ ok: true }),
    });
    const emergencyRes = await request(emergencyApp.app)
      .post('/test')
      .set('Idempotency-Key', 'k-outage')
      .send({ sos: true });
    expect(emergencyRes.status).toBe(200);
    expect(emergencyApp.calls.count).toBe(1);
  });
});

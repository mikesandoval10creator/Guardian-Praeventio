// Integration + atomicity tests for server-issued WebAuthn signatureHash
// verification in `POST /:projectId/horometro/maintenance-task/:taskId/complete`
// (ticket 3cdaa66d-73fe-81eb-8276-f4dd7fa17fbd).

import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type StoredDoc = Record<string, unknown>;

function createInMemoryFirestore() {
  const docs = new Map<string, StoredDoc>();
  let txLock: Promise<void> = Promise.resolve();

  const makeDocRef = (path: string) => ({
    path,
    async get() {
      const data = docs.get(path);
      return {
        exists: data !== undefined,
        data: () => (data ? structuredClone(data) : undefined),
      };
    },
    async set(data: StoredDoc, opts?: { merge?: boolean }) {
      if (opts?.merge && docs.has(path)) {
        docs.set(path, { ...docs.get(path)!, ...structuredClone(data) });
      } else {
        docs.set(path, structuredClone(data));
      }
    },
    async update(patch: StoredDoc) {
      const existing = docs.get(path);
      if (!existing) throw new Error(`Document not found: ${path}`);
      docs.set(path, { ...existing, ...structuredClone(patch) });
    },
  });

  const db = {
    docs,
    collection(collPath: string) {
      return {
        doc(id: string) {
          return makeDocRef(`${collPath}/${id}`);
        },
        async add(data: StoredDoc) {
          const id = `auto-${docs.size + 1}`;
          docs.set(`${collPath}/${id}`, structuredClone(data));
          return { id };
        },
      };
    },
    async runTransaction<T>(fn: (tx: {
      get: (ref: ReturnType<typeof makeDocRef>) => Promise<{ exists: boolean; data: () => StoredDoc | undefined }>;
      set: (ref: ReturnType<typeof makeDocRef>, data: StoredDoc) => void;
      update: (ref: ReturnType<typeof makeDocRef>, patch: StoredDoc) => void;
    }) => Promise<T>): Promise<T> {
      // Serialize transactions to mirror Firestore optimistic/atomic isolation.
      const previous = txLock;
      let release!: () => void;
      txLock = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        const pendingOps: Array<() => void> = [];
        const tx = {
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (ref: ReturnType<typeof makeDocRef>, data: StoredDoc) => {
            pendingOps.push(() => {
              docs.set(ref.path, structuredClone(data));
            });
          },
          update: (ref: ReturnType<typeof makeDocRef>, patch: StoredDoc) => {
            pendingOps.push(() => {
              const existing = docs.get(ref.path);
              if (!existing) throw new Error(`Document not found: ${ref.path}`);
              docs.set(ref.path, { ...existing, ...structuredClone(patch) });
            });
          },
        };
        const result = await fn(tx);
        for (const op of pendingOps) op();
        return result;
      } finally {
        release();
      }
    },
  };
  return db;
}

const state = vi.hoisted(() => ({
  db: null as ReturnType<typeof createInMemoryFirestore> | null,
  callerUid: 'tech-1',
}));

vi.mock('firebase-admin/firestore', () => ({
  FieldValue: { serverTimestamp: () => 'SERVER_TS' },
  getFirestore: () => state.db,
}));

vi.mock('../middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user?: { uid: string; email?: string } }).user = {
      uid: state.callerUid,
      email: `${state.callerUid}@praeventio.test`,
    };
    next();
  },
}));

vi.mock('../middleware/idempotencyKey.js', () => ({
  idempotencyKey: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}));

vi.mock('../../services/auth/projectMembership.js', () => ({
  assertProjectMember: vi.fn(async () => undefined),
  ProjectMembershipError: class extends Error {
    httpStatus = 403;
  },
}));

vi.mock('../../services/zettelkasten/flows/horometroMaintenanceFlow.js', () => ({
  onHorometroReading: vi.fn(async () => ({ ok: true })),
  onMaintenanceCompleted: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../services/serverZkNodeWriter.js', () => ({
  makeServerWriteNodes: () => vi.fn(async () => ({ ok: true, ids: [], queued: false })),
  serverNodeIdFor: () => 'zk-node-1',
}));

vi.mock('../../services/zettelkasten/edgeStoreFirestore.js', () => ({
  buildEdgeStore: vi.fn(() => ({})),
}));

vi.mock('../middleware/auditLog.js', () => ({
  auditServerEvent: vi.fn(async () => undefined),
}));

vi.mock('../middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import horometroRouter from './horometro.js';
import {
  WEBAUTHN_ASSERTION_DIGESTS_COLLECTION,
  consumeAssertionSignatureHash,
  recordAssertionSignatureHash,
} from './curriculum.js';

const PROJECT_ID = 'proj-h1';
const TENANT_ID = 'tenant-h1';
const TASK_ID = 'mtask-eq1-250h-k1';
const TASK_PATH = `tenants/${TENANT_ID}/projects/${PROJECT_ID}/maintenance_tasks/${TASK_ID}`;
const ISSUED_HASH = 'a'.repeat(64);
const FORGED_HASH = 'b'.repeat(64);

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/sprint-k', horometroRouter);
  return app;
}

describe('horometro complete — server-issued biometricSignatureHash verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.callerUid = 'tech-1';
    state.db = createInMemoryFirestore();
    state.db.docs.set(`projects/${PROJECT_ID}`, {
      tenantId: TENANT_ID,
      members: ['tech-1', 'tech-2'],
    });
    state.db.docs.set(TASK_PATH, {
      id: TASK_ID,
      projectId: PROJECT_ID,
      equipmentId: 'eq1',
      equipmentType: 'excavator',
      thresholdHours: 250,
      triggeredAtHours: 255,
      multiplier: 1,
      severity: 'high',
      status: 'open',
      dueAtIso: '2026-12-20T00:00:00.000Z',
      createdAt: '2026-12-19T00:00:00.000Z',
      createdBy: 'system',
    });
  });

  it('accepts a server-issued hash, marks it consumed, and blocks replay with 400', async () => {
    await recordAssertionSignatureHash(state.db as never, {
      signatureHash: ISSUED_HASH,
      uid: 'tech-1',
      challengeId: 'ch-1',
      credentialId: 'cred-1',
      purpose: 'webauthn_verify',
    });

    const first = await request(makeApp())
      .post(`/api/sprint-k/${PROJECT_ID}/horometro/maintenance-task/${TASK_ID}/complete`)
      .send({
        notes: 'Cambio de aceite y filtros completado segun pauta 250h.',
        biometricSignatureHash: ISSUED_HASH,
        horometroAtCompletion: 256,
      });

    expect(first.status).toBe(200);
    expect(first.body.signatureVerified).toBe(true);
    expect(first.body.task.status).toBe('completed');
    expect(
      state.db!.docs.get(`${WEBAUTHN_ASSERTION_DIGESTS_COLLECTION}/${ISSUED_HASH}`)?.consumed,
    ).toBe(true);

    // Seed a second open task and attempt to replay the exact same hash → 400.
    const secondTaskId = 'mtask-eq1-500h-k1';
    state.db!.docs.set(
      `tenants/${TENANT_ID}/projects/${PROJECT_ID}/maintenance_tasks/${secondTaskId}`,
      {
        ...state.db!.docs.get(TASK_PATH),
        id: secondTaskId,
        status: 'open',
      },
    );

    const replay = await request(makeApp())
      .post(`/api/sprint-k/${PROJECT_ID}/horometro/maintenance-task/${secondTaskId}/complete`)
      .send({
        notes: 'Intento de reutilizar el mismo hash de firma.',
        biometricSignatureHash: ISSUED_HASH,
      });

    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('signature_hash_unverifiable');
    expect(replay.body.reason).toBe('already_consumed');
    expect(
      state.db!.docs.get(
        `tenants/${TENANT_ID}/projects/${PROJECT_ID}/maintenance_tasks/${secondTaskId}`,
      )?.status,
    ).toBe('open');
  });

  it('rejects a forged 64-hex hash that was never issued and leaves the task open', async () => {
    const res = await request(makeApp())
      .post(`/api/sprint-k/${PROJECT_ID}/horometro/maintenance-task/${TASK_ID}/complete`)
      .send({
        notes: 'Cierre con hash inventado de 64 hex validos.',
        biometricSignatureHash: FORGED_HASH,
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('signature_hash_unverifiable');
    expect(res.body.reason).toBe('not_found');
    expect(state.db!.docs.get(TASK_PATH)?.status).toBe('open');
  });

  it('rejects a hash issued to a different uid with 400', async () => {
    await recordAssertionSignatureHash(state.db as never, {
      signatureHash: ISSUED_HASH,
      uid: 'tech-2',
      challengeId: 'ch-other',
      credentialId: 'cred-other',
      purpose: 'webauthn_verify',
    });

    const res = await request(makeApp())
      .post(`/api/sprint-k/${PROJECT_ID}/horometro/maintenance-task/${TASK_ID}/complete`)
      .send({
        notes: 'Intento usando hash emitido para otro usuario.',
        biometricSignatureHash: ISSUED_HASH,
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('signature_hash_unverifiable');
    expect(res.body.reason).toBe('uid_mismatch');
    expect(state.db!.docs.get(TASK_PATH)?.status).toBe('open');
  });

  it('rejects an expired hash with 400', async () => {
    await recordAssertionSignatureHash(state.db as never, {
      signatureHash: ISSUED_HASH,
      uid: 'tech-1',
      challengeId: 'ch-old',
      credentialId: 'cred-1',
      purpose: 'webauthn_verify',
      nowMs: Date.now() - 20 * 60 * 1000, // 20 min ago (> 10 min TTL)
    });

    const res = await request(makeApp())
      .post(`/api/sprint-k/${PROJECT_ID}/horometro/maintenance-task/${TASK_ID}/complete`)
      .send({
        notes: 'Intento usando hash expirado hace 20 minutos.',
        biometricSignatureHash: ISSUED_HASH,
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('signature_hash_unverifiable');
    expect(res.body.reason).toBe('expired');
    expect(state.db!.docs.get(TASK_PATH)?.status).toBe('open');
  });

  it('allows completion without biometricSignatureHash (honest native Capacitor branch) without touching digests', async () => {
    const res = await request(makeApp())
      .post(`/api/sprint-k/${PROJECT_ID}/horometro/maintenance-task/${TASK_ID}/complete`)
      .send({
        notes: 'Mantencion cerrada desde app nativa sin asercion WebAuthn.',
      });

    expect(res.status).toBe(200);
    expect(res.body.signatureVerified).toBe(false);
    expect(res.body.task.status).toBe('completed');
    const digestKeys = [...state.db!.docs.keys()].filter((k) =>
      k.startsWith(`${WEBAUTHN_ASSERTION_DIGESTS_COLLECTION}/`),
    );
    expect(digestKeys).toHaveLength(0);
  });

  it('consumes a digest atomically under concurrent attempts (only one winner)', async () => {
    await recordAssertionSignatureHash(state.db as never, {
      signatureHash: ISSUED_HASH,
      uid: 'tech-1',
      challengeId: 'ch-race',
      credentialId: 'cred-1',
      purpose: 'webauthn_verify',
    });

    const [a, b] = await Promise.all([
      consumeAssertionSignatureHash(state.db as never, {
        signatureHash: ISSUED_HASH,
        uid: 'tech-1',
      }),
      consumeAssertionSignatureHash(state.db as never, {
        signatureHash: ISSUED_HASH,
        uid: 'tech-1',
      }),
    ]);

    const wins = [a, b].filter((r) => r.valid);
    const losses = [a, b].filter((r) => !r.valid);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    expect(losses[0]).toEqual({ valid: false, reason: 'already_consumed' });
  });
});

// Supertest integration tests for server-authoritative TOTP MFA router
// (`src/server/routes/mfa.ts`, ticket 39baa66d-73fe-819d-b184-c20e9a45cfbb).

import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { base32Decode, totp } from '../../services/auth/totp.js';

type StoredDoc = Record<string, unknown>;

function createInMemoryFirestore() {
  const docs = new Map<string, StoredDoc>();
  const makeRef = (path: string) => ({
    path,
    async get() {
      const data = docs.get(path);
      return {
        exists: data !== undefined,
        data: () => (data ? structuredClone(data) : undefined),
      };
    },
    async set(data: StoredDoc) {
      docs.set(path, structuredClone(data));
    },
    async update(patch: StoredDoc) {
      const existing = docs.get(path);
      if (!existing) throw new Error(`Not found: ${path}`);
      docs.set(path, { ...existing, ...structuredClone(patch) });
    },
    async delete() {
      docs.delete(path);
    },
  });

  return {
    docs,
    collection(coll: string) {
      return {
        doc(id: string) {
          return makeRef(`${coll}/${id}`);
        },
      };
    },
    async runTransaction<T>(fn: (tx: {
      get: (ref: ReturnType<typeof makeRef>) => Promise<{ exists: boolean; data: () => StoredDoc | undefined }>;
      update: (ref: ReturnType<typeof makeRef>, patch: StoredDoc) => void;
    }) => Promise<T>): Promise<T> {
      const ops: Array<() => void> = [];
      const tx = {
        get: (ref: ReturnType<typeof makeRef>) => ref.get(),
        update: (ref: ReturnType<typeof makeRef>, patch: StoredDoc) => {
          ops.push(() => {
            const existing = docs.get(ref.path);
            if (!existing) throw new Error(`Not found: ${ref.path}`);
            docs.set(ref.path, { ...existing, ...structuredClone(patch) });
          });
        },
      };
      const result = await fn(tx);
      for (const op of ops) op();
      return result;
    },
  };
}

const state = vi.hoisted(() => ({
  db: null as ReturnType<typeof createInMemoryFirestore> | null,
  uid: 'user-mfa-1',
  email: 'mfa@praeventio.test',
  existingClaims: { role: 'supervisor', tenantId: 'tenant-42' } as Record<string, unknown>,
  setCustomUserClaims: vi.fn(),
}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => state.db,
}));

vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    getUser: vi.fn(async (uid: string) => ({
      uid,
      customClaims: { ...state.existingClaims },
    })),
    setCustomUserClaims: (uid: string, claims: Record<string, unknown>) => {
      state.existingClaims = { ...claims };
      return state.setCustomUserClaims(uid, claims);
    },
  }),
}));

vi.mock('../middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user?: { uid: string; email?: string } }).user = {
      uid: state.uid,
      email: state.email,
    };
    next();
  },
}));

vi.mock('../middleware/limiters.js', () => ({
  webauthnVerifyLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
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

import { mfaRouter, MFA_ENROLLMENTS_COLLECTION } from './mfa.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/account/mfa', mfaRouter);
  return app;
}

describe('MFA TOTP server-authoritative router (/api/account/mfa)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.db = createInMemoryFirestore();
    state.uid = 'user-mfa-1';
    state.email = 'mfa@praeventio.test';
    state.existingClaims = { role: 'supervisor', tenantId: 'tenant-42' };
    state.setCustomUserClaims.mockResolvedValue(undefined);
  });

  it('enroll/start returns provisioning URI + secret + recovery codes and NEVER persists plaintext', async () => {
    const res = await request(makeApp()).post('/api/account/mfa/enroll/start').send({});

    expect(res.status).toBe(200);
    expect(res.body.provisioningUri).toMatch(/^otpauth:\/\/totp\//);
    expect(typeof res.body.secretBase32).toBe('string');
    expect(res.body.secretBase32.length).toBeGreaterThanOrEqual(16);
    expect(Array.isArray(res.body.recoveryCodesPlaintext)).toBe(true);
    expect(res.body.recoveryCodesPlaintext).toHaveLength(10);

    const stored = state.db!.docs.get(`${MFA_ENROLLMENTS_COLLECTION}/${state.uid}`);
    expect(stored).toBeDefined();
    expect(stored?.status).toBe('pending');
    // Plaintext secret and plaintext recovery codes MUST NOT appear in Firestore.
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain(res.body.secretBase32);
    for (const rc of res.body.recoveryCodesPlaintext as string[]) {
      expect(serialized).not.toContain(rc);
    }
    expect((stored?.encryptedSecret as { algorithm?: string })?.algorithm).toBe('AES-256-GCM');
  });

  it('enroll/confirm rejects invalid code with 400 and sets NO custom claim', async () => {
    const app = makeApp();
    const start = await request(app).post('/api/account/mfa/enroll/start').send({});
    const validCode = totp(base32Decode(start.body.secretBase32));
    const wrongCode = validCode === '000000' ? '999999' : '000000';

    const confirm = await request(app)
      .post('/api/account/mfa/enroll/confirm')
      .send({ code: wrongCode });

    expect(confirm.status).toBe(400);
    expect(confirm.body.error).toBe('mfa_invalid_code');
    expect(state.setCustomUserClaims).not.toHaveBeenCalled();
  });

  it('enroll/confirm with valid code activates enrollment and preserves existing claims (tenantId, role)', async () => {
    const app = makeApp();
    const start = await request(app).post('/api/account/mfa/enroll/start').send({});
    const validCode = totp(base32Decode(start.body.secretBase32));

    const confirm = await request(app)
      .post('/api/account/mfa/enroll/confirm')
      .send({ code: validCode });

    expect(confirm.status).toBe(200);
    expect(confirm.body.ok).toBe(true);
    expect(state.setCustomUserClaims).toHaveBeenCalledWith(
      state.uid,
      expect.objectContaining({
        role: 'supervisor',
        tenantId: 'tenant-42',
        mfaEnrolled: true,
        mfaAt: expect.any(Number),
      }),
    );
  });

  it('verify sets mfaAt on valid TOTP code and returns 401 without setting claim on invalid code', async () => {
    const app = makeApp();
    const start = await request(app).post('/api/account/mfa/enroll/start').send({});
    const secret = start.body.secretBase32 as string;
    const validCode = totp(base32Decode(secret));
    await request(app).post('/api/account/mfa/enroll/confirm').send({ code: validCode });
    state.setCustomUserClaims.mockClear();

    const wrongCode = validCode === '111111' ? '222222' : '111111';
    const bad = await request(app).post('/api/account/mfa/verify').send({ code: wrongCode });
    expect(bad.status).toBe(401);
    expect(state.setCustomUserClaims).not.toHaveBeenCalled();

    const ok = await request(app).post('/api/account/mfa/verify').send({ code: validCode });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(state.setCustomUserClaims).toHaveBeenCalledWith(
      state.uid,
      expect.objectContaining({
        tenantId: 'tenant-42',
        mfaEnrolled: true,
        mfaAt: expect.any(Number),
      }),
    );
  });

  it('recovery code works ONCE and the second attempt returns 401 (single-use replay guard)', async () => {
    const app = makeApp();
    const start = await request(app).post('/api/account/mfa/enroll/start').send({});
    const secret = start.body.secretBase32 as string;
    const recoveryCode = (start.body.recoveryCodesPlaintext as string[])[0];
    const validCode = totp(base32Decode(secret));
    await request(app).post('/api/account/mfa/enroll/confirm').send({ code: validCode });
    state.setCustomUserClaims.mockClear();

    const first = await request(app)
      .post('/api/account/mfa/verify')
      .send({ recoveryCode });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(state.setCustomUserClaims).toHaveBeenCalledTimes(1);

    state.setCustomUserClaims.mockClear();
    const second = await request(app)
      .post('/api/account/mfa/verify')
      .send({ recoveryCode });
    expect(second.status).toBe(401);
    expect(second.body.error).toBe('mfa_invalid_recovery_code');
    expect(state.setCustomUserClaims).not.toHaveBeenCalled();
  });
});

// Praeventio Guard — src/server/routes/import.ts coverage.
//
// Covers the two endpoints in the Excel importer router, including Audit-P31
// canonical project collection writes (`projects/{projectId}/{col}` instead of
// `tenants/{uid}/...`), real tenantId resolution, and `/excel` membership gate.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';
// ─── Module mocks (must be hoisted via vi.mock before route import) ────

const verifyAuthMock = vi.fn();
const idempotencyKeyMiddleware = vi.fn(
  (_req: Request, _res: Response, _next: NextFunction): void => {},
);
const idempotencyKeyFactory = vi.fn(
  (_opts?: unknown) => idempotencyKeyMiddleware,
);
const auditServerEventMock = vi.fn(async () => true);
const captureRouteErrorMock = vi.fn();

const parseXlsxMock = vi.fn();
const validateRowsMock = vi.fn();
const dedupeMock = vi.fn();

// B17 + P31: assertProjectMember and resolveProjectTenantId read `projects/{projectId}`.
const projectSeed = vi.hoisted(() => ({
  current: null as null | { members?: string[]; createdBy?: string; tenantId?: string },
}));

const firestorePaths = vi.hoisted(() => ({
  queried: [] as string[],
  written: [] as string[],
}));

vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) =>
    verifyAuthMock(req, res, next),
}));

vi.mock('../../server/middleware/idempotencyKey.js', () => ({
  idempotencyKey: (opts?: unknown) => idempotencyKeyFactory(opts),
}));

vi.mock('../../server/middleware/auditLog.js', () => ({
  auditServerEvent: auditServerEventMock,
}));

vi.mock('../../server/middleware/captureRouteError.js', () => ({
  captureRouteError: captureRouteErrorMock,
}));

vi.mock('../../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

class FakeXlsxReaderError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'XlsxReaderError';
    this.code = code;
  }
}

vi.mock('../../services/excelImporter/index.js', () => ({
  parseXlsx: (...args: unknown[]) => parseXlsxMock(...args),
  validateRows: (...args: unknown[]) => validateRowsMock(...args),
  dedupe: (...args: unknown[]) => dedupeMock(...args),
  XlsxReaderError: FakeXlsxReaderError,
  UNIQUE_KEY_BY_KIND: {
    workers: 'rut',
    epp: 'serial',
    trainings: null,
    incidents: 'id',
    projects: 'name',
    risks: 'id',
  },
}));

const batchSetMock = vi.fn((_ref: unknown, _data: unknown): void => {});
const batchCommitMock = vi.fn(async (): Promise<void> => undefined);
const collectionDocMock = vi.fn((_id?: string) => ({ id: 'doc-fake' }));

vi.mock('firebase-admin', () => {
  function makeColl(basePath: string): any {
    return {
      doc: (id?: string) => makeDoc(id ? `${basePath}/${id}` : `${basePath}/doc-fake`),
      limit: (_n: number) => ({
        get: async () => {
          firestorePaths.queried.push(basePath);
          return { forEach: () => {} };
        },
      }),
      get: async () => {
        firestorePaths.queried.push(basePath);
        return { forEach: () => {} };
      },
    };
  }
  function makeDoc(docPath: string): any {
    return {
      id: 'doc-fake',
      path: docPath,
      collection: (sub: string) => makeColl(`${docPath}/${sub}`),
      get: async () => ({ exists: false, data: () => undefined }),
    };
  }
  const firestoreFn: any = () => ({
    collection: (name: string) => {
      if (name === 'projects') {
        return {
          doc: (id?: string) => {
            const docPath = `projects/${id ?? 'doc-fake'}`;
            return {
              id: id ?? 'doc-fake',
              path: docPath,
              collection: (sub: string) => makeColl(`${docPath}/${sub}`),
              get: async () => ({
                exists: projectSeed.current !== null,
                data: () => projectSeed.current ?? undefined,
              }),
            };
          },
          limit: (_n2: number) => ({ get: async () => ({ forEach: () => {} }) }),
          get: async () => ({ forEach: () => {} }),
        };
      }
      const c = makeColl(name);
      const origDoc = c.doc;
      c.doc = (id?: string) => {
        collectionDocMock(id);
        return origDoc(id);
      };
      return c;
    },
    batch: () => ({
      set: (ref: { path?: string }, data: unknown) => {
        if (ref?.path) firestorePaths.written.push(ref.path);
        batchSetMock(ref, data);
      },
      commit: batchCommitMock,
    }),
  });
  firestoreFn.FieldValue = {
    serverTimestamp: () => 'SERVER_TIMESTAMP',
  };
  return {
    default: {
      firestore: firestoreFn,
    },
  };
});

async function buildApp(): Promise<Express> {
  const mod = await import('../../server/routes/import.js');
  const importRouter = (mod as { default: express.Router }).default;
  const app = express();
  app.use('/api', importRouter);
  return app;
}

beforeEach(() => {
  vi.resetModules();
  verifyAuthMock.mockReset();
  idempotencyKeyMiddleware.mockReset();
  idempotencyKeyFactory.mockClear();
  auditServerEventMock.mockClear();
  captureRouteErrorMock.mockClear();
  parseXlsxMock.mockReset();
  validateRowsMock.mockReset();
  dedupeMock.mockReset();
  batchSetMock.mockReset();
  batchCommitMock.mockReset();
  batchCommitMock.mockResolvedValue(undefined);
  collectionDocMock.mockClear();
  projectSeed.current = null;
  firestorePaths.queried = [];
  firestorePaths.written = [];

  idempotencyKeyMiddleware.mockImplementation(
    (_req: Request, _res: Response, next: NextFunction) => next(),
  );
});

function authOK(uid = 'uid-test') {
  verifyAuthMock.mockImplementation(
    (req: Request, _res: Response, next: NextFunction) => {
      req.user = { uid, email: `${uid}@test.com` };
      next();
    },
  );
}

function authReject(status = 401, body: object = { error: 'Unauthorized' }) {
  verifyAuthMock.mockImplementation(
    (_req: Request, res: Response, _next: NextFunction) => {
      res.status(status).json(body);
    },
  );
}

describe('POST /api/import/excel — validate-only', () => {
  it('returns 401 when verifyAuth rejects', async () => {
    authReject(401, { error: 'Unauthorized: No token provided' });
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/excel')
      .send({ kind: 'workers', base64: 'AAAA' });
    expect(res.status).toBe(401);
    expect(parseXlsxMock).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid payload (missing base64)', async () => {
    authOK();
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/excel')
      .send({ kind: 'workers' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_payload');
    expect(Array.isArray(res.body.issues)).toBe(true);
    expect(parseXlsxMock).not.toHaveBeenCalled();
  });

  it('returns 403 forbidden when options.projectId is provided and caller is NOT a member, without calling loadExistingKeys', async () => {
    authOK('intruder-uid');
    projectSeed.current = { members: ['other-member'], createdBy: 'owner' };
    const app = await buildApp();

    const res = await request(app)
      .post('/api/import/excel')
      .send({
        kind: 'workers',
        base64: 'AAAA',
        options: { projectId: 'proj-locked', checkExisting: true },
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
    expect(parseXlsxMock).not.toHaveBeenCalled();
    expect(firestorePaths.queried).toHaveLength(0);
  });

  it('returns 400 when XlsxReaderError is thrown by parseXlsx', async () => {
    authOK();
    parseXlsxMock.mockRejectedValueOnce(
      new FakeXlsxReaderError('Archivo corrupto', 'invalid_file'),
    );
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/excel')
      .send({ kind: 'workers', base64: 'AAAA' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_file');
    expect(res.body.message).toMatch(/corrupto/);
    expect(captureRouteErrorMock).not.toHaveBeenCalled();
  });

  it('happy path: returns 200 with summary and queries canonical project collection when checkExisting=true', async () => {
    authOK('uid-happy');
    projectSeed.current = { members: ['uid-happy'], tenantId: 'tenant-real' };
    parseXlsxMock.mockResolvedValueOnce({
      sheets: [
        {
          name: 'Workers',
          rows: [
            { rowNumber: 2, data: { rut: '11.111.111-1', fullName: 'Ana' } },
            { rowNumber: 3, data: { rut: '22.222.222-2', fullName: 'Beto' } },
          ],
          columns: ['rut', 'fullName'],
        },
      ],
      primarySheet: {
        name: 'Workers',
        rows: [
          { rowNumber: 2, data: { rut: '11.111.111-1', fullName: 'Ana' } },
          { rowNumber: 3, data: { rut: '22.222.222-2', fullName: 'Beto' } },
        ],
        columns: ['rut', 'fullName'],
      },
    });
    validateRowsMock.mockReturnValueOnce({
      valid: [
        { rowNumber: 2, record: { rut: '11.111.111-1', fullName: 'Ana' } },
        { rowNumber: 3, record: { rut: '22.222.222-2', fullName: 'Beto' } },
      ],
      invalid: [],
      totalIssues: 0,
    });
    dedupeMock.mockReturnValueOnce({
      unique: [
        { rowNumber: 2, record: { rut: '11.111.111-1', fullName: 'Ana' } },
        { rowNumber: 3, record: { rut: '22.222.222-2', fullName: 'Beto' } },
      ],
      duplicates: [],
    });

    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/excel')
      .send({
        kind: 'workers',
        base64: 'AAAA',
        options: { projectId: 'proj-1', checkExisting: true },
      });

    expect(res.status).toBe(200);
    expect(firestorePaths.queried).toContain('projects/proj-1/workers');
    expect(firestorePaths.queried.some((p) => p.startsWith('tenants/'))).toBe(false);
    expect(res.body).toMatchObject({
      kind: 'workers',
      totalRows: 2,
      valid: 2,
      invalid: 0,
      duplicates: 0,
      sheetName: 'Workers',
    });
    expect(auditServerEventMock).toHaveBeenCalledWith(
      expect.anything(),
      'import.excel.validated',
      'import',
      expect.objectContaining({ kind: 'workers', totalRows: 2, valid: 2 }),
    );
  });

  it('returns 200 with totalRows=0 when sheet is empty', async () => {
    authOK();
    parseXlsxMock.mockResolvedValueOnce({
      sheets: [{ name: 'Sheet1', rows: [], columns: [] }],
      primarySheet: { name: 'Sheet1', rows: [], columns: [] },
    });
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/excel')
      .send({ kind: 'workers', base64: 'AAAA' });
    expect(res.status).toBe(200);
    expect(res.body.totalRows).toBe(0);
    expect(res.body.valid).toBe(0);
    expect(validateRowsMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/import/commit — persist a validated batch', () => {
  it('returns 401 when verifyAuth rejects', async () => {
    authReject();
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/commit')
      .send({ kind: 'workers', records: [{ rut: '1' }], projectId: 'p1' });
    expect(res.status).toBe(401);
    expect(batchCommitMock).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid payload (records empty)', async () => {
    authOK();
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/commit')
      .send({ kind: 'workers', records: [], projectId: 'p1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_payload');
    expect(batchCommitMock).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid payload (kind not in enum)', async () => {
    authOK();
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/commit')
      .send({ kind: 'invalid-kind', records: [{ x: 1 }], projectId: 'p1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_payload');
  });

  it('returns 403 when the caller is not a member of the project (B17)', async () => {
    authOK('intruder');
    projectSeed.current = { members: ['someone-else'], createdBy: 'owner' };
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/commit')
      .send({ kind: 'workers', records: [{ rut: '1' }], projectId: 'proj-X' });
    expect(res.status).toBe(403);
    expect(batchCommitMock).not.toHaveBeenCalled();
  });

  it('writes to canonical projects/{projectId}/{collection} (NOT tenants/{uid}) and stamps projectSeed.tenantId', async () => {
    authOK('uid-commit');
    projectSeed.current = { members: ['uid-commit'], tenantId: 'tenant-corp-99' };
    const app = await buildApp();
    const records = [
      { rut: '11.111.111-1', fullName: 'Ana' },
      { rut: '22.222.222-2', fullName: 'Beto' },
    ];
    const res = await request(app)
      .post('/api/import/commit')
      .send({ kind: 'workers', records, projectId: 'proj-X' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      kind: 'workers',
      projectId: 'proj-X',
      writtenCount: 2,
      failedRowNumbers: [],
    });
    expect(firestorePaths.written).toEqual([
      'projects/proj-X/workers/doc-fake',
      'projects/proj-X/workers/doc-fake',
    ]);
    expect(firestorePaths.written.some((p) => p.startsWith('tenants/'))).toBe(false);
    expect(batchSetMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        projectId: 'proj-X',
        tenantId: 'tenant-corp-99',
        _importedBy: 'uid-commit',
      }),
    );
    expect(batchCommitMock).toHaveBeenCalledTimes(1);
  });

  it('maps kind="epp" to canonical projects/{projectId}/epp_items collection', async () => {
    authOK('uid-epp');
    projectSeed.current = { members: ['uid-epp'], tenantId: 'tenant-epp' };
    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/commit')
      .send({ kind: 'epp', records: [{ serial: 'CASCO-01' }], projectId: 'proj-E' });

    expect(res.status).toBe(200);
    expect(firestorePaths.written).toEqual(['projects/proj-E/epp_items/doc-fake']);
  });

  it('idempotency: middleware shortcut returns the cached response without invoking the handler', async () => {
    authOK('uid-idem');
    idempotencyKeyMiddleware.mockImplementation(
      (_req: Request, res: Response, _next: NextFunction) => {
        res
          .status(200)
          .setHeader('Idempotent-Replayed', 'true')
          .json({
            success: true,
            kind: 'workers',
            projectId: 'proj-X',
            writtenCount: 2,
            failedRowNumbers: [],
            __replayed: true,
          });
      },
    );

    const app = await buildApp();
    const res = await request(app)
      .post('/api/import/commit')
      .set('Idempotency-Key', 'idem-key-1')
      .send({
        kind: 'workers',
        records: [{ rut: '1' }, { rut: '2' }],
        projectId: 'proj-X',
      });

    expect(res.status).toBe(200);
    expect(res.body.__replayed).toBe(true);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(batchCommitMock).not.toHaveBeenCalled();
    expect(auditServerEventMock).not.toHaveBeenCalled();
  });
});

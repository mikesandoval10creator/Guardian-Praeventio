// Real-router supertest for OLA 0 · V6 audited emergency write endpoints
// (src/server/routes/emergencyAuditedWrites.ts).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  return adminMock(() => H.db!);
});

vi.mock('firebase-admin/firestore', async () => {
  const { FieldValue } = await import('../helpers/fakeFirestore');
  return {
    getFirestore: () => H.db!,
    FieldValue,
  };
});

vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    (req as Request & { user: Record<string, unknown> }).user = {
      uid,
      email: `${uid}@test.com`,
      tenantId: req.header('x-test-tenant') || undefined,
    };
    next();
  },
}));

vi.mock('express-rate-limit', () => {
  const rateLimit = () => (_req: Request, _res: Response, next: NextFunction) => next();
  rateLimit.ipKeyGenerator = () => 'ip';
  return { default: rateLimit, ipKeyGenerator: () => 'ip' };
});

vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../server/middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));

vi.mock('../../services/auth/customClaims.js', () => ({
  resolveAssignedSitesCheck: () => ({ resolved: false, member: false }),
}));

import emergencyAuditedWritesRouter from '../../server/routes/emergencyAuditedWrites.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/emergency', emergencyAuditedWritesRouter);
  return app;
}

function seedProject(
  db: ReturnType<typeof createFakeFirestore>,
  projectId: string,
  { createdBy, members = [] }: { createdBy?: string; members?: string[] },
) {
  db._seed(`projects/${projectId}`, {
    tenantId: projectId,
    createdBy: createdBy ?? members[0] ?? 'owner',
    members,
    name: projectId,
  });
}

beforeEach(() => {
  H.db = createFakeFirestore();
});

describe('V6 — audited emergency write endpoints', () => {
  const cases = [
    {
      path: '/api/emergency/messages',
      expectedStatus: 201,
      auditAction: 'emergency_message_created',
      collectionPrefix: 'projects/p1/emergency_messages/',
      payload: {
        projectId: 'p1',
        type: 'seismic_auto',
        magnitude: 5.4,
        place: 'Antofagasta',
        source: 'useSeismicMonitor',
      },
    },
    {
      path: '/api/emergency/chat',
      expectedStatus: 201,
      auditAction: 'emergency_chat_message_sent',
      collectionPrefix: 'projects/p1/emergency_chat/',
      payload: {
        projectId: 'p1',
        text: 'Sector A evacuado',
        sender: 'Ana Soto',
        senderRole: 'Administrador',
      },
    },
    {
      path: '/api/emergency/safety',
      expectedStatus: 200,
      auditAction: 'emergency_worker_safety_marked',
      collectionPrefix: 'projects/p1/emergency_safety/w-1',
      payload: {
        projectId: 'p1',
        workerId: 'w-1',
        status: 'safe',
        activationEventId: 'ev-9',
      },
    },
    {
      path: '/api/emergency/plans',
      expectedStatus: 201,
      auditAction: 'emergency_plan_saved',
      collectionPrefix: 'projects/p1/emergency_plans/',
      payload: {
        projectId: 'p1',
        title: 'Plan de Emergencia - 2027-01-01',
        content: '# Plan de evacuación',
        status: 'active',
      },
    },
    {
      path: '/api/emergency/protocols',
      expectedStatus: 201,
      auditAction: 'emergency_protocol_saved',
      collectionPrefix: 'projects/p1/emergency_protocols/',
      payload: {
        projectId: 'p1',
        title: 'Plan de Emergencia: Sismo',
        category: 'Generado por IA',
        lastReview: '2027-01-01',
        status: 'active',
        document: {
          name: 'Plan de Emergencia: Sismo',
          category: 'Plan de Emergencia',
          status: 'Vigente',
          uploadDate: '2027-01-01T00:00:00.000Z',
          uploadedBy: 'Prevencionista',
          content: { objetivo: 'Evacuar sin lesiones' },
          storagePath: 'projects/p1/documents/pe_sismo.pdf',
          isGenerated: true,
        },
      },
    },
    {
      path: '/api/emergency/brigade-assignments',
      expectedStatus: 200,
      auditAction: 'emergency_brigade_assignment_updated',
      collectionPrefix: 'projects/p1/brigade_config/assignments',
      payload: {
        projectId: 'p1',
        roleKey: 'jefe',
        responsable: 'Carla Muñoz',
      },
    },
  ] as const;

  for (const tc of cases) {
    it(`${tc.path} rejects non-members with 403`, async () => {
      seedProject(H.db!, 'p1', { createdBy: 'u2', members: ['u2'] });
      const res = await request(buildApp())
        .post(tc.path)
        .set('x-test-uid', 'u1')
        .send(tc.payload);
      expect(res.status).toBe(403);
      expect((res.body as Record<string, unknown>).error).toBe('forbidden');
    });

    it(`${tc.path} rejects agent headers with 403`, async () => {
      seedProject(H.db!, 'p1', { createdBy: 'u1', members: ['u1'] });
      const res = await request(buildApp())
        .post(tc.path)
        .set('x-test-uid', 'u1')
        .set('x-agent-key', 'agk_test_123')
        .send(tc.payload);
      expect(res.status).toBe(403);
    });

    it(`${tc.path} persists the record and writes a server-sourced audit_logs entry`, async () => {
      seedProject(H.db!, 'p1', { createdBy: 'u1', members: ['u1'] });
      const res = await request(buildApp())
        .post(tc.path)
        .set('x-test-uid', 'u1')
        .send(tc.payload);

      expect(res.status).toBe(tc.expectedStatus);
      expect(res.body).toMatchObject({ audited: true });

      const writtenDoc = [...H.db!._store.keys()].find((k) =>
        k.startsWith(tc.collectionPrefix),
      );
      expect(writtenDoc).toBeDefined();

      const auditEntry = [...H.db!._store.entries()].find(
        ([k, v]) =>
          k.startsWith('audit_logs/') &&
          (v as Record<string, unknown>).action === tc.auditAction,
      );
      expect(auditEntry).toBeDefined();
      expect(auditEntry![1]).toMatchObject({
        action: tc.auditAction,
        module: 'emergency',
        projectId: 'p1',
        userId: 'u1',
        source: 'server',
      });
    });
  }
});

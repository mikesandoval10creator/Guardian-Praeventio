// Integration tests for DS-67 / DS-76 jurisdiction gate (resolveComplianceCountry).
// Verifies that non-CL projects (e.g. MX) are rejected with HTTP 400 at the
// route layer and CL projects succeed.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => H.db,
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  return adminMock(() => H.db!);
});

vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & {
      user: { uid: string; email: string; tenantId?: string; role?: string };
    }).user = {
      uid: 'prev-uid',
      email: 'prev@example.com',
      role: 'prevencionista',
      tenantId: 't-1',
    };
    next();
  },
}));

vi.mock('../../server/middleware/auditLog.js', () => ({
  auditServerEvent: vi.fn(async () => true),
}));

vi.mock('../../server/middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
}));

import ds67ds76Router from '../../server/routes/ds67ds76.js';
import { createComplianceKmsSigningRouter } from '../../server/routes/complianceKmsSigning.js';
import { JurisdictionNotSupportedError } from '../../services/compliance/ds67/ds67Service.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/compliance', ds67ds76Router);
  return app;
}

const ds67Payload = {
  tenantId: 't-1',
  companyName: 'Empresa Test SpA',
  companyRut: '11.111.111-1',
  companyAddress: 'Av. Apoquindo 100',
  scopeOfApplication: 'Toda la faena',
  workerObligations: ['Usar EPP'],
  workerProhibitions: ['No fumar'],
  sanctions: 'Multa interna',
  complaintProcedure: 'Canal CPHS',
  effectiveFrom: '2026-01-01',
};

const ds76Payload = {
  tenantId: 't-1',
  principalCompanyName: 'Mandante Test SA',
  principalCompanyRut: '11.111.111-1',
  contractorCompanyName: 'Contratista Test SpA',
  contractorCompanyRut: '76.123.456-0',
  worksiteName: 'Faena Norte',
  worksiteAddress: 'Km 12 Ruta 5',
  sstManagementPlan: 'Plan SST vigente',
  managementSystemDescription: 'SGSST certificado',
  supervisionScheme: 'Supervisión diaria',
  trainingItems: [{ topic: 'Inducción', hours: 4 }],
  susesoFiscalizationRecord: 'Sin observaciones',
};

beforeEach(() => {
  H.db = createFakeFirestore();
});

describe('DS-67 / DS-76 route jurisdiction gate', () => {
  it('rejects POST /ds67 with 400 when projectId country is MX', async () => {
    H.db!._seed('projects/p-mx', { tenantId: 't-1', country: 'MX' });
    const res = await request(buildApp())
      .post('/api/compliance/ds67')
      .send({ ...ds67Payload, projectId: 'p-mx' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('jurisdiction_not_supported');
    expect(res.body.country).toBe('MX');
  });

  it('rejects POST /ds76 with 400 when projectId coordinates resolve to MX', async () => {
    // Mexico City coordinates -> countryFromCoordsAsync resolves MX
    H.db!._seed('projects/p-cdmx', {
      tenantId: 't-1',
      location: { lat: 19.4326, lng: -99.1332 },
    });
    const res = await request(buildApp())
      .post('/api/compliance/ds76')
      .send({ ...ds76Payload, projectId: 'p-cdmx' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('jurisdiction_not_supported');
    expect(res.body.country).toBe('MX');
  });

  it('allows POST /ds67 with 200 when projectId country is CL', async () => {
    H.db!._seed('projects/p-cl', { tenantId: 't-1', country: 'CL' });
    const res = await request(buildApp())
      .post('/api/compliance/ds67')
      .send({ ...ds67Payload, projectId: 'p-cl' });

    expect(res.status).toBe(200);
    expect(res.body.form?.folio).toMatch(/^DS67-/);
    expect(typeof res.body.pdfBase64).toBe('string');
  });

  it('maps JurisdictionNotSupportedError to 400 in complianceKmsSigningRouter', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createComplianceKmsSigningRouter({
        verifyCaller: (_req, _res, next) => next(),
        signDocument: async () => {
          throw new JurisdictionNotSupportedError('DS67', 'MX');
        },
        auditSignature: async () => undefined,
      }),
    );

    const res = await request(app)
      .post('/api/compliance/ds67/f-1/kms-sign')
      .send({ tenantId: 't-1', projectId: 'p-mx' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('jurisdiction_not_supported');
  });
});

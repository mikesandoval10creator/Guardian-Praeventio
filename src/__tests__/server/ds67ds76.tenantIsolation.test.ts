// Security regression tests — Etapa 11 #5 (Audit-2026-12-16 P1):
// Verifies that `resolveComplianceCountry(tenantId, projectId)` strictly enforces
// tenant ownership on `projects/{projectId}`, preventing a caller in a non-CL
// tenant from supplying another tenant's CL projectId to bypass the DS-67/DS-76
// jurisdiction gate or probe foreign project metadata.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
  warn: vi.fn(),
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
  logger: { error: vi.fn(), warn: H.warn, debug: vi.fn(), info: vi.fn() },
}));

import ds67ds76Router, { resolveComplianceCountry } from '../../server/routes/ds67ds76.js';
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
  H.warn.mockClear();
});

describe('resolveComplianceCountry — P1 multi-tenant isolation (Audit-2026-12-16)', () => {
  it('ignores foreign tenant projectId country and falls back to caller tenant country', async () => {
    H.db!._seed('tenants/t-1', { country: 'MX' });
    H.db!._seed('projects/p-foreign-cl', { tenantId: 't-2', country: 'CL' });

    const resolved = await resolveComplianceCountry('t-1', 'p-foreign-cl');
    expect(resolved).toBe('MX');
    expect(H.warn).toHaveBeenCalledWith(
      'compliance_country_cross_tenant_project_ignored',
      { tenantId: 't-1', projectId: 'p-foreign-cl' },
    );

    const res = await request(buildApp())
      .post('/api/compliance/ds67')
      .send({ ...ds67Payload, projectId: 'p-foreign-cl' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('jurisdiction_not_supported');
    expect(res.body.country).toBe('MX');
  });

  it('ignores foreign tenant projectId coordinates and falls back to caller own project', async () => {
    H.db!._seed('projects/p-own-mx', { tenantId: 't-1', country: 'MX' });
    H.db!._seed('projects/p-foreign-santiago', {
      tenantId: 't-2',
      location: { lat: -33.4489, lng: -70.6693 },
    });

    const res = await request(buildApp())
      .post('/api/compliance/ds76')
      .send({ ...ds76Payload, projectId: 'p-foreign-santiago' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('jurisdiction_not_supported');
    expect(res.body.country).toBe('MX');
  });

  it('fails closed on unowned project document missing tenantId', async () => {
    H.db!._seed('tenants/t-1', { country: 'PE' });
    H.db!._seed('projects/p-unowned', { country: 'CL' });

    const resolved = await resolveComplianceCountry('t-1', 'p-unowned');
    expect(resolved).toBe('PE');
    expect(H.warn).toHaveBeenCalledWith(
      'compliance_country_cross_tenant_project_ignored',
      { tenantId: 't-1', projectId: 'p-unowned' },
    );
  });

  it('still resolves explicit country for a project owned by the caller tenant', async () => {
    H.db!._seed('tenants/t-1', { country: 'MX' });
    H.db!._seed('projects/p-own-cl', { tenantId: 't-1', country: 'CL' });

    const resolved = await resolveComplianceCountry('t-1', 'p-own-cl');
    expect(resolved).toBe('CL');
    expect(H.warn).not.toHaveBeenCalled();

    const res = await request(buildApp())
      .post('/api/compliance/ds67')
      .send({ ...ds67Payload, projectId: 'p-own-cl' });

    expect(res.status).toBe(200);
    expect(res.body.form?.folio).toMatch(/^DS67-/);
  });
});

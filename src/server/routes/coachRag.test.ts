// Praeventio Guard — coachRag router contract & Zettelkasten RAG grounding tests.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../../__tests__/helpers/fakeFirestore').createFakeFirestore> | null,
  aiAdapter: {
    name: 'noop' as 'noop' | 'gemini-consumer' | 'vertex-ai',
    region: 'none',
    isAvailable: false,
    generate: vi.fn(async (): Promise<{ text: string; provider: 'noop' | 'gemini-consumer' | 'vertex-ai' }> => ({
      text: '',
      provider: 'noop',
    })),
  },
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../../__tests__/helpers/fakeFirestore');
  return adminMock(() => H.db!);
});
vi.mock('../middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) return void res.status(401).json({ error: 'unauthorized' });
    const role = req.header('x-test-role');
    (req as Request & { user: { uid: string; role?: string } }).user = role
      ? { uid, role }
      : { uid };
    next();
  },
}));
vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));
vi.mock('../../services/ai/index.js', () => ({
  getAiAdapter: () => H.aiAdapter,
}));

import coachRagRouter from './coachRag';
import { createFakeFirestore } from '../../__tests__/helpers/fakeFirestore';

type Layer = { route?: { path: string; methods: Record<string, boolean> } };
const layers = (coachRagRouter as unknown as { stack: Layer[] }).stack;

function hasPost(path: string): boolean {
  return layers.some(
    (l) => l.route?.path === path && l.route?.methods.post === true,
  );
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/sprint-k', coachRagRouter);
  return app;
}

describe('coachRagRouter (wire-up contract)', () => {
  it('exports a Router instance', () => {
    expect(coachRagRouter).toBeDefined();
    expect(typeof coachRagRouter).toBe('function');
  });

  it('registers POST /:projectId/coach-rag/search-top-k', () => {
    expect(hasPost('/:projectId/coach-rag/search-top-k')).toBe(true);
  });

  it('registers POST /:projectId/coach-rag/list-chunks', () => {
    expect(hasPost('/:projectId/coach-rag/list-chunks')).toBe(true);
  });

  it('registers POST /:projectId/coach-rag/get-domain-prompt', () => {
    expect(hasPost('/:projectId/coach-rag/get-domain-prompt')).toBe(true);
  });

  it('registers POST /:projectId/coach-rag/zk-context', () => {
    expect(hasPost('/:projectId/coach-rag/zk-context')).toBe(true);
  });
});

describe('POST /:projectId/coach-rag/zk-context (Zettelkasten RAG + citation enforcement)', () => {
  const URL = '/api/sprint-k/p1/coach-rag/zk-context';

  beforeEach(() => {
    H.db = createFakeFirestore();
    H.db._seed('projects/p1', { tenantId: 't1', members: ['u1'] });
    H.db._seed('projects/p2', { tenantId: 't2', members: ['u2'] });
    H.db._seed('projects/p-no-tenant', { members: ['u1'] });

    // Grounded nodes for tenant t1 / project p1 (canonical `nodes` collection)
    H.db._seed('nodes/t1_p1_risk-altura-1', {
      id: 'risk-altura-1',
      type: 'Riesgo',
      title: 'Caída desde altura en andamios',
      description: 'Trabajo sobre 1.8m en faena norte.',
      tags: ['altura', 'andamios'],
      connections: ['epp-arnes-1'],
      severity: 'high',
      projectId: 'p1',
      tenantId: 't1',
    });
    H.db._seed('nodes/t1_p1_epp-arnes-1', {
      id: 'epp-arnes-1',
      type: 'EPP',
      title: 'Arnés de cuerpo completo NCh 1258',
      description: 'Contacto de seguridad obligatorio para trabajo en altura.',
      tags: ['epp', 'altura'],
      connections: [],
      projectId: 'p1',
      tenantId: 't1',
    });
    // Cross-project node inside t1 — must NOT leak into p1 queries
    H.db._seed('nodes/t1_p2_risk-other-proj', {
      id: 'risk-other-proj',
      type: 'Riesgo',
      title: 'Riesgo secreto altura proyecto ajeno',
      description: 'Solo proyecto p2.',
      tags: ['altura'],
      connections: [],
      projectId: 'p2',
      tenantId: 't1',
    });
    // Cross-tenant node — must NEVER leak into t1
    H.db._seed('nodes/t2_p1_risk-tenant-2', {
      id: 'risk-tenant-2',
      type: 'Riesgo',
      title: 'Riesgo altura otro tenant',
      description: 'Datos confidenciales tenant 2.',
      tags: ['altura'],
      connections: [],
      projectId: 'p1',
      tenantId: 't2',
    });
    // Worker PII node — hidden from non-privileged callers, PII stripped
    H.db._seed('nodes/t1_p1_worker-pii-1', {
      id: 'worker-pii-1',
      type: 'Trabajador',
      title: 'Trabajador altura Juan 12.345.678-9',
      description: 'Contacto juan@empresa.cl para trabajo en altura.',
      tags: ['altura'],
      connections: [],
      projectId: 'p1',
      tenantId: 't1',
      metadata: { workerRut: '12.345.678-9' },
    });

    H.aiAdapter = {
      name: 'noop',
      region: 'none',
      isAvailable: false,
      generate: vi.fn(async () => ({ text: '', provider: 'noop' as const })),
    };
  });

  it('401 without authentication', async () => {
    const res = await request(buildApp()).post(URL).send({ question: 'altura' });
    expect(res.status).toBe(401);
  });

  it('400 invalid_payload when question is missing, empty, or whitespace-only', async () => {
    const emptyRes = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: '' });
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.body.error).toBe('invalid_payload');

    const wsRes = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: '   ' });
    expect(wsRes.status).toBe(400);
    expect(wsRes.body.error).toBe('invalid_payload');
  });

  it('403 forbidden when caller is not a project member', async () => {
    const res = await request(buildApp())
      .post('/api/sprint-k/p2/coach-rag/zk-context')
      .set('x-test-uid', 'u1')
      .send({ question: 'altura' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });

  it('404 tenant_not_found when project has no tenantId', async () => {
    const res = await request(buildApp())
      .post('/api/sprint-k/p-no-tenant/coach-rag/zk-context')
      .set('x-test-uid', 'u1')
      .send({ question: 'altura' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('tenant_not_found');
  });

  it('200 builds tenant/project-fenced context and deterministic [nodeId] cited answer without external LLM', async () => {
    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: '¿Qué EPP necesito para caída en altura?' });

    expect(res.status).toBe(200);
    expect(res.body.isEmpty).toBe(false);
    expect(res.body.provider).toBe('deterministic-fallback');
    expect(res.body.fallbackUsed).toBe(false);
    expect(res.body.validation.ok).toBe(true);
    expect(res.body.groundingNodeIds).toContain('risk-altura-1');
    expect(res.body.groundingNodeIds).toContain('epp-arnes-1');
    // Tenant & project isolation + non-privileged worker PII exclusion
    expect(res.body.groundingNodeIds).not.toContain('risk-other-proj');
    expect(res.body.groundingNodeIds).not.toContain('risk-tenant-2');
    expect(res.body.groundingNodeIds).not.toContain('worker-pii-1');
    expect(res.body.answer).toContain('[risk-altura-1]');
  });

  it('200 returns canonical empty fallback when no nodes match in tenant/project graph', async () => {
    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: 'radiacion ionizante submarina' });

    expect(res.status).toBe(200);
    expect(res.body.isEmpty).toBe(true);
    expect(res.body.answer).toBe('no tengo info en el grafo del tenant');
    expect(res.body.validation.ok).toBe(true);
    expect(res.body.groundingNodeIds).toEqual([]);
  });

  it('enforces [nodeId] citations, ADR 0012 medical boundary, and anti-PII on candidate responses', async () => {
    // 1. Valid candidate response passes
    const validRes = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({
        question: 'altura andamios',
        candidateResponse: 'Para trabajo en altura se debe usar arnés NCh 1258 [epp-arnes-1].',
      });
    expect(validRes.status).toBe(200);
    expect(validRes.body.provider).toBe('candidate-validated');
    expect(validRes.body.fallbackUsed).toBe(false);
    expect(validRes.body.validation.ok).toBe(true);
    expect(validRes.body.answer).toContain('[epp-arnes-1]');

    // 2. Invented citation triggers fallback + reports invalidCitedNodeIds
    const hallucinatedRes = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({
        question: 'altura andamios',
        candidateResponse: 'Usar equipo inventado [fake-node-999].',
      });
    expect(hallucinatedRes.status).toBe(200);
    expect(hallucinatedRes.body.validation.ok).toBe(false);
    expect(hallucinatedRes.body.validation.violations).toContain('inline_citation_not_in_grounding');
    expect(hallucinatedRes.body.validation.invalidCitedNodeIds).toEqual(['fake-node-999']);
    expect(hallucinatedRes.body.fallbackUsed).toBe(true);
    expect(hallucinatedRes.body.provider).toBe('deterministic-fallback');
    expect(hallucinatedRes.body.answer).not.toContain('fake-node-999');

    // 3. Medical diagnosis phrase violates ADR 0012 and falls back safely
    const medicalRes = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({
        question: 'altura andamios',
        candidateResponse: 'El trabajador tiene vértigo crónico [risk-altura-1].',
      });
    expect(medicalRes.status).toBe(200);
    expect(medicalRes.body.validation.ok).toBe(false);
    expect(medicalRes.body.validation.violations).toContain('contains_medical_diagnosis_phrase');
    expect(medicalRes.body.fallbackUsed).toBe(true);
    expect(medicalRes.body.answer).not.toContain('tiene vértigo');
  });

  it('uses pluggable AI adapter when available and falls back deterministically when noop or ungrounded', async () => {
    // Pluggable AI returns grounded response
    H.aiAdapter = {
      name: 'gemini-consumer',
      region: 'us-central1',
      isAvailable: true,
      generate: vi.fn(async () => ({
        text: 'El trabajo en andamios [risk-altura-1] requiere arnés certificado [epp-arnes-1].',
        provider: 'gemini-consumer' as const,
      })),
    };

    const aiOk = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: 'altura andamios', generateAnswer: true });
    expect(aiOk.status).toBe(200);
    expect(aiOk.body.provider).toBe('gemini-consumer');
    expect(aiOk.body.fallbackUsed).toBe(false);
    expect(aiOk.body.validation.ok).toBe(true);
    expect(H.aiAdapter.generate).toHaveBeenCalledOnce();

    // Pluggable AI emits uncited text -> validator catches and falls back deterministically
    H.aiAdapter.generate = vi.fn(async () => ({
      text: 'Usa casco siempre sin citar nodo.',
      provider: 'gemini-consumer' as const,
    }));
    const aiUncited = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: 'altura andamios', generateAnswer: true });
    expect(aiUncited.status).toBe(200);
    expect(aiUncited.body.validation.ok).toBe(false);
    expect(aiUncited.body.validation.violations).toContain('no_inline_citations_in_text');
    expect(aiUncited.body.fallbackUsed).toBe(true);
    expect(aiUncited.body.provider).toBe('deterministic-fallback');

    // Pluggable AI throws -> graceful deterministic fallback (no 500)
    H.aiAdapter.generate = vi.fn(async () => {
      throw new Error('upstream timeout');
    });
    const aiErr = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: 'altura andamios', generateAnswer: true });
    expect(aiErr.status).toBe(200);
    expect(aiErr.body.provider).toBe('deterministic-fallback');
    expect(aiErr.body.fallbackUsed).toBe(true);
    expect(aiErr.body.validation.ok).toBe(true);
    expect(aiErr.body.answer).toContain('[risk-altura-1]');

    // Empty graph skips AI invocation and returns canonical empty answer
    const genMock = vi.fn(async () => ({
      text: 'should not be called',
      provider: 'gemini-consumer' as const,
    }));
    H.aiAdapter.generate = genMock;
    const aiEmpty = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: 'radiacion ionizante submarina', generateAnswer: true });
    expect(aiEmpty.status).toBe(200);
    expect(aiEmpty.body.isEmpty).toBe(true);
    expect(aiEmpty.body.answer).toBe('no tengo info en el grafo del tenant');
    expect(genMock).not.toHaveBeenCalled();
  });

  it('prevents contextUid bypass of project fencing and worker-PII filtering', async () => {
    // Non-privileged worker targeting worker-pii-1 by contextUid gets nothing from it
    const piiBlocked = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .set('x-test-role', 'operario')
      .send({ question: 'detalle trabajador', contextUid: 'worker-pii-1' });
    expect(piiBlocked.status).toBe(200);
    expect(piiBlocked.body.groundingNodeIds).not.toContain('worker-pii-1');

    // Cross-project contextUid inside same tenant is rejected from p1 context
    const crossProj = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .set('x-test-role', 'director_obra')
      .send({ question: 'detalle secreto', contextUid: 'risk-other-proj' });
    expect(crossProj.status).toBe(200);
    expect(crossProj.body.groundingNodeIds).not.toContain('risk-other-proj');
  });

  it('redacts formatted and unformatted RUTs/emails even when a privileged role queries worker-tagged nodes', async () => {
    H.db!._seed('nodes/t1_p1_worker-pii-1', {
      id: 'worker-pii-1',
      type: 'Trabajador',
      title: 'Trabajador altura Juan 12.345.678-9',
      description: 'Contacto juan@empresa.cl y rut 12345678-9 para trabajo en altura.',
      tags: ['altura'],
      connections: [],
      projectId: 'p1',
      tenantId: 't1',
      metadata: { workerRut: '12.345.678-9' },
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .set('x-test-role', 'director_obra')
      .send({ question: 'altura trabajador' });

    expect(res.status).toBe(200);
    expect(res.body.groundingNodeIds).toContain('worker-pii-1');
    expect(res.body.answer).not.toContain('12.345.678-9');
    expect(res.body.answer).not.toContain('12345678-9');
    expect(res.body.answer).not.toContain('juan@empresa.cl');
    expect(res.body.validation.ok).toBe(true);
  });

  it('ranks hubs ahead of isolated higher-keyword nodes using materialized centralityScore from canonical nodes', async () => {
    H.db!._seed('nodes/t1_p1_risk-leaf', {
      id: 'risk-leaf',
      type: 'Riesgo',
      title: 'Caída altura andamio aislado',
      description: 'Riesgo altura en andamios.',
      tags: ['altura', 'andamios'],
      connections: [],
      severity: 'medium',
      projectId: 'p1',
      tenantId: 't1',
      centralityScore: 0,
    });
    H.db!._seed('nodes/t1_p1_risk-hub', {
      id: 'risk-hub',
      type: 'Riesgo',
      title: 'Riesgo en faena',
      description: 'Riesgo altura muy conectado.',
      tags: ['altura'],
      connections: [],
      severity: 'critical',
      projectId: 'p1',
      tenantId: 't1',
      degree: 18,
      centralityScore: 18,
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ question: 'caída altura andamios', maxNodes: 4 });

    expect(res.status).toBe(200);
    expect(res.body.relevantNodes[0].id).toBe('risk-hub');
    const ids = res.body.relevantNodes.map((n: { id: string }) => n.id);
    expect(ids.indexOf('risk-hub')).toBeLessThan(ids.indexOf('risk-altura-1'));
    expect(ids.indexOf('risk-hub')).toBeLessThan(ids.indexOf('risk-leaf'));
    expect(res.body.groundingNodeIds).toContain('risk-hub');
  });
});

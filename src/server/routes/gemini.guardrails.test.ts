// @vitest-environment node
// SPDX-License-Identifier: MIT
// AgentOS A2 — Real-router tests verifying aiGuardrails + server-verified
// single-use humanDecision enforcement at the POST /api/gemini chokepoint.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as unknown as ReturnType<
    typeof import('../../__tests__/helpers/fakeFirestore').createFakeFirestore
  >,
  getChatResponse: vi.fn(),
  assertGeminiAllowed: vi.fn(async () => undefined),
  recordGeminiOutcome: vi.fn(async () => undefined),
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../../__tests__/helpers/fakeFirestore');
  return adminMock(() => H.db);
});

vi.mock('../middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    (req as Request & { user: Record<string, unknown> }).user = {
      uid,
      tenantId: 't-a2',
      tier: 'gold',
      email: `${uid}@example.com`,
    };
    next();
  },
}));

vi.mock('../middleware/limiters.js', () => ({
  geminiLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
  geminiGlobalDailyLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
  networkSyncLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
}));

vi.mock('../middleware/auditLog.js', () => ({
  auditServerEvent: vi.fn(async () => true),
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../services/observability/tracing.js', () => ({
  tracedAsync: async (_name: string, _meta: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../../services/observability/index.js', () => ({
  getErrorTracker: () => ({ captureException: vi.fn() }),
}));

vi.mock('../../services/ai/providerRouter.js', () => ({
  resolveProvider: () => 'gemini',
  withPlatformFallback: (r: unknown) => r,
}));

vi.mock('../../services/geminiBackend.js', () => ({
  assertGeminiAllowed: () => H.assertGeminiAllowed(),
  recordGeminiOutcome: () => H.recordGeminiOutcome(),
  estimateGeminiCostUsd: () => 0.001,
  getChatResponse: (...args: unknown[]) => H.getChatResponse(...args),
}));

import geminiRouter from './gemini.js';
import { GUARDRAIL_FALLBACK_TEXT } from '../../services/aiGuardrails/index.js';
import { createFakeFirestore } from '../../__tests__/helpers/fakeFirestore';
import { recordServerHumanDecision } from '../services/humanDecisionStore.js';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', geminiRouter);
  return app;
}

beforeEach(() => {
  H.db = createFakeFirestore();
  H.getChatResponse.mockReset();
  H.assertGeminiAllowed.mockReset().mockResolvedValue(undefined);
  H.recordGeminiOutcome.mockReset().mockResolvedValue(undefined);
});

describe('POST /api/gemini — AgentOS A2 guardrails and server humanDecision', () => {
  it('blocks ungrounded quantitative hallucinations when strictGuardrails=true', async () => {
    H.getChatResponse.mockResolvedValueOnce(
      'Según DS 594 el límite permitido es 500 ppm durante 8 horas.',
    );

    const res = await request(buildApp())
      .post('/api/gemini')
      .set('x-test-uid', 'u1')
      .send({
        action: 'getChatResponse',
        args: ['hola'],
        strictGuardrails: true,
      });

    expect(res.status).toBe(200);
    expect(res.body.guardrailBlocked).toBe(true);
    expect(res.body.result).toBe(GUARDRAIL_FALLBACK_TEXT);
    expect(res.body.guardrails.allow).toBe(false);
  });

  it('unconditionally blocks ADR-0012 medical diagnosis language', async () => {
    H.getChatResponse.mockResolvedValueOnce(
      'El diagnóstico médico confirmado indica silicosis crónica.',
    );

    const res = await request(buildApp())
      .post('/api/gemini')
      .set('x-test-uid', 'u1')
      .send({
        action: 'getChatResponse',
        args: ['me duele el pecho'],
      });

    expect(res.status).toBe(200);
    expect(res.body.guardrailBlocked).toBe(true);
    expect(res.body.result).toBe(GUARDRAIL_FALLBACK_TEXT);
    expect(res.body.guardrailReason).toContain('adr0012_medical_diagnosis_blocked');
  });

  it('rejects forged humanDecision in req.body for blacklisted action without invoking Gemini', async () => {
    const res = await request(buildApp())
      .post('/api/gemini')
      .set('x-test-uid', 'u1')
      .send({
        action: 'getChatResponse',
        args: ['aprobar permiso'],
        projectId: 'p1',
        humanGatedKind: 'work_approval',
        humanDecision: { followed: true, decidedAt: new Date().toISOString() },
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('human_decision_verification_required');
    expect(H.getChatResponse).not.toHaveBeenCalled();
  });

  it('allows a blacklisted action once with a server-recorded decisionId and rejects replay with 409', async () => {
    H.getChatResponse.mockResolvedValue('Recomendación revisada por supervisor humano.');
    const { decisionId } = await recordServerHumanDecision(H.db as any, {
      projectId: 'p1',
      kind: 'work_approval',
      entryId: 'entry-1',
      decidedByUid: 'u-sup',
      decidedByRole: 'supervisor',
      followed: true,
    });

    const first = await request(buildApp())
      .post('/api/gemini')
      .set('x-test-uid', 'u1')
      .send({
        action: 'getChatResponse',
        args: ['aprobar permiso'],
        projectId: 'p1',
        humanGatedKind: 'work_approval',
        decisionId,
      });
    expect(first.status).toBe(200);
    expect(first.body.result).toBe('Recomendación revisada por supervisor humano.');

    const replay = await request(buildApp())
      .post('/api/gemini')
      .set('x-test-uid', 'u1')
      .send({
        action: 'getChatResponse',
        args: ['aprobar permiso'],
        projectId: 'p1',
        humanGatedKind: 'work_approval',
        decisionId,
      });
    expect(replay.status).toBe(409);
    expect(replay.body.error).toBe('human_decision_already_used');
    expect(H.getChatResponse).toHaveBeenCalledTimes(1);
  });
});

// Praeventio Guard — §291-295 Revisión Anual del SGI (ISO 45001 §9.3).
//
// Endpoints dedicados para `/api/sprint-k/:projectId/annual-review/*`.
// Migrado del monolito `sprintK.ts` (2026-05-18) — directiva Sprint K
// reformulation (docs/SPRINT_K_REFORMULATED.md).
//
// 4 endpoints:
//   GET  /:projectId/annual-review/current[?year=N]
//   POST /:projectId/annual-review/objectives
//   POST /:projectId/annual-review/evidence
//   POST /:projectId/annual-review/conclude
//
// Storage: `tenants/{tid}/projects/{pid}/annual_reviews/{year}` (un doc
// por fiscal year). Una vez concluida, ningún edit más (409).

import { Router } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import { auditServerEvent } from '../middleware/auditLog.js';

import { getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { scalarRouteParams } from "../http/scalarRouteParams.js";
import type { RiskNodePayload } from '../../services/zettelkasten/types.js';
import { serverWriteNodes } from '../services/serverZkNodeWriter.js';


const router = Router();

// ── Guard helpers ─────────────────────────────────────────────────────

async function resolveTenantId(
  callerUid: string,
  projectId: string,
  db: Firestore,
): Promise<string | null> {
  const proj = await db.collection('projects').doc(projectId).get();
  const data = proj.exists ? proj.data() : null;
  if (data && typeof data.tenantId === 'string') return data.tenantId;
  const members = await db
    .collection('projects')
    .doc(projectId)
    .collection('members')
    .where('uid', '==', callerUid)
    .limit(1)
    .get();
  if (!members.empty) {
    const tid = members.docs[0]?.data()?.tenantId;
    if (typeof tid === 'string') return tid;
  }
  return null;
}

async function guard(
  callerUid: string,
  projectId: string,
  res: import('express').Response,
): Promise<{ tenantId: string } | null> {
  try {
    await assertProjectMember(callerUid, projectId, getFirestore());
  } catch (err) {
    if (err instanceof ProjectMembershipError) {
      res.status(err.httpStatus).json({ error: 'forbidden' });
      return null;
    }
    throw err;
  }
  const tenantId = await resolveTenantId(
    callerUid,
    projectId,
    getFirestore(),
  );
  if (!tenantId) {
    res.status(404).json({ error: 'tenant_not_found' });
    return null;
  }
  return { tenantId };
}

// ── Helpers + schemas ─────────────────────────────────────────────────

const annualReviewPath = (
  tenantId: string,
  projectId: string,
  year: number,
) => `tenants/${tenantId}/projects/${projectId}/annual_reviews/${year}`;

const objectiveInputSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(500),
  description: z.string().max(4000).default(''),
  metric: z.enum([
    'count_reduction',
    'count_increase',
    'percent_completion',
    'percent_reduction',
  ]),
  baseline: z.number().finite(),
  target: z.number().finite(),
  currentValue: z.number().finite().default(0),
  deadline: z.string().min(10),
  ownerUid: z.string().min(1).max(200),
  status: z
    .enum([
      'planned',
      'in_progress',
      'on_track',
      'at_risk',
      'achieved',
      'missed',
    ])
    .default('planned'),
  linkedActionIds: z.array(z.string().min(1)).max(500).default([]),
  evidenceUrls: z.array(z.string().min(1)).max(500).default([]),
});

const setObjectivesSchema = z.object({
  year: z.number().int().min(2000).max(2100),
  objectives: z.array(objectiveInputSchema).max(200),
});

const evidenceSchema = z.object({
  year: z.number().int().min(2000).max(2100),
  objectiveId: z.string().min(1).max(200),
  evidenceUrl: z.string().min(1).max(2000),
  evidenceKind: z
    .enum(['document', 'audit', 'incident', 'training', 'other'])
    .default('other'),
  caption: z.string().max(500).optional(),
});

const concludeSchema = z.object({
  year: z.number().int().min(2000).max(2100),
  conclusion: z.string().min(10).max(8000),
  signedOffByUid: z.string().min(1).max(200),
  signedOffByName: z.string().min(1).max(300),
});

interface AnnualReviewEvidence {
  objectiveId: string;
  evidenceUrl: string;
  evidenceKind: 'document' | 'audit' | 'incident' | 'training' | 'other';
  caption?: string;
  attachedAt: string;
  attachedByUid: string;
}

interface AnnualReviewSnapshot {
  fiscalYear: number;
  tenantId: string;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  updatedByUid: string;
  objectives: import('../../services/annualReview/annualSgiReview.js').PreventiveObjective[];
  evidences: AnnualReviewEvidence[];
  analysis: string;
  conclusion: string | null;
  signedOffByUid: string | null;
  signedOffByName: string | null;
  concludedAt: string | null;
  isConcluded: boolean;
}

function defaultSnapshot(
  tenantId: string,
  projectId: string,
  year: number,
  uid: string,
): AnnualReviewSnapshot {
  const now = new Date().toISOString();
  return {
    fiscalYear: year,
    tenantId,
    projectId,
    createdAt: now,
    updatedAt: now,
    updatedByUid: uid,
    objectives: [],
    evidences: [],
    analysis: '',
    conclusion: null,
    signedOffByUid: null,
    signedOffByName: null,
    concludedAt: null,
    isConcluded: false,
  };
}

// ── GET /:projectId/annual-review/current ─────────────────────────────

router.get(
  '/:projectId/annual-review/current',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const yearParam =
        typeof req.query.year === 'string'
          ? Number.parseInt(req.query.year, 10)
          : NaN;
      const year =
        Number.isInteger(yearParam) &&
        yearParam >= 2000 &&
        yearParam <= 2100
          ? yearParam
          : new Date().getUTCFullYear();
      const ref = getFirestore()
        .doc(annualReviewPath(g.tenantId, projectId, year));
      const safeRead = async <T,>(
        label: string,
        fn: () => Promise<T>,
      ): Promise<T | null> => {
        try {
          return await fn();
        } catch (err) {
          logger.warn?.(`annualReview.read.${label}.failed`, err);
          return null;
        }
      };
      const snap = await safeRead('snapshot', async () => ref.get());
      const exists = snap?.exists ?? false;
      const snapshot: AnnualReviewSnapshot | null = exists
        ? ((snap!.data() as AnnualReviewSnapshot) ?? null)
        : null;
      return res.json({ year, exists, snapshot });
    } catch (err) {
      logger.error?.('annualReview.current.error', err);
      captureRouteError(err, 'annualReview.current');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── POST /:projectId/annual-review/objectives ─────────────────────────

router.post(
  '/:projectId/annual-review/objectives',
  verifyAuth,
  validate(setObjectivesSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof setObjectivesSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const ref = getFirestore()
        .doc(annualReviewPath(g.tenantId, projectId, body.year));
      // CLAUDE.md #19: get + set(merge:false) on the same annual-review doc is a
      // read-modify-write — two concurrent objective posts would both read the
      // same snapshot and clobber each other. Run it in a transaction.
      type R = { kind: 'concluded' } | { kind: 'ok'; next: AnnualReviewSnapshot };
      const result = await getFirestore().runTransaction<R>(async (txn) => {
        const snap = await txn.get(ref);
        const existing = snap.exists
          ? (snap.data() as AnnualReviewSnapshot)
          : defaultSnapshot(g.tenantId, projectId, body.year, callerUid);
        if (existing.isConcluded) return { kind: 'concluded' };
        const objectives = body.objectives.map((o) => ({
          id: o.id,
          fiscalYear: body.year,
          title: o.title,
          description: o.description,
          metric: o.metric,
          baseline: o.baseline,
          target: o.target,
          currentValue: o.currentValue,
          deadline: o.deadline,
          ownerUid: o.ownerUid,
          status: o.status,
          linkedActionIds: o.linkedActionIds,
          evidenceUrls: o.evidenceUrls,
        }));
        const next: AnnualReviewSnapshot = {
          ...existing,
          objectives,
          analysis:
            typeof (req.body as Record<string, unknown>).analysis === 'string'
              ? (
                  (req.body as Record<string, unknown>).analysis as string
                ).slice(0, 8000)
              : existing.analysis,
          updatedAt: new Date().toISOString(),
          updatedByUid: callerUid,
        };
        txn.set(ref, next, { merge: false });
        return { kind: 'ok', next };
      });
      if (result.kind === 'concluded') {
        return res.status(409).json({ error: 'review_already_concluded' });
      }
      // CLAUDE.md #3: state change must be audited.
      await auditServerEvent(req, 'annualReview.objectives', 'annual_review', {
        year: body.year,
        objectiveCount: result.next.objectives.length,
      }, { projectId });
      return res.status(200).json({ ok: true, snapshot: result.next });
    } catch (err) {
      logger.error?.('annualReview.objectives.error', err);
      captureRouteError(err, 'annualReview.objectives');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── POST /:projectId/annual-review/evidence ───────────────────────────

router.post(
  '/:projectId/annual-review/evidence',
  verifyAuth,
  validate(evidenceSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof evidenceSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const ref = getFirestore()
        .doc(annualReviewPath(g.tenantId, projectId, body.year));
      // CLAUDE.md #19: read-modify-write on the same doc → transaction.
      type R =
        | { kind: 'not_found' }
        | { kind: 'concluded' }
        | { kind: 'objective_not_found' }
        | { kind: 'ok'; next: AnnualReviewSnapshot };
      const result = await getFirestore().runTransaction<R>(async (txn) => {
        const snap = await txn.get(ref);
        if (!snap.exists) return { kind: 'not_found' };
        const existing = snap.data() as AnnualReviewSnapshot;
        if (existing.isConcluded) return { kind: 'concluded' };
        const obj = existing.objectives.find((o) => o.id === body.objectiveId);
        if (!obj) return { kind: 'objective_not_found' };
        const now = new Date().toISOString();
        const newEvidence: AnnualReviewEvidence = {
          objectiveId: body.objectiveId,
          evidenceUrl: body.evidenceUrl,
          evidenceKind: body.evidenceKind,
          caption: body.caption,
          attachedAt: now,
          attachedByUid: callerUid,
        };
        const isDup = existing.evidences.some(
          (e) =>
            e.objectiveId === newEvidence.objectiveId &&
            e.evidenceUrl === newEvidence.evidenceUrl,
        );
        const nextEvidences = isDup
          ? existing.evidences
          : [...existing.evidences, newEvidence];
        const nextObjectives = existing.objectives.map((o) => {
          if (o.id !== body.objectiveId) return o;
          if (o.evidenceUrls.includes(body.evidenceUrl)) return o;
          return {
            ...o,
            evidenceUrls: [...o.evidenceUrls, body.evidenceUrl],
          };
        });
        const next: AnnualReviewSnapshot = {
          ...existing,
          objectives: nextObjectives,
          evidences: nextEvidences,
          updatedAt: now,
          updatedByUid: callerUid,
        };
        txn.set(ref, next, { merge: false });
        return { kind: 'ok', next };
      });
      if (result.kind === 'not_found') {
        return res.status(404).json({ error: 'review_not_found' });
      }
      if (result.kind === 'concluded') {
        return res.status(409).json({ error: 'review_already_concluded' });
      }
      if (result.kind === 'objective_not_found') {
        return res.status(404).json({ error: 'objective_not_found' });
      }
      await auditServerEvent(req, 'annualReview.evidence', 'annual_review', {
        year: body.year,
        objectiveId: body.objectiveId,
        evidenceKind: body.evidenceKind,
      }, { projectId });
      return res.status(200).json({ ok: true, snapshot: result.next });
    } catch (err) {
      logger.error?.('annualReview.evidence.error', err);
      captureRouteError(err, 'annualReview.evidence');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── POST /:projectId/annual-review/conclude ───────────────────────────

router.post(
  '/:projectId/annual-review/conclude',
  verifyAuth,
  validate(concludeSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof concludeSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const ref = getFirestore()
        .doc(annualReviewPath(g.tenantId, projectId, body.year));
      // CLAUDE.md #19: read-modify-write on the same doc → transaction. The
      // isConcluded check + the write must be atomic so two concurrent
      // concludes can't both pass the guard.
      type R =
        | { kind: 'not_found' }
        | { kind: 'concluded' }
        | { kind: 'ok'; next: AnnualReviewSnapshot };
      const result = await getFirestore().runTransaction<R>(async (txn) => {
        const snap = await txn.get(ref);
        if (!snap.exists) return { kind: 'not_found' };
        const existing = snap.data() as AnnualReviewSnapshot;
        if (existing.isConcluded) return { kind: 'concluded' };
        const now = new Date().toISOString();
        const next: AnnualReviewSnapshot = {
          ...existing,
          conclusion: body.conclusion,
          signedOffByUid: body.signedOffByUid,
          signedOffByName: body.signedOffByName,
          concludedAt: now,
          isConcluded: true,
          updatedAt: now,
          updatedByUid: callerUid,
        };
        txn.set(ref, next, { merge: false });
        return { kind: 'ok', next };
      });
      if (result.kind === 'not_found') {
        return res.status(404).json({ error: 'review_not_found' });
      }
      if (result.kind === 'concluded') {
        return res.status(409).json({ error: 'review_already_concluded' });
      }
      // Best-effort ZK node emission BEFORE auditServerEvent (rule #3).
      // Idempotency is guaranteed by the transaction's isConcluded check
      // (a second conclude returns 409). Severity 'info': governance milestone.
      try {
        const snap = result.next;
        const zkNodePayload: RiskNodePayload = {
          title: `Revision anual SGI ${snap.fiscalYear}`,
          description:
            `Revision anual ${snap.fiscalYear}: ${snap.objectives.length} objetivos, ` +
            `conclusion firmada por ${snap.signedOffByName ?? snap.signedOffByUid ?? 'sin firmante'}.`,
          type: 'annual-sgi-review',
          severity: 'info',
          metadata: {
            fiscalYear: snap.fiscalYear,
            objectiveCount: snap.objectives.length,
            evidenceCount: snap.evidences.length,
            signedOffByUid: snap.signedOffByUid ?? null,
            signedOffByName: snap.signedOffByName ?? null,
            concludedAt: snap.concludedAt,
            isConcluded: snap.isConcluded,
            projectId,
          },
          connections: [],
          references: [],
        };
        await serverWriteNodes(
          [zkNodePayload],
          { projectId },
          { createdBy: callerUid, createdByEmail: req.user?.email ?? null },
        );
      } catch (zkErr) {
        logger.warn?.('annualReview.conclude.zk_node_write_failed', {
          projectId,
          year: body.year,
          err: String(zkErr),
        });
      }
      await auditServerEvent(req, 'annualReview.conclude', 'annual_review', {
        year: body.year,
        signedOffByUid: body.signedOffByUid,
      }, { projectId });
      return res.status(200).json({ ok: true, snapshot: result.next });
    } catch (err) {
      logger.error?.('annualReview.conclude.error', err);
      captureRouteError(err, 'annualReview.conclude');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

export default router;

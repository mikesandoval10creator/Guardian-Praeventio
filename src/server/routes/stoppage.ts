// Praeventio Guard — Stoppage (Paralización + Reanudación) HTTP surface.
//
// Sprint 39 I.1 — stateless ops over the engine under
// `src/services/stoppage/stoppageEngine.ts`:
//
//   POST /:projectId/stoppage/declare
//     body: declareInput  // declaredByUid forced from caller
//     200:  { stoppage }
//
//   POST /:projectId/stoppage/mark-precondition-fulfilled
//     body: { stoppage, preconditionId, evidenceUrl? }  // verifierUid = caller
//     200:  { stoppage }
//
//   POST /:projectId/stoppage/resume            (STATEFUL — server-authoritative)
//     body: { stoppageId, justification, measuresAdopted, signatureAttested }
//     Approver-role gated (claim from the verified token, NEVER the body).
//     Reads + updates projects/{pid}/stoppages/{id} inside a transaction; the
//     biometric-signature attestation is mandatory (400 without it). resumedByUid
//     + resumedByRole are server-stamped from the caller. Audited.
//     200:  { stoppage }
//
//   POST /:projectId/stoppage/cancel
//     body: { stoppage, reason }  // cancelledByUid = caller
//     200:  { stoppage }
//
//   POST /:projectId/stoppage/summarize
//     body: { stoppages: Stoppage[] }
//     200:  { summary }
//
//   POST /:projectId/stoppage/resolve            (arista B4 — STATEFUL)
//     body: { stoppageId, verdict: justificada|no_justificada, comment? }
//     Approver-role gated (claim from the verified token). Reads + updates
//     projects/{pid}/stoppages/{id} inside a transaction (idempotent —
//     re-resolving returns 409 and never duplicates the prize). On verdict
//     'justificada' the declarer is structurally rewarded: a positive
//     observation (canonical PositiveObservationsAdapter path) + XP
//     (POINT_VALUES.stoppage_justified via gamificationBackend.awardPoints).
//     200:  { stoppage, recognition: { recipientUid, xpAwarded, observationId } | null }

import { Router } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { randomId } from '../../utils/randomId.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import {
  declareStoppage,
  markPreconditionFulfilled,
  resume,
  cancelStoppage,
  resolveStoppage,
  isApproverRole,
  summarize,
  StoppageValidationError,
  type Stoppage,
  type StoppageCategory,
  type StoppageScope,
  type StoppageStatus,
} from '../../services/stoppage/stoppageEngine.js';
import { awardPoints } from '../../services/gamificationBackend.js';
import { POINT_VALUES } from '../../services/gamification/pointValues.js';
import { PositiveObservationsAdapter } from '../../services/positiveObservations/positiveObservationsFirestoreAdapter.js';

import { getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { scalarRouteParams } from "../http/scalarRouteParams.js";
import { serverWriteNodes } from '../services/serverZkNodeWriter.js';
import type { RiskNodePayload } from '../../services/zettelkasten/types.js';


const router = Router();

async function guard(
  callerUid: string,
  projectId: string,
  res: import('express').Response,
): Promise<boolean> {
  try {
    await assertProjectMember(callerUid, projectId, getFirestore());
  } catch (err) {
    if (err instanceof ProjectMembershipError) {
      res.status(err.httpStatus).json({ error: 'forbidden' });
      return false;
    }
    throw err;
  }
  return true;
}

const CATEGORIES = [
  'incidente_grave',
  'hallazgo_critico',
  'condicion_climatica',
  'falla_equipo_critico',
  'observacion_fiscalizador',
  'falta_supervision',
  'detencion_voluntaria',
] as const satisfies readonly StoppageCategory[];

const SCOPES = ['project', 'zone', 'task', 'equipment'] as const satisfies readonly StoppageScope[];
const STATUSES = ['active', 'pending_resumption', 'resumed', 'cancelled'] as const satisfies readonly StoppageStatus[];

const preconditionSchema = z.object({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(500),
  fulfilled: z.boolean(),
  fulfilledByUid: z.string().min(1).max(200).optional(),
  fulfilledAt: z.string().min(10).max(64).optional(),
  evidenceUrl: z.string().min(1).max(2000).optional(),
});

const stoppageSchema = z.object({
  id: z.string().min(1).max(200),
  projectId: z.string().min(1).max(200),
  category: z.enum(CATEGORIES),
  scope: z.enum(SCOPES),
  scopeTargetId: z.string().min(1).max(200),
  reason: z.string().min(1).max(5000),
  declaredByUid: z.string().min(1).max(200),
  declaredByRole: z.string().min(1).max(200),
  declaredAt: z.string().min(10).max(64),
  status: z.enum(STATUSES),
  resumptionPreconditions: z.array(preconditionSchema).max(1000),
  resumedAt: z.string().min(10).max(64).optional(),
  resumedByUid: z.string().min(1).max(200).optional(),
  resumedByRole: z.string().min(1).max(200).optional(),
  // Resumption/resolution seals: write-once server-side, but DECLARED here so
  // zod does not strip them off a Stoppage that already carries them as it
  // passes through the stateless endpoints (/cancel, /summarize).
  resumption: z
    .object({
      justification: z.string().max(5000),
      measuresAdopted: z.array(z.string().max(500)).max(100),
      signatureAttested: z.boolean(),
      resumedByRole: z.string().min(1).max(200),
    })
    .optional(),
  cancelledAt: z.string().min(10).max(64).optional(),
  cancelledByUid: z.string().min(1).max(200).optional(),
  cancelledReason: z.string().max(5000).optional(),
  resolution: z
    .object({
      verdict: z.enum(['justificada', 'no_justificada']),
      resolvedByUid: z.string().min(1).max(200),
      resolvedByRole: z.string().min(1).max(200),
      resolvedAt: z.string().min(10).max(64),
      comment: z.string().max(2000).optional(),
    })
    .optional(),
}) as unknown as z.ZodType<Stoppage>;

function asEngineError(err: unknown): { code: number; body: { error: string } } | null {
  if (err instanceof StoppageValidationError) {
    return { code: 400, body: { error: err.message } };
  }
  return null;
}

/** Raised by the server-authoritative handlers (/resume, /resolve) when the
 * referenced stoppage doc does not exist → mapped to HTTP 404. */
class StoppageNotFoundError extends Error {}

// ────────────────────────────────────────────────────────────────────────
// 1. declare
// ────────────────────────────────────────────────────────────────────────

// declaredByUid + declaredByRole are server-stamped from the VERIFIED token,
// and the id is server-minted (no client RNG). A body-supplied role would let
// any member fabricate an approver-level declaration: only `detencion_voluntaria`
// is open to any role (worker stop-work authority); every other category
// requires an approver role, enforced by the engine against the TOKEN role.
const declareSchema = z.object({
  category: z.enum(CATEGORIES),
  scope: z.enum(SCOPES),
  scopeTargetId: z.string().min(1).max(200),
  reason: z.string().min(1).max(5000),
  resumptionPreconditions: z
    .array(z.object({ id: z.string().min(1).max(200), label: z.string().min(1).max(500) }))
    .min(1)
    .max(100),
});

router.post(
  '/:projectId/stoppage/declare',
  verifyAuth,
  validate(declareSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const callerRole = req.user!.role ?? 'worker';
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof declareSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    try {
      const stoppage = declareStoppage({
        ...body,
        id: randomId(),
        projectId,
        declaredByUid: callerUid,
        declaredByRole: callerRole,
      });
      // CLAUDE.md #3: declaring a stoppage is a juridical state change — audit
      // it with the server-stamped actor (awaited, non-blocking on failure).
      try {
        await auditServerEvent(
          req,
          'stoppage.declare',
          'stoppage',
          {
            stoppageId: stoppage.id,
            category: stoppage.category,
            scope: stoppage.scope,
            declaredByRole: callerRole,
          },
          { projectId },
        );
      } catch (err) {
        logger.error?.('audit_event_failed', err);
        captureRouteError(err, 'stoppage.declare.audit', { projectId });
      }
      // PR F8-4 (Ola 4) — best-effort ZK node emission on stoppage declaration (no PII).
      try {
        const zkPayload: RiskNodePayload = {
          title: `Orden de paralización: ${stoppage.category}`,
          description: `Paralización ${stoppage.id} declarada sobre ${stoppage.scope} (${stoppage.scopeTargetId}). Motivo: ${stoppage.reason.trim().slice(0, 300)}`,
          type: 'orden-paralizacion',
          severity: 'critical',
          metadata: {
            stoppageId: stoppage.id,
            category: stoppage.category,
            scope: stoppage.scope,
            scopeTargetId: stoppage.scopeTargetId,
            status: stoppage.status,
          },
          connections: [stoppage.id, stoppage.scopeTargetId],
          references: ['DS-594', 'Ley 16.744'],
        };
        await serverWriteNodes(
          [zkPayload],
          { projectId },
          { createdBy: callerUid, createdByEmail: req.user!.email ?? null },
        );
      } catch (zkErr) {
        logger.warn?.('stoppage.declare.zk_emit_failed', {
          projectId,
          stoppageId: stoppage.id,
          err: zkErr instanceof Error ? zkErr.message : String(zkErr),
        });
      }
      return res.json({ stoppage });
    } catch (err) {
      const m = asEngineError(err);
      if (m) return res.status(m.code).json(m.body);
      logger.error?.('stoppage.declare.error', err);
      captureRouteError(err, 'stoppage.declare');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 2. mark-precondition-fulfilled
// ────────────────────────────────────────────────────────────────────────

const markPreconditionSchema = z.object({
  stoppage: stoppageSchema,
  preconditionId: z.string().min(1).max(200),
  evidenceUrl: z.string().min(1).max(2000).optional(),
});

router.post(
  '/:projectId/stoppage/mark-precondition-fulfilled',
  verifyAuth,
  validate(markPreconditionSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof markPreconditionSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    try {
      // verifierUid is the SERVER-stamped caller (token), never client-supplied —
      // a client cannot attribute the verification of a precondition to someone
      // else.
      const stoppage = markPreconditionFulfilled(
        body.stoppage,
        body.preconditionId,
        callerUid,
        body.evidenceUrl,
      );
      // CLAUDE.md #3: marking a resumption precondition fulfilled is a
      // state change on a juridical record — audit it (awaited, non-blocking).
      try {
        await auditServerEvent(
          req,
          'stoppage.markPrecondition',
          'stoppage',
          {
            stoppageId: stoppage.id,
            preconditionId: body.preconditionId,
            newStatus: stoppage.status,
            hasEvidence: body.evidenceUrl !== undefined,
          },
          { projectId },
        );
      } catch (err) {
        logger.error?.('audit_event_failed', err);
        captureRouteError(err, 'stoppage.markPrecondition.audit', { projectId });
      }
      return res.json({ stoppage });
    } catch (err) {
      const m = asEngineError(err);
      if (m) return res.status(m.code).json(m.body);
      logger.error?.('stoppage.markPrecondition.error', err);
      captureRouteError(err, 'stoppage.markPrecondition');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 3. resume
// ────────────────────────────────────────────────────────────────────────

// Unlike declare/mark/cancel (stateless pure-engine ops over a client-supplied
// stoppage), /resume is SERVER-AUTHORITATIVE: the stoppage is read from
// Firestore by id (never trusted from the body), the approver role comes from
// the VERIFIED token claim (a body role would let any project member
// self-promote into resume authority), and the act is sealed with a mandatory
// biometric-signature attestation. The system NEVER restarts machinery — it
// only records the human decision (founder directive #2).
const resumeSchema = z.object({
  stoppageId: z.string().min(1).max(200),
  justification: z.string().min(15).max(5000),
  measuresAdopted: z.array(z.string().min(1).max(500)).min(1).max(100),
  signatureAttested: z.boolean(),
});

router.post(
  '/:projectId/stoppage/resume',
  verifyAuth,
  validate(resumeSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    // Server-authoritative role: from the VERIFIED token claim, never the body.
    const callerRole = req.user!.role ?? 'worker';
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof resumeSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    // Only an approver role can lift a stoppage. A worker holds stop-work
    // authority to DECLARE one, but the legal authority to RESUME is reserved.
    if (!isApproverRole(callerRole)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    // The biometric signature is the legal seal of the resumption; fail-closed
    // without it (mirrors the StoppageResumeModal client guard).
    if (body.signatureAttested !== true) {
      return res.status(400).json({ error: 'signature_required' });
    }

    const db = getFirestore();
    const stoppageRef = db
      .collection('projects')
      .doc(projectId)
      .collection('stoppages')
      .doc(body.stoppageId);

    try {
      // Read-modify-write on the same doc → transaction (CLAUDE.md #19), so two
      // concurrent resumes cannot both commit.
      const resumed = await db.runTransaction(async (txn) => {
        const snap = await txn.get(stoppageRef);
        if (!snap.exists) throw new StoppageNotFoundError(body.stoppageId);
        const current = snap.data() as Stoppage;
        if (current.status === 'resumed') {
          throw new StoppageValidationError(
            'ALREADY_RESUMED',
            `stoppage '${body.stoppageId}' already resumed`,
          );
        }
        // Only a stoppage that is PENDING resumption can be lifted (a cancelled
        // or still-active one is a lifecycle conflict, not bad input). A generic
        // message avoids leaking the raw internal status the engine would echo.
        if (current.status !== 'pending_resumption') {
          throw new StoppageValidationError(
            'NOT_PENDING_RESUMPTION',
            'stoppage is not pending resumption',
          );
        }
        // Defence-in-depth: never lift a stoppage whose preconditions aren't ALL
        // verified, even if a client wrote status='pending_resumption' directly
        // (the client store can patch status; rules allow project members to).
        const allFulfilled = current.resumptionPreconditions.every((p) => p.fulfilled);
        if (!allFulfilled) {
          throw new StoppageValidationError(
            'PRECONDITIONS_UNFULFILLED',
            'cannot resume — not all resumption preconditions are fulfilled',
          );
        }
        const next = resume(current, callerUid, callerRole);
        const resumption = {
          justification: body.justification.trim(),
          measuresAdopted: body.measuresAdopted,
          signatureAttested: true,
          resumedByRole: callerRole,
        };
        txn.update(stoppageRef, {
          status: next.status,
          resumedAt: next.resumedAt,
          resumedByUid: next.resumedByUid,
          resumedByRole: callerRole,
          resumption,
        });
        return { ...next, resumedByRole: callerRole, resumption };
      });

      // Audit trail (CLAUDE.md #3/#14) — awaited, non-blocking on failure.
      try {
        await auditServerEvent(
          req,
          'stoppage.resume',
          'stoppage',
          {
            stoppageId: resumed.id,
            resumedByRole: callerRole,
            measuresCount: body.measuresAdopted.length,
            signatureAttested: true,
          },
          { projectId },
        );
      } catch (err) {
        logger.error?.('audit_event_failed', err);
        captureRouteError(err, 'stoppage.resume.audit', { projectId });
      }
      // PR F8-4 (Ola 4) — best-effort ZK node emission on stoppage resumption (no PII).
      try {
        const zkPayload: RiskNodePayload = {
          title: `Levantamiento de paralización: ${resumed.category}`,
          description: `Paralización ${resumed.id} levantada sobre ${resumed.scope} (${resumed.scopeTargetId}). Justificación: ${body.justification.trim().slice(0, 300)}`,
          type: 'levantamiento-paralizacion',
          severity: 'medium',
          metadata: {
            stoppageId: resumed.id,
            category: resumed.category,
            scope: resumed.scope,
            scopeTargetId: resumed.scopeTargetId,
            status: resumed.status,
            measuresCount: body.measuresAdopted.length,
          },
          connections: [resumed.id, resumed.scopeTargetId],
          references: ['DS-594', 'Ley 16.744'],
        };
        await serverWriteNodes(
          [zkPayload],
          { projectId },
          { createdBy: callerUid, createdByEmail: req.user!.email ?? null },
        );
      } catch (zkErr) {
        logger.warn?.('stoppage.resume.zk_emit_failed', {
          projectId,
          stoppageId: resumed.id,
          err: zkErr instanceof Error ? zkErr.message : String(zkErr),
        });
      }

      return res.json({ stoppage: resumed });
    } catch (err) {
      if (err instanceof StoppageNotFoundError) {
        return res.status(404).json({ error: 'stoppage_not_found' });
      }
      if (err instanceof StoppageValidationError && err.code === 'ALREADY_RESUMED') {
        return res.status(409).json({ error: 'already_resumed' });
      }
      if (err instanceof StoppageValidationError && err.code === 'NOT_PENDING_RESUMPTION') {
        return res.status(409).json({ error: 'not_pending_resumption' });
      }
      const m = asEngineError(err);
      if (m) return res.status(m.code).json(m.body);
      logger.error?.('stoppage.resume.error', err);
      captureRouteError(err, 'stoppage.resume');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 4. cancel
// ────────────────────────────────────────────────────────────────────────

const cancelSchema = z.object({
  stoppage: stoppageSchema,
  reason: z.string().min(15).max(5000),
});

router.post(
  '/:projectId/stoppage/cancel',
  verifyAuth,
  validate(cancelSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof cancelSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    try {
      const stoppage = cancelStoppage(body.stoppage, callerUid, body.reason);
      return res.json({ stoppage });
    } catch (err) {
      const m = asEngineError(err);
      if (m) return res.status(m.code).json(m.body);
      logger.error?.('stoppage.cancel.error', err);
      captureRouteError(err, 'stoppage.cancel');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 5. summarize
// ────────────────────────────────────────────────────────────────────────

const summarizeSchema = z.object({
  stoppages: z.array(stoppageSchema).max(10_000),
});

router.post(
  '/:projectId/stoppage/summarize',
  verifyAuth,
  validate(summarizeSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof summarizeSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    try {
      const summary = summarize(body.stoppages);
      return res.json({ summary });
    } catch (err) {
      logger.error?.('stoppage.summarize.error', err);
      captureRouteError(err, 'stoppage.summarize');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 6. resolve — veredicto post-cierre + premio estructural (arista B4)
// ────────────────────────────────────────────────────────────────────────
//
// Unlike the stateless endpoints above, /resolve is SERVER-AUTHORITATIVE:
// the stoppage is read from Firestore (projects/{pid}/stoppages/{id} — the
// path the client stoppageStore persists to), never trusted from the body.
// Otherwise a caller could fabricate a "justified stoppage" payload and farm
// XP/recognitions for arbitrary uids.

/** Same pattern as positiveObservations.ts — projectId → tenantId lookup. */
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

const resolveSchema = z.object({
  stoppageId: z.string().min(1).max(200),
  verdict: z.enum(['justificada', 'no_justificada']),
  comment: z.string().min(1).max(2000).optional(),
});

const POSITIVE_OBS_MAX_DESCRIPTION = 2000;

router.post(
  '/:projectId/stoppage/resolve',
  verifyAuth,
  validate(resolveSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    // Server-authoritative role: comes from the VERIFIED token claim stamped
    // by verifyAuth — never from the request body (a body role would let any
    // member self-promote into verdict authority).
    const callerRole = req.user!.role ?? 'worker';
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof resolveSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    if (!isApproverRole(callerRole)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const db = getFirestore();
    const stoppageRef = db
      .collection('projects')
      .doc(projectId)
      .collection('stoppages')
      .doc(body.stoppageId);

    try {
      // Read-modify-write on the same doc → transaction (CLAUDE.md #19).
      // The engine throws ALREADY_RESOLVED inside the txn, so two concurrent
      // resolvers cannot both commit a verdict (idempotent prize).
      const resolved = await db.runTransaction(async (txn) => {
        const snap = await txn.get(stoppageRef);
        if (!snap.exists) throw new StoppageNotFoundError(body.stoppageId);
        const next = resolveStoppage(
          snap.data() as Stoppage,
          body.verdict,
          callerUid,
          callerRole,
          body.comment,
        );
        txn.update(stoppageRef, { resolution: next.resolution });
        return next;
      });

      // Prize — only for a JUSTIFIED stoppage, and never self-awarded (the
      // resolver cannot reward a stoppage they declared themselves).
      let recognition:
        | { recipientUid: string; xpAwarded: number; observationId: string | null }
        | null = null;
      if (
        resolved.resolution!.verdict === 'justificada' &&
        resolved.declaredByUid !== callerUid
      ) {
        try {
          // 1. Positive observation through the canonical adapter (§214-215).
          //    Deterministic doc id keyed by stoppage → idempotent at the
          //    persistence level too.
          const observationId = `stoppage-justified-${resolved.id}`;
          let observationWritten = false;
          const tenantId = await resolveTenantId(callerUid, projectId, db);
          if (tenantId) {
            const adapter = new PositiveObservationsAdapter(db, tenantId, projectId);
            const description =
              // Spanish-CL user-facing copy (CLAUDE.md #2).
              `Paralización justificada: detuvo los trabajos ante un riesgo real (${resolved.reason}). Reconocimiento automático por ejercer la autoridad de detención.`.slice(
                0,
                POSITIVE_OBS_MAX_DESCRIPTION,
              );
            await adapter.save({
              id: observationId,
              observedWorkerUid: resolved.declaredByUid,
              observerUid: callerUid,
              observerRole: callerRole,
              kind: 'safe_behavior',
              description,
              observedAt: resolved.declaredAt,
              location: `${resolved.scope}:${resolved.scopeTargetId}`,
              shared: true,
            });
            observationWritten = true;
          } else {
            logger.warn?.('stoppage.resolve.tenantNotFound', { projectId });
          }
          // 2. XP through the canonical server-side gamification path.
          await awardPoints(
            resolved.declaredByUid,
            POINT_VALUES.stoppage_justified,
            'stoppage_justified',
          );
          recognition = {
            recipientUid: resolved.declaredByUid,
            xpAwarded: POINT_VALUES.stoppage_justified,
            observationId: observationWritten ? observationId : null,
          };
        } catch (err) {
          // The verdict (legal act) already committed — a prize failure is
          // severe but must not 5xx the resolution. Surfaced via logs/Sentry.
          logger.error?.('stoppage.resolve.prizeFailed', err);
          captureRouteError(err, 'stoppage.resolve.prize');
        }
      }

      // Audit trail (CLAUDE.md #3/#14) — awaited, non-blocking on failure.
      try {
        await auditServerEvent(
          req,
          'stoppage.resolve',
          'stoppage',
          {
            stoppageId: resolved.id,
            verdict: resolved.resolution!.verdict,
            declaredByUid: resolved.declaredByUid,
            recognitionAwarded: recognition !== null,
            xpAwarded: recognition?.xpAwarded ?? 0,
          },
          { projectId },
        );
      } catch (err) {
        logger.error?.('audit_event_failed', err);
        captureRouteError(err, 'stoppage.resolve.audit', { projectId });
      }

      return res.json({ stoppage: resolved, recognition });
    } catch (err) {
      if (err instanceof StoppageNotFoundError) {
        return res.status(404).json({ error: 'stoppage_not_found' });
      }
      if (err instanceof StoppageValidationError && err.code === 'ALREADY_RESOLVED') {
        return res.status(409).json({ error: 'already_resolved' });
      }
      const m = asEngineError(err);
      if (m) return res.status(m.code).json(m.body);
      logger.error?.('stoppage.resolve.error', err);
      captureRouteError(err, 'stoppage.resolve');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

export default router;

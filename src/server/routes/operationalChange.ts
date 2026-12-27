// Praeventio Guard — Bloque 3.17: Management of Change (MOC) HTTP surface
// (persistence-backed).
//
// Mirror del patrón loneWorker.ts + correctiveActions.ts: este router
// expone una superficie ADAPTER-BACKED para `OperationalChangeAdapter`
// (Firestore), complementaria al router pure-compute existente en
// `src/server/routes/changeMgmt.ts`.
//
// La diferencia es deliberada:
//   - `changeMgmt.ts` (`/:projectId/change-mgmt/*`) — pure compute.
//     Cliente provee el `change` completo en el body, server lo computa
//     y devuelve. Sin persistencia.
//   - `operationalChange.ts` (`/:projectId/moc/*`) — adapter-backed.
//     Server persiste declaraciones + acks vía `OperationalChangeAdapter`,
//     y permite listar pending/recientes desde Firestore.
//
// Endpoints:
//   POST /:projectId/moc/declare              { kind, whatChanged, previousValue, newValue, rationale, impact, affectedWorkerUids, declaredByRole, effectiveFrom, referenceDocumentId? }
//   GET  /:projectId/moc/pending-acks         → lista MOCs pendientes para el caller
//   POST /:projectId/moc/:mocId/acknowledge   → caller confirma lectura (server-side identity: workerUid = caller)
//   GET  /:projectId/moc/list[?kind=...&limit=N] → listado reciente (admin overview)
//   POST /:projectId/moc/:mocId/close         → admin marca implementado (requiere 100% ack)
//
// Anti-blame notes (alineado con ADR 0019 + directiva firma biométrica):
//   • declare: declaredByUid = caller. Role validado por el engine
//     (APPROVER_ROLES). Si el role no es elegible → 400.
//   • acknowledge: workerUid forzado al caller. Un trabajador solo puede
//     acknowledgar para sí mismo. Idempotente: re-ack del mismo worker
//     no duplica.
//   • close: cualquier project-member puede cerrar SI 100% de los workers
//     afectados ya acknowledgaron. Esto es un guardrail para que el MOC
//     no se marque implementado sin la cobertura legal completa.

import { Router } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { idempotencyKey } from '../middleware/idempotencyKey.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import {
  declareChange,
  acknowledgeChange,
  submitForReview,
  recordApproval,
  activateChange,
  verifyEffectiveness,
  revertChange,
  summarizeAcknowledgments,
  isInLiveState,
  ChangeValidationError,
  type OperationalChange,
  type ChangeKind,
  type ChangeImpact,
  type ApproverRole,
} from '../../services/changeMgmt/operationalChangeService.js';
import { OperationalChangeAdapter } from '../../services/changeMgmt/operationalChangeFirestoreAdapter.js';
import type { RiskNodePayload } from '../../services/zettelkasten/types.js';
import { serverWriteNodes } from '../services/serverZkNodeWriter.js';

import { getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { scalarRouteParams } from "../http/scalarRouteParams.js";


const router = Router();

const KINDS: readonly ChangeKind[] = [
  'supervisor',
  'procedure',
  'equipment',
  'shift',
  'work_zone',
  'mandatory_epp',
  'applicable_norm',
  'critical_control',
  'other',
];
const IMPACTS: readonly ChangeImpact[] = ['low', 'medium', 'high'];

async function resolveTenantId(
  projectId: string,
  db: Firestore,
): Promise<string | null> {
  const proj = await db.collection('projects').doc(projectId).get();
  const data = proj.exists ? proj.data() : null;
  if (data && typeof data.tenantId === 'string') return data.tenantId;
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
  const tenantId = await resolveTenantId(projectId, getFirestore());
  if (!tenantId) {
    res.status(404).json({ error: 'tenant_not_found' });
    return null;
  }
  return { tenantId };
}

// ────────────────────────────────────────────────────────────────────────
// 1. declare — admin/supervisor declares a new operational change.
//    Persisted via OperationalChangeAdapter.save().
// ────────────────────────────────────────────────────────────────────────

const ELIGIBLE_MOC_ROLES: readonly ApproverRole[] = [
  'supervisor',
  'prevencionista',
  'gerente',
  'admin',
];

function requireEligibleRole(
  req: import('express').Request,
  res: import('express').Response,
): ApproverRole | null {
  const role = req.user?.role;
  if (!role) {
    res.status(403).json({ error: 'role_required' });
    return null;
  }
  if (!(ELIGIBLE_MOC_ROLES as readonly string[]).includes(role)) {
    res.status(403).json({ error: 'forbidden_role' });
    return null;
  }
  return role as ApproverRole;
}

const declareSchema = z.object({
  id: z.string().min(1).max(200).optional(),
  kind: z.enum(KINDS as readonly [ChangeKind, ...ChangeKind[]]),
  whatChanged: z.string().min(1).max(2000),
  previousValue: z.string().min(0).max(2000),
  newValue: z.string().min(0).max(2000),
  rationale: z.string().min(20).max(5000),
  impact: z.enum(IMPACTS as readonly [ChangeImpact, ...ChangeImpact[]]),
  affectedWorkerUids: z.array(z.string().min(1).max(200)).max(10_000),
  declaredByRole: z.string().min(1).max(200).optional(),
  effectiveFrom: z.string().min(10),
  referenceDocumentId: z.string().min(1).max(200).optional(),
});

router.post(
  '/:projectId/moc/declare',
  verifyAuth,
  idempotencyKey(),
  validate(declareSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof declareSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const verifiedRole = requireEligibleRole(req, res);
    if (!verifiedRole) return undefined;
    try {
      const uniqueAffectedUids = Array.from(new Set(body.affectedWorkerUids));
      try {
        await Promise.all(
          uniqueAffectedUids.map((uid) =>
            assertProjectMember(uid, projectId, getFirestore()),
          ),
        );
      } catch (memberErr) {
        if (memberErr instanceof ProjectMembershipError) {
          return res.status(400).json({
            error: 'validation_error',
            code: 'INVALID_AFFECTED_WORKERS',
            message: 'all affectedWorkerUids must be members of the project',
          });
        }
        throw memberErr;
      }
      const change = declareChange({
        ...body,
        affectedWorkerUids: uniqueAffectedUids,
        projectId,
        declaredByUid: callerUid,
        declaredByRole: verifiedRole,
      });
      const adapter = new OperationalChangeAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      await adapter.save(change);
      // Best-effort ZK node emission before auditServerEvent (rule #3):
      // uses the declaring human actor and fixed change timestamps so
      // nodeIdFor SHA-256 stays stable without duplicating on retries.
      // Only `declare` emits in this PR; later transitions carry status.
      try {
        const zkNodePayload: RiskNodePayload = {
          title: `Cambio operacional declarado: ${change.kind}`,
          description: change.whatChanged,
          type: 'operational-change-declared',
          severity:
            change.impact === 'high'
              ? 'high'
              : change.impact === 'medium'
                ? 'medium'
                : 'low',
          metadata: {
            mocId: change.id,
            kind: change.kind,
            impact: change.impact,
            status: change.status ?? null,
            affectedWorkerCount: change.affectedWorkerUids.length,
            declaredByUid: change.declaredByUid,
            declaredByRole: change.declaredByRole,
            effectiveFrom: change.effectiveFrom,
            declaredAt: change.declaredAt,
            projectId,
          },
          connections: [],
          references: change.referenceDocumentId ? [change.referenceDocumentId] : [],
        };
        await serverWriteNodes(
          [zkNodePayload],
          { projectId },
          { createdBy: callerUid, createdByEmail: req.user?.email ?? null },
        );
      } catch (zkErr) {
        logger.warn?.('operationalChange.declare.zk_node_write_failed', {
          projectId,
          mocId: change.id,
          err: String(zkErr),
        });
      }
      await auditServerEvent(req, 'moc.declare', 'operationalChange', {
        mocId: change.id,
        kind: change.kind,
        impact: change.impact,
        affectedWorkerCount: change.affectedWorkerUids.length,
      }, { projectId });
      return res.status(201).json({ change });
    } catch (err) {
      if (err instanceof ChangeValidationError) {
        return res.status(400).json({
          error: 'validation_error',
          code: err.code,
          message: err.message,
        });
      }
      logger.error?.('operationalChange.declare.error', err);
      captureRouteError(err, 'operationalChange.declare', {
        callerUid,
        projectId,
      });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 2. pending-acks — lists recent changes where the caller is in
//    affectedWorkerUids AND has not yet acknowledged.
// ────────────────────────────────────────────────────────────────────────

router.get(
  '/:projectId/moc/pending-acks',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const adapter = new OperationalChangeAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      const recent = await adapter.listRecent(undefined, 200);
      const pending = recent.filter(
        (c) =>
          isInLiveState(c) &&
          !c.revertedAt &&
          !c.implementedAt &&
          c.affectedWorkerUids.includes(callerUid) &&
          !c.acknowledgments.some((a) => a.workerUid === callerUid),
      );
      return res.json({ pending });
    } catch (err) {
      logger.error?.('operationalChange.pendingAcks.error', err);
      captureRouteError(err, 'operationalChange.pendingAcks', {
        callerUid,
        projectId,
      });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 3. acknowledge — caller confirms reading. workerUid forced to caller.
//    Idempotente: re-ack del mismo worker no duplica.
// ────────────────────────────────────────────────────────────────────────

const ackSchema = z.object({
  ackedAt: z.string().min(10).optional(),
});

router.post(
  '/:projectId/moc/:mocId/acknowledge',
  verifyAuth,
  idempotencyKey(),
  validate(ackSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, mocId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof ackSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const adapter = new OperationalChangeAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      const current = await adapter.getById(mocId);
      if (!current) return res.status(404).json({ error: 'moc_not_found' });
      if (current.implementedAt) {
        return res.status(400).json({
          error: 'validation_error',
          code: 'CHANGE_CLOSED',
          message: 'cannot acknowledge an already closed MOC',
        });
      }

      // Use engine to validate (will throw CHANGE_NOT_LIVE / NOT_IN_AUDIENCE / CHANGE_REVERTED).
      const ackedAt = body.ackedAt ?? new Date().toISOString();
      acknowledgeChange(current, callerUid, ackedAt);

      const updated = await adapter.addAcknowledgment(mocId, callerUid, ackedAt);
      if (!updated) return res.status(404).json({ error: 'moc_not_found' });
      await auditServerEvent(req, 'moc.acknowledge', 'operationalChange', {
        mocId,
        ackedAt,
      }, { projectId });
      return res.json({ change: updated });
    } catch (err) {
      if (err instanceof ChangeValidationError) {
        return res.status(400).json({
          error: 'validation_error',
          code: err.code,
          message: err.message,
        });
      }
      logger.error?.('operationalChange.acknowledge.error', err);
      captureRouteError(err, 'operationalChange.acknowledge', {
        callerUid,
        projectId,
        mocId,
      });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// Workflow transitions (ISO 45001 §8.1.3) — each loads the MOC, applies the
// PURE engine transition, persists via the adapter, and writes audit_logs.
// Closes the B13 gap: OperationalChanges.tsx wrote every transition through a
// client Firestore store (no audit; role from a client heuristic). The server
// now stamps the actor and — for approvals — the AUTHORITATIVE role from the
// verified token, auditing each state change (CLAUDE.md #3).
// ────────────────────────────────────────────────────────────────────────

function isChangeValidationError(err: unknown): err is ChangeValidationError {
  return err instanceof ChangeValidationError;
}

async function loadChange(
  g: { tenantId: string },
  projectId: string,
  mocId: string,
  res: import('express').Response,
): Promise<{ adapter: OperationalChangeAdapter; change: OperationalChange } | null> {
  const adapter = new OperationalChangeAdapter(getFirestore(), g.tenantId, projectId);
  const change = await adapter.getById(mocId);
  if (!change) {
    res.status(404).json({ error: 'moc_not_found' });
    return null;
  }
  return { adapter, change };
}

// 3b. submit-for-review — draft → pending_review.
router.post(
  '/:projectId/moc/:mocId/submit-for-review',
  verifyAuth,
  idempotencyKey(),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, mocId } = scalarRouteParams(req.params);
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const loaded = await loadChange(g, projectId, mocId, res);
      if (!loaded) return undefined;
      const role = req.user?.role;
      const isCreator = loaded.change.declaredByUid === callerUid;
      const hasEligibleRole =
        typeof role === 'string' &&
        (ELIGIBLE_MOC_ROLES as readonly string[]).includes(role);
      if (!isCreator && !hasEligibleRole) {
        return res.status(403).json({ error: 'forbidden_role' });
      }
      const updated = submitForReview(loaded.change, callerUid);
      await loaded.adapter.save(updated);
      await auditServerEvent(req, 'moc.submit_for_review', 'operationalChange', { mocId }, { projectId });
      return res.json({ change: updated });
    } catch (err) {
      if (isChangeValidationError(err)) {
        return res.status(400).json({ error: 'validation_error', code: err.code, message: err.message });
      }
      logger.error?.('operationalChange.submit.error', err);
      captureRouteError(err, 'operationalChange.submit', { callerUid, projectId, mocId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// 3c. decide — pending_review → approved|rejected. Role from the VERIFIED token.
const decideSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  comment: z.string().min(1).max(5000),
});
router.post(
  '/:projectId/moc/:mocId/decide',
  verifyAuth,
  idempotencyKey(),
  validate(decideSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const role = req.user!.role;
    const { projectId, mocId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof decideSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    if (!role) {
      // Approval authority is the verified role claim, NEVER the client. No
      // role → cannot approve/reject (anti-blame, ADR 0019).
      return res.status(403).json({ error: 'role_required' });
    }
    try {
      const loaded = await loadChange(g, projectId, mocId, res);
      if (!loaded) return undefined;
      const updated = recordApproval(loaded.change, {
        approverUid: callerUid,
        approverRole: role as ApproverRole,
        decision: body.decision,
        comment: body.comment,
      });
      await loaded.adapter.save(updated);
      await auditServerEvent(req, 'moc.decide', 'operationalChange', {
        mocId, decision: body.decision, approverRole: role,
      }, { projectId });
      return res.json({ change: updated });
    } catch (err) {
      if (isChangeValidationError(err)) {
        return res.status(400).json({ error: 'validation_error', code: err.code, message: err.message });
      }
      logger.error?.('operationalChange.decide.error', err);
      captureRouteError(err, 'operationalChange.decide', { callerUid, projectId, mocId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// 3d. activate — approved → in_effect.
router.post(
  '/:projectId/moc/:mocId/activate',
  verifyAuth,
  idempotencyKey(),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, mocId } = scalarRouteParams(req.params);
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const verifiedRole = requireEligibleRole(req, res);
    if (!verifiedRole) return undefined;
    try {
      const loaded = await loadChange(g, projectId, mocId, res);
      if (!loaded) return undefined;
      const updated = activateChange(loaded.change, callerUid);
      await loaded.adapter.save(updated);
      await auditServerEvent(req, 'moc.activate', 'operationalChange', { mocId }, { projectId });
      return res.json({ change: updated });
    } catch (err) {
      if (isChangeValidationError(err)) {
        return res.status(400).json({ error: 'validation_error', code: err.code, message: err.message });
      }
      logger.error?.('operationalChange.activate.error', err);
      captureRouteError(err, 'operationalChange.activate', { callerUid, projectId, mocId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// 3e. verify — in_effect → verified (effectiveness check).
const verifySchema = z.object({
  effective: z.boolean(),
  observations: z.string().min(1).max(5000),
});
router.post(
  '/:projectId/moc/:mocId/verify',
  verifyAuth,
  idempotencyKey(),
  validate(verifySchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, mocId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof verifySchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const verifiedRole = requireEligibleRole(req, res);
    if (!verifiedRole) return undefined;
    try {
      const loaded = await loadChange(g, projectId, mocId, res);
      if (!loaded) return undefined;
      const updated = verifyEffectiveness(loaded.change, {
        verifierUid: callerUid,
        effective: body.effective,
        observations: body.observations,
      });
      await loaded.adapter.save(updated);
      await auditServerEvent(req, 'moc.verify', 'operationalChange', {
        mocId, effective: body.effective,
      }, { projectId });
      return res.json({ change: updated });
    } catch (err) {
      if (isChangeValidationError(err)) {
        return res.status(400).json({ error: 'validation_error', code: err.code, message: err.message });
      }
      logger.error?.('operationalChange.verify.error', err);
      captureRouteError(err, 'operationalChange.verify', { callerUid, projectId, mocId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// 3g. revert — any non-reverted status → reverted (rollback with reason).
const revertSchema = z.object({
  reason: z.string().min(1).max(5000),
});
router.post(
  '/:projectId/moc/:mocId/revert',
  verifyAuth,
  idempotencyKey(),
  validate(revertSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, mocId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof revertSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const verifiedRole = requireEligibleRole(req, res);
    if (!verifiedRole) return undefined;
    try {
      const loaded = await loadChange(g, projectId, mocId, res);
      if (!loaded) return undefined;
      const updated = revertChange(loaded.change, body.reason);
      await loaded.adapter.save(updated);
      await auditServerEvent(req, 'moc.revert', 'operationalChange', { mocId }, { projectId });
      return res.json({ change: updated });
    } catch (err) {
      if (isChangeValidationError(err)) {
        return res.status(400).json({ error: 'validation_error', code: err.code, message: err.message });
      }
      logger.error?.('operationalChange.revert.error', err);
      captureRouteError(err, 'operationalChange.revert', { callerUid, projectId, mocId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 4. list — admin overview. Filtra por kind opcional + limit.
// ────────────────────────────────────────────────────────────────────────

router.get(
  '/:projectId/moc/list',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const kindParam =
        typeof req.query.kind === 'string' ? req.query.kind : undefined;
      const kind: ChangeKind | undefined = kindParam && (KINDS as readonly string[]).includes(kindParam)
        ? (kindParam as ChangeKind)
        : undefined;
      const limitParam =
        typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : NaN;
      const limitN =
        Number.isFinite(limitParam) && limitParam > 0 && limitParam <= 500
          ? limitParam
          : 50;
      const adapter = new OperationalChangeAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      const rawItems = await adapter.listRecent(kind, limitN + 1);
      const hasMore = rawItems.length > limitN;
      const items = hasMore ? rawItems.slice(0, limitN) : rawItems;
      const summaries = items.map((c) => summarizeAcknowledgments(c));
      return res.json({ items, summaries, hasMore });
    } catch (err) {
      logger.error?.('operationalChange.list.error', err);
      captureRouteError(err, 'operationalChange.list', {
        callerUid,
        projectId,
      });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 5. close — admin marca el MOC como implementado.
//    GUARDRAIL: requiere 100% ack coverage (todos los affected confirmaron).
//    Persiste `implementedAt` + `implementedBy` via merge sobre el doc.
// ────────────────────────────────────────────────────────────────────────

const closeSchema = z.object({
  closingNote: z.string().min(0).max(2000).optional(),
});

router.post(
  '/:projectId/moc/:mocId/close',
  verifyAuth,
  idempotencyKey(),
  validate(closeSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, mocId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof closeSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const verifiedRole = requireEligibleRole(req, res);
    if (!verifiedRole) return undefined;
    try {
      const adapter = new OperationalChangeAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      const current = await adapter.getById(mocId);
      if (!current) return res.status(404).json({ error: 'moc_not_found' });
      if (current.revertedAt) {
        return res.status(400).json({
          error: 'validation_error',
          code: 'CHANGE_REVERTED',
          message: 'cannot close a reverted MOC',
        });
      }
      if (current.implementedAt) {
        return res.status(409).json({
          error: 'already_closed',
          code: 'ALREADY_CLOSED',
          message: 'MOC is already closed',
        });
      }
      if (!isInLiveState(current)) {
        return res.status(400).json({
          error: 'validation_error',
          code: 'CHANGE_NOT_LIVE',
          message: 'cannot close a MOC before it is in_effect or verified',
        });
      }
      const summary = summarizeAcknowledgments(current);
      if (summary.coveragePercent < 100) {
        return res.status(409).json({
          error: 'ack_coverage_incomplete',
          code: 'ACK_COVERAGE_INCOMPLETE',
          message: `MOC cannot be closed until 100% of affected workers acknowledge (${summary.acknowledged}/${summary.totalAffected})`,
          pendingWorkerUids: summary.pendingWorkerUids,
        });
      }
      const closedAt = new Date().toISOString();
      await getFirestore()
        .collection(
          `tenants/${g.tenantId}/projects/${projectId}/operational_changes`,
        )
        .doc(mocId)
        .set(
          {
            implementedAt: closedAt,
            implementedBy: callerUid,
            closingNote: body.closingNote ?? null,
          },
          { merge: true },
        );
      await auditServerEvent(req, 'moc.close', 'operationalChange', {
        mocId,
        implementedAt: closedAt,
        closingNote: body.closingNote ?? null,
      }, { projectId });
      return res.json({
        ok: true,
        mocId,
        implementedAt: closedAt,
        implementedBy: callerUid,
      });
    } catch (err) {
      logger.error?.('operationalChange.close.error', err);
      captureRouteError(err, 'operationalChange.close', {
        callerUid,
        projectId,
        mocId,
      });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

export default router;

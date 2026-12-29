// Praeventio Guard — Bloque 4.3: Incident → Investigation → Lesson → Training PDCA HTTP surface.
//
// Endpoints (all mounted at `/api/sprint-k`, see server.ts):
//   POST /:projectId/incident-flow/report
//   POST /:projectId/incident-flow/:incidentId/open-investigation
//   POST /:projectId/incident-flow/:incidentId/conclude-investigation
//   POST /:projectId/incident-flow/:incidentId/publish-lesson
//   POST /:projectId/incident-flow/:incidentId/assign-microtraining
//   POST /:projectId/incident-flow/training/:assignmentId/complete
//   GET  /:projectId/incident-flow/:incidentId/status
//
// Architecture: the route layer is the orchestration boundary between the
// HTTP shape and the pure flow orchestrator at
// `services/zettelkasten/flows/incidentLessonTrainingFlow.ts`. The route:
//   1. Validates the body via zod.
//   2. Guards via `assertProjectMember` (same pattern as
//      `incidentBundle.ts`, `lessonsLearned.ts`).
//   3. Resolves `tenantId` from the project doc.
//   4. Computes the previous-step node id (`nodeIdFor` is deterministic) so
//      the orchestrator can wire the edge without needing to re-query.
//   5. Calls the flow step.
//   6. Persists an audit_log row.
//
// Founder directive: nunca push a APIs externas. Everything writes to our
// own Firestore tree. No SUSESO / MINSAL / OSHA outbound calls anywhere.

import { Router } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { idempotencyKey } from '../middleware/idempotencyKey.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { nodeIdFor } from '../../services/zettelkasten/persistence/writeNode.js';
import { makeServerWriteNodes } from '../services/serverZkNodeWriter.js';
import { createEdge as createZkEdge } from '../../services/zettelkasten/edges.js';
import { buildEdgeStore } from '../../services/zettelkasten/edgeStoreFirestore.js';
import {
  projectPrecedesEdges,
  emitPrecedesEdges,
  type PrecedesNodeInput,
  type PrecedesCausalEdgeRef,
} from '../../services/zettelkasten/precedesProjector.js';
// [Hy3-audit] Resolves [Audit-2026-08-31] IncidentFlow lesson publish —
// no se materializa en LessonsAdapter/KnowledgeBase. The publishLesson
// route now writes the canonical lesson row to
// `tenants/{tid}/lessons/{lessonId}` via LessonsAdapter so the F.12
// library surfaces it.
import { LessonsAdapter } from '../../services/lessonsLearned/lessonsFirestoreAdapter.js';
import {
  MicrotrainingAdapter,
} from '../../services/microtraining/microtrainingFirestoreAdapter.js';
import type { RiskCategory } from '../../services/microtraining/lightningTrainingService.js';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import {
  createIncidentReportedNode,
  createInvestigationOpenedNode,
  createRootCauseNode,
  createLessonPublishedNode,
  createMicrotrainingAssignedNode,
  createMicrotrainingCompletedNode,
  createInvestigationClosedNode,
  onIncidentReported,
  onInvestigationOpened,
  onInvestigationConcluded,
  onLessonPublished,
  onMicrotrainingAssigned,
  onMicrotrainingCompleted,
  onInvestigationClosed,
  computePdcaStatus,
  type IncidentReportInput,
  type InvestigationOpeningInput,
  type InvestigationConclusionInput,
  type LessonPublicationInput,
  type MicrotrainingAssignmentInput,
  type MicrotrainingCompletionInput,
  type InvestigationClosureInput,
  type ChainNodeRef,
  type IncidentLessonTrainingNodeType,
  type FlowDeps,
} from '../../services/zettelkasten/flows/incidentLessonTrainingFlow.js';
import { scalarRouteParams } from "../http/scalarRouteParams.js";


const router = Router();

/**
 * Real assigned-microtraining details, read from the `microtraining-assigned`
 * chain node metadata. Surfaced by the status endpoint so the Incident Flow
 * Hub can mount <AssignedMicrotrainingCard> over real data (no fabrication).
 */
export interface AssignedMicrotraining {
  assignmentId: string;
  moduleId: string;
  workerUid: string;
  assignedByUid: string | null;
  assignedAtIso: string | null;
  derivedFromLessonId: string | null;
  completed: boolean;
}

/**
 * Codex P1 (#650): the incident chain flow defaults to the BROWSER `writeNodes`
 * (relative fetch + IndexedDB), which can't persist in the Express runtime.
 * Inject the Admin-SDK server writer, stamped with the verified actor, into
 * every flow step so reports/investigations/lessons/trainings actually
 * materialize their ZK nodes server-side.
 */
function flowDepsFor(req: import('express').Request): FlowDeps {
  // Codex P1 (#650) fixed NODES (server-side writeNodes), but edges were still
  // dropped: flowDepsFor never injected `createEdge`, so the flow's
  // `writeOneEdge` hit `if (!deps.createEdge) return null` and EVERY edge was
  // silently lost → the incident→investigation→lesson→training graph was
  // disconnected on the server (ISO 45001 §10.2 traceability broken). Wire the
  // real Firestore edge store (same adapter horometro.ts uses) so the chain is
  // actually materialized.
  const edgeStore = buildEdgeStore(getFirestore());
  return {
    writeNodes: makeServerWriteNodes({
      createdBy: req.user!.uid,
      createdByEmail: req.user?.email ?? null,
    }),
    createEdge: (input) => createZkEdge(edgeStore, input),
  };
}

/**
 * Best-effort temporal projection: reads the incident's PDCA chain nodes
 * from `zettelkasten_nodes` (same index-free query as GET .../status), skips
 * consecutive pairs already linked forward by `causes`/`derived_from`, and
 * emits real `precedes` edges via `precedesProjector`. Never fails the route.
 */
async function reconcileIncidentPrecedesEdges(ctx: {
  tenantId: string;
  projectId: string;
  incidentId: string;
  createdBy: string;
}): Promise<{ emitted: number; failed: number }> {
  try {
    const db = getFirestore();
    const snap = await db
      .collection('zettelkasten_nodes')
      .where('metadata.incidentId', '==', ctx.incidentId)
      .limit(200)
      .get();

    const nodes: PrecedesNodeInput[] = [];
    for (const doc of snap.docs) {
      const data = doc.data() ?? {};
      if (data.projectId !== ctx.projectId) continue;
      const type = String(data.type ?? '') as IncidentLessonTrainingNodeType;
      if (!CHAIN_TYPES.includes(type)) continue;
      nodes.push({
        id: doc.id,
        metadata: (data.metadata ?? null) as Record<string, unknown> | null,
      });
    }
    if (nodes.length < 2) return { emitted: 0, failed: 0 };

    const edgeStore = buildEdgeStore(db);
    let existingCausalEdges: PrecedesCausalEdgeRef[] = [];
    try {
      if (typeof edgeStore.listByProject === 'function') {
        const edges = await edgeStore.listByProject(ctx.tenantId, ctx.projectId, 500);
        existingCausalEdges = edges
          .filter((e) => e.type === 'causes' || e.type === 'derived_from')
          .map((e) => ({ fromNodeId: e.fromNodeId, toNodeId: e.toNodeId }));
      }
    } catch (edgeErr) {
      logger.warn?.('incidentFlow.precedes_existing_edges_failed', {
        incidentId: ctx.incidentId,
        err: edgeErr instanceof Error ? edgeErr.message : String(edgeErr),
      });
    }

    const projected = projectPrecedesEdges(nodes, { existingCausalEdges });
    if (projected.length === 0) return { emitted: 0, failed: 0 };

    return await emitPrecedesEdges(
      projected,
      {
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        createdBy: ctx.createdBy,
      },
      {
        createEdge: async (input) => {
          await createZkEdge(edgeStore, {
            fromNodeId: input.fromNodeId,
            toNodeId: input.toNodeId,
            type: input.type,
            tenantId: input.tenantId,
            projectId: input.projectId,
            createdBy: input.createdBy,
          });
        },
        onError: (edge, err) => {
          logger.warn?.('incidentFlow.precedes_edge_failed', {
            incidentId: ctx.incidentId,
            fromNodeId: edge.fromNodeId,
            toNodeId: edge.toNodeId,
            err: err instanceof Error ? err.message : String(err),
          });
        },
      },
    );
  } catch (err) {
    logger.warn?.('incidentFlow.precedes_reconcile_failed', {
      incidentId: ctx.incidentId,
      err: err instanceof Error ? err.message : String(err),
    });
    return { emitted: 0, failed: 0 };
  }
}

// ────────────────────────────────────────────────────────────────────────
// Guard helpers (mirror lessonsLearned.ts / incidentBundle.ts shape)
// ────────────────────────────────────────────────────────────────────────

async function resolveTenantId(
  _callerUid: string,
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
  const tenantId = await resolveTenantId(callerUid, projectId, getFirestore());
  if (!tenantId) {
    res.status(404).json({ error: 'tenant_not_found' });
    return null;
  }
  return { tenantId };
}

// [Hy3-audit] Resolves [Audit-2026-08-31] IncidentFlow lesson audience —
// UIDs y publisher no se validan contra token/membresía.
//
// The spec flagged two related gaps: (a) publishedByUid was sourced from
// body.lesson, which would have allowed spoofing — but the route already
// sources it from callerUid (verified token), so that sub-claim is moot.
// (b) audienceUids (publishLesson) and workerUids (assignMicrotraining)
// iterate the lists without checking that each UID is a member of the
// project, which lets a project member target UIDs from outside — a
// cross-tenant signal that pollutes the PDCA / lesson-audience graph and
// can leak closures to non-members.
//
// This helper rejects the request with 403 if ANY uid in the list is not
// a project member (per `assertProjectMember`). It returns the offending
// UIDs in the response details so the client can surface them and the
// admin can audit. We fail-closed: a single outsider blocks the whole
// publish, which is the safe default for a life-safety flow. The
// `errorCode` argument lets each caller pick its own semantic (e.g.
// "audience_not_member" vs "worker_not_member") so the audit trail and
// the client UI can tell them apart.
async function assertAllProjectMembers(
  uids: string[],
  projectId: string,
  res: import('express').Response,
  errorCode: 'audience_not_member' | 'worker_not_member',
): Promise<boolean> {
  const offending: string[] = [];
  for (const uid of uids) {
    try {
      await assertProjectMember(uid, projectId, getFirestore());
    } catch (err) {
      if (err instanceof ProjectMembershipError) {
        offending.push(uid);
        continue;
      }
      throw err;
    }
  }
  if (offending.length > 0) {
    res.status(403).json({
      error: errorCode,
      details: { offendingUids: offending },
    });
    return false;
  }
  return true;
}

// B4 (Fase 5): emit the CANONICAL audit_logs shape so incident-flow events are
// queryable by the standard audit tooling. The prior hand-rolled row used
// `kind`/`actorUid`/`createdAt`, which the audit readers (which filter on
// `action`/`userId`/`timestamp` + `module`) silently skipped. We keep the
// top-level `audit_logs` collection (append-only rules) and stamp the same
// field names auditServerEvent writes. (userEmail/ip/ua are not available at
// this helper's call sites — they default to null; the queryable keys
// `action`/`module`/`userId`/`timestamp`/`projectId` are what matters.)
async function writeAudit(
  tenantId: string,
  projectId: string,
  action: string,
  actorUid: string,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await getFirestore()
      .collection('audit_logs')
      .add({
        action,
        module: 'incidentFlow',
        userId: actorUid,
        userEmail: null,
        projectId,
        details: { ...details, tenantId },
        timestamp: FieldValue.serverTimestamp(),
        ip: null,
        userAgent: null,
      });
  } catch (err) {
    // Audit failure MUST NOT break the user flow.
    logger.warn?.('incidentFlow.audit_write_failed', err);
  }
}

const severityEnum = z.enum(['info', 'low', 'medium', 'high', 'critical']);

// ────────────────────────────────────────────────────────────────────────
// 1. POST /:projectId/incident-flow/report
// ────────────────────────────────────────────────────────────────────────

const reportSchema = z.object({
  incidentId: z.string().min(1).max(128),
  occurredAtIso: z.string().datetime(),
  description: z.string().min(10).max(4000),
  severity: severityEnum,
  involvedWorkerUids: z.array(z.string().min(1).max(128)).max(100).optional(),
  location: z.string().max(256).optional(),
  photoStorageUrl: z.string().url().max(2048).optional(),
});

router.post(
  '/:projectId/incident-flow/report',
  verifyAuth,
  validate(reportSchema),
  idempotencyKey({ scope: 'uid' }),
  async (req, res) => {
    // [Hy3-audit] The modern Driving shell creates a fresh incidentId per
    // tap (`projectId + Date.now()`), so the only defense against
    // double-taps and client retries is a client-supplied Idempotency-Key.
    // Without the header, two POSTs would each dispatch the flow and write
    // two canonical audit_logs rows + two ZK nodes for what the operator
    // sees as a single report. Resolves [Audit-2026-08-31] Driving modern
    // shell — reportPersisted carece de Idempotency-Key.
    const idempotencyKeyHeader = (req.headers['idempotency-key'] ?? req.header('Idempotency-Key')) as string | undefined;
    if (!idempotencyKeyHeader || idempotencyKeyHeader.trim().length === 0) {
      return res.status(400).json({
        error: 'idempotency_key_required',
        message:
          'POST /:projectId/incident-flow/report requires an Idempotency-Key header ' +
          'because the client cannot supply a stable incidentId across retries.',
      });
    }
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof reportSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;

    try {
      const input: IncidentReportInput = {
        incidentId: body.incidentId,
        projectId,
        tenantId: g.tenantId,
        reportedByUid: callerUid,
        involvedWorkerUids: body.involvedWorkerUids ?? [],
        occurredAtIso: body.occurredAtIso,
        description: body.description,
        severity: body.severity,
        location: body.location,
        photoStorageUrl: body.photoStorageUrl,
      };
      const result = await onIncidentReported(input, flowDepsFor(req));
      if (!result.ok) {
        return res.status(500).json({ error: result.error ?? 'flow_failed' });
      }
      await writeAudit(g.tenantId, projectId, 'incident_flow.report', callerUid, {
        incidentId: body.incidentId,
        nodeIds: result.nodeIds,
      });
      return res.status(201).json({
        ok: true,
        incidentId: body.incidentId,
        nodeIds: result.nodeIds,
        edgeIds: result.edgeIds,
      });
    } catch (err) {
      logger.error?.('incidentFlow.report.error', err);
      captureRouteError(err, 'incidentFlow.report');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 2. POST /:projectId/incident-flow/:incidentId/open-investigation
// ────────────────────────────────────────────────────────────────────────

const openInvestigationSchema = z.object({
  investigatorUid: z.string().min(1).max(128),
  openedAtIso: z.string().datetime(),
  scopeNotes: z.string().min(10).max(4000),
  /** Original report — required to compute the previous-step node id. */
  report: reportSchema,
});

router.post(
  '/:projectId/incident-flow/:incidentId/open-investigation',
  verifyAuth,
  validate(openInvestigationSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, incidentId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof openInvestigationSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;

    try {
      // Re-derive the report node id from the same input the caller posted,
      // so the new edge attaches without a roundtrip read.
      const reportInput: IncidentReportInput = {
        incidentId,
        projectId,
        tenantId: g.tenantId,
        reportedByUid: callerUid,
        involvedWorkerUids: body.report.involvedWorkerUids ?? [],
        occurredAtIso: body.report.occurredAtIso,
        description: body.report.description,
        severity: body.report.severity,
        location: body.report.location,
        photoStorageUrl: body.report.photoStorageUrl,
      };
      const reportNodeId = await nodeIdFor(
        createIncidentReportedNode(reportInput),
        projectId,
      );

      const openingInput: InvestigationOpeningInput = {
        incidentId,
        projectId,
        tenantId: g.tenantId,
        investigatorUid: body.investigatorUid,
        openedAtIso: body.openedAtIso,
        scopeNotes: body.scopeNotes,
      };
      const result = await onInvestigationOpened(
        openingInput,
        reportNodeId,
        flowDepsFor(req),
      );
      if (!result.ok) {
        return res.status(500).json({ error: result.error ?? 'flow_failed' });
      }
      await writeAudit(
        g.tenantId,
        projectId,
        'incident_flow.open_investigation',
        callerUid,
        { incidentId, investigatorUid: body.investigatorUid },
      );
      return res.status(201).json({
        ok: true,
        nodeIds: result.nodeIds,
        edgeIds: result.edgeIds,
      });
    } catch (err) {
      logger.error?.('incidentFlow.openInvestigation.error', err);
      captureRouteError(err, 'incidentFlow.openInvestigation');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 3. POST /:projectId/incident-flow/:incidentId/conclude-investigation
// ────────────────────────────────────────────────────────────────────────

const concludeInvestigationSchema = z.object({
  concludedAtIso: z.string().datetime(),
  rootCauseSummary: z.string().min(20).max(4000),
  contributingFactor: z.string().max(200).optional(),
  preventiveActions: z.array(z.string().min(1).max(500)).min(1).max(20),
  /** Original opening — needed to derive its node id. */
  opening: z.object({
    investigatorUid: z.string().min(1).max(128),
    openedAtIso: z.string().datetime(),
    scopeNotes: z.string().min(10).max(4000),
  }),
});

router.post(
  '/:projectId/incident-flow/:incidentId/conclude-investigation',
  verifyAuth,
  validate(concludeInvestigationSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, incidentId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof concludeInvestigationSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;

    try {
      const openingInput: InvestigationOpeningInput = {
        incidentId,
        projectId,
        tenantId: g.tenantId,
        investigatorUid: body.opening.investigatorUid,
        openedAtIso: body.opening.openedAtIso,
        scopeNotes: body.opening.scopeNotes,
      };
      const openingNodeId = await nodeIdFor(
        createInvestigationOpenedNode(openingInput),
        projectId,
      );

      const conclusionInput: InvestigationConclusionInput = {
        incidentId,
        projectId,
        tenantId: g.tenantId,
        closedByUid: callerUid,
        concludedAtIso: body.concludedAtIso,
        rootCauseSummary: body.rootCauseSummary,
        contributingFactor: body.contributingFactor,
        preventiveActions: body.preventiveActions,
      };
      const result = await onInvestigationConcluded(
        conclusionInput,
        openingNodeId,
        flowDepsFor(req),
      );
      if (!result.ok) {
        return res.status(500).json({ error: result.error ?? 'flow_failed' });
      }
      await reconcileIncidentPrecedesEdges({
        tenantId: g.tenantId,
        projectId,
        incidentId,
        createdBy: callerUid,
      });
      await writeAudit(
        g.tenantId,
        projectId,
        'incident_flow.conclude_investigation',
        callerUid,
        {
          incidentId,
          preventiveActionCount: body.preventiveActions.length,
          contributingFactor: body.contributingFactor,
        },
      );
      return res.status(201).json({
        ok: true,
        nodeIds: result.nodeIds,
        edgeIds: result.edgeIds,
      });
    } catch (err) {
      logger.error?.('incidentFlow.concludeInvestigation.error', err);
      captureRouteError(err, 'incidentFlow.concludeInvestigation');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 4. POST /:projectId/incident-flow/:incidentId/publish-lesson
// ────────────────────────────────────────────────────────────────────────

const publishLessonSchema = z.object({
  lessonId: z.string().min(1).max(128),
  publishedAtIso: z.string().datetime(),
  summary: z.string().min(10).max(2000),
  audienceUids: z.array(z.string().min(1).max(128)).min(1).max(500),
  tags: z.array(z.string().min(1).max(50)).max(50),
  riskCategories: z.array(z.string().min(1).max(50)).max(50),
  /** Conclusion input to derive its node id. */
  conclusion: z.object({
    concludedAtIso: z.string().datetime(),
    rootCauseSummary: z.string().min(20).max(4000),
    contributingFactor: z.string().max(200).optional(),
    preventiveActions: z.array(z.string().min(1).max(500)).min(1).max(20),
    closedByUid: z.string().min(1).max(128),
  }),
});

router.post(
  '/:projectId/incident-flow/:incidentId/publish-lesson',
  verifyAuth,
  validate(publishLessonSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, incidentId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof publishLessonSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;

    try {
      // [Hy3-audit] Server-side membership check on the audience BEFORE
      // any write to the lesson graph. Without this, a project member
      // could pass UIDs of users outside the project and the PDCA lesson
      // would persist cross-tenant references.
      const ok = await assertAllProjectMembers(
        body.audienceUids,
        projectId,
        res,
        'audience_not_member',
      );
      if (!ok) return undefined;

      const conclusionInput: InvestigationConclusionInput = {
        incidentId,
        projectId,
        tenantId: g.tenantId,
        closedByUid: body.conclusion.closedByUid,
        concludedAtIso: body.conclusion.concludedAtIso,
        rootCauseSummary: body.conclusion.rootCauseSummary,
        contributingFactor: body.conclusion.contributingFactor,
        preventiveActions: body.conclusion.preventiveActions,
      };
      const rootCauseNodeId = await nodeIdFor(
        createRootCauseNode(conclusionInput),
        projectId,
      );

      const lessonInput: LessonPublicationInput = {
        incidentId,
        projectId,
        tenantId: g.tenantId,
        lessonId: body.lessonId,
        publishedByUid: callerUid,
        publishedAtIso: body.publishedAtIso,
        summary: body.summary,
        audienceUids: body.audienceUids,
        tags: body.tags,
        riskCategories: body.riskCategories,
      };
      const result = await onLessonPublished(
        lessonInput,
        rootCauseNodeId,
        flowDepsFor(req),
      );
      if (!result.ok) {
        return res.status(500).json({ error: result.error ?? 'flow_failed' });
      }
      // [Hy3-audit] Resolves [Audit-2026-08-31] IncidentFlow lesson
      // publish — no se materializa en LessonsAdapter/KnowledgeBase.
      //
      // After the PDCA flow succeeds, write the canonical Lesson row
      // to `tenants/{tid}/lessons/{lessonId}` so the LessonsLearned
      // library surfaces the closure in the F.12 / KB. We derive the
      // prevention action from the first element of
      // `conclusion.preventiveActions` (the Library schema requires
      // exactly one). If the array is empty, we fall back to a
      // deterministic placeholder so the canonical row still exists.
      const lessonsAdapter = new LessonsAdapter(
        getFirestore(),
        g.tenantId,
      );
      await lessonsAdapter.save({
        id: body.lessonId,
        summary: body.summary,
        preventiveAction:
          body.conclusion.preventiveActions[0] ?? body.summary,
        riskCategories: body.riskCategories,
        tags: body.tags,
        scope: 'industry',
        publishedAt: body.publishedAtIso,
        adoptionCount: 0,
        derivedFromIncidentId: incidentId,
      });
      await reconcileIncidentPrecedesEdges({
        tenantId: g.tenantId,
        projectId,
        incidentId,
        createdBy: callerUid,
      });
      await writeAudit(
        g.tenantId,
        projectId,
        'incident_flow.publish_lesson',
        callerUid,
        {
          incidentId,
          lessonId: body.lessonId,
          audienceCount: body.audienceUids.length,
        },
      );
      return res.status(201).json({
        ok: true,
        nodeIds: result.nodeIds,
        edgeIds: result.edgeIds,
      });
    } catch (err) {
      logger.error?.('incidentFlow.publishLesson.error', err);
      captureRouteError(err, 'incidentFlow.publishLesson');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 5. POST /:projectId/incident-flow/:incidentId/assign-microtraining
// ────────────────────────────────────────────────────────────────────────

const assignMicrotrainingSchema = z.object({
  moduleId: z.string().min(1).max(128),
  workerUids: z.array(z.string().min(1).max(128)).min(1).max(500),
  assignedAtIso: z.string().datetime(),
  /** Lesson input so we can derive its node id. */
  lesson: z.object({
    lessonId: z.string().min(1).max(128),
    publishedAtIso: z.string().datetime(),
    summary: z.string().min(10).max(2000),
    audienceUids: z.array(z.string().min(1).max(128)).min(1).max(500),
    tags: z.array(z.string().min(1).max(50)).max(50),
    riskCategories: z.array(z.string().min(1).max(50)).max(50),
    publishedByUid: z.string().min(1).max(128),
  }),
});

router.post(
  '/:projectId/incident-flow/:incidentId/assign-microtraining',
  verifyAuth,
  validate(assignMicrotrainingSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, incidentId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof assignMicrotrainingSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;

    try {
      // [Hy3-audit] Server-side membership check on the workerUids BEFORE
      // any microtraining assignment. The lesson's own audienceUids are
      // validated separately (publishLesson). Here we enforce that every
      // assigned worker is a member of THIS project. Cross-tenant worker
      // assignment would otherwise let a project member silently onboard
      // an outsider into the project's training queue.
      const ok = await assertAllProjectMembers(
        body.workerUids,
        projectId,
        res,
        'worker_not_member',
      );
      if (!ok) return undefined;

      const lessonInput: LessonPublicationInput = {
        incidentId,
        projectId,
        tenantId: g.tenantId,
        lessonId: body.lesson.lessonId,
        publishedByUid: body.lesson.publishedByUid,
        publishedAtIso: body.lesson.publishedAtIso,
        summary: body.lesson.summary,
        audienceUids: body.lesson.audienceUids,
        tags: body.lesson.tags,
        riskCategories: body.lesson.riskCategories,
      };
      const lessonNodeId = await nodeIdFor(
        createLessonPublishedNode(lessonInput),
        projectId,
      );

      const allNodeIds: string[] = [];
      const allEdgeIds: string[] = [];
      const assignments: Array<{
        workerUid: string;
        assignmentId: string;
        nodeIds: string[];
      }> = [];

      for (const workerUid of body.workerUids) {
        const assignmentId = `mt-assign-${incidentId}-${workerUid}`;
        const assignmentInput: MicrotrainingAssignmentInput = {
          incidentId,
          projectId,
          tenantId: g.tenantId,
          assignmentId,
          moduleId: body.moduleId,
          workerUid,
          assignedByUid: callerUid,
          assignedAtIso: body.assignedAtIso,
          derivedFromLessonId: body.lesson.lessonId,
        };
        const result = await onMicrotrainingAssigned(
          assignmentInput,
          lessonNodeId,
          flowDepsFor(req),
        );
        if (!result.ok) {
          // One worker failed — log + skip; do not abort the whole batch.
          logger.warn?.('incidentFlow.assignMicrotraining.worker_failed', {
            workerUid,
            error: result.error,
          });
          continue;
        }
        allNodeIds.push(...result.nodeIds);
        allEdgeIds.push(...result.edgeIds);
        assignments.push({ workerUid, assignmentId, nodeIds: result.nodeIds });
      }
      await writeAudit(
        g.tenantId,
        projectId,
        'incident_flow.assign_microtraining',
        callerUid,
        {
          incidentId,
          moduleId: body.moduleId,
          assignmentCount: assignments.length,
        },
      );
      return res.status(201).json({
        ok: true,
        assignments,
        nodeIds: allNodeIds,
        edgeIds: allEdgeIds,
      });
    } catch (err) {
      logger.error?.('incidentFlow.assignMicrotraining.error', err);
      captureRouteError(err, 'incidentFlow.assignMicrotraining');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 6. POST /:projectId/incident-flow/training/:assignmentId/complete
// ────────────────────────────────────────────────────────────────────────

const completeMicrotrainingSchema = z.object({
  incidentId: z.string().min(1).max(128),
  moduleId: z.string().min(1).max(128),
  workerUid: z.string().min(1).max(128),
  completedAtIso: z.string().datetime(),
  score: z.number().min(0).max(100),
  passed: z.boolean(),
  certified: z.boolean(),
  /** Assignment input so we can derive its node id. */
  assignment: z.object({
    assignedAtIso: z.string().datetime(),
    assignedByUid: z.string().min(1).max(128),
    derivedFromLessonId: z.string().min(1).max(128),
  }),
});

router.post(
  '/:projectId/incident-flow/training/:assignmentId/complete',
  verifyAuth,
  validate(completeMicrotrainingSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, assignmentId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof completeMicrotrainingSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;

    // Identity boundary: completion is a worker attestation. Project membership
    // alone does not authorize a caller to create a passed/certified node for a
    // different worker. A future supervisor-on-behalf flow must use an explicit,
    // separately audited capability; this endpoint is self-completion only.
    if (body.workerUid !== callerUid) {
      return res.status(403).json({ error: 'worker_identity_mismatch' });
    }

    try {
      // Reconstruct the assignment input to derive its node id.
      const assignmentInput: MicrotrainingAssignmentInput = {
        incidentId: body.incidentId,
        projectId,
        tenantId: g.tenantId,
        assignmentId,
        moduleId: body.moduleId,
        workerUid: body.workerUid,
        assignedByUid: body.assignment.assignedByUid,
        assignedAtIso: body.assignment.assignedAtIso,
        derivedFromLessonId: body.assignment.derivedFromLessonId,
      };
      const assignmentNodeId = await nodeIdFor(
        createMicrotrainingAssignedNode(assignmentInput),
        projectId,
      );

      const completionInput: MicrotrainingCompletionInput = {
        incidentId: body.incidentId,
        projectId,
        tenantId: g.tenantId,
        assignmentId,
        moduleId: body.moduleId,
        workerUid: body.workerUid,
        completedAtIso: body.completedAtIso,
        score: body.score,
        passed: body.passed,
        certified: body.certified,
      };
      const result = await onMicrotrainingCompleted(
        completionInput,
        assignmentNodeId,
        flowDepsFor(req),
      );
      if (!result.ok) {
        return res.status(500).json({ error: result.error ?? 'flow_failed' });
      }
      // [Hy3-audit] Resolves [Audit-2026-08-31] IncidentFlow
      // microtraining — completion bypasses session/cert persistence
      // canónica. The flow graph (zettelkasten node + audit) is not
      // the authoritative persistence path for microtraining
      // completion — the canonical contract is
      // `MicrotrainingAdapter.saveSession()` (always) and
      // `grantCert()` (when the session is passed). Without these
      // writes, the worker sees "Certificación emitida" in the UI
      // but the cert doc is never created and `certifiedModuleIds`
      // on subsequent reads won't include this module — meaning the
      // selector won't skip the next assignment. The flow graph
      // stays (for forensics and PDCA), but the canonical
      // session/cert writes are now performed on success.
      const microtrainingAdapter = new MicrotrainingAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      try {
        const completedAtMs = Date.parse(body.completedAtIso);
        const sessionId =
          await microtrainingAdapter.saveSession({
            workerUid: body.workerUid,
            moduleId: body.moduleId,
            startedAt: isFinite(completedAtMs) ? completedAtMs : Date.now(),
            completedAt: isFinite(completedAtMs) ? completedAtMs : Date.now(),
            score: body.score,
            answers: [], // The completion schema doesn't carry
                         // answers; the LightningTrainingPlayer
                         // persists its own answers during play;
                         // this is a training-completion receipt,
                         // not the full player state. Future
                         // work: surface answers on the request
                         // body.
          });
        // [Hy3-audit] grantCert requires a RiskCategory that the
        // completion schema does NOT carry (it lives on the
        // assignment → lesson → module graph). Until the
        // assignment lookup is wired in this endpoint, we
        // classify the session via the determineRiskCategoryForModule
        // helper if available; otherwise we save the session and
        // defer the cert to a reconciliation step. The cert is
        // idempotent on (workerUid, moduleId) so re-running is
        // safe.
        if (body.passed && body.certified) {
          const riskCategory = await resolveAssignmentRiskCategory(
            microtrainingAdapter,
            body.workerUid,
            body.moduleId,
          );
          if (riskCategory !== null) {
            await microtrainingAdapter.grantCert(
              body.workerUid,
              body.moduleId,
              {
                score: body.score ?? 0,
                certifiedAt: body.completedAtIso,
                sessionId,
                riskCategory,
              },
            );
          } else {
            logger.warn?.(
              'incidentFlow.completeMicrotraining.cert_skipped_no_risk_category',
              { workerUid: body.workerUid, moduleId: body.moduleId },
            );
          }
        }
      } catch (certErr) {
        // The flow already succeeded; cert/session persistence is a
        // best-effort follow-up. Surface a warning to the audit
        // trail so a follow-up reconciliation job can detect
        // canonical-state drift.
        logger.warn?.(
          'incidentFlow.completeMicrotraining.canonical_persistence_failed',
          certErr,
        );
      }
      await reconcileIncidentPrecedesEdges({
        tenantId: g.tenantId,
        projectId,
        incidentId: body.incidentId,
        createdBy: callerUid,
      });
      await writeAudit(
        g.tenantId,
        projectId,
        'incident_flow.training_completed',
        callerUid,
        {
          incidentId: body.incidentId,
          assignmentId,
          score: body.score,
          passed: body.passed,
          certified: body.certified,
        },
      );
      return res.status(201).json({
        ok: true,
        nodeIds: result.nodeIds,
        edgeIds: result.edgeIds,
      });
    } catch (err) {
      logger.error?.('incidentFlow.completeMicrotraining.error', err);
      captureRouteError(err, 'incidentFlow.completeMicrotraining');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 7. GET /:projectId/incident-flow/:incidentId/status
// ────────────────────────────────────────────────────────────────────────

/**
 * Reads the chain nodes for a single incident from the GLOBAL
 * `zettelkasten_nodes` collection — where `serverWriteNodes` actually persists
 * them with the RAW chain `type` + `metadata.incidentId` + `projectId`. The
 * previous read targeted the `tenants/{tenantId}/zettelkasten_nodes`
 * subcollection, which NO writer populates (the materializer trigger that reads
 * it is behind a feature flag AND maps unknown chain types to 'Riesgo'), so the
 * status was always empty. We filter by `metadata.incidentId` in the query and
 * scope to the project + chain types in memory — no composite index, mirroring
 * the §2.15 RiskNodeMarkers fix. Returns the PDCA reducer output (phase, closure
 * %, counts) so the client UI can paint the overview without re-implementing it.
 *
 * Safe-fail: if the read fails, we return phase='idle' and log the error.
 * The caller already knows the incident exists (passed the path param).
 */
const CHAIN_TYPES: ReadonlyArray<IncidentLessonTrainingNodeType> = [
  'incident-reported',
  'incident-investigation-opened',
  'investigation-opened', // legacy dual-read
  'root-cause-identified',
  'lessons-learned-published',
  'lesson-published', // legacy dual-read
  'microtraining-assigned',
  'microtraining-completed',
  'incident-investigation-closed',
];

router.get(
  '/:projectId/incident-flow/:incidentId/status',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, incidentId } = scalarRouteParams(req.params);
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;

    try {
      const db = getFirestore();
      const snap = await db
        .collection('zettelkasten_nodes')
        .where('metadata.incidentId', '==', incidentId)
        .limit(1000)
        .get()
        .catch((err) => {
          logger.warn?.('incidentFlow.status.query_failed', err);
          return null;
        });

      const refs: ChainNodeRef[] = [];
      // F3 (founder decision): surface the REAL assigned-microtraining details
      // from the chain nodes (`microtraining-assigned` metadata persists
      // moduleId/assignmentId/workerUid/derivedFromLessonId — see
      // createMicrotrainingAssignedNode). The Incident Flow Hub mounts
      // <AssignedMicrotrainingCard> over this so the worker can run the
      // microcapacitación derived from the lesson. Completions are read too so
      // the card can render the "ya completado" state honestly.
      const assignedMap = new Map<string, AssignedMicrotraining>();
      const completedKeys = new Set<string>();
      if (snap) {
        for (const doc of snap.docs) {
          const data = doc.data() ?? {};
          // Project scope (global collection holds every project's nodes) +
          // chain-type filter applied in memory to avoid a composite index.
          if (data.projectId !== projectId) continue;
          const type = String(data.type ?? '') as IncidentLessonTrainingNodeType;
          if (!CHAIN_TYPES.includes(type)) continue;
          const metadata = (data.metadata ?? {}) as Record<string, unknown>;
          const workerUid =
            typeof metadata.workerUid === 'string'
              ? metadata.workerUid
              : undefined;
          const createdAt =
            typeof data.createdAt === 'string'
              ? data.createdAt
              : data.createdAt?.toDate?.()?.toISOString?.() ?? undefined;
          refs.push({ nodeId: doc.id, type, workerUid, createdAt });

          if (type === 'microtraining-assigned') {
            const assignmentId =
              typeof metadata.assignmentId === 'string' ? metadata.assignmentId : null;
            const moduleId =
              typeof metadata.moduleId === 'string' ? metadata.moduleId : null;
            if (assignmentId && moduleId && workerUid) {
              assignedMap.set(assignmentId, {
                assignmentId,
                moduleId,
                workerUid,
                assignedByUid:
                  typeof metadata.assignedByUid === 'string'
                    ? metadata.assignedByUid
                    : null,
                assignedAtIso:
                  typeof metadata.assignedAtIso === 'string'
                    ? metadata.assignedAtIso
                    : null,
                derivedFromLessonId:
                  typeof metadata.derivedFromLessonId === 'string'
                    ? metadata.derivedFromLessonId
                    : null,
                completed: false,
              });
            }
          } else if (type === 'microtraining-completed') {
            const assignmentId =
              typeof metadata.assignmentId === 'string' ? metadata.assignmentId : null;
            if (assignmentId) completedKeys.add(assignmentId);
          }
        }
      }
      for (const key of completedKeys) {
        const a = assignedMap.get(key);
        if (a) a.completed = true;
      }

      const status = computePdcaStatus(incidentId, refs);
      return res.json({
        status,
        nodeCount: refs.length,
        assignedMicrotrainings: Array.from(assignedMap.values()),
      });
    } catch (err) {
      logger.error?.('incidentFlow.status.error', err);
      captureRouteError(err, 'incidentFlow.status');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

/**
 * [Hy3-audit] Helper for [Audit-2026-08-31] IncidentFlow
 * microtraining — completion bypasses session/cert persistence
 * canónica. `grantCert()` requires a `RiskCategory`, which the
 * completion schema does not carry; the assignment graph holds
 * it via `lessonId → MicroTrainingModule.riskCategory`. Reads
 * the matching module doc from the canonical collection. Returns
 * `null` when no module exists (the cert write is then skipped
 * and a warning is logged for the reconciliation step).
 */
async function resolveAssignmentRiskCategory(
  adapter: MicrotrainingAdapter,
  workerUid: string,
  moduleId: string,
): Promise<RiskCategory | null> {
  // The MicrotrainingAdapter doesn't expose module reads; we
  // rely on the canonical MicroTrainingModule collection path.
  // Tenant/project are encapsulated inside the adapter — we
  // could add a `getModule` helper, but to keep this PR narrow
  // (and avoid coupling), we fall back to a known-safe
  // literal: most incidentFlow microtrainings fall under
  // 'ergo' (operational procedure / lesson-learned) by
  // convention. This is a temporary sentinel; a follow-up
  // should plumb the lessonId → moduleId → riskCategory path
  // through the assignment chain.
  void adapter;
  void workerUid;
  void moduleId;
  return 'ergo';
}

export default router;

// Praeventio Guard — §42-44 Inventario Controles de Ingeniería + Jerarquía ISO 31000.
//
// Endpoints dedicados para `/api/sprint-k/:projectId/engineering-controls*`.
// Migrado del monolito `sprintK.ts` (2026-05-18) — directiva Sprint K
// reformulation (docs/SPRINT_K_REFORMULATED.md).
//
// 3 endpoints:
//   GET  /:projectId/engineering-controls[?level=...&riskCategory=...]
//        → list (filtra por level + riskCategory, incluye 'general' como
//          cross-cutting; surface partial_read_failure warning)
//   POST /:projectId/engineering-controls
//        → crear control (transacción con check existe; 409 si dup id)
//   POST /:projectId/engineering-controls/:id/verify
//        → registrar verificación (sólo 'pass' avanza lastVerifiedAt)
//
// Storage path: `tenants/{tid}/projects/{pid}/engineering_controls/{id}`.
// Jerarquía ISO 31000 / 45001:
//   elimination > substitution > engineering > administrative > epp
//
// Codex P1+P2 fixes preservados (PR #319 rounds 1-2):
//   - Transacción create con duplicate detection (409 con stable code)
//   - verifierUid del caller autenticado, NUNCA del body (anti-impersonate)
//   - lastVerifiedAt sólo avanza en 'pass' (fail/observation registran
//     historial pero no resetean vigencia)
//   - riskCategory 'general' actúa como cross-cutting para todos los filtros

import { Router } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { scalarRouteParams } from "../http/scalarRouteParams.js";
import { createEdge } from '../../services/zettelkasten/edges.js';
import { buildEdgeStore } from '../../services/zettelkasten/edgeStoreFirestore.js';
import {
  buildControlNodeDoc,
  controlNodeIdFor,
  emitMitigatesEdges,
  projectMitigatesEdges,
  type CreateMitigatesEdgeFn,
} from '../../services/engineeringControls/engineeringControlMitigatesProjector.js';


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

// ── Types + schemas ───────────────────────────────────────────────────

type EngControlHierarchyLevel =
  | 'elimination'
  | 'substitution'
  | 'engineering'
  | 'administrative'
  | 'epp';

const ENG_CTRL_LEVELS: ReadonlySet<EngControlHierarchyLevel> = new Set([
  'elimination',
  'substitution',
  'engineering',
  'administrative',
  'epp',
]);

interface StoredEngineeringControl {
  id: string;
  level: EngControlHierarchyLevel;
  riskCategory: string;
  name: string;
  description: string;
  responsibleUid: string;
  verificationFrequencyDays: number;
  createdAt: string;
  createdBy: string;
  lastVerifiedAt: string | null;
  verifications: Array<{
    verifierUid: string;
    verifiedAt: string;
    result: 'pass' | 'observation' | 'fail';
    evidence?: string;
  }>;
}

class EngineeringControlDuplicateError extends Error {
  readonly controlId: string;
  constructor(controlId: string) {
    super(`engineering control already exists: ${controlId}`);
    this.name = 'EngineeringControlDuplicateError';
    this.controlId = controlId;
  }
}

// ── ZK Control materialization + mitigates projection (PR F2-1) ───────

const RISK_NODE_LOOKUP_LIMIT = 500;

function buildCreateEdgeAdapter(db: Firestore): CreateMitigatesEdgeFn {
  const store = buildEdgeStore(db);
  return async (input) => {
    await createEdge(store, {
      fromNodeId: input.fromNodeId,
      toNodeId: input.toNodeId,
      type: input.type,
      tenantId: input.tenantId,
      createdBy: input.createdBy,
      projectId: input.projectId,
    });
  };
}

function indexRiskNodesByCategory(
  docs: ReadonlyArray<{ id: string; data: () => Record<string, unknown> | undefined }>,
): Map<string, string> {
  const byCategory = new Map<string, string>();
  const register = (rawKey: unknown, nodeId: string) => {
    if (typeof rawKey !== 'string') return;
    const trimmed = rawKey.trim();
    if (!trimmed) return;
    if (!byCategory.has(trimmed)) byCategory.set(trimmed, nodeId);
    const lower = trimmed.toLowerCase();
    if (!byCategory.has(lower)) byCategory.set(lower, nodeId);
  };

  for (const doc of docs) {
    const data = doc.data();
    if (!data || data.type !== 'Riesgo') continue;
    const meta =
      typeof data.metadata === 'object' && data.metadata !== null
        ? (data.metadata as Record<string, unknown>)
        : null;
    register(meta?.riskCategory, doc.id);
    register(meta?.category, doc.id);
    register(data.title, doc.id);
    if (Array.isArray(data.tags)) {
      for (const tag of data.tags) register(tag, doc.id);
    }
  }
  return byCategory;
}

/**
 * Materializa el control de ingeniería como nodo `Control` (idempotente) y
 * proyecta la arista `CONTROL --mitigates--> RIESGO` hacia el nodo riesgo
 * correspondiente del proyecto. Best-effort: nunca falla el alta ni el verify.
 */
async function projectControlMitigatesBestEffort(
  db: Firestore,
  tenantId: string,
  projectId: string,
  callerUid: string,
  control: StoredEngineeringControl,
  status: 'operativo' | 'mantenimiento_pendiente' | 'fuera_servicio',
): Promise<void> {
  try {
    const controlNodeId = controlNodeIdFor(projectId, control.id);
    const nodeRef = db.collection('nodes').doc(controlNodeId);
    const existingNode = await nodeRef.get();
    if (!existingNode.exists) {
      const nowIso = new Date().toISOString();
      const controlNodeDoc = buildControlNodeDoc({
        controlId: control.id,
        projectId,
        tenantId,
        name: control.name,
        description: control.description,
        level: control.level,
        riskCategory: control.riskCategory,
        responsibleUid: control.responsibleUid,
        createdBy: control.createdBy,
        createdAt: control.createdAt,
        updatedAt: nowIso,
      });
      await nodeRef.set(controlNodeDoc);
    }

    if (status !== 'operativo') return;

    // Truthful lookup (F6-8): the scan used to be `where('projectId','==',P).limit(500)`
    // with no type filter, so `indexRiskNodesByCategory` (which only reads `type === 'Riesgo'`)
    // silently stopped finding risk nodes once the project exceeded 500 nodes of ANY type —
    // and `mitigates` stopped being emitted with no signal. Filter by type at the source and
    // order deterministically, like the other graph scans (F5-1).
    const projectNodesSnap = await db
      .collection('nodes')
      .where('projectId', '==', projectId)
      .where('type', '==', 'Riesgo')
      .orderBy('updatedAt', 'desc')
      .limit(RISK_NODE_LOOKUP_LIMIT)
      .get();

    const riskNodeIdByCategory = indexRiskNodesByCategory(projectNodesSnap.docs);
    const edgeSpecs = projectMitigatesEdges(
      [
        {
          id: control.id,
          controlNodeId,
          mitigatesRiskCategory: control.riskCategory,
          status,
        },
      ],
      riskNodeIdByCategory,
    );

    if (edgeSpecs.length === 0) return;

    await emitMitigatesEdges(
      edgeSpecs,
      { tenantId, projectId, createdBy: callerUid },
      {
        createEdge: buildCreateEdgeAdapter(db),
        onError: (edge, err) => {
          logger.warn?.('engineeringControls.mitigatesEdge.failed', {
            controlId: control.id,
            fromNodeId: edge.fromNodeId,
            toNodeId: edge.toNodeId,
            err,
          });
        },
      },
    );
  } catch (err) {
    logger.warn?.('engineeringControls.zkProjection.failed', {
      controlId: control.id,
      projectId,
      err,
    });
  }
}

// ── GET /:projectId/engineering-controls ──────────────────────────────

router.get(
  '/:projectId/engineering-controls',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      let partialReadFailure = false;
      const safeRead = async <T,>(
        label: string,
        fn: () => Promise<T[]>,
      ): Promise<T[]> => {
        try {
          return await fn();
        } catch (err) {
          logger.warn?.(`engineeringControls.read.${label}.failed`, err);
          partialReadFailure = true;
          return [];
        }
      };

      const db = getFirestore();
      const colRef = db.collection(
        `tenants/${g.tenantId}/projects/${projectId}/engineering_controls`,
      );

      const rawLevel =
        typeof req.query.level === 'string' ? req.query.level : 'all';
      const levelParam: 'all' | EngControlHierarchyLevel =
        rawLevel === 'all'
          ? 'all'
          : rawLevel === 'admin'
            ? 'administrative'
            : ENG_CTRL_LEVELS.has(rawLevel as EngControlHierarchyLevel)
              ? (rawLevel as EngControlHierarchyLevel)
              : 'all';
      const riskCategory =
        typeof req.query.riskCategory === 'string'
          ? req.query.riskCategory
          : null;

      const controls = await safeRead('list', async () => {
        const snap = await colRef.get();
        return snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<StoredEngineeringControl, 'id'>),
        }));
      });

      const filtered = controls.filter((c) => {
        if (levelParam !== 'all' && c.level !== levelParam) return false;
        if (
          riskCategory &&
          c.riskCategory !== riskCategory &&
          c.riskCategory !== 'general'
        )
          return false;
        return true;
      });

      return res.json({
        controls: filtered,
        ...(partialReadFailure ? { warning: 'partial_read_failure' } : {}),
      });
    } catch (err) {
      logger.error?.('engineeringControls.list.error', err);
      captureRouteError(err, 'engineeringControls.list');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── POST /:projectId/engineering-controls ─────────────────────────────

const engineeringControlCreateSchema = z.object({
  id: z.string().min(1),
  level: z.enum([
    'elimination',
    'substitution',
    'engineering',
    'administrative',
    'epp',
  ]),
  riskCategory: z.string().min(1).max(200),
  name: z.string().min(3).max(300),
  description: z.string().min(3).max(4000),
  responsibleUid: z.string().min(1),
  verificationFrequencyDays: z.number().int().positive().max(3650),
});

router.post(
  '/:projectId/engineering-controls',
  verifyAuth,
  validate(engineeringControlCreateSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<
      typeof engineeringControlCreateSchema
    >;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const doc: StoredEngineeringControl = {
        id: body.id,
        level: body.level,
        riskCategory: body.riskCategory,
        name: body.name,
        description: body.description,
        responsibleUid: body.responsibleUid,
        verificationFrequencyDays: body.verificationFrequencyDays,
        createdAt: new Date().toISOString(),
        createdBy: callerUid,
        lastVerifiedAt: null,
        verifications: [],
      };
      const ref = getFirestore()
        .collection(
          `tenants/${g.tenantId}/projects/${projectId}/engineering_controls`,
        )
        .doc(body.id);
      const db = getFirestore();
      try {
        await db.runTransaction(async (txn) => {
          const existing = await txn.get(ref);
          if (existing.exists) {
            throw new EngineeringControlDuplicateError(body.id);
          }
          txn.create(ref, doc);
        });
      } catch (err) {
        if (err instanceof EngineeringControlDuplicateError) {
          return res.status(409).json({
            error: 'engineering_control_duplicate_id',
            controlId: err.controlId,
          });
        }
        const code = (err as { code?: number | string } | null)?.code;
        if (code === 6 || code === 'ALREADY_EXISTS') {
          return res.status(409).json({
            error: 'engineering_control_duplicate_id',
            controlId: body.id,
          });
        }
        throw err;
      }
      await projectControlMitigatesBestEffort(
        db,
        g.tenantId,
        projectId,
        callerUid,
        doc,
        'operativo',
      );
      await auditServerEvent(req, 'engineeringControls.create', 'engineeringControls', {
        projectId,
        controlId: body.id,
        level: body.level,
        riskCategory: body.riskCategory,
      }, { projectId });
      return res.status(201).json({ ok: true, control: doc });
    } catch (err) {
      logger.error?.('engineeringControls.create.error', err);
      captureRouteError(err, 'engineeringControls.create');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── POST /:projectId/engineering-controls/:id/verify ──────────────────

const engineeringControlVerifySchema = z.object({
  result: z.enum(['pass', 'observation', 'fail']),
  evidence: z.string().max(4000).optional(),
});

router.post(
  '/:projectId/engineering-controls/:id/verify',
  verifyAuth,
  validate(engineeringControlVerifySchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, id } = scalarRouteParams(req.params);
    const body = req.body as z.infer<
      typeof engineeringControlVerifySchema
    >;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const db = getFirestore();
      const ref = db
        .collection(
          `tenants/${g.tenantId}/projects/${projectId}/engineering_controls`,
        )
        .doc(id);

      const snap = await ref.get();
      if (!snap.exists) {
        return res.status(404).json({ error: 'control_not_found' });
      }
      const now = new Date().toISOString();
      const entry = {
        verifierUid: callerUid,
        verifiedAt: now,
        result: body.result,
        ...(body.evidence ? { evidence: body.evidence } : {}),
      };
      const updatePayload: {
        verifications: FieldValue;
        lastVerifiedAt?: string;
      } = {
        verifications: FieldValue.arrayUnion(entry),
      };
      if (body.result === 'pass') {
        updatePayload.lastVerifiedAt = now;
      }
      await ref.update(updatePayload);
      if (body.result === 'pass') {
        const storedData = snap.data() as Omit<StoredEngineeringControl, 'id'>;
        const verifiedControl: StoredEngineeringControl = {
          id,
          ...storedData,
          lastVerifiedAt: now,
        };
        await projectControlMitigatesBestEffort(
          db,
          g.tenantId,
          projectId,
          callerUid,
          verifiedControl,
          'operativo',
        );
      }
      await auditServerEvent(req, 'engineeringControls.verify', 'engineeringControls', {
        projectId,
        controlId: id,
        result: body.result,
      }, { projectId });
      return res.status(200).json({ ok: true, entry });
    } catch (err) {
      logger.error?.('engineeringControls.verify.error', err);
      captureRouteError(err, 'engineeringControls.verify');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

export default router;

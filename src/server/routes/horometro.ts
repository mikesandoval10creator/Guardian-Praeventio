// Praeventio Guard — Bloque 4.1: Horometro routes.
//
// HTTP surface for the Horometro -> Mantenimiento Preventivo flow.
// Mirror del patron de equipmentQr.ts:
//
//   POST /:projectId/horometro/reading                                   — worker reporta horas
//   GET  /:projectId/horometro/equipment/:eqId/maintenance-tasks         — listar tareas activas
//   POST /:projectId/horometro/maintenance-task/:taskId/complete         — cerrar tarea con firma
//
// ADR 0019: persistencia 100% Firestore (Google) via los stores
// inyectados a horometroService + maintenanceScheduler.
//
// Founder directive — NUNCA bloquear maquinaria:
//   Cuando el horometro detecta un umbral cruzado, la tarea queda
//   creada con estado `open`. El equipo NO se marca `bloqueado` ni
//   `fuera_servicio`. Si el supervisor o el flow externo deciden
//   restringir el uso, lo hace via equipmentQrService.updateStatus()
//   con un evento separado. Aqui solo recomendamos via la cadena ZK.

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
  EquipmentAdapter,
  type EquipmentFirestoreDb,
} from '../../services/equipment/equipmentFirestoreAdapter.js';
import {
  recordReading,
  getCurrentHours,
  HorometroValidationError,
  type HorometroStore,
  type HorometroReading,
  type HorometroSource,
} from '../../services/horometro/horometroService.js';
import {
  getActiveTasksByProject,
  completeMaintenanceTask,
  MaintenanceSchedulerError,
  type MaintenanceTask,
  type MaintenanceTaskStore,
} from '../../services/maintenance/maintenanceScheduler.js';
import { getMaintenanceThresholds } from '../../services/horometro/horometroService.js';
import {
  assessHorometerStatus,
  buildPolicyForEquipmentType,
  type MachineHorometer,
  type MaintenancePolicy,
} from '../../services/maintenance/horometerEngine.js';
import {
  onHorometroReading,
  onMaintenanceCompleted,
  type OnHorometroReadingResult,
  type WriteNodesFn,
  type CreateEdgeFn,
} from '../../services/zettelkasten/flows/horometroMaintenanceFlow.js';
import { makeServerWriteNodes, serverNodeIdFor } from '../services/serverZkNodeWriter.js';
import { createEdge } from '../../services/zettelkasten/edges.js';
import { buildEdgeStore } from '../../services/zettelkasten/edgeStoreFirestore.js';
import { consumeAssertionSignatureHash } from './curriculum.js';

import { getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { scalarRouteParams } from "../http/scalarRouteParams.js";


const router = Router();

// ── Guard helpers (clon del patron equipmentQr.ts) ───────────────────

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

// ── Firestore adapters ───────────────────────────────────────────────
//
// Mantenemos los adapters inline porque su superficie es minima y los
// tests del flow se hacen con stores fake — no necesitamos exportar
// estos a su propio archivo todavia.

const HOROMETRO_PATH = (tid: string, pid: string, eqId: string) =>
  `tenants/${tid}/projects/${pid}/equipment/${eqId}/horometro_readings`;
const TASK_PATH = (tid: string, pid: string) =>
  `tenants/${tid}/projects/${pid}/maintenance_tasks`;

function buildHorometroStore(
  db: Firestore,
): HorometroStore {
  return {
    async saveReading({ tenantId, projectId, equipmentId, reading }) {
      await db
        .collection(HOROMETRO_PATH(tenantId, projectId, equipmentId))
        .doc()
        .set(reading);
    },
    async getLatestReading({ tenantId, projectId, equipmentId }) {
      const snap = await db
        .collection(HOROMETRO_PATH(tenantId, projectId, equipmentId))
        .orderBy('hours', 'desc')
        .limit(1)
        .get();
      if (snap.empty) return null;
      return snap.docs[0]!.data() as HorometroReading;
    },
    async getLastMaintenanceHours({ tenantId, projectId, equipmentId }) {
      // Lee el ultimo doc maintenance_tasks con status='completed' para
      // este equipo. Si no hay, devuelve 0.
      const snap = await db
        .collection(TASK_PATH(tenantId, projectId))
        .where('equipmentId', '==', equipmentId)
        .where('status', '==', 'completed')
        .orderBy('triggeredAtHours', 'desc')
        .limit(1)
        .get();
      if (snap.empty) return 0;
      const t = snap.docs[0]!.data() as MaintenanceTask;
      return t.completion?.horometroAtCompletion ?? t.triggeredAtHours;
    },
  };
}

export function buildTaskStore(
  db: Firestore,
  tenantId: string,
): MaintenanceTaskStore {
  return {
    async createTaskIfAbsent(task) {
      const ref = db.collection(TASK_PATH(tenantId, task.projectId)).doc(task.id);
      return db.runTransaction(async (tx) => {
        const existing = await tx.get(ref);
        if (existing.exists) return existing.data() as MaintenanceTask;
        tx.set(ref, task);
        return task;
      });
    },
    async saveTask(task) {
      await db
        .collection(TASK_PATH(tenantId, task.projectId))
        .doc(task.id)
        .set(task, { merge: true });
    },
    async getTaskById({ projectId, taskId }) {
      const snap = await db
        .collection(TASK_PATH(tenantId, projectId))
        .doc(taskId)
        .get();
      return snap.exists ? (snap.data() as MaintenanceTask) : null;
    },
    async listActiveByProject({ projectId, equipmentId, statuses, limit }) {
      const list = statuses ?? ['open', 'scheduled', 'in_progress'];
      let q: any = db
        .collection(TASK_PATH(tenantId, projectId))
        .where('status', 'in', list);
      if (equipmentId) q = q.where('equipmentId', '==', equipmentId);
      q = q.limit(limit ?? 100);
      const snap = await q.get();
      return snap.docs.map((d: any) => d.data() as MaintenanceTask);
    },
  };
}

// Server-side ZK node writer (same Codex P1 #650 class as incidentFlow): the
// browser `writeNodes` (relative fetch + IndexedDB) CANNOT persist inside the
// Express runtime, so horometro's ZK nodes never landed and the edges it DID
// persist (buildCreateEdgeAdapter) dangled off non-existent nodes. Build a
// per-request writer bound to the verified actor — the same Admin-SDK writer
// eppFlow/incidentFlow use — and wrap it to the flow's minimal WriteNodesFn
// shape (readonly array → mutable; narrow the WriteResult return).
function serverWriteNodesFor(req: import('express').Request): WriteNodesFn {
  const write = makeServerWriteNodes({
    createdBy: req.user!.uid,
    createdByEmail: req.user?.email ?? null,
  });
  return async (nodes, ctx) => {
    const res = await write([...nodes], ctx);
    return { ok: res.ok, ids: res.ids, queued: res.queued, error: res.error };
  };
}

function buildCreateEdgeAdapter(db: Firestore): CreateEdgeFn {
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

// ── Schemas ──────────────────────────────────────────────────────────

const horometroSourceSchema = z.enum([
  'qr_entry',
  'manual',
  'iot',
  'integration',
]) as unknown as z.ZodType<HorometroSource>;

const readingSchema = z.object({
  equipmentId: z.string().min(1).max(200),
  hours: z.number().finite().min(0).max(1_000_000),
  source: horometroSourceSchema,
  notes: z.string().max(2_000).optional(),
});

const completeTaskSchema = z.object({
  notes: z.string().min(1).max(5_000),
  // Evidence shape: the SHA-256 commitment emitted by
  // POST /api/auth/webauthn/verify. Optional because the native Capacitor
  // flow proves presence locally and yields no server-verifiable assertion —
  // in that case the honest value is ABSENT, never a fabricated fingerprint.
  // When present, it MUST match an unconsumed, non-expired server-issued
  // digest belonging to the caller uid (verified atomically below).
  biometricSignatureHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  horometroAtCompletion: z.number().finite().min(0).max(1_000_000).optional(),
});

// ── 1. POST /:projectId/horometro/reading ────────────────────────────

router.post(
  '/:projectId/horometro/reading',
  verifyAuth,
  idempotencyKey(),
  validate(readingSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.validated as z.infer<typeof readingSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const db = getFirestore() as Firestore;
    try {
      // Resolver equipo + tipo via EquipmentAdapter (single source of truth).
      const eqAdapter = new EquipmentAdapter(db as any, g.tenantId, projectId);
      const equipment = await eqAdapter.getById(body.equipmentId);
      if (!equipment) {
        return res.status(404).json({ error: 'equipment_not_found' });
      }
      const horoStore = buildHorometroStore(db);
      const taskStore = buildTaskStore(db, g.tenantId);
      let reading: HorometroReading;
      try {
        reading = await recordReading(
          {
            tenantId: g.tenantId,
            projectId,
            equipmentId: body.equipmentId,
            hours: body.hours,
            source: body.source,
            reportedByUid: callerUid,
            notes: body.notes,
          },
          horoStore,
        );
      } catch (err) {
        if (err instanceof HorometroValidationError) {
          return res.status(422).json({
            error: 'horometro_validation_error',
            code: err.code,
            message: err.message,
          });
        }
        throw err;
      }
      let flowResult: OnHorometroReadingResult;
      try {
        const lastMaintenanceHours = await horoStore.getLastMaintenanceHours({
          tenantId: g.tenantId,
          projectId,
          equipmentId: body.equipmentId,
        });
        flowResult = await onHorometroReading(
          {
            tenantId: g.tenantId,
            projectId,
            equipmentId: body.equipmentId,
            equipmentType: equipment.type,
            reading,
            lastMaintenanceHours,
            createdByUid: callerUid,
          },
          {
            writeNodes: serverWriteNodesFor(req),
            createEdge: buildCreateEdgeAdapter(db),
            taskStore,
            logger,
          },
        );
      } catch (err) {
        // The reading has committed. Do not invite a duplicate submission
        // or fabricate a maintenance baseline when derived evidence fails.
        captureRouteError(err, 'horometro.reading.evidence', { callerUid, projectId });
        flowResult = { ok: false, reason: 'reading_evidence_failed' };
      }
      await auditServerEvent(req, 'horometro.reading', 'horometro', { projectId, equipmentId: body.equipmentId, hours: body.hours }, { projectId });
      return res.status(201).json({
        reading,
        flow: flowResult,
      });
    } catch (err) {
      logger.error?.('horometro.reading.error', err);
      captureRouteError(err, 'horometro.reading', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── 2. GET /:projectId/horometro/equipment/:eqId/maintenance-tasks ───

router.get(
  '/:projectId/horometro/equipment/:eqId/maintenance-tasks',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, eqId } = scalarRouteParams(req.params);
    if (!eqId || eqId.length < 1 || eqId.length > 200) {
      return res.status(400).json({ error: 'invalid_equipment_id' });
    }
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const db = getFirestore() as Firestore;
    try {
      const taskStore = buildTaskStore(db, g.tenantId);
      const tasks = await getActiveTasksByProject(
        {
          tenantId: g.tenantId,
          projectId,
          equipmentId: eqId,
          limit: 200,
        },
        taskStore,
      );
      const currentHours = await getCurrentHours(
        { tenantId: g.tenantId, projectId, equipmentId: eqId },
        buildHorometroStore(db),
      );
      return res.json({ tasks, currentHours });
    } catch (err) {
      logger.error?.('horometro.listTasks.error', err);
      captureRouteError(err, 'horometro.listTasks', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── 3. POST /:projectId/horometro/maintenance-task/:taskId/complete ──

router.post(
  '/:projectId/horometro/maintenance-task/:taskId/complete',
  verifyAuth,
  idempotencyKey(),
  validate(completeTaskSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, taskId } = scalarRouteParams(req.params);
    const body = req.validated as z.infer<typeof completeTaskSchema>;
    if (!taskId || taskId.length < 1 || taskId.length > 200) {
      return res.status(400).json({ error: 'invalid_task_id' });
    }
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const db = getFirestore() as Firestore;
    try {
      // Server-issued WebAuthn digest verification: if the client sends a
      // biometricSignatureHash, it MUST correspond to an unconsumed,
      // non-expired digest emitted by POST /api/auth/webauthn/verify for this
      // exact uid. Rejecting forged/replayed/foreign hashes prevents storing
      // arbitrary 64-hex strings as legal maintenance-closure evidence.
      let signatureVerified = false;
      if (body.biometricSignatureHash) {
        const verdict = await consumeAssertionSignatureHash(db, {
          signatureHash: body.biometricSignatureHash,
          uid: callerUid,
        });
        if (!verdict.valid) {
          logger.warn?.('horometro.completeTask.unverifiable_signature_hash', {
            callerUid,
            projectId,
            taskId,
            reason: verdict.reason,
          });
          return res.status(400).json({
            error: 'signature_hash_unverifiable',
            reason: verdict.reason,
          });
        }
        signatureVerified = true;
      }

      const taskStore = buildTaskStore(db, g.tenantId);
      let updated: MaintenanceTask;
      try {
        updated = await completeMaintenanceTask(
          {
            tenantId: g.tenantId,
            projectId,
            taskId,
            completedByUid: callerUid,
            notes: body.notes,
            biometricSignatureHash: body.biometricSignatureHash,
            horometroAtCompletion: body.horometroAtCompletion,
          },
          taskStore,
        );
      } catch (err) {
        if (err instanceof MaintenanceSchedulerError) {
          const status = err.code === 'TASK_NOT_FOUND' ? 404 : 409;
          return res.status(status).json({
            error: 'maintenance_complete_error',
            code: err.code,
            message: err.message,
          });
        }
        throw err;
      }
      if (!updated.completion) {
        // Defensive — completeMaintenanceTask siempre setea completion.
        return res.status(500).json({ error: 'completion_missing' });
      }
      const flowResult = await onMaintenanceCompleted(
        {
          tenantId: g.tenantId,
          projectId,
          task: updated,
          completion: updated.completion,
        },
        {
          writeNodes: serverWriteNodesFor(req),
          createEdge: buildCreateEdgeAdapter(db),
          logger,
          nodeIdFor: serverNodeIdFor,
          isTaskNodePersisted: async ({ nodeId, taskId, projectId: nodeProjectId }) => {
            const nodeSnapshot = await db.collection('zettelkasten_nodes').doc(nodeId).get();
            if (!nodeSnapshot.exists) return false;
            const nodeData = nodeSnapshot.data();
            const metadata = nodeData?.metadata;
            if (!nodeData || typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
              return false;
            }
            return nodeData.projectId === nodeProjectId &&
              nodeData.idempotencyKey === nodeId &&
              nodeData.type === 'maintenance-task-created' &&
              (metadata as Record<string, unknown>).taskId === taskId;
          },
        },
      ).catch((err: unknown) => {
        // The maintenance task is already committed. Do not report a failed
        // closure or skip its audit just because the graph projection failed.
        captureRouteError(err, 'horometro.completeTask.evidence', { callerUid, projectId });
        return { ok: false, reason: 'completion_evidence_failed' } as const;
      });
      await auditServerEvent(
        req,
        'horometro.complete',
        'horometro',
        { projectId, taskId, signatureVerified },
        { projectId },
      );
      return res.json({
        task: updated,
        flow: flowResult,
        signatureVerified,
      });
    } catch (err) {
      logger.error?.('horometro.completeTask.error', err);
      captureRouteError(err, 'horometro.completeTask', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── 4. GET /:projectId/horometro/equipment/:eqId/status ──────────────
//
// Estado del horómetro de UN equipo: horas acumuladas reales (max de
// lecturas), horas de la última mantención completada (real, no fabricado)
// y la política derivada de los ciclos del fabricante para su tipo. Todo
// se calcula con datos persistidos — sin Math.random, sin ceros inventados.
// Read-only: solo verifyAuth + assertProjectMember (vía guard). Vida-safety
// adyacente (mantención preventiva), NO tier-gated.

router.get(
  '/:projectId/horometro/equipment/:eqId/status',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, eqId } = scalarRouteParams(req.params);
    if (!eqId || eqId.length < 1 || eqId.length > 200) {
      return res.status(400).json({ error: 'invalid_equipment_id' });
    }
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const db = getFirestore() as Firestore;
    try {
      const eqAdapter = new EquipmentAdapter(
        db as unknown as EquipmentFirestoreDb,
        g.tenantId,
        projectId,
      );
      const equipment = await eqAdapter.getById(eqId);
      if (!equipment) {
        return res.status(404).json({ error: 'equipment_not_found' });
      }
      const horoStore = buildHorometroStore(db);
      const currentHours = await getCurrentHours(
        { tenantId: g.tenantId, projectId, equipmentId: eqId },
        horoStore,
      );
      const lastMaintenanceAtHours = await horoStore.getLastMaintenanceHours({
        tenantId: g.tenantId,
        projectId,
        equipmentId: eqId,
      });
      const policy: MaintenancePolicy = buildPolicyForEquipmentType(
        equipment.type,
        getMaintenanceThresholds,
      );
      const horometer: MachineHorometer = {
        machineId: equipment.code || equipment.id,
        currentHours,
        lastMaintenanceAtHours,
      };
      const status = assessHorometerStatus(horometer, policy);
      return res.json({ horometer, policy, status });
    } catch (err) {
      logger.error?.('horometro.status.error', err);
      captureRouteError(err, 'horometro.status', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

export default router;

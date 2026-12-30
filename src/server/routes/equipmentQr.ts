// Praeventio Guard — Bloque 3 wire huérfanos (plan item 3.11).
//
// HTTP surface for the equipment QR + pre-use checklist service at
// `src/services/equipment/equipmentQrService.ts`. Mirrors the readReceipts +
// loneWorker wire pattern: pure-compute endpoints over the deterministic
// engine, with the persistence side-effect (equipment register, pre-use
// append, status update) delegated to `EquipmentAdapter`.
//
// Endpoints (declared in this order so the literal `list-by-site` is
// matched BEFORE the `:qrId` dynamic segment — Express first-match-wins):
//   POST /:projectId/equipment-qr/register             — admin/supervisor registers a new equipment + generates QR id
//   GET  /:projectId/equipment-qr/list-by-site         — list equipment filtered by status (defaults to operativo)
//   GET  /:projectId/equipment-qr/:qrId                — lookup equipment by its QR id (== equipment.id)
//   POST /:projectId/equipment-qr/:qrId/preuse         — worker submits the pre-use checklist (recommend-only, never blocks)
//   GET  /:projectId/equipment-qr/:qrId/history        — list recent pre-use validations for an equipment
//
// Founder directive — "Nunca bloquear maquinaria, solo recomendar":
//   • `POST /preuse` ALWAYS persists the validation event, even when the
//     pre-use returns `passed: false`. The status update to `restringido` /
//     `fuera_servicio` is a digital recommendation; the worker is the one
//     who decides at the physical machine. The response carries
//     `recommendation: { action, severity, message }` so the UI can render
//     the "RECOMENDAMOS no operar" copy — but no 4xx is returned for a
//     failed checklist. A failed validation is data, not an error.
//
// ADR 0019 (Google ecosystem foundation):
//   Persistence uses `getFirestore()` (Google Cloud Firestore) via the
//   existing `EquipmentAdapter`. No second backend is introduced.

import { Router } from 'express';
import { z } from 'zod';
import { randomUUID, createHash } from 'node:crypto';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { idempotencyKey } from '../middleware/idempotencyKey.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { EquipmentAdapter } from '../../services/equipment/equipmentFirestoreAdapter.js';

import { getFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import {
  runPreUseValidation,
  deriveEquipmentStatusAfterPreUse,
  getChecklistForType,
  EquipmentValidationError,
  type Equipment,
  type EquipmentStatus,
  type EquipmentCriticality,
  type PreUseResponse,
} from '../../services/equipment/equipmentQrService.js';
import { scalarRouteParams } from "../http/scalarRouteParams.js";
import { serverWriteNodes } from '../services/serverZkNodeWriter.js';
import { createEdge } from '../../services/zettelkasten/edges.js';
import { buildEdgeStore } from '../../services/zettelkasten/edgeStoreFirestore.js';
import type {
  EquipmentAssetZkNodeType,
  RiskNodePayload,
} from '../../services/zettelkasten/types.js';

/**
 * PR F8-6a (Ola 4) — 46 canonical `asset-*` + 2 `beacon-ble-*` catalog IDs
 * emitted best-effort on equipment registration.
 */
export const EQUIPMENT_ZK_ASSET_TYPES: readonly EquipmentAssetZkNodeType[] = [
  'asset-grua-torre',
  'asset-grua-movil',
  'asset-grua-pluma',
  'asset-grua-puente',
  'asset-andamio-tubular',
  'asset-andamio-colgante',
  'asset-andamio-multidireccional',
  'asset-plataforma-elevadora',
  'asset-tijera',
  'asset-brazo-articulado',
  'asset-hidrante',
  'asset-bie',
  'asset-rociador',
  'asset-extintor',
  'asset-tanque-hazmat',
  'asset-tanque-combustible',
  'asset-tanque-glp',
  'asset-cilindro-gas',
  'asset-bombona-soldadura',
  'asset-tuberia-proceso',
  'asset-tuberia-incendio',
  'asset-ducto-ventilacion',
  'asset-bomba-centrifuga',
  'asset-compresor-aire',
  'asset-generador',
  'asset-tablero-electrico-bt',
  'asset-tablero-electrico-mt',
  'asset-tablero-electrico-at',
  'asset-transformador',
  'asset-ups',
  'asset-banco-baterias',
  'asset-camion-tolva',
  'asset-camion-cisterna',
  'asset-camion-pluma',
  'asset-cargador-frontal',
  'asset-bulldozer',
  'asset-excavadora',
  'asset-perforadora',
  'asset-jumbo',
  'asset-lhd',
  'asset-soldadora-arc',
  'asset-soldadora-mig',
  'asset-soldadora-tig',
  'asset-radial',
  'asset-taladro-percutor',
  'asset-sierra-circular',
  'beacon-ble-mandown',
  'beacon-ble-geofence',
];

const EQUIPMENT_ZK_ASSET_TYPE_SET: ReadonlySet<string> = new Set(EQUIPMENT_ZK_ASSET_TYPES);

const EQUIPMENT_TYPE_ALIASES: Readonly<Record<string, EquipmentAssetZkNodeType>> = {
  compresor: 'asset-compresor-aire',
  maquina_soldar: 'asset-soldadora-arc',
  soldadora: 'asset-soldadora-arc',
  soldadora_arc: 'asset-soldadora-arc',
  soldadora_mig: 'asset-soldadora-mig',
  soldadora_tig: 'asset-soldadora-tig',
  andamio: 'asset-andamio-tubular',
  andamio_tubular: 'asset-andamio-tubular',
  andamio_colgante: 'asset-andamio-colgante',
  andamio_multidireccional: 'asset-andamio-multidireccional',
  gruahorquilla: 'asset-grua-movil',
  grua_movil: 'asset-grua-movil',
  grua: 'asset-grua-movil',
  grua_torre: 'asset-grua-torre',
  grua_pluma: 'asset-grua-pluma',
  grua_puente: 'asset-grua-puente',
  extintor: 'asset-extintor',
  hidrante: 'asset-hidrante',
  generador: 'asset-generador',
  excavadora: 'asset-excavadora',
  cargador: 'asset-cargador-frontal',
  cargador_frontal: 'asset-cargador-frontal',
  bulldozer: 'asset-bulldozer',
  camion_tolva: 'asset-camion-tolva',
  camion_cisterna: 'asset-camion-cisterna',
  camion_pluma: 'asset-camion-pluma',
  tablero: 'asset-tablero-electrico-bt',
  transformador: 'asset-transformador',
  ups: 'asset-ups',
  plataforma: 'asset-plataforma-elevadora',
  tijera: 'asset-tijera',
  bomba: 'asset-bomba-centrifuga',
  perforadora: 'asset-perforadora',
  jumbo: 'asset-jumbo',
  lhd: 'asset-lhd',
  radial: 'asset-radial',
  esmeril: 'asset-radial',
  taladro: 'asset-taladro-percutor',
  sierra: 'asset-sierra-circular',
  beacon_mandown: 'beacon-ble-mandown',
  beacon_geofence: 'beacon-ble-geofence',
};

/**
 * Pure deterministic mapping from an equipment `type` string to a canonical
 * `EQUIPMENT_ZK_ASSET_TYPES` ID. Returns `null` for unknown types instead of
 * silently misclassifying.
 */
export function classifyEquipmentZkAssetType(rawType: string): EquipmentAssetZkNodeType | null {
  const norm = rawType.trim().toLowerCase();
  if (!norm) return null;
  if (EQUIPMENT_ZK_ASSET_TYPE_SET.has(norm)) {
    return norm as EquipmentAssetZkNodeType;
  }
  const normalizedAlias = norm.replace(/[\s-]+/g, '_');
  if (Object.hasOwn(EQUIPMENT_TYPE_ALIASES, normalizedAlias)) {
    return EQUIPMENT_TYPE_ALIASES[normalizedAlias];
  }
  return null;
}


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

// Admin-style role gate for register endpoint. Mirror of the supervisor
// gate in qrSignature.ts. A worker can still scan + run a pre-use; only
// adding new master records requires elevated role.
const REGISTER_ROLES = new Set(['admin', 'supervisor', 'prevencionista']);

function callerCanRegister(req: import('express').Request): boolean {
  const u = req.user;
  if (!u) return false;
  if (u.admin === true) return true;
  if (typeof u.role === 'string' && REGISTER_ROLES.has(u.role)) return true;
  const tenants = (u as unknown as {
    tenants?: Record<string, { role?: string }>;
  }).tenants;
  if (
    tenants &&
    typeof tenants === 'object' &&
    typeof u.tenantId === 'string'
  ) {
    const t = tenants[u.tenantId];
    if (t && typeof t.role === 'string' && REGISTER_ROLES.has(t.role)) {
      return true;
    }
  }
  return false;
}

// ── Shared schemas ────────────────────────────────────────────────────

const equipmentStatusSchema = z.enum([
  'operativo',
  'restringido',
  'fuera_servicio',
  'en_mantencion',
  'bloqueado_loto',
]) as unknown as z.ZodType<EquipmentStatus>;

const equipmentCriticalitySchema = z.enum([
  'low',
  'medium',
  'high',
  'critical',
]) as unknown as z.ZodType<EquipmentCriticality>;

const preUseResponseSchema = z.object({
  itemId: z.string().min(1).max(200),
  result: z.enum(['passed', 'failed']),
  notes: z.string().max(2_000).optional(),
  photoUrl: z.string().max(2_000).optional(),
}) as unknown as z.ZodType<PreUseResponse>;

// ── 1. POST /:projectId/equipment-qr/register ─────────────────────────

const registerSchema = z.object({
  code: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  brand: z.string().max(200).optional(),
  model: z.string().max(200).optional(),
  serialNumber: z.string().max(200).optional(),
  criticality: equipmentCriticalitySchema,
  riskCategories: z.array(z.string().min(1).max(200)).max(50).default([]),
  requiresPreUseChecklist: z.boolean().default(true),
  nextMaintenanceAt: z.string().min(10).optional(),
});

router.post(
  '/:projectId/equipment-qr/register',
  verifyAuth,
  idempotencyKey(),
  validate(registerSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.validated as z.infer<typeof registerSchema>;
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    if (!callerCanRegister(req)) {
      return res.status(403).json({
        error: 'forbidden_role',
        allowed: Array.from(REGISTER_ROLES),
      });
    }
    try {
      const qrId = randomUUID();
      const equipment: Equipment = {
        id: qrId,
        code: body.code,
        type: body.type,
        brand: body.brand,
        model: body.model,
        serialNumber: body.serialNumber,
        status: 'operativo',
        criticality: body.criticality,
        nextMaintenanceAt: body.nextMaintenanceAt,
        riskCategories: body.riskCategories,
        requiresPreUseChecklist: body.requiresPreUseChecklist,
      };
      const adapter = new EquipmentAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      await adapter.save(equipment);
      await auditServerEvent(req, 'equipmentQr.register', 'equipmentQr', {
        projectId,
        equipmentId: qrId,
        code: body.code,
        type: body.type,
      }, { projectId });
      // PR F8-6a (Ola 4) — best-effort ZK node emission for typed assets (zero PII).
      const assetZkType = classifyEquipmentZkAssetType(body.type);
      if (assetZkType !== null) {
        try {
          const zkPayload: RiskNodePayload = {
            title: `Equipo registrado: ${body.code} (${body.type})`,
            description: `Activo ${body.code} clasificado como ${assetZkType} con criticidad ${body.criticality}.`,
            type: assetZkType,
            severity:
              body.criticality === 'critical'
                ? 'high'
                : body.criticality === 'high'
                  ? 'medium'
                  : 'low',
            metadata: {
              equipmentId: qrId,
              code: body.code,
              equipmentType: body.type,
              criticality: body.criticality,
              status: 'operativo',
            },
            connections: [qrId, projectId],
            references: ['NCh-432'],
          };
          await serverWriteNodes(
            [zkPayload],
            { projectId },
            { createdBy: callerUid, createdByEmail: req.user!.email ?? null },
          );
        } catch (zkErr) {
          logger.warn?.('equipmentQr.register.zk_emit_failed', {
            projectId,
            equipmentId: qrId,
            err: zkErr instanceof Error ? zkErr.message : String(zkErr),
          });
        }
      }
      // QR payload is `equipment:{id}` — small, stable, and parseable by
      // the scanner. The PNG render is done client-side via qrcode.react.
      const qrPayload = `equipment:${qrId}`;
      return res.status(201).json({ equipment, qrPayload });
    } catch (err) {
      logger.error?.('equipmentQr.register.error', err);
      captureRouteError(err, 'equipmentQr.register', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── 2. GET /:projectId/equipment-qr/list-by-site ──────────────────────
// IMPORTANT: this literal path MUST be registered BEFORE the `/:qrId`
// dynamic route below, otherwise Express would match "list-by-site" as
// the qrId parameter (first-match-wins routing).

router.get(
  '/:projectId/equipment-qr/list-by-site',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const status =
      typeof req.query.status === 'string'
        ? (req.query.status as EquipmentStatus)
        : ('operativo' as EquipmentStatus);
    const ALLOWED: EquipmentStatus[] = [
      'operativo',
      'restringido',
      'fuera_servicio',
      'en_mantencion',
      'bloqueado_loto',
    ];
    if (!ALLOWED.includes(status)) {
      return res.status(400).json({ error: 'invalid_status' });
    }
    try {
      const adapter = new EquipmentAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      const equipment = await adapter.listByStatus(status);
      return res.json({ equipment });
    } catch (err) {
      logger.error?.('equipmentQr.listBySite.error', err);
      captureRouteError(err, 'equipmentQr.listBySite', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── 3. GET /:projectId/equipment-qr/:qrId ─────────────────────────────

router.get(
  '/:projectId/equipment-qr/:qrId',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, qrId } = scalarRouteParams(req.params);
    if (!qrId || qrId.length < 1 || qrId.length > 200) {
      return res.status(400).json({ error: 'invalid_qr_id' });
    }
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const adapter = new EquipmentAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      const equipment = await adapter.getById(qrId);
      if (!equipment) {
        return res.status(404).json({ error: 'equipment_not_found' });
      }
      const checklist = getChecklistForType(equipment.type);
      return res.json({ equipment, checklist });
    } catch (err) {
      logger.error?.('equipmentQr.lookup.error', err);
      captureRouteError(err, 'equipmentQr.lookup', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── 4. POST /:projectId/equipment-qr/:qrId/preuse ─────────────────────

const preUseSchema = z.object({
  responses: z.array(preUseResponseSchema).min(0).max(200),
  // [Hy3-audit] Resolves [Audit-2026-08-31] Equipment pre-use —
  // IDs extra/duplicados y signatureHashHex no se validan. The
  // legacy schema accepted any string 8-200 chars without
  // verifying the cryptographic format. A SHA-256 hex digest
  // is exactly 64 lowercase hex chars; we constrain the schema
  // to that format when the field is supplied. (Cryptographic
  // verification of the signature against a stored public key
  // is future work — this PR narrows the schema so malformed
  // values are rejected at the boundary instead of being
  // silently accepted.)
  signatureHashHex: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'signatureHashHex must be a 64-char lowercase SHA-256 hex digest')
    .optional(),
});

interface PreUseRecommendation {
  action: 'proceed' | 'recommend_not_operate' | 'recommend_report_supervisor';
  severity: 'info' | 'warning' | 'critical';
  message: string;
}

router.post(
  '/:projectId/equipment-qr/:qrId/preuse',
  verifyAuth,
  idempotencyKey(),
  validate(preUseSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, qrId } = scalarRouteParams(req.params);
    const body = req.validated as z.infer<typeof preUseSchema>;
    if (!qrId || qrId.length < 1 || qrId.length > 200) {
      return res.status(400).json({ error: 'invalid_qr_id' });
    }
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    try {
      const adapter = new EquipmentAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      const equipment = await adapter.getById(qrId);
      if (!equipment) {
        return res.status(404).json({ error: 'equipment_not_found' });
      }
      // Build the validation record. We catch the engine's
      // `EquipmentValidationError` and translate to 422 — these are
      // client-side input bugs (incomplete checklist, equipment in
      // a non-usable state). They are NOT a "we refuse to record":
      // a 422 here means the client must fix the payload, not that
      // the worker is being blocked.
      let validation;
      try {
        validation = runPreUseValidation({
          id: randomUUID(),
          equipment,
          workerUid: callerUid,
          responses: body.responses,
          now: new Date(),
        });
      } catch (err) {
        if (err instanceof EquipmentValidationError) {
          return res.status(422).json({
            error: 'preuse_validation_error',
            code: err.code,
            message: err.message,
          });
        }
        throw err;
      }
      // Persistence first — the audit log MUST always reflect the
      // worker attempted the checklist, regardless of pass/fail.
      await adapter.appendPreUse(validation);
      // Now derive the recommended status change. We persist the
      // status update on the equipment master (so other workers see
      // the recommendation), but the equipment record stays usable
      // physically — we never set a `blocked: true` flag.
      const derivedStatus = deriveEquipmentStatusAfterPreUse(
        equipment.status,
        validation,
        equipment.criticality,
      );
      let appliedStatus = equipment.status;
      if (derivedStatus !== equipment.status) {
        await adapter.updateStatus(equipment.id, derivedStatus);
        appliedStatus = derivedStatus;
      }
      await auditServerEvent(req, 'equipmentQr.preuse', 'equipmentQr', {
        projectId,
        equipmentId: equipment.id,
        validationId: validation.id,
        passed: validation.passed,
        appliedStatus,
      }, { projectId });
      // PR F8-6a (Ola 4) — best-effort check-list-pre-uso node + `inspects` edge (zero PII).
      try {
        const preUsePayload: RiskNodePayload = {
          title: `Check list pre-uso: ${equipment.code}`,
          description: validation.passed
            ? `Inspección pre-uso aprobada para equipo ${equipment.code} (${equipment.type}).`
            : `Inspección pre-uso con ${validation.failedItems.length} ítem(s) fallido(s) en equipo ${equipment.code} (${equipment.type}).`,
          type: 'check-list-pre-uso',
          severity: validation.passed ? 'low' : 'high',
          metadata: {
            equipmentId: equipment.id,
            validationId: validation.id,
            passed: validation.passed,
            appliedStatus,
            failedCount: validation.failedItems.length,
          },
          connections: [validation.id, equipment.id],
          references: ['NCh-432'],
        };
        const writeRes = await serverWriteNodes(
          [preUsePayload],
          { projectId },
          { createdBy: callerUid, createdByEmail: req.user!.email ?? null },
        );
        const fromNodeId = writeRes.ids?.[0] ?? validation.id;
        await createEdge(buildEdgeStore(getFirestore()), {
          fromNodeId,
          toNodeId: equipment.id,
          type: 'inspects',
          tenantId: g.tenantId,
          projectId,
          createdBy: callerUid,
        });
      } catch (zkErr) {
        logger.warn?.('equipmentQr.preuse.zk_emit_failed', {
          projectId,
          equipmentId: equipment.id,
          validationId: validation.id,
          err: zkErr instanceof Error ? zkErr.message : String(zkErr),
        });
      }
      // Recommendation copy — the UI uses this verbatim. Note the
      // language: "RECOMENDAMOS" not "BLOQUEAMOS".
      let recommendation: PreUseRecommendation;
      if (validation.passed) {
        recommendation = {
          action: 'proceed',
          severity: 'info',
          message: 'Checklist completo — puedes operar el equipo.',
        };
      } else if (equipment.criticality === 'critical' || equipment.criticality === 'high') {
        recommendation = {
          action: 'recommend_not_operate',
          severity: 'critical',
          message:
            'RECOMENDAMOS no operar este equipo y reportar al supervisor. ' +
            'Se detectaron anomalías en el checklist pre-uso.',
        };
      } else {
        recommendation = {
          action: 'recommend_report_supervisor',
          severity: 'warning',
          message:
            'Recomendamos reportar las anomalías al supervisor antes de operar. ' +
            'Documenta lo que viste para que el equipo de mantención actúe.',
        };
      }
      // Optional integrity hash so the audit trail carries a
      // tamper-evident fingerprint (Stripe-like Idempotent-Replayed
      // semantics; the body fingerprint also lives in the idempotency
      // cache via the middleware).
      const auditHash = createHash('sha256')
        .update(`${validation.id}|${validation.equipmentId}|${validation.workerUid}|${validation.startedAt}|${validation.passed}`)
        .digest('hex');
      return res.status(201).json({
        validation,
        recommendation,
        appliedStatus,
        auditHash,
      });
    } catch (err) {
      logger.error?.('equipmentQr.preuse.error', err);
      captureRouteError(err, 'equipmentQr.preuse', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ── 5. GET /:projectId/equipment-qr/:qrId/history ─────────────────────

router.get(
  '/:projectId/equipment-qr/:qrId/history',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, qrId } = scalarRouteParams(req.params);
    if (!qrId || qrId.length < 1 || qrId.length > 200) {
      return res.status(400).json({ error: 'invalid_qr_id' });
    }
    const g = await guard(callerUid, projectId, res);
    if (!g) return undefined;
    const rawLimit =
      typeof req.query.limit === 'string'
        ? Number.parseInt(req.query.limit, 10)
        : 50;
    const limitN = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 200)) : 50;
    try {
      const adapter = new EquipmentAdapter(
        getFirestore(),
        g.tenantId,
        projectId,
      );
      const history = await adapter.listPreUsesForEquipment(qrId, limitN);
      return res.json({ history });
    } catch (err) {
      logger.error?.('equipmentQr.history.error', err);
      captureRouteError(err, 'equipmentQr.history', { callerUid, projectId });
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

export default router;

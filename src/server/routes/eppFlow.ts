// Praeventio Guard — Bloque 4.2: EPP Inventory Purchase Flow HTTP surface.
//
// 5 endpoints sobre el orquestador
// `src/services/zettelkasten/flows/eppInventoryPurchaseFlow.ts`:
//
//   POST /:projectId/epp-flow/inspection        (worker reporta inspeccion)
//   GET  /:projectId/epp-flow/pending-orders    (admin lista OC sugeridas)
//   GET  /:projectId/epp-flow/sign-challenge/:orderId
//                                               (challenge ligado a la OC)
//   POST /:projectId/epp-flow/sign-order/:orderId
//                                               (admin firma OC con WebAuthn)
//   GET  /:projectId/epp-flow/order-pdf/:orderId
//                                               (admin descarga PDF — no envia)
//
// Audit-2026-12-15 (multi-instance): removed in-memory `signingOrders` Set
// (the Firestore transactional `claimEppOrderForSigning` lease is the sole
// cross-instance concurrency authority) and bounded the per-process overlay
// cache `pendingOrders` to `MAX_PENDING_CACHE = 200` (FIFO eviction).

import { Router } from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import { getWebauthnExpectedOrigin, getWebauthnRpId } from '../auth/rpId.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { callerTenantOr403 } from '../auth/callerTenant.js';
import {
  onEppInspectionCompleted,
  persistSignedNode,
  persistPdfNode,
  renderPurchaseOrderPdf,
  type EppInspectionInput,
  type InspectedEppItem,
  type InventorySnapshot,
  type EppFlowDeps,
  type FlowRunResult,
} from '../../services/zettelkasten/flows/eppInventoryPurchaseFlow.js';
import {
  makeServerCreateNodeOnce,
  makeServerWriteNodes,
  serverWriteNodes,
} from '../services/serverZkNodeWriter.js';
import { createEdge } from '../../services/zettelkasten/edges.js';
import { buildEdgeStore } from '../../services/zettelkasten/edgeStoreFirestore.js';
import type {
  EppCatalogItemZkNodeType,
  RiskNodePayload,
} from '../../services/zettelkasten/types.js';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import {
  suggestPurchaseOrder,
  type InventoryItem,
  type SupplierCatalogEntry,
  type PurchaseOrderDraft,
} from '../../services/financialAnalytics/purchaseOrderSuggester.js';
import { scalarRouteParams } from "../http/scalarRouteParams.js";

/**
 * PR F8-6b (Ola 4) — 16 canonical typed EPP catalog IDs emitted best-effort
 * during `POST /:projectId/epp-flow/inspection`.
 */
export const EPP_CATALOG_ZK_TYPES: readonly EppCatalogItemZkNodeType[] = [
  'epp-helmet',
  'epp-harness',
  'epp-respirator-half',
  'epp-respirator-full',
  'epp-respirator-papr',
  'epp-eye-protection',
  'epp-hearing-double',
  'epp-hearing-single',
  'epp-gloves-cut-A',
  'epp-gloves-chemical',
  'epp-boots-dielectric',
  'epp-boots-steel',
  'epp-flame-retardant',
  'epp-arc-flash',
  'epp-hi-vis',
  'epp-fall-arrest',
];

const EPP_CATALOG_ZK_TYPE_SET: ReadonlySet<string> = new Set(EPP_CATALOG_ZK_TYPES);

const EPP_CATALOG_BY_LOWER: ReadonlyMap<string, EppCatalogItemZkNodeType> = new Map(
  EPP_CATALOG_ZK_TYPES.map((id) => [id.toLowerCase(), id]),
);

const RESPIRATOR_ZK_TYPES: ReadonlySet<EppCatalogItemZkNodeType> = new Set([
  'epp-respirator-half',
  'epp-respirator-full',
  'epp-respirator-papr',
]);

const EPP_KIND_ALIASES: Readonly<Record<string, EppCatalogItemZkNodeType>> = {
  casco: 'epp-helmet',
  helmet: 'epp-helmet',
  arnes: 'epp-harness',
  'arnés': 'epp-harness',
  harness: 'epp-harness',
  linea_vida: 'epp-fall-arrest',
  fall_arrest: 'epp-fall-arrest',
  detencion_caidas: 'epp-fall-arrest',
  respirador_media_cara: 'epp-respirator-half',
  respirador: 'epp-respirator-half',
  respirator: 'epp-respirator-half',
  mascarilla: 'epp-respirator-half',
  respirador_cara_completa: 'epp-respirator-full',
  full_face: 'epp-respirator-full',
  papr: 'epp-respirator-papr',
  respirador_papr: 'epp-respirator-papr',
  lentes: 'epp-eye-protection',
  goggles: 'epp-eye-protection',
  antiparras: 'epp-eye-protection',
  eye_protection: 'epp-eye-protection',
  protector_ocular: 'epp-eye-protection',
  protector_auditivo_doble: 'epp-hearing-double',
  hearing_double: 'epp-hearing-double',
  protector_auditivo: 'epp-hearing-single',
  tapones: 'epp-hearing-single',
  orejeras: 'epp-hearing-single',
  hearing: 'epp-hearing-single',
  guante_anticorte: 'epp-gloves-cut-A',
  guantes_anticorte: 'epp-gloves-cut-A',
  guante: 'epp-gloves-cut-A',
  guantes: 'epp-gloves-cut-A',
  gloves: 'epp-gloves-cut-A',
  guante_quimico: 'epp-gloves-chemical',
  guantes_quimicos: 'epp-gloves-chemical',
  gloves_chemical: 'epp-gloves-chemical',
  botas_dielectricas: 'epp-boots-dielectric',
  calzado_dielectrico: 'epp-boots-dielectric',
  boots_dielectric: 'epp-boots-dielectric',
  botas: 'epp-boots-steel',
  calzado: 'epp-boots-steel',
  zapatos_seguridad: 'epp-boots-steel',
  boots: 'epp-boots-steel',
  ignifugo: 'epp-flame-retardant',
  flame_retardant: 'epp-flame-retardant',
  vestuario_fr: 'epp-flame-retardant',
  arco_electrico: 'epp-arc-flash',
  arc_flash: 'epp-arc-flash',
  alta_visibilidad: 'epp-hi-vis',
  chaleco: 'epp-hi-vis',
  hi_vis: 'epp-hi-vis',
};

/**
 * Pure deterministic mapping from an EPP `kind` string to a canonical
 * `EPP_CATALOG_ZK_TYPES` ID (preserving exact case such as `epp-gloves-cut-A`).
 */
export function classifyEppCatalogZkType(rawKind: string): EppCatalogItemZkNodeType | null {
  const trimmed = rawKind.trim();
  if (!trimmed) return null;
  const exact = EPP_CATALOG_BY_LOWER.get(trimmed.toLowerCase());
  if (exact) return exact;
  const aliasKey = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  return Object.hasOwn(EPP_KIND_ALIASES, aliasKey) ? EPP_KIND_ALIASES[aliasKey] : null;
}

/**
 * Pure builder for typed EPP catalog + compliance/stockout ZK nodes.
 * Zero PII: never copies `workerUid` or `reportedByUid`.
 */
export function buildTypedEppCatalogZkPayloads(input: {
  inspectionId: string;
  siteId?: string;
  items: ReadonlyArray<{ itemId: string; kind: string; status: string; failureReason?: string }>;
  inventoryByKind: Readonly<Record<string, { currentStock: number; reorderThreshold: number }>>;
  hasSuggestedOrder: boolean;
}): RiskNodePayload[] {
  const connections = [input.inspectionId, ...(input.siteId ? [input.siteId] : [])];
  const byType = new Map<EppCatalogItemZkNodeType, { count: number; failedCount: number }>();
  const failedByRawKind = new Map<string, number>();

  for (const item of input.items) {
    const failed = item.status === 'failed';
    if (failed) {
      failedByRawKind.set(item.kind, (failedByRawKind.get(item.kind) ?? 0) + 1);
    }
    const zkType = classifyEppCatalogZkType(item.kind);
    if (!zkType) continue;
    const prev = byType.get(zkType) ?? { count: 0, failedCount: 0 };
    byType.set(zkType, {
      count: prev.count + 1,
      failedCount: prev.failedCount + (failed ? 1 : 0),
    });
  }

  const payloads: RiskNodePayload[] = [];
  let hasRespirator = false;

  for (const [zkType, stats] of byType.entries()) {
    if (RESPIRATOR_ZK_TYPES.has(zkType)) hasRespirator = true;
    payloads.push({
      title: `EPP inspeccionado: ${zkType}`,
      description: `Inspección ${input.inspectionId} — ${stats.count} unidad(es) ${zkType} (${stats.failedCount} con falla).`,
      type: zkType,
      severity: stats.failedCount > 0 ? 'high' : 'low',
      metadata: {
        inspectionId: input.inspectionId,
        siteId: input.siteId ?? null,
        itemCount: stats.count,
        failedCount: stats.failedCount,
      },
      connections,
      references: ['DS-594'],
    });
  }

  if (byType.size > 0) {
    payloads.push({
      title: `Pareo EPP-exposición (${input.inspectionId})`,
      description: `Verificación de pareo para ${byType.size} tipo(s) de EPP en inspección ${input.inspectionId}.`,
      type: 'epp-exposure-pairing',
      severity: 'info',
      metadata: {
        inspectionId: input.inspectionId,
        typedKindCount: byType.size,
      },
      connections,
      references: ['DS-594'],
    });
  }

  if (hasRespirator) {
    payloads.push({
      title: `Fit-test requerido/revisado (${input.inspectionId})`,
      description: `Control de ajuste respiratorio asociado a inspección ${input.inspectionId}.`,
      type: 'epp-fit-test',
      severity: 'low',
      metadata: {
        inspectionId: input.inspectionId,
      },
      connections,
      references: ['NIOSH-42-CFR-84'],
    });
  }

  const stockoutKinds: string[] = [];
  for (const [rawKind, failedCount] of failedByRawKind.entries()) {
    const inv = input.inventoryByKind[rawKind];
    if (!inv) continue;
    const projected = Math.max(0, inv.currentStock - failedCount);
    if (projected <= inv.reorderThreshold) {
      stockoutKinds.push(rawKind);
    }
  }

  if (input.hasSuggestedOrder || stockoutKinds.length > 0) {
    payloads.push({
      title: `Alerta de stock EPP (${input.inspectionId})`,
      description: stockoutKinds.length > 0
        ? `Riesgo de quiebre de stock proyectado para: ${stockoutKinds.join(', ')}.`
        : `Orden de compra sugerida tras inspección ${input.inspectionId}.`,
      type: 'epp-stockout-warning',
      severity: 'high',
      metadata: {
        inspectionId: input.inspectionId,
        hasSuggestedOrder: input.hasSuggestedOrder,
        stockoutKindCount: stockoutKinds.length,
      },
      connections,
      references: ['internal'],
    });
  }

  return payloads;
}


const router = Router();

// ────────────────────────────────────────────────────────────────────────
// Guard helper — projectId membership.
// ────────────────────────────────────────────────────────────────────────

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

const EPP_SIGN_ROLES = new Set(['admin', 'prevencionista', 'supervisor']);

function callerCanSignEpp(req: import('express').Request): boolean {
  const u = req.user;
  if (!u) return false;
  if (u.admin === true) return true;
  if (typeof u.role === 'string' && EPP_SIGN_ROLES.has(u.role)) return true;
  const tenants = (u as unknown as {
    tenants?: Record<string, { role?: string }>;
  }).tenants;
  if (
    tenants &&
    typeof tenants === 'object' &&
    typeof u.tenantId === 'string'
  ) {
    const t = tenants[u.tenantId];
    if (t && typeof t.role === 'string' && EPP_SIGN_ROLES.has(t.role)) {
      return true;
    }
  }
  return false;
}

// ────────────────────────────────────────────────────────────────────────
// Schemas
// ────────────────────────────────────────────────────────────────────────

const inspectedItemSchema = z.object({
  itemId: z.string().min(1).max(200),
  kind: z.string().min(1).max(120),
  status: z.enum(['ok', 'warning', 'failed']),
  failureReason: z.enum(['expired', 'damaged', 'missing', 'contaminated', 'other']).optional(),
  reportedByUid: z.string().min(1).max(200),
  notes: z.string().max(2000).optional(),
}) as unknown as z.ZodType<InspectedEppItem>;

const inspectionInputSchema = z.object({
  inspectionId: z.string().min(1).max(200),
  siteId: z.string().min(1).max(200).optional(),
  workerUid: z.string().min(1).max(200),
  items: z.array(inspectedItemSchema).min(1).max(500),
  inspectedAt: z.string().min(10).max(64),
}) as unknown as z.ZodType<EppInspectionInput>;

const inventoryItemSchema = z.object({
  kind: z.string().min(1).max(120),
  currentStock: z.number().nonnegative().max(1_000_000_000),
  reorderThreshold: z.number().nonnegative().max(1_000_000_000),
  expectedConsumptionPerMonth: z.number().nonnegative().max(1_000_000_000),
  preferredSupplierId: z.string().min(1).max(200).optional(),
}) as unknown as z.ZodType<InventoryItem>;

const supplierEntrySchema = z.object({
  supplierId: z.string().min(1).max(200),
  kind: z.string().min(1).max(120),
  unitCostClp: z.number().nonnegative().max(1e12),
}) as unknown as z.ZodType<SupplierCatalogEntry>;

const inspectionPostSchema = z.object({
  inspection: inspectionInputSchema,
  inventoryByKind: z.record(z.string(), inventoryItemSchema),
  supplierCatalog: z.array(supplierEntrySchema).max(1000),
  leadTimeDaysBySupplier: z.record(z.string(), z.number().int().min(0).max(365)),
  tenantId: z.string().min(1).max(200),
  orderId: z.string().min(1).max(200).optional(),
});

const webAuthnAssertionSchema = z.object({
  challengeId: z.string().min(1).max(256),
  id: z.string().min(1).max(512),
  rawId: z.string().min(1).max(512),
  type: z.literal('public-key'),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  clientDataJSON: z.string().min(1).max(16_384),
  authenticatorData: z.string().min(1).max(16_384),
  signature: z.string().min(1).max(16_384),
});

const signOrderSchema = z.object({
  assertion: webAuthnAssertionSchema,
});

interface EppOrderSigningChallengeMetadata {
  purpose: 'epp_order_signing';
  tenantId: string;
  projectId: string;
  orderId: string;
  suggestedNodeId: string;
  draftTotalClp: number;
}

function matchesEppOrderSigningChallenge(
  metadata: unknown,
  expected: EppOrderSigningChallengeMetadata,
): metadata is EppOrderSigningChallengeMetadata {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const candidate = metadata as Record<string, unknown>;
  return (
    candidate.purpose === expected.purpose &&
    candidate.tenantId === expected.tenantId &&
    candidate.projectId === expected.projectId &&
    candidate.orderId === expected.orderId &&
    candidate.suggestedNodeId === expected.suggestedNodeId &&
    candidate.draftTotalClp === expected.draftTotalClp &&
    Object.keys(candidate).length === 6
  );
}

// ────────────────────────────────────────────────────────────────────────
// Bounded per-process overlay cache for OC pendientes.
// Source of truth: Firestore ZK nodes + transactional `claimEppOrderForSigning`.
// ────────────────────────────────────────────────────────────────────────

interface PendingOrderRecord {
  orderId: string;
  projectId: string;
  tenantId: string;
  inspectionId: string;
  suggestedNodeId: string;
  draft: PurchaseOrderDraft;
  suggestedAt: string;
  status: 'pending_signature' | 'signed';
  signedAt?: string;
  signerUid?: string;
  signerRut?: string;
  signerName?: string;
  signedNodeId?: string;
}

export const MAX_PENDING_CACHE = 200;

const pendingOrders = new Map<string, PendingOrderRecord>();
const EPP_SIGNING_LEASE_MS = 5 * 60 * 1000;

function pendingKey(projectId: string, orderId: string): string {
  return `${projectId}:${orderId}`;
}

function cachePendingOrder(key: string, record: PendingOrderRecord): void {
  pendingOrders.set(key, record);
  while (pendingOrders.size > MAX_PENDING_CACHE) {
    const oldestKey = pendingOrders.keys().next().value;
    if (oldestKey === undefined) break;
    pendingOrders.delete(oldestKey);
  }
}

async function persistSuggestedOrderDraft(
  suggestedNodeId: string,
  rec: Pick<PendingOrderRecord, 'orderId' | 'tenantId' | 'inspectionId' | 'draft' | 'suggestedAt'>,
): Promise<void> {
  try {
    await getFirestore()
      .collection('zettelkasten_nodes')
      .doc(suggestedNodeId)
      .set(
        {
          metadata: {
            sourceType: 'purchase-order-suggested',
            orderId: rec.orderId,
            tenantId: rec.tenantId,
            inspectionId: rec.inspectionId,
            suggestedAt: rec.suggestedAt,
            draft: rec.draft,
            status: 'pending_signature',
          },
        },
        { merge: true },
      );
  } catch (err) {
    logger.warn?.('eppFlow.persistSuggestedOrderDraft.failed', {
      suggestedNodeId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

interface SuggestedNodeDoc {
  projectId?: string;
  metadata?: {
    sourceType?: string;
    orderId?: string;
    tenantId?: string;
    inspectionId?: string;
    suggestedAt?: string;
    draft?: PurchaseOrderDraft;
    signerUid?: string;
    signerRut?: string;
    signedAt?: string;
    status?: string;
  };
}

async function readPersistedPendingOrders(
  projectId: string,
): Promise<PendingOrderRecord[]> {
  const db = getFirestore();
  const col = db.collection('zettelkasten_nodes');

  const [suggestedSnap, signedSnap] = await Promise.all([
    col
      .where('projectId', '==', projectId)
      .where('metadata.sourceType', '==', 'purchase-order-suggested')
      .get(),
    col
      .where('projectId', '==', projectId)
      .where('metadata.sourceType', '==', 'purchase-order-signed')
      .get(),
  ]);

  const signedOrderIds = new Set<string>();
  for (const d of signedSnap.docs) {
    const oid = (d.data() as SuggestedNodeDoc).metadata?.orderId;
    if (typeof oid === 'string' && oid.length > 0) signedOrderIds.add(oid);
  }

  const out: PendingOrderRecord[] = [];
  for (const d of suggestedSnap.docs) {
    const data = d.data() as SuggestedNodeDoc;
    const meta = data.metadata;
    const orderId = meta?.orderId;
    const draft = meta?.draft;
    if (!orderId || signedOrderIds.has(orderId)) continue;
    if (!draft || !Array.isArray(draft.lines)) continue;
    out.push({
      orderId,
      projectId,
      tenantId: meta?.tenantId ?? '',
      inspectionId: meta?.inspectionId ?? '',
      suggestedNodeId: d.id,
      draft,
      suggestedAt: meta?.suggestedAt ?? '',
      status: 'pending_signature',
    });
  }
  return out;
}

async function resolvePendingOrder(
  projectId: string,
  orderId: string,
): Promise<PendingOrderRecord | undefined> {
  const key = pendingKey(projectId, orderId);
  const cached = pendingOrders.get(key);
  if (cached?.status === 'pending_signature') return cached;

  const persisted = (await readPersistedPendingOrders(projectId)).find(
    (order) => order.orderId === orderId,
  );
  if (persisted) cachePendingOrder(key, persisted);
  return persisted;
}

async function readPersistedSignedOrder(
  projectId: string,
  orderId: string,
): Promise<PendingOrderRecord | undefined> {
  const col = getFirestore().collection('zettelkasten_nodes');
  const [suggestedSnap, signedSnap] = await Promise.all([
    col
      .where('projectId', '==', projectId)
      .where('metadata.sourceType', '==', 'purchase-order-suggested')
      .get(),
    col
      .where('projectId', '==', projectId)
      .where('metadata.sourceType', '==', 'purchase-order-signed')
      .get(),
  ]);
  const suggestedDoc = suggestedSnap.docs.find(
    (doc) => (doc.data() as SuggestedNodeDoc).metadata?.orderId === orderId,
  );
  const signedDoc = signedSnap.docs.find(
    (doc) => (doc.data() as SuggestedNodeDoc).metadata?.orderId === orderId,
  );
  if (!suggestedDoc || !signedDoc) return undefined;

  const suggested = suggestedDoc.data() as SuggestedNodeDoc;
  const signed = signedDoc.data() as SuggestedNodeDoc;
  const suggestedMeta = suggested.metadata;
  const signedMeta = signed.metadata;
  if (!suggestedMeta?.draft || !Array.isArray(suggestedMeta.draft.lines)) {
    return undefined;
  }
  if (!signedMeta?.signerUid || !signedMeta.signedAt) return undefined;
  const signerIdentity = await readSignerIdentity(signedMeta.signerUid);
  return {
    orderId,
    projectId,
    tenantId: suggestedMeta.tenantId ?? '',
    inspectionId: suggestedMeta.inspectionId ?? '',
    suggestedNodeId: suggestedDoc.id,
    draft: suggestedMeta.draft,
    suggestedAt: suggestedMeta.suggestedAt ?? '',
    status: 'signed',
    signedAt: signedMeta.signedAt,
    signerUid: signedMeta.signerUid,
    signerRut: signedMeta.signerRut || signerIdentity.signerRut,
    signerName: signerIdentity.signerName,
    signedNodeId: signedDoc.id,
  };
}

async function readSignerIdentity(
  uid: string,
): Promise<{ signerRut?: string; signerName?: string }> {
  try {
    const snap = await getFirestore().collection('users').doc(uid).get();
    if (!snap.exists) return {};
    const data = snap.data() as Record<string, unknown> | undefined;
    const rut = typeof data?.rut === 'string' ? data.rut.trim() : '';
    const displayName =
      typeof data?.displayName === 'string' ? data.displayName.trim() : '';
    return {
      ...(rut ? { signerRut: rut } : {}),
      ...(displayName ? { signerName: displayName } : {}),
    };
  } catch (err) {
    logger.warn?.('eppFlow.signer_identity_read_failed', {
      uid,
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

async function auditEppEventNonBlocking(
  req: import('express').Request,
  action: string,
  details: Record<string, unknown>,
  projectId: string,
  captureContext: string,
): Promise<void> {
  try {
    await auditServerEvent(req, action, 'eppFlow', details, { projectId });
  } catch (err) {
    logger.error?.('eppFlow.audit_failed', {
      action,
      projectId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureRouteError(err, captureContext);
  }
}

type EppSigningClaimResult = 'claimed' | 'already_signed' | 'in_progress' | 'missing';

interface EppSigningClaim {
  challengeId: string;
  signerUid: string;
  expiresAtMs: number;
}

function readEppSigningClaim(metadata: Record<string, unknown>): EppSigningClaim | undefined {
  const raw = metadata.eppSigningClaim;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const claim = raw as Record<string, unknown>;
  if (
    typeof claim.challengeId !== 'string' ||
    typeof claim.signerUid !== 'string' ||
    typeof claim.expiresAtMs !== 'number'
  ) {
    return undefined;
  }
  return {
    challengeId: claim.challengeId,
    signerUid: claim.signerUid,
    expiresAtMs: claim.expiresAtMs,
  };
}

async function claimEppOrderForSigning(
  projectId: string,
  orderId: string,
  suggestedNodeId: string,
  challengeId: string,
  signerUid: string,
): Promise<EppSigningClaimResult> {
  const db = getFirestore();
  const ref = db.collection('zettelkasten_nodes').doc(suggestedNodeId);
  const signedQuery = db
    .collection('zettelkasten_nodes')
    .where('projectId', '==', projectId)
    .where('type', '==', 'safety-learning');
  const nowMs = Date.now();
  return db.runTransaction(async (tx) => {
    const signedSnap = await tx.get(signedQuery);
    const signedArtifactExists = signedSnap.docs.some((doc) => {
      const data = doc.data() as {
        metadata?: { sourceType?: unknown; orderId?: unknown };
      };
      return (
        data.metadata?.sourceType === 'purchase-order-signed' &&
        data.metadata.orderId === orderId
      );
    });
    if (signedArtifactExists) return 'already_signed';
    const snap = await tx.get(ref);
    if (!snap.exists) return 'missing';
    const data = snap.data() as { metadata?: Record<string, unknown> } | undefined;
    const metadata = data?.metadata ?? {};
    if (typeof metadata.eppSignedNodeId === 'string' && metadata.eppSignedNodeId) {
      return 'already_signed';
    }
    const activeClaim = readEppSigningClaim(metadata);
    if (activeClaim && activeClaim.expiresAtMs > nowMs) return 'in_progress';
    tx.update(ref, {
      'metadata.eppSigningClaim': {
        challengeId,
        signerUid,
        expiresAtMs: nowMs + EPP_SIGNING_LEASE_MS,
      },
    });
    return 'claimed';
  });
}

async function releaseEppSigningClaim(
  suggestedNodeId: string,
  challengeId: string,
): Promise<void> {
  const db = getFirestore();
  const ref = db.collection('zettelkasten_nodes').doc(suggestedNodeId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const data = snap.data() as { metadata?: Record<string, unknown> } | undefined;
    const activeClaim = readEppSigningClaim(data?.metadata ?? {});
    if (activeClaim?.challengeId !== challengeId) return;
    tx.update(ref, {
      'metadata.eppSigningClaim': FieldValue.delete(),
    });
  });
}

async function markEppOrderSigned(
  suggestedNodeId: string,
  challengeId: string,
  signedNodeId: string,
  signedAt: string,
  signerUid: string,
): Promise<void> {
  const db = getFirestore();
  const ref = db.collection('zettelkasten_nodes').doc(suggestedNodeId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const data = snap.data() as { metadata?: Record<string, unknown> } | undefined;
    const activeClaim = readEppSigningClaim(data?.metadata ?? {});
    if (activeClaim?.challengeId !== challengeId) {
      throw new Error('epp_signing_claim_lost');
    }
    tx.update(ref, {
      'metadata.eppSignedNodeId': signedNodeId,
      'metadata.eppSignedAt': signedAt,
      'metadata.eppSignerUid': signerUid,
      'metadata.eppSigningClaim': FieldValue.delete(),
    });
  });
}

// ────────────────────────────────────────────────────────────────────────
// 1. POST /:projectId/epp-flow/inspection — worker reporta inspeccion.
// ────────────────────────────────────────────────────────────────────────

router.post(
  '/:projectId/epp-flow/inspection',
  verifyAuth,
  validate(inspectionPostSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof inspectionPostSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    const tenantId = callerTenantOr403(req, res, body.tenantId);
    if (tenantId === null) return undefined;

    try {
      const deps: EppFlowDeps = {
        writeNodes: makeServerWriteNodes({
          createdBy: callerUid,
          createdByEmail: req.user?.email ?? null,
        }),
        edgeStore: buildEdgeStore(getFirestore()),
        tenantId,
        createdBy: callerUid,
      };

      const result: FlowRunResult = await onEppInspectionCompleted(
        body.inspection,
        deps,
        {
          projectId,
          orderId: body.orderId,
          resolveInventory: async ({ failedByKind }) => {
            const snapshots: InventorySnapshot[] = [];
            for (const [kind, failedList] of failedByKind.entries()) {
              const inv = body.inventoryByKind[kind];
              if (!inv) continue;
              const delta = failedList.length;
              const previousStock = inv.currentStock;
              const newStock = Math.max(0, previousStock - delta);
              snapshots.push({
                kind,
                previousStock,
                newStock,
                reorderThreshold: inv.reorderThreshold,
              });
            }
            return snapshots;
          },
          suggestOrder: async ({ snapshots }) => {
            const items: InventoryItem[] = snapshots.map((s) => {
              const inv = body.inventoryByKind[s.kind];
              return {
                kind: s.kind,
                currentStock: s.newStock,
                reorderThreshold: s.reorderThreshold,
                expectedConsumptionPerMonth: inv?.expectedConsumptionPerMonth ?? 0,
                preferredSupplierId: inv?.preferredSupplierId,
              };
            });
            const draft = suggestPurchaseOrder(
              items,
              body.supplierCatalog,
              body.leadTimeDaysBySupplier,
            );
            return draft.lines.length > 0 ? draft : null;
          },
        },
      );

      if (result.suggestedOrder) {
        const ocNodeIdx = result.nodes.findIndex(
          (n) => n.metadata.sourceType === 'purchase-order-suggested',
        );
        if (ocNodeIdx >= 0 && result.nodeIds[ocNodeIdx]) {
          const orderId =
            (result.nodes[ocNodeIdx].metadata.orderId as string) ||
            body.orderId ||
            `oc-${body.inspection.inspectionId}`;
          const suggestedNodeId = result.nodeIds[ocNodeIdx];
          const suggestedAt = result.nodes[ocNodeIdx].metadata.suggestedAt as string;
          cachePendingOrder(pendingKey(projectId, orderId), {
            orderId,
            projectId,
            tenantId,
            inspectionId: body.inspection.inspectionId,
            suggestedNodeId,
            draft: result.suggestedOrder,
            suggestedAt,
            status: 'pending_signature',
          });
          await persistSuggestedOrderDraft(suggestedNodeId, {
            orderId,
            tenantId,
            inspectionId: body.inspection.inspectionId,
            draft: result.suggestedOrder,
            suggestedAt,
          });
        }
      }

      await auditServerEvent(req, 'eppFlow.inspection', 'eppFlow', { projectId, inspectionId: body.inspection.inspectionId }, { projectId });
      // PR F8-6b (Ola 4) — best-effort typed EPP catalog + pairing/fit-test/stockout
      // nodes and `inspects` edges (zero PII: never leaks workerUid/reportedByUid).
      try {
        const typedPayloads = buildTypedEppCatalogZkPayloads({
          inspectionId: body.inspection.inspectionId,
          siteId: body.inspection.siteId,
          items: body.inspection.items,
          inventoryByKind: body.inventoryByKind,
          hasSuggestedOrder: Boolean(result.suggestedOrder),
        });
        if (typedPayloads.length > 0) {
          const written = await serverWriteNodes(
            typedPayloads,
            { projectId },
            { createdBy: callerUid, createdByEmail: req.user?.email ?? null },
          );
          const inspectionNodeId = result.nodeIds[0] ?? body.inspection.inspectionId;
          const edgeStore = buildEdgeStore(getFirestore());
          for (let i = 0; i < typedPayloads.length; i += 1) {
            const payload = typedPayloads[i];
            const nodeId = written.ids?.[i];
            if (!payload || !nodeId || !EPP_CATALOG_ZK_TYPE_SET.has(payload.type)) continue;
            await createEdge(edgeStore, {
              fromNodeId: inspectionNodeId,
              toNodeId: nodeId,
              type: 'inspects',
              tenantId,
              projectId,
              createdBy: callerUid,
            });
          }
        }
      } catch (zkErr) {
        logger.warn?.('eppFlow.inspection.typed_zk_emit_failed', {
          projectId,
          inspectionId: body.inspection.inspectionId,
          err: zkErr instanceof Error ? zkErr.message : String(zkErr),
        });
      }
      return res.json({
        ok: result.ok,
        nodeCount: result.nodes.length,
        edgeCount: result.edges.length,
        suggestedOrder: result.suggestedOrder ?? null,
        notes: result.notes,
      });
    } catch (err) {
      logger.error?.('eppFlow.inspection.error', err);
      captureRouteError(err, 'eppFlow.inspection');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 2. GET /:projectId/epp-flow/pending-orders — admin lista OC sugeridas.
// ────────────────────────────────────────────────────────────────────────

router.get(
  '/:projectId/epp-flow/pending-orders',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    if (!(await guard(callerUid, projectId, res))) return undefined;
    if (!callerCanSignEpp(req)) {
      return res.status(403).json({ error: 'forbidden_role' });
    }

    try {
      const byOrderId = new Map<string, PendingOrderRecord>();
      const persisted = await readPersistedPendingOrders(projectId);
      for (const o of persisted) byOrderId.set(o.orderId, o);
      for (const o of pendingOrders.values()) {
        if (o.projectId !== projectId) continue;
        if (o.status !== 'pending_signature') {
          byOrderId.delete(o.orderId);
          continue;
        }
        byOrderId.set(o.orderId, o);
      }
      const orders = Array.from(byOrderId.values());
      return res.json({ orders });
    } catch (err) {
      logger.error?.('eppFlow.pendingOrders.error', err);
      captureRouteError(err, 'eppFlow.pendingOrders');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 3. GET /:projectId/epp-flow/sign-challenge/:orderId
// ────────────────────────────────────────────────────────────────────────

router.get(
  '/:projectId/epp-flow/sign-challenge/:orderId',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, orderId } = scalarRouteParams(req.params);
    if (!(await guard(callerUid, projectId, res))) return undefined;
    if (!callerCanSignEpp(req)) {
      return res.status(403).json({ error: 'forbidden_role' });
    }
    const tenantId = callerTenantOr403(req, res, undefined);
    if (tenantId === null) return undefined;

    try {
      const pending = await resolvePendingOrder(projectId, orderId);
      if (!pending) return res.status(404).json({ error: 'order_not_found' });
      if (!pending.tenantId || pending.tenantId !== tenantId) {
        return res.status(403).json({ error: 'tenant_mismatch' });
      }

      const metadata: EppOrderSigningChallengeMetadata = {
        purpose: 'epp_order_signing',
        tenantId,
        projectId,
        orderId,
        suggestedNodeId: pending.suggestedNodeId,
        draftTotalClp: pending.draft.totalClp,
      };
      const { generateWebAuthnChallenge, storeWebAuthnChallenge } = await import(
        '../../services/auth/webauthnChallenge.js'
      );
      const { buildWebAuthnDb } = await import('./curriculum.js');
      const { challengeId, challenge } = generateWebAuthnChallenge();
      await storeWebAuthnChallenge(callerUid, challengeId, challenge, buildWebAuthnDb(), {
        metadata,
      });
      return res.json({
        challengeId,
        challenge: Buffer.from(challenge).toString('base64'),
        rpId: getWebauthnRpId(),
      });
    } catch (err) {
      logger.error?.('eppFlow.signChallenge.error', err);
      captureRouteError(err, 'eppFlow.signChallenge');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 4. POST /:projectId/epp-flow/sign-order/:orderId
// ────────────────────────────────────────────────────────────────────────

router.post(
  '/:projectId/epp-flow/sign-order/:orderId',
  verifyAuth,
  validate(signOrderSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, orderId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof signOrderSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    if (!callerCanSignEpp(req)) {
      return res.status(403).json({ error: 'forbidden_role' });
    }

    const tenantId = callerTenantOr403(req, res, undefined);
    if (tenantId === null) return undefined;

    try {
      const key = pendingKey(projectId, orderId);
      const pending = await resolvePendingOrder(projectId, orderId);
      if (!pending) {
        return res.status(404).json({ error: 'order_not_found' });
      }
      if (!pending.tenantId || pending.tenantId !== tenantId) {
        return res.status(403).json({ error: 'tenant_mismatch' });
      }

      const expectedChallengeMetadata: EppOrderSigningChallengeMetadata = {
        purpose: 'epp_order_signing',
        tenantId,
        projectId,
        orderId,
        suggestedNodeId: pending.suggestedNodeId,
        draftTotalClp: pending.draft.totalClp,
      };
      const assertion = body.assertion;
      const { verifyWebAuthnAssertion } = await import('../auth/webauthnAssertion.js');
      const { buildWebAuthnDb, buildWebAuthnCredentialsDb } = await import('./curriculum.js');
      const verdict = await verifyWebAuthnAssertion({
        uid: callerUid,
        credentialId: assertion.id,
        rawId: assertion.rawId,
        clientDataJSON: assertion.clientDataJSON,
        authenticatorData: assertion.authenticatorData,
        signature: assertion.signature,
        clientExtensionResults: assertion.clientExtensionResults,
        type: assertion.type,
        challengeId: assertion.challengeId,
        expectedOrigin: getWebauthnExpectedOrigin(),
        expectedRpId: getWebauthnRpId(),
        challengesDb: buildWebAuthnDb(),
        credentialsDb: buildWebAuthnCredentialsDb(),
        challengeMetadataValidator: (metadata) =>
          matchesEppOrderSigningChallenge(metadata, expectedChallengeMetadata),
      });
      if (!verdict.verified) {
        await auditEppEventNonBlocking(
          req,
          'eppFlow.sign-order-failed',
          {
            projectId,
            orderId,
            credentialId: assertion.id,
            reason: verdict.reason ?? 'verification_failed',
          },
          projectId,
          'eppFlow.signOrder.audit-rejection',
        );
        return res.status(401).json({
          error: 'webauthn_verification_failed',
          reason: verdict.reason ?? 'verification_failed',
        });
      }

      // Sole cross-instance concurrency authority: Firestore transactional claim.
      const claimResult = await claimEppOrderForSigning(
        projectId,
        orderId,
        pending.suggestedNodeId,
        assertion.challengeId,
        callerUid,
      );
      if (claimResult !== 'claimed') {
        await auditEppEventNonBlocking(
          req,
          'eppFlow.sign-order-conflict',
          { projectId, orderId, claimResult },
          projectId,
          'eppFlow.signOrder.audit-conflict',
        );
        return res.status(409).json({ error: 'order_already_signed' });
      }

      const deps: EppFlowDeps = {
        writeNodes: makeServerWriteNodes({
          createdBy: callerUid,
          createdByEmail: req.user?.email ?? null,
        }),
        createNodeOnce: makeServerCreateNodeOnce({
          createdBy: callerUid,
          createdByEmail: req.user?.email ?? null,
        }),
        edgeStore: buildEdgeStore(getFirestore()),
        tenantId,
        createdBy: callerUid,
      };
      const signedAt = new Date().toISOString();
      const signerIdentity = await readSignerIdentity(callerUid);

      let signed: Awaited<ReturnType<typeof persistSignedNode>>;
      try {
        signed = await persistSignedNode(
          {
            signature: {
              orderId,
              signerUid: callerUid,
              signerRut: signerIdentity.signerRut,
              signedAt,
              challengeId: assertion.challengeId,
            },
            draftTotalClp: pending.draft.totalClp,
            suggestedNodeId: pending.suggestedNodeId,
          },
          deps,
          { projectId },
        );
      } catch (err) {
        try {
          await releaseEppSigningClaim(pending.suggestedNodeId, assertion.challengeId);
        } catch (releaseErr) {
          logger.error?.('eppFlow.signing_claim_release_failed', releaseErr);
          captureRouteError(releaseErr, 'eppFlow.signOrder.releaseClaim');
        }
        throw err;
      }

      if (signed.created === false) {
        try {
          await releaseEppSigningClaim(pending.suggestedNodeId, assertion.challengeId);
        } catch (releaseErr) {
          logger.error?.('eppFlow.signing_claim_release_failed', releaseErr);
          captureRouteError(releaseErr, 'eppFlow.signOrder.releaseDuplicateClaim');
        }
        await auditEppEventNonBlocking(
          req,
          'eppFlow.sign-order-conflict',
          { projectId, orderId, claimResult: 'artifact_already_created' },
          projectId,
          'eppFlow.signOrder.audit-create-conflict',
        );
        return res.status(409).json({ error: 'order_already_signed' });
      }

      pending.status = 'signed';
      pending.signedAt = signedAt;
      pending.signerUid = callerUid;
      pending.signerRut = signerIdentity.signerRut;
      pending.signerName = signerIdentity.signerName;
      pending.signedNodeId = signed.nodeId;
      cachePendingOrder(key, pending);

      try {
        await markEppOrderSigned(
          pending.suggestedNodeId,
          assertion.challengeId,
          signed.nodeId,
          signedAt,
          callerUid,
        );
      } catch (markErr) {
        logger.error?.('eppFlow.signed_marker_failed', markErr);
        captureRouteError(markErr, 'eppFlow.signOrder.markSigned');
      }

      await auditEppEventNonBlocking(
        req,
        'eppFlow.sign-order',
        { projectId, orderId },
        projectId,
        'eppFlow.signOrder.audit',
      );
      return res.json({
        ok: signed.ok,
        signedNodeId: signed.nodeId,
        edgeId: signed.edge?.id ?? null,
        order: pending,
      });
    } catch (err) {
      logger.error?.('eppFlow.signOrder.error', err);
      captureRouteError(err, 'eppFlow.signOrder');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 5. GET /:projectId/epp-flow/order-pdf/:orderId — descarga PDF.
// ────────────────────────────────────────────────────────────────────────

router.get(
  '/:projectId/epp-flow/order-pdf/:orderId',
  verifyAuth,
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId, orderId } = scalarRouteParams(req.params);
    if (!(await guard(callerUid, projectId, res))) return undefined;
    if (!callerCanSignEpp(req)) {
      return res.status(403).json({ error: 'forbidden_role' });
    }
    const tenantId = callerTenantOr403(req, res, req.query.tenantId);
    if (tenantId === null) return undefined;

    try {
      const key = pendingKey(projectId, orderId);
      const cached = pendingOrders.get(key);
      const persistedSigned =
        cached?.status === 'signed'
          ? undefined
          : await readPersistedSignedOrder(projectId, orderId);
      const order = cached?.status === 'signed' ? cached : (persistedSigned ?? cached);
      if (!order) {
        return res.status(404).json({ error: 'order_not_found' });
      }
      if (!order.tenantId || order.tenantId !== tenantId) {
        return res.status(403).json({ error: 'tenant_mismatch' });
      }
      if (order.status !== 'signed') {
        return res.status(409).json({ error: 'order_not_signed' });
      }

      const pdf = await renderPurchaseOrderPdf({
        orderId,
        companyName: 'Empresa',
        signerUid: order.signerUid,
        signerRut: order.signerRut,
        signerName: order.signerName,
        signedAt: order.signedAt,
        lines: order.draft.lines,
        totalClp: order.draft.totalClp,
        deliveryWeekHint: order.draft.deliveryWeekHint,
        notes: order.draft.notes,
      });
      const pdfSha256Hex = createHash('sha256').update(pdf).digest('hex');

      const deps: EppFlowDeps = {
        writeNodes: makeServerWriteNodes({
          createdBy: callerUid,
          createdByEmail: req.user?.email ?? null,
        }),
        edgeStore: buildEdgeStore(getFirestore()),
        tenantId,
        createdBy: callerUid,
      };
      const generatedAt = new Date().toISOString();
      const signedNodeId = order.signedNodeId ?? '';
      if (signedNodeId) {
        await persistPdfNode(
          {
            meta: {
              orderId,
              pdfBytesLength: pdf.length,
              pdfSha256Hex,
              generatedAt,
            },
            signedNodeId,
          },
          deps,
          { projectId },
        );
      }

      await auditServerEvent(req, 'eppFlow.order-pdf', 'eppFlow', { projectId, orderId }, { projectId });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${orderId}.pdf"`,
      );
      res.setHeader('X-Praeventio-Pushed-To-Supplier', 'false');
      res.end(pdf);
      return undefined;
    } catch (err) {
      logger.error?.('eppFlow.orderPdf.error', err);
      captureRouteError(err, 'eppFlow.orderPdf');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// Test-only exports
// ────────────────────────────────────────────────────────────────────────

export function __resetPendingOrdersForTests(): void {
  pendingOrders.clear();
}

export function __getPendingOrdersCacheSizeForTests(): number {
  return pendingOrders.size;
}

export default router;

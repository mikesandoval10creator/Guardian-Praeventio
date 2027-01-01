// Praeventio Guard — Sprint 39 Fase D.8.c: Zettelkasten canonical materializer.
//
// Cierra: Plan Fase D.8.c "Zettelkasten canonical: `nodes` collection
//         única; materializer Cloud Function; migrar lectores."
//
// El problema: la app tenía DOS colecciones competing:
//   - `zettelkasten_nodes` (escrita por los 15 generadores Bernoulli +
//     handlers de incidentPostmortem; payload con `RiskNodePayload`)
//   - `nodes` (leída por el cliente con el shape `RiskNode` de
//     `src/types/index.ts`)
//
// Esta función pura mapea uno al otro. Es la pieza canónica que la
// Cloud Function materializer (onWrite trigger sobre
// `tenants/{tid}/zettelkasten_nodes/*`) usará para sincronizar el
// shape de cliente.
//
// 100% determinístico — sin I/O, sin firebase. Eso permite tests
// hermets + reuso en migración offline (CLI) sin tocar emulador.

import type { RiskNodePayload, RiskNodeSeverity, RiskNodeType } from '../types.js';
// PR 1C-3 — allowlist unificado: catálogo (528) + los 20 legacy que se emiten hoy.
import { ACCEPTED_NODE_TYPE_IDS } from '../nodeTypes.js';
// PR v5 — módulo hoja (0 imports) para compartir el mapa de alias con el cliente sin arrastrar los registries.
import { resolveCanonicalKind } from '../canonicalKindAlias.js';
import { resolveGraphLayer, type GraphLayer } from '../graphLayer.js';
import { OHS_NORMATIVA_NODES } from '../families/ohsNormativaNodeRegistry.js';
import { PHYSICS_NODES } from '../families/physicsNodeRegistry.js';
export { resolveCanonicalKind } from '../canonicalKindAlias.js';
export type { GraphLayer } from '../graphLayer.js';

// ────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────

/** Shape canónico de la colección `nodes`. */
export interface CanonicalNode {
  id: string;
  type: string; // valor del enum NodeType (en español)
  title: string;
  description: string;
  tags: string[];
  metadata: Record<string, unknown>;
  connections: string[];
  projectId?: string;
  isPublic?: boolean;
  /** F6-6a — Root two-lane classification ('structural' | 'event'). */
  graphLayer: GraphLayer;
  createdAt: string;
  updatedAt: string;
  /** Severity propagada al doc para queries eficientes. */
  severity?: RiskNodeSeverity;
  /** Tenant origen (para enforcement multi-tenant). */
  tenantId?: string;
  /** Referencia al tipo de Bernoulli (debugging + analytics). */
  sourceGeneratorType?: string;
  /** Trazabilidad. */
  materializedAt: string;
  materializedFromZkNodeId: string;
}

/** Input del materializer: payload escrito por los generadores + metadata. */
export interface MaterializeInput {
  zkNodeId: string;
  payload: RiskNodePayload;
  projectId: string;
  tenantId?: string;
  /** ISO-8601 cuando se creó (server time del trigger). */
  createdAt?: string;
  /** ISO-8601 cuando se actualizó. */
  updatedAt?: string;
  /** Tags adicionales (ej. ['bernoulli', 'auto']). */
  extraTags?: string[];
  /** Override now para tests. */
  now?: Date;
}

export interface MaterializeValidationIssue {
  code: string;
  field: string;
  message: string;
}

export const MATERIALIZER_LIMITS = {
  id: 256,
  title: 256,
  description: 4096,
  metadataEntries: 100,
  metadataKey: 128,
  metadataString: 4096,
  connections: 200,
  references: 200,
  connectionOrReference: 256,
  extraTags: 50,
  extraTag: 128,
} as const;

// PR 1C-3 — derivado del allowlist unificado (catálogo 528 + 20 legacy). Antes era
// un Set literal de 31 que quedaba atrás del catálogo; ahora es la misma fuente
// que VALID_ZK_NODE_TYPES, así los dos no pueden driftar.
const SUPPORTED_RISK_NODE_TYPES: ReadonlySet<string> = ACCEPTED_NODE_TYPE_IDS;

const VALID_SEVERITIES = new Set<RiskNodeSeverity>([
  'info',
  'low',
  'medium',
  'high',
  'critical',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function issue(code: string, field: string, message: string): MaterializeValidationIssue {
  return { code, field, message };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSafeMetadataValue(value: unknown): value is number | string | boolean | null {
  return value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value));
}

export function isKnownRiskNodeType(value: unknown): value is RiskNodeType {
  return typeof value === 'string' && SUPPORTED_RISK_NODE_TYPES.has(value);
}

/**
 * Single runtime validation contract shared by `materializeNode`,
 * `materializeBatch`, and the Firestore trigger boundary.
 *
 * The TypeScript interface protects typed callers; this function protects the
 * runtime boundary where Firestore, migrations, and legacy writers provide
 * untrusted `unknown` data. It returns an issue instead of throwing so batch
 * migration can skip one bad record without losing the rest.
 */
export function validateMaterializeInput(input: unknown): MaterializeValidationIssue | null {
  if (!isRecord(input)) return issue('invalid_input', 'input', 'input must be an object');
  if (!isNonEmptyString(input.zkNodeId)) {
    return issue('missing_zkNodeId', 'zkNodeId', 'zkNodeId must be a non-empty string');
  }
  if (input.zkNodeId.length > MATERIALIZER_LIMITS.id) {
    return issue('zkNodeId_too_long', 'zkNodeId', 'zkNodeId exceeds the maximum length');
  }
  if (!isNonEmptyString(input.projectId)) {
    return issue('missing_projectId', 'projectId', 'projectId must be a non-empty string');
  }
  if (input.projectId.length > MATERIALIZER_LIMITS.id) {
    return issue('projectId_too_long', 'projectId', 'projectId exceeds the maximum length');
  }
  if (input.tenantId !== undefined && !isNonEmptyString(input.tenantId)) {
    return issue('invalid_tenantId', 'tenantId', 'tenantId must be a non-empty string when present');
  }
  if (typeof input.tenantId === 'string' && input.tenantId.length > MATERIALIZER_LIMITS.id) {
    return issue('tenantId_too_long', 'tenantId', 'tenantId exceeds the maximum length');
  }
  if (!isRecord(input.payload)) {
    return issue('invalid_payload', 'payload', 'payload must be an object');
  }

  const payload = input.payload;
  if (!isNonEmptyString(payload.title)) {
    return issue('invalid_payload', 'payload.title', 'title must be a non-empty string');
  }
  if (payload.title.length > MATERIALIZER_LIMITS.title) {
    return issue('title_too_long', 'payload.title', 'title exceeds the maximum length');
  }
  if (!isNonEmptyString(payload.description)) {
    return issue('invalid_description', 'payload.description', 'description must be a non-empty string');
  }
  if (payload.description.length > MATERIALIZER_LIMITS.description) {
    return issue('description_too_long', 'payload.description', 'description exceeds the maximum length');
  }
  if (!isKnownRiskNodeType(payload.type)) {
    return issue('invalid_type', 'payload.type', 'type is not a supported RiskNodeType');
  }
  if (!VALID_SEVERITIES.has(payload.severity as RiskNodeSeverity)) {
    return issue('invalid_severity', 'payload.severity', 'severity is not supported');
  }
  if (!isRecord(payload.metadata)) {
    return issue('invalid_metadata', 'payload.metadata', 'metadata must contain only finite scalar values');
  }
  const metadataEntries = Object.entries(payload.metadata);
  if (metadataEntries.length > MATERIALIZER_LIMITS.metadataEntries) {
    return issue('metadata_too_many', 'payload.metadata', 'metadata has too many entries');
  }
  for (const [key, value] of metadataEntries) {
    if (key.length > MATERIALIZER_LIMITS.metadataKey) {
      return issue('metadata_key_too_long', `payload.metadata.${key}`, 'metadata key exceeds the maximum length');
    }
    if (!isSafeMetadataValue(value)) {
      return issue('invalid_metadata', `payload.metadata.${key}`, 'metadata value must be finite and scalar');
    }
    if (typeof value === 'string' && value.length > MATERIALIZER_LIMITS.metadataString) {
      return issue('metadata_value_too_long', `payload.metadata.${key}`, 'metadata string exceeds the maximum length');
    }
  }
  if (!Array.isArray(payload.connections)
    || payload.connections.some((value) => !isNonEmptyString(value))) {
    return issue('invalid_connections', 'payload.connections', 'connections must be non-empty strings');
  }
  if (payload.connections.length > MATERIALIZER_LIMITS.connections) {
    return issue('connections_too_many', 'payload.connections', 'connections exceed the maximum count');
  }
  if (payload.connections.some((value) => value.length > MATERIALIZER_LIMITS.connectionOrReference)) {
    return issue('connection_too_long', 'payload.connections', 'connection id exceeds the maximum length');
  }
  if (!Array.isArray(payload.references)
    || payload.references.some((value) => !isNonEmptyString(value))) {
    return issue('invalid_references', 'payload.references', 'references must be non-empty strings');
  }
  if (payload.references.length > MATERIALIZER_LIMITS.references) {
    return issue('references_too_many', 'payload.references', 'references exceed the maximum count');
  }
  if (payload.references.some((value) => value.length > MATERIALIZER_LIMITS.connectionOrReference)) {
    return issue('reference_too_long', 'payload.references', 'reference exceeds the maximum length');
  }
  if (input.extraTags !== undefined
    && (!Array.isArray(input.extraTags) || input.extraTags.some((value) => !isNonEmptyString(value)))) {
    return issue('invalid_extraTags', 'extraTags', 'extraTags must be non-empty strings');
  }
  if (Array.isArray(input.extraTags) && input.extraTags.length > MATERIALIZER_LIMITS.extraTags) {
    return issue('extraTags_too_many', 'extraTags', 'extraTags exceed the maximum count');
  }
  if (Array.isArray(input.extraTags)
    && input.extraTags.some((value) => value.length > MATERIALIZER_LIMITS.extraTag)) {
    return issue('extraTag_too_long', 'extraTags', 'extraTag exceeds the maximum length');
  }
  for (const field of ['createdAt', 'updatedAt'] as const) {
    if (input[field] !== undefined && !isNonEmptyString(input[field])) {
      return issue(`invalid_${field}`, field, `${field} must be a non-empty string when present`);
    }
  }
  if (input.now !== undefined && (!(input.now instanceof Date) || !Number.isFinite(input.now.getTime()))) {
    return issue('invalid_now', 'now', 'now must be a valid Date when present');
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────
// Type → canonical NodeType mapping
// ────────────────────────────────────────────────────────────────────────

/**
 * Mapea el tipo Bernoulli del generador a un NodeType del enum.
 * Si no encaja, default = 'Riesgo' (la mayoría de generadores son
 * detección de riesgo). Mantenible: añadir entry por cada nuevo
 * generador.
 */
export const BERNOULLI_TYPE_TO_NODE_TYPE: Readonly<Record<string, string>> = {
  'hidrante-pressure': 'Riesgo',
  'misting-suppression': 'Control',
  'scaffold-uplift': 'Riesgo',
  'confined-space-vent': 'Control',
  'gas-leak-anomaly': 'Riesgo',
  'mining-extraction': 'Riesgo',
  'hazmat-pipe': 'Riesgo',
  'structural-wind': 'Riesgo',
  'respirator-fatigue': 'Hallazgo',
  'pulmonary-altitude': 'Hallazgo',
  'micro-wind-energy': 'Activo',
  'slope-stability': 'Riesgo',
  'slam-mesh': 'Riesgo',
  'dike-hydrostatic': 'Riesgo',
  'gas-dispersion': 'Riesgo',
  'safety-learning': 'Lección Aprendida',
  // D2 slice 2 — `incident-reported` ZK nodes (incidentFlow + the SafeDriving
  // on-route report endpoint) materialize as NodeType.INCIDENT ('Incidente'),
  // matching what the old client-side `addNode({ type: NodeType.INCIDENT })`
  // wrote, instead of the generic 'Riesgo' fallback.
  'incident-reported': 'Incidente',
  // PR 1A-1 — los 11 tipos del allowlist (SUPPORTED_RISK_NODE_TYPES, 31) que
  // faltaban acá y caían al fallback 'Riesgo'. Una inspección de EPP se
  // volvía un "Riesgo"; una micro-capacitación también. Verificado con el
  // array real: 20 de 31 estaban mapeados.
  'epp_inspection': 'Inspección',
  'horometro-reading': 'Activo',
  'maintenance-threshold-reached': 'Hallazgo',
  'maintenance-task-created': 'Tarea',
  'maintenance-task-completed': 'Tarea',
  'investigation-opened': 'Incidente',
  'root-cause-identified': 'Hallazgo',
  'lesson-published': 'Lección Aprendida',
  'microtraining-assigned': 'Capacitación',
  'microtraining-completed': 'Capacitación',
  'incident-investigation-closed': 'Incidente',
  'CLIMATE_RISK': 'Riesgo',
  'venturi-warning': 'Riesgo',
  'windload-warning': 'Riesgo',
  // PR F7-1+ — 31 entradas nuevas para que ningún tipo emitido (actual ni de
  // 7-B / F7-3+) caiga al fallback silencioso 'Riesgo'. Se conservan las 4
  // claves legacy arriba para compatibilidad con documentos históricos.
  // Bloque 1 — 12 emitidos de F3-4..F4-11:
  'brigade-resource-expired': 'Emergencia',
  'lone-worker-escalated': 'Emergencia',
  'compliance-category-status': 'Auditoría',
  'operational-change-declared': 'Control',
  'ergonomics-assessment': 'Ergonomía',
  'weekly-digest-snapshot': 'Informe',
  'circadian-alertness-assessment': 'Medicina',
  'bowtie-analysis': 'Riesgo',
  'bbs-observation': 'Patrón de Comportamiento',
  'ai-quality-audit': 'Auditoría',
  'annual-sgi-review': 'Auditoría',
  'audit-chain-verified': 'Auditoría',
  // Bloque 2 — 7 etapas EPP (7-B):
  'epp-inspection-event': 'Inspección',
  'epp-item-failed': 'Hallazgo',
  'inventory-adjusted': 'EPP',
  'inventory-below-threshold': 'Hallazgo',
  'purchase-order-suggested': 'Tarea',
  'purchase-order-signed': 'Documento',
  'purchase-order-pdf-generated': 'Documento',
  // Bloque 3 — 5 climáticos canónicos (F6-2):
  'lightning-strike-proximate': 'Riesgo',
  'cold-snap-window': 'Riesgo',
  'heat-wave-window': 'Riesgo',
  'snowfall-event': 'Riesgo',
  'fog-low-visibility': 'Riesgo',
  // Bloque 4 — 7 canónicos de F7-3+ (alias + fuera de producerHint):
  'epp-inspection': 'Inspección',
  'climate-risk': 'Riesgo',
  'incident-investigation-opened': 'Incidente',
  'lessons-learned-published': 'Lección Aprendida',
  'epp-replacement-due': 'EPP',
  'man-down-confirmed': 'Emergencia',
  'permit-expired': 'Hallazgo',
  // PR 7-F / Audit-P05 — `auditoria-interna` is referenced in `Audits.tsx`
  // (its declared producerHint), so keep an explicit entry for the F7-1+ guardrail.
  'auditoria-interna': 'Auditoría',
  // Alta de nodo (540 → 541) — `engineering-control` es un Control de ingenieria
  // de la jerarquia de controles, no un 'Riesgo'. Emitido por
  // engineeringControlMitigatesProjector.ts; el guardrail exige entrada explicita.
  'engineering-control': 'Control',
  // PR F8-2 (Ola 4) — 15 alertas canónicas de `PHYSICS_NODES` (espejo de legacy arriba).
  'hydrant-alert': 'Riesgo',
  'misting-alert': 'Control',
  'uplift-alert': 'Riesgo',
  'hvac-alert': 'Control',
  'gasleak-alert': 'Riesgo',
  'mineventuri-alert': 'Riesgo',
  'hazmatpipe-alert': 'Riesgo',
  'windload-alert': 'Riesgo',
  'respirator-alert': 'Hallazgo',
  'altitude-resp-alert': 'Hallazgo',
  'microwind-alert': 'Activo',
  'soilflow-alert': 'Riesgo',
  'slamflow-alert': 'Riesgo',
  'damflow-alert': 'Riesgo',
  'plumeflow-alert': 'Riesgo',
  // PR F8-2 (Ola 4) — 8 nodos climáticos/geotécnicos de `CLIMATE_NODES`.
  'altitude-hypoxia-risk': 'Riesgo',
  'gas-dispersion-plume': 'Riesgo',
  'plume-zone-red': 'Emergencia',
  'plume-zone-orange': 'Emergencia',
  'plume-zone-yellow': 'Riesgo',
  'piezometer-anomaly': 'Hallazgo',
  'seepage-zone': 'Riesgo',
  'slope-instability': 'Riesgo',
  // PR F8-3 (Ola 4) — 32 incidentes (incidents.ts) + 6 protocolos (EmergenciaAvanzada.tsx).
  'evacuation-triggered': 'Emergencia',
  'evacuation-completed': 'Emergencia',
  'shelter-in-place-triggered': 'Emergencia',
  'lockdown-triggered': 'Emergencia',
  'rescue-team-dispatched': 'Emergencia',
  'medevac-dispatched': 'Emergencia',
  'fire-event': 'Emergencia',
  'explosion-event': 'Emergencia',
  'gas-release-event': 'Emergencia',
  'safety-alert-broadcast': 'Emergencia',
  'stop-work-issued': 'Control',
  'stop-work-lifted': 'Control',
  'odor-anomaly-report': 'Hallazgo',
  'exposure-chronic-flag': 'Hallazgo',
  'sif-precursor': 'Hallazgo',
  'near-miss': 'Incidente',
  'first-aid-event': 'Incidente',
  'lost-time-injury': 'Incidente',
  'restricted-work-injury': 'Incidente',
  'medical-treatment-injury': 'Incidente',
  'fatality': 'Incidente',
  'property-damage': 'Incidente',
  'environmental-spill': 'Incidente',
  'electric-arc-event': 'Incidente',
  'fall-from-height': 'Incidente',
  'struck-by': 'Incidente',
  'caught-in-between': 'Incidente',
  'overexertion-event': 'Incidente',
  'exposure-acute': 'Incidente',
  'asphyxiation-risk-event': 'Incidente',
  'crush-event': 'Incidente',
  'cut-laceration': 'Incidente',
  'burn-thermal': 'Incidente',
  'burn-chemical': 'Incidente',
  'burn-electrical': 'Incidente',
  'noise-overexposure-event': 'Incidente',
  'vibration-overexposure-event': 'Incidente',
  'falling-objects': 'Incidente',
  // PR F8-4 (Ola 4) — 15 permisos de trabajo / autorizaciones + 2 paralizaciones.
  'permit-issued': 'Control',
  'permit-revoked': 'Hallazgo',
  'worker-hot-work-permit': 'Documento',
  'worker-hv-electrical-permit': 'Documento',
  'permit-trabajo-altura': 'Control',
  'permit-trabajo-caliente': 'Control',
  'permit-espacio-confinado': 'Control',
  'permit-electrico-bt': 'Control',
  'permit-electrico-mt-at': 'Control',
  'permit-izaje-critico': 'Control',
  'permit-excavacion': 'Control',
  'permit-buceo': 'Control',
  'permit-radiografia': 'Control',
  'permit-trabajo-nocturno': 'Control',
  'permit-aislamiento-loto': 'Control',
  'orden-paralizacion': 'Emergencia',
  'levantamiento-paralizacion': 'Control',
  // PR F8-5 (Ola 4) — 3 SUSESO + 7 predictiveAlerts + 1 safetyPosts.
  'diat': 'Documento',
  'diep': 'Documento',
  'denuncia-mutual': 'Documento',
  'comunicado-cphs': 'Documento',
  'ai-recommendation-stop-work': 'Control',
  'ai-recommendation-epp': 'EPP',
  'ai-recommendation-training': 'Capacitación',
  'ai-recommendation-route': 'Control',
  'ai-recommendation-control': 'Control',
  'ai-alert-triggered': 'Hallazgo',
  'ai-alert-escalated': 'Emergencia',
  // PR F8-6a (Ola 4) — 46 activos `asset-*` + 2 beacons + check-list-pre-uso.
  'asset-grua-torre': 'Activo',
  'asset-grua-movil': 'Activo',
  'asset-grua-pluma': 'Activo',
  'asset-grua-puente': 'Activo',
  'asset-andamio-tubular': 'Activo',
  'asset-andamio-colgante': 'Activo',
  'asset-andamio-multidireccional': 'Activo',
  'asset-plataforma-elevadora': 'Activo',
  'asset-tijera': 'Activo',
  'asset-brazo-articulado': 'Activo',
  'asset-hidrante': 'Activo',
  'asset-bie': 'Activo',
  'asset-rociador': 'Activo',
  'asset-extintor': 'Activo',
  'asset-tanque-hazmat': 'Activo',
  'asset-tanque-combustible': 'Activo',
  'asset-tanque-glp': 'Activo',
  'asset-cilindro-gas': 'Activo',
  'asset-bombona-soldadura': 'Activo',
  'asset-tuberia-proceso': 'Activo',
  'asset-tuberia-incendio': 'Activo',
  'asset-ducto-ventilacion': 'Activo',
  'asset-bomba-centrifuga': 'Activo',
  'asset-compresor-aire': 'Activo',
  'asset-generador': 'Activo',
  'asset-tablero-electrico-bt': 'Activo',
  'asset-tablero-electrico-mt': 'Activo',
  'asset-tablero-electrico-at': 'Activo',
  'asset-transformador': 'Activo',
  'asset-ups': 'Activo',
  'asset-banco-baterias': 'Activo',
  'asset-camion-tolva': 'Activo',
  'asset-camion-cisterna': 'Activo',
  'asset-camion-pluma': 'Activo',
  'asset-cargador-frontal': 'Activo',
  'asset-bulldozer': 'Activo',
  'asset-excavadora': 'Activo',
  'asset-perforadora': 'Activo',
  'asset-jumbo': 'Activo',
  'asset-lhd': 'Activo',
  'asset-soldadora-arc': 'Activo',
  'asset-soldadora-mig': 'Activo',
  'asset-soldadora-tig': 'Activo',
  'asset-radial': 'Activo',
  'asset-taladro-percutor': 'Activo',
  'asset-sierra-circular': 'Activo',
  'beacon-ble-mandown': 'Activo',
  'beacon-ble-geofence': 'Activo',
  'check-list-pre-uso': 'Inspección',
  // PR F8-6b (Ola 4) — 16 EPP tipados + pairing/fit-test/stockout.
  'epp-helmet': 'EPP',
  'epp-harness': 'EPP',
  'epp-respirator-half': 'EPP',
  'epp-respirator-full': 'EPP',
  'epp-respirator-papr': 'EPP',
  'epp-eye-protection': 'EPP',
  'epp-hearing-double': 'EPP',
  'epp-hearing-single': 'EPP',
  'epp-gloves-cut-A': 'EPP',
  'epp-gloves-chemical': 'EPP',
  'epp-boots-dielectric': 'EPP',
  'epp-boots-steel': 'EPP',
  'epp-flame-retardant': 'EPP',
  'epp-arc-flash': 'EPP',
  'epp-hi-vis': 'EPP',
  'epp-fall-arrest': 'EPP',
  'epp-exposure-pairing': 'Control',
  'epp-fit-test': 'Inspección',
  'epp-stockout-warning': 'Hallazgo',
  // PR F9-1 (Ola 5) — 16 site-* structural topology anchors + libro-obras-entry.
  'site-faena': 'Proyecto',
  'site-zona': 'Activo',
  'site-frente-trabajo': 'Activo',
  'site-acceso': 'Activo',
  'site-bodega': 'Activo',
  'site-comedor': 'Activo',
  'site-banos': 'Activo',
  'site-enfermeria': 'Activo',
  'site-sala-mando': 'Activo',
  'site-helipuerto': 'Activo',
  'site-punto-encuentro': 'Zona de Seguridad',
  'site-via-evacuacion': 'Zona de Seguridad',
  'site-zona-segura': 'Zona de Seguridad',
  'site-zona-restringida': 'Activo',
  'site-zona-explosion-atex': 'Activo',
  'site-zona-confinada-declarada': 'Activo',
  'libro-obras-entry': 'Documento',
  // PR F9-2 (Ola 5) — inspecciones offline, geofence policy y man-down lifecycle.
  'inspection-pre-task': 'Inspección',
  'inspection-equipment': 'Inspección',
  'inspection-area': 'Inspección',
  'geofence-breach-entry': 'Riesgo',
  'geofence-breach-exit': 'Riesgo',
  'geofence-restricted-zone-violation': 'Emergencia',
  'man-down-event': 'Emergencia',
  'man-down-cancelled-by-user': 'Control',
  // PR F9-3 (Ola 5) — 11 ambientales/calidad de aire/LEL + 6 geohazards + 16 IoT.
  'air-quality-pm10': 'Higiene',
  'air-quality-pm25': 'Higiene',
  'air-quality-co': 'Higiene',
  'air-quality-so2': 'Higiene',
  'air-quality-no2': 'Higiene',
  'air-quality-o3': 'Higiene',
  'noise-environmental': 'Higiene',
  'vibration-environmental': 'Higiene',
  'humidity-extreme': 'Riesgo',
  'pressure-anomaly-baro': 'Riesgo',
  'lel-proximity-warning': 'Emergencia',
  'soil-moisture-saturation': 'Riesgo',
  'frost-heave-zone': 'Riesgo',
  'icefall-zone': 'Riesgo',
  'rockfall-zone': 'Riesgo',
  'permafrost-thaw': 'Riesgo',
  'sinkhole-detected': 'Emergencia',
  'sensor-iot-co': 'Higiene',
  'sensor-iot-co2': 'Higiene',
  'sensor-iot-h2s': 'Higiene',
  'sensor-iot-o2': 'Higiene',
  'sensor-iot-pm25': 'Higiene',
  'sensor-iot-pm10': 'Higiene',
  'sensor-iot-noise': 'Higiene',
  'sensor-iot-vibration': 'Higiene',
  'sensor-iot-temperatura': 'Higiene',
  'sensor-iot-humedad': 'Higiene',
  'sensor-iot-uv': 'Higiene',
  'sensor-iot-radiacion': 'Higiene',
  'sensor-iot-lel': 'Emergencia',
  'sensor-iot-presion': 'Activo',
  'sensor-iot-flujo': 'Activo',
  'sensor-iot-piezometro': 'Activo',
  // PR F9-4 (Ola 5) — vision (7), audit-trail LLM (5), IPER (4), training (6).
  'epp-non-compliance-detected': 'Hallazgo',
  'vision-detection-epp-present': 'Control',
  'vision-detection-epp-missing': 'Hallazgo',
  'vision-detection-posture-bad': 'Ergonomía',
  'vision-detection-zone-intrusion': 'Emergencia',
  'vision-detection-fire': 'Emergencia',
  'vision-detection-smoke': 'Emergencia',
  'audit-trail-prompt': 'Auditoría',
  'audit-trail-response': 'Auditoría',
  'audit-trail-tool-call': 'Auditoría',
  'audit-trail-decision': 'Auditoría',
  'audit-trail-override-by-human': 'Control',
  'matriz-iper': 'Riesgo',
  'iper-finding': 'Hallazgo',
  'iper-finding-closed': 'Control',
  'iper-corrective-action-overdue': 'Hallazgo',
  'training-induccion': 'Capacitación',
  'training-charla-5min': 'Capacitación',
  'training-evacuacion': 'Capacitación',
  'capacitacion-anual-plan': 'Capacitación',
  'capacitacion-evidencia': 'Documento',
  'capacitacion-evaluacion': 'Capacitación',
  // PR F9-5 (Ola 5) — Workers (13), Audits (4), Orchestrator hazards (17), fatigue-alert (1).
  'worker-profile': 'Trabajador',
  'cert-iperc': 'Capacitación',
  'cert-altura': 'Capacitación',
  'cert-confinado': 'Capacitación',
  'cert-rigger': 'Capacitación',
  'cert-grua': 'Capacitación',
  'cert-soldador': 'Capacitación',
  'manual-handling-load': 'Ergonomía',
  'worker-vacation-window': 'Asistencia',
  'worker-shift-pattern': 'Asistencia',
  'worker-overtime-alert': 'Riesgo',
  'subcontractor-credential': 'Contratista',
  'visitor-induction': 'Capacitación',
  'audit-finding': 'Hallazgo',
  'audit-non-conformity': 'Hallazgo',
  'audit-observation': 'Auditoría',
  'auditoria-externa': 'Auditoría',
  'seismic-event': 'Emergencia',
  'seismic-aftershock-window': 'Riesgo',
  'uv-extreme-window': 'Riesgo',
  'volcanic-ash-fallout': 'Emergencia',
  'tsunami-warning': 'Emergencia',
  'flood-watch': 'Riesgo',
  'wildfire-proximity': 'Emergencia',
  'hail-event': 'Riesgo',
  'river-flood-stage': 'Riesgo',
  'tide-extreme': 'Riesgo',
  'storm-surge': 'Emergencia',
  'dust-storm-event': 'Riesgo',
  'sandstorm-event': 'Riesgo',
  'avalanche-corridor': 'Riesgo',
  'lahar-corridor': 'Emergencia',
  'ozone-depletion-local': 'Riesgo',
  'glacier-retreat-marker': 'Impacto Ambiental',
  'fatigue-alert': 'Hallazgo',
  // PR F9-6 (Ola 5) — Orchestrator AI/ML/Forecast/ModelOps (30), Bio occupational (10),
  // RAG provenance (3), topographic wind funnel (1), env-context snapshot (1).
  'ai-prediction-accident': 'Riesgo',
  'ai-prediction-equipment-failure': 'Riesgo',
  'ai-prediction-weather': 'Riesgo',
  'ai-prediction-fatigue': 'Riesgo',
  'ai-prediction-non-compliance': 'Hallazgo',
  'ai-alert-acknowledged': 'Hallazgo',
  'ai-alert-dismissed': 'Hallazgo',
  'ai-alert-false-positive-flag': 'Hallazgo',
  'orchestrator-call-weather': 'Informe',
  'orchestrator-call-seismic': 'Informe',
  'orchestrator-call-aqi': 'Informe',
  'gran-maestro-output-json': 'Informe',
  'embedding-document': 'Documento',
  'embedding-incident-narrative': 'Documento',
  'embedding-image': 'Documento',
  'cluster-similar-incidents': 'Patrón de Comportamiento',
  'cluster-similar-near-misses': 'Patrón de Comportamiento',
  'anomaly-detection-sensor': 'Hallazgo',
  'anomaly-detection-behavior': 'Patrón de Comportamiento',
  'anomaly-detection-shift': 'Patrón de Comportamiento',
  'forecast-accident-risk-7d': 'Riesgo',
  'forecast-fatigue-rolling-72h': 'Riesgo',
  'forecast-weather-coupled-risk': 'Riesgo',
  'forecast-seismic-aftershock': 'Riesgo',
  'model-drift-warning': 'Hallazgo',
  'model-retrain-event': 'Informe',
  'model-version-deployed': 'Informe',
  'feature-flag-experiment': 'Informe',
  'a-b-test-cohort': 'Informe',
  'a-b-test-result': 'Informe',
  'worker-medical-clearance': 'Medicina',
  'worker-altitude-clearance': 'Medicina',
  'worker-confined-space-clearance': 'Medicina',
  'exam-audiometria': 'Medicina',
  'exam-espirometria': 'Medicina',
  'exam-vista': 'Medicina',
  'exam-altura-geografica': 'Medicina',
  'exam-musculo-esqueletico': 'Medicina',
  'exam-psicosensometrico': 'Medicina',
  'biometric-anomaly': 'Hallazgo',
  'rag-citation': 'Documento',
  'rag-chunk-retrieved': 'Documento',
  'rag-context-augmented': 'Informe',
  'wind-funnel-topographic': 'Riesgo',
  'env-context-snapshot': 'Informe',
  // PR F9-7 (Ola 5) — Workflow & Compliance (55 tipos en compliance.ts).
  'acta-cphs': 'Documento',
  'plan-evacuacion': 'Emergencia',
  'plan-emergencia': 'Emergencia',
  'plan-prevencion': 'Documento',
  'simulacro-evacuacion': 'Emergencia',
  'simulacro-incendio': 'Emergencia',
  'simulacro-rescate-confinado': 'Emergencia',
  'simulacro-derrame-quimico': 'Emergencia',
  'simulacro-medevac': 'Emergencia',
  'matriz-aspectos-ambientales': 'Impacto Ambiental',
  'matriz-legal-aplicable': 'Normativa',
  'procedimiento-trabajo-seguro': 'Documento',
  'instructivo-tarea': 'Documento',
  'estandar-operacional': 'Documento',
  'check-list-cinco-pasos': 'Inspección',
  'ats-analisis-trabajo-seguro': 'Inspección',
  'certificacion-iso-45001': 'Normativa',
  'certificacion-ohsas-18001': 'Normativa',
  'mutual-rate-cotizacion': 'Informe',
  'investigacion-causa-raiz': 'Incidente',
  'plan-accion-correctivo': 'Tarea',
  'plan-accion-preventivo': 'Tarea',
  'verificacion-eficacia-accion': 'Auditoría',
  'reglamento-interno': 'Documento',
  'mof-manual-organizacion-funciones': 'Documento',
  'organigrama-prevencion': 'Documento',
  'comite-paritario-acta': 'Documento',
  'comite-paritario-eleccion': 'Documento',
  'comite-paritario-capacitacion': 'Capacitación',
  'derecho-saber': 'Capacitación',
  'derecho-saber-recibido': 'Capacitación',
  'odi-obligacion-informar': 'Capacitación',
  'kpi-tasa-frecuencia': 'Informe',
  'kpi-tasa-gravedad': 'Informe',
  'kpi-tasa-accidentabilidad': 'Informe',
  'kpi-cumplimiento-ipercs': 'Informe',
  'kpi-cumplimiento-charlas': 'Informe',
  'kpi-cumplimiento-inspecciones': 'Informe',
  'reporte-mensual-cphs': 'Informe',
  'reporte-mensual-mutual': 'Informe',
  'reporte-anual-superintendencia': 'Informe',
  'multa-recibida': 'Hallazgo',
  'fiscalizacion-dt': 'Auditoría',
  'fiscalizacion-seremi': 'Auditoría',
  'fiscalizacion-sernageomin': 'Auditoría',
  'observacion-seremi': 'Hallazgo',
  'cierre-faena': 'Proyecto',
  'apertura-faena': 'Proyecto',
  'aviso-faena-dt': 'Documento',
  'aviso-faena-seremi': 'Documento',
  'contrato-trabajador': 'Documento',
  'finiquito-trabajador': 'Documento',
  'historial-medico-pre-ocupacional': 'Medicina',
  'historial-medico-ocupacional': 'Medicina',
  'historial-medico-egreso': 'Medicina',
  // PR F8-1 (Ola 4) — Catálogo OHS & Normativa (80 tipos `norma-*`).
  // Evita que las normas sembradas caigan al fallback 'Riesgo'.
  ...Object.fromEntries(OHS_NORMATIVA_NODES.map((n) => [n.id, 'Normativa'])),
  // PR Z2 (OLA 1) — 45 nodos canónicos de telemetría Bernoulli (-q-dynamic, -dp-static, -q-flow).
  // Las 15 `*-alert` ya tienen entrada explícita arriba y conservan su mapeo.
  ...Object.fromEntries(
    PHYSICS_NODES.filter((n) => !n.id.endsWith('-alert')).map((n) => [n.id, 'Higiene']),
  ),
};

export function bernoulliTypeToCanonicalNodeType(t: string): string {
  return Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, t)
    ? BERNOULLI_TYPE_TO_NODE_TYPE[t]
    : 'Riesgo';
}

// ────────────────────────────────────────────────────────────────────────
// Materialization
// ────────────────────────────────────────────────────────────────────────

/**
 * Convierte un RiskNodePayload (shape Bernoulli) en un CanonicalNode
 * (shape `nodes` collection). Determinístico, sin I/O.
 */
export function materializeNode(input: MaterializeInput): CanonicalNode {
  const validationIssue = validateMaterializeInput(input);
  if (validationIssue) {
    throw new Error(`${validationIssue.code}: ${validationIssue.message}`);
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  const tags: string[] = ['materialized', ...(input.extraTags ?? [])];
  if (input.payload.severity) tags.push(`sev:${input.payload.severity}`);
  // Dedupe tags conservando orden.
  const seen = new Set<string>();
  const uniqueTags = tags.filter((t) => {
    if (seen.has(t)) return false;
    seen.add(t);
    return true;
  });

  // PR 1A-2 — flowStage: la sub-etapa operacional que un flujo envuelve (las 7
  // etapas EPP viajan con payload.type='safety-learning' y la etapa real en
  // metadata.sourceType). Se preserva aparte para NO ensuciar canonicalKind
  // (que debe ser SOLO un id del catálogo) y para NO romper el round-trip:
  // dematerializeNode lee metadata.sourceType y espera el payload.type.
  const incomingSourceType = input.payload.metadata?.sourceType;
  const flowStage =
    typeof incomingSourceType === 'string' &&
    incomingSourceType.length > 0 &&
    incomingSourceType !== input.payload.type
      ? incomingSourceType
      : undefined;

  const canonicalType = bernoulliTypeToCanonicalNodeType(input.payload.type);
  const canonicalKind = resolveCanonicalKind(input.payload.type);
  const metadata: Record<string, unknown> = {
    ...input.payload.metadata,
    references: input.payload.references,
    sourceType: input.payload.type, // ← NO TOCAR (round-trip dematerializeNode)
    canonicalKind,
    ...(flowStage !== undefined ? { flowStage } : {}),
  };

  return {
    id: input.zkNodeId,
    type: canonicalType,
    title: input.payload.title,
    description: input.payload.description,
    tags: uniqueTags,
    metadata,
    connections: [...input.payload.connections],
    projectId: input.projectId,
    graphLayer: resolveGraphLayer({
      type: canonicalType,
      canonicalKind,
      sourceType: input.payload.type,
    }),
    createdAt: input.createdAt ?? nowIso,
    updatedAt: input.updatedAt ?? nowIso,
    severity: input.payload.severity,
    tenantId: input.tenantId,
    sourceGeneratorType: input.payload.type,
    materializedAt: nowIso,
    materializedFromZkNodeId: input.zkNodeId,
  };
}

/**
 * Inversa: si el cliente edita un CanonicalNode y queremos persistir
 * el cambio de vuelta en zettelkasten_nodes para que un nuevo trigger
 * lo procese, este helper construye un RiskNodePayload re-empacable.
 * (Solo para edits del usuario sobre títulos/descripciones; los
 * generadores Bernoulli son la fuente real para metadata numérica.)
 */
export function dematerializeNode(node: CanonicalNode): RiskNodePayload {
  const sourceType = (node.metadata?.sourceType as RiskNodePayload['type']) ?? 'safety-learning';
  const references = (node.metadata?.references as string[] | undefined) ?? [];
  const meta: Record<string, number | string | boolean | null> = {};
  const entries = Object.entries((node.metadata ?? {}) as Record<string, unknown>);
  for (const [k, v] of entries) {
    if (k === 'references' || k === 'sourceType') continue;
    if (v === null) {
      meta[k] = null;
    } else if (typeof v === 'string') {
      meta[k] = v;
    } else if (typeof v === 'number') {
      meta[k] = v;
    } else if (typeof v === 'boolean') {
      meta[k] = v;
    }
  }
  return {
    title: node.title,
    description: node.description,
    type: sourceType,
    severity: node.severity ?? 'info',
    metadata: meta,
    connections: [...node.connections],
    references,
  };
}

// ────────────────────────────────────────────────────────────────────────
// Path helpers
// ────────────────────────────────────────────────────────────────────────

/**
 * Path canónico para el doc materializado. Convención:
 *   nodes/{tenantId}_{projectId}_{zkNodeId}
 * Cuando no hay tenantId (legacy): nodes/{projectId}_{zkNodeId}.
 *
 * Los segmentos se escapan antes de unirlos. El separador `_` forma parte
 * del formato histórico, por lo que permitirlo sin escape produciría
 * colisiones entre tenants/proyectos (por ejemplo `a_b/c/d` y `a/b_c/d`).
 * Los segmentos simples conservan el formato legacy para no mover
 * innecesariamente documentos existentes.
 */
function encodeCanonicalPathSegment(value: string): string {
  // encodeURIComponent no escapa `_`; lo hacemos explícitamente porque `_`
  // es el delimitador del formato de paths.
  return encodeURIComponent(value).replaceAll('_', '%5F');
}

function decodeCanonicalPathSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function canonicalNodePath(input: {
  tenantId?: string;
  projectId: string;
  zkNodeId: string;
}): string {
  if (input.tenantId) {
    return `nodes/${encodeCanonicalPathSegment(input.tenantId)}_${encodeCanonicalPathSegment(input.projectId)}_${encodeCanonicalPathSegment(input.zkNodeId)}`;
  }
  return `nodes/${encodeCanonicalPathSegment(input.projectId)}_${encodeCanonicalPathSegment(input.zkNodeId)}`;
}

/**
 * Decodifica el id canonical de vuelta a sus partes (útil para queries
 * agregadas o invalidación selectiva).
 */
export function parseCanonicalNodePath(path: string): {
  tenantId?: string;
  projectId: string;
  zkNodeId: string;
} | null {
  const m = path.match(/^nodes\/(.+)$/);
  if (!m) return null;
  const parts = m[1].split('_');
  // Encoded delimiters keep newly materialized paths unambiguous. Unescaped
  // paths retain the historical structural interpretation for compatibility.
  if (parts.length === 2) {
    const projectId = decodeCanonicalPathSegment(parts[0]);
    const zkNodeId = decodeCanonicalPathSegment(parts[1]);
    return projectId === null || zkNodeId === null ? null : { projectId, zkNodeId };
  }
  if (parts.length >= 3) {
    const tenantId = decodeCanonicalPathSegment(parts[0]);
    const projectId = decodeCanonicalPathSegment(parts[1]);
    const zkNodeId = decodeCanonicalPathSegment(parts.slice(2).join('_'));
    if (tenantId === null || projectId === null || zkNodeId === null) return null;
    return { tenantId, projectId, zkNodeId };
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────
// Materialization batch (for migration / Cloud Function trigger)
// ────────────────────────────────────────────────────────────────────────

export interface MaterializationBatchInput {
  inputs: MaterializeInput[];
}

export interface MaterializationBatchResult {
  /** Documents to upsert into `nodes` collection. */
  upserts: Array<{ path: string; data: CanonicalNode }>;
  /** Skipped inputs (invalid payload). */
  skipped: Array<{ zkNodeId: string; reason: string }>;
}

/**
 * Procesa N inputs en batch. Útil para:
 *  - Migración inicial (one-shot CLI)
 *  - Cloud Function que escucha onWrite y procesa varios documentos
 *  - Tests con scenarios realistas
 */
export function materializeBatch(
  input: MaterializationBatchInput,
): MaterializationBatchResult {
  const upserts: MaterializationBatchResult['upserts'] = [];
  const skipped: MaterializationBatchResult['skipped'] = [];
  for (const inp of input.inputs) {
    const validationIssue = validateMaterializeInput(inp);
    if (validationIssue) {
      const zkNodeId = isRecord(inp) && typeof inp.zkNodeId === 'string' ? inp.zkNodeId : 'unknown';
      skipped.push({ zkNodeId, reason: validationIssue.code });
      continue;
    }
    const data = materializeNode(inp);
    const path = canonicalNodePath({
      tenantId: inp.tenantId,
      projectId: inp.projectId,
      zkNodeId: inp.zkNodeId,
    });
    upserts.push({ path, data });
  }
  return { upserts, skipped };
}

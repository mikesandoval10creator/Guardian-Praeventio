// Praeventio Guard — Sprint 39 Fase B.7: aristas tipadas + bidireccionalidad.
//
// Closes: AUDIT_TRUTH_MATRIX P1 Zettelkasten (3 fuentes) + lo verificado
// en código (RiskNode.connections: string[] es untyped — no permite
// expresar "requires", "mitigates", "causes", etc.). El documento del
// usuario "Ideas implementables §2.1" pide exactamente esto.
//
// Diseño:
//   - Las aristas viven en su propia collection `zettelkasten_edges` para
//     queries inversas eficientes (Firestore no permite join). Las
//     escrituras crean SIMÉTRICAMENTE las dos direcciones — sin esto, un
//     "RISK requires EPP" no aparece al consultar desde el EPP.
//   - El campo `connections: string[]` del nodo se mantiene en cache para
//     compatibilidad con la UI existente (RiskNetwork, KnowledgeGraph),
//     pero `edges.ts` es la fuente de verdad.
//   - Cada EdgeType tiene su INVERSE_OF declarado: el constructor de
//     simétricos lo usa para escribir la dirección opuesta correcta.
//
// Persistencia (Firestore Admin SDK side):
//   `tenants/{tenantId}/zettelkasten_edges/{edgeId}`
//   {
//     id, fromNodeId, toNodeId, type, inverseType,
//     createdAt, createdBy, projectId?
//   }
//
// El `edgeId` es content-addressed (sha256 de fromId+toId+type) para que
// crear la misma arista dos veces sea idempotente.

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

// ────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────

/**
 * Tipos de relaciones canónicas. Cada uno tiene un inverso obligatorio.
 *
 * Mapeo conceptual (origen → destino):
 *   - requires       : nodo necesita otro (RISK → EPP, TASK → TRAINING)
 *   - mitigates      : nodo reduce/controla otro (CONTROL → RISK)
 *   - references     : nodo cita otro (LESSON → INCIDENT)
 *   - causes         : nodo causal de otro (RISK → INCIDENT)
 *   - assigned_to    : nodo asignado a otro (TASK → WORKER, WORKER → PROJECT)
 *   - expires_into   : nodo deriva en tarea por vencimiento (MACHINE → TASK)
 *   - generated_by   : nodo creado por otro (INCIDENT → REPORT)
 *   - documented_by  : nodo registrado por otro (TRAINING → DOCUMENT)
 *   - regulates      : norma aplica sobre otro (NORMATIVE → PROJECT)
 *   - derived_from   : nodo aprendido de otro (LESSON → INCIDENT)
 *   - instance_of    : nodo es una instancia de otro (DS-594-Art-65 → norma-DS-594)
 *   - precedes       : nodo precede temporalmente a otro (hydrant-q-flow → hydrant-alert)
 *   - physical_proximity : nodo está cerca de otro (radio decidido por el productor)
 *   - inspects       : nodo inspecciona/evalúa vigencia de otro (epp-inspection → epp, auditoría → matriz)
 *   - located_in     : contención topológica jerárquica (asset/sensor → site-zona → site-faena)
 *   - supersedes     : nueva versión reemplaza/invalida a la previa (PTS v2 → v1, norma vigente → derogada)
 *   - maintains      : ciclo de mantenimiento/calibración sobre un activo o EPP
 *   - monitors       : vínculo estructural permanente de monitoreo (sensor/beacon → zona/trabajador/activo)
 *
 * ── REGLA DE EVOLUCIÓN (ZETTELKASTEN_V2_SPEC §3, reconciliada 2026-12-23) ──
 * El vocabulario es ABIERTO pero GOBERNADO: un tipo nuevo entra al catálogo
 * canónico solo cuando cumple las cuatro condiciones, y cada alta debe venir
 * acompañada de la entrada correspondiente en EDGE_INVERSES y en el test
 * `every EdgeType has a defined inverse` (`edges.test.ts`):
 *
 *   1. EXPRESA UNA RELACIÓN, no un evento. Un hecho («se firmó», «se entregó»,
 *      «se completó») se modela como un NODO con `causes`/`documented_by`,
 *      no como un tipo de arista. El tipo de arista responde "cómo se
 *      relacionan dos nodos", no "qué pasó".
 *   2. TIENE INVERSO. `EDGE_INVERSES[type]` existe y no es igual al tipo
 *      (la bidireccionalidad es obligatoria, ver ZETTELKASTEN_V2_SPEC §1.2.1).
 *   3. TIENE PRODUCTOR Y CONSUMIDOR declarados en el PR de alta (qué módulo
 *      la emite y quién la lee). Sin consumidor real no es una relación, es
 *      una etiqueta muerta.
 *   4. NO DUPLICA UNO EXISTENTE. Si la relación que se quiere expresar ya se
 *      puede expresar con un tipo del catálogo, se usa ese. Altas por
 *      sinónimo (`verified_by` cuando ya existe `documented_by`; `mitigates_X`
 *      cuando ya existe `mitigates`) se rechazan en revisión.
 *
 * Los tres tipos `instance_of`, `precedes` y `physical_proximity` están en
 * ZETTELKASTEN_V2_SPEC §3 desde el 2026-05-02 y faltaban en este array —
 * esta reconciliación los incorpora (ver AGENTS/ADR si se agrega uno nuevo:
 * un tipo que sale de la spec NO necesita ADR, un tipo que inventa un
 * dominio nuevo sí).
 *
 * PR F5-7 — Los cinco tipos `inspects`, `located_in`, `supersedes`,
 * `maintains` y `monitors` provienen del inventario página × tipo de nodo
 * (444aa66d-73fe-81e8-83b1-c2e79e39b64a §3.3, ≥5 pares distintos c/u).
 * `authorizes` queda diferido (marcado condicional en el inventario por
 * solapamiento parcial con `requires`; evaluar en ADR).
 */
export const EDGE_TYPES = [
  'requires',
  'mitigates',
  'references',
  'causes',
  'assigned_to',
  'expires_into',
  'generated_by',
  'documented_by',
  'regulates',
  'derived_from',
  'instance_of',
  'precedes',
  'physical_proximity',
  // PR F5-7 — 5 relaciones del inventario página × tipo de nodo
  // (444aa66d-73fe-81e8-83b1-c2e79e39b64a §3.3, ≥5 pares distintos c/u).
  'inspects',
  'located_in',
  'supersedes',
  'maintains',
  'monitors',
] as const;

export type EdgeType = (typeof EDGE_TYPES)[number];

/**
 * Map de cada EdgeType a su inverso canónico.
 *
 * Reglas para escoger inversos:
 *   - El inverso DEBE expresar la relación mirando desde el otro nodo.
 *   - Algunos tipos son simétricos por par (requires ↔ required_by) y
 *     ese inverso NO está en EDGE_TYPES principal — vive en
 *     EDGE_INVERSES como label puro (no se usa para crear edges al
 *     revés porque solo se permite crear edges con tipos canónicos
 *     vía createEdge → siempre se materializa la dirección canónica).
 */
export const EDGE_INVERSES = {
  requires: 'required_by',
  mitigates: 'mitigated_by',
  references: 'referenced_by',
  causes: 'caused_by',
  assigned_to: 'assignee_of',
  expires_into: 'derived_from_expiry_of',
  generated_by: 'generates',
  documented_by: 'documents',
  regulates: 'regulated_by',
  derived_from: 'leads_to',
  // Los tres que venían de ZETTELKASTEN_V2_SPEC §3 sin estar en este mapa.
  // Sus inversos usan los nombres que la propia spec declara en §3
  // ("reciprocidades"): instance_of ↔ has_instance, precedes ↔ succeeds,
  // physical_proximity ↔ physical_proximity_of.
  instance_of: 'has_instance',
  precedes: 'succeeds',
  physical_proximity: 'physical_proximity_of',
  // PR F5-7 — inversos exactos del inventario §3.3.
  inspects: 'inspected_by',
  located_in: 'contains',
  supersedes: 'superseded_by',
  maintains: 'maintained_by',
  monitors: 'monitored_by',
} as const;

export type InverseEdgeType = (typeof EDGE_INVERSES)[EdgeType];

export type EdgeDecayFn = 'none' | 'linear' | 'exp';

export interface ZkEdge {
  /** Content-addressed id: sha256(from + to + type + weight + validFrom + validUntil). Idempotent. */
  id: string;
  fromNodeId: string;
  toNodeId: string;
  type: EdgeType;
  /** Cached inverse label para queries inversas sin segunda lectura. */
  inverseType: InverseEdgeType;
  /** ISO-8601. */
  createdAt: string;
  /** Firebase Auth uid del creador. Puede ser 'system' para edges automatizados. */
  createdBy: string;
  /** Tenant scope — obligatorio. */
  tenantId: string;
  /** Project scope opcional (solo cuando ambos nodos viven en el mismo proyecto). */
  projectId?: string;
  /** Fuerza/confianza de la arista ∈ [0, 1]. Default 1 (pleno). Para integrar
   *  con el modelo de queso suizo: 1 - weight = tamaño del agujero. */
  weight?: number;
  /** Inicio de validez de la arista (ISO-8601). Opcional. */
  validFrom?: string;
  /** Fin de validez (ISO-8601). Posterior a validFrom si ambos están. */
  validUntil?: string;
  /** Función de decaimiento del peso con el tiempo. Default 'none'. */
  decayFn?: EdgeDecayFn;
  /** Mitad de vida del peso exponencial (ms). Solo aplica cuando decayFn='exp'. */
  decayHalfLifeMs?: number;
}

// ────────────────────────────────────────────────────────────────────────
// Helpers puros — testeables sin Firestore
// ────────────────────────────────────────────────────────────────────────

/**
 * Compute the content-addressed edge id. Idempotent: misma quintuple
 * (from, to, type, weight, validFrom, validUntil) → mismo id. Crear la
 * misma arista con peso distinto produce OTRO id — al actualizar el
 * peso de un control, las queries inversas ven la versión nueva y la
 * vieja se queda como huella histórica hasta que se reevaluate.
 */
export function computeEdgeId(
  fromNodeId: string,
  toNodeId: string,
  type: EdgeType,
  weight: number = 1,
  validFrom?: string,
  validUntil?: string,
): string {
  const canonical = `${fromNodeId}\x00${toNodeId}\x00${type}\x00${weight}\x00${validFrom ?? ''}\x00${validUntil ?? ''}`;
  return bytesToHex(sha256(new TextEncoder().encode(canonical))).slice(0, 32);
}

/**
 * Build a ZkEdge object given the minimum required fields. Pure function,
 * no I/O. The caller persists it via the persistence layer below.
 */
export function buildEdge(input: {
  fromNodeId: string;
  toNodeId: string;
  type: EdgeType;
  tenantId: string;
  createdBy: string;
  projectId?: string;
  /** Override `createdAt` — only for tests / deterministic seeding. */
  createdAt?: string;
  weight?: number;
  validFrom?: string;
  validUntil?: string;
  decayFn?: EdgeDecayFn;
  decayHalfLifeMs?: number;
}): ZkEdge {
  if (input.fromNodeId === input.toNodeId) {
    throw new EdgeValidationError('SELF_LOOP', input.fromNodeId, input.toNodeId, input.type);
  }
  if (!EDGE_TYPES.includes(input.type)) {
    throw new EdgeValidationError('UNKNOWN_TYPE', input.fromNodeId, input.toNodeId, input.type);
  }
  const weight = input.weight ?? 1;
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
    throw new EdgeValidationError('WEIGHT_OUT_OF_RANGE', input.fromNodeId, input.toNodeId, input.type);
  }
  if (input.validFrom && input.validUntil && input.validFrom > input.validUntil) {
    throw new EdgeValidationError('INVALID_VALIDITY', input.fromNodeId, input.toNodeId, input.type);
  }
  const decayFn: EdgeDecayFn = input.decayFn ?? 'none';
  return {
    id: computeEdgeId(input.fromNodeId, input.toNodeId, input.type, weight, input.validFrom, input.validUntil),
    fromNodeId: input.fromNodeId,
    toNodeId: input.toNodeId,
    type: input.type,
    inverseType: EDGE_INVERSES[input.type],
    createdAt: input.createdAt ?? new Date().toISOString(),
    createdBy: input.createdBy,
    tenantId: input.tenantId,
    projectId: input.projectId,
    weight,
    validFrom: input.validFrom,
    validUntil: input.validUntil,
    decayFn,
    decayHalfLifeMs: input.decayHalfLifeMs,
  };
}

/**
 * Peso EFECTIVO de la arista en el instante `now` (ms epoch).
 *
 *   - Antes de validFrom o después de validUntil: 0 (no aplica).
 *   - decayFn='none'   → weight base.
 *   - decayFn='linear'  → weight base * (1 - elapsed/total).
 *   - decayFn='exp'     → weight base * 0.5^(elapsed / halfLifeMs).
 *
 * El Asesor y el modelo de queso suizo (salud de barrera) consumen el
 * peso efectivo; el peso base sirve para auditoría ("cuánto pesaba
 * cuando se emitió").
 */
export function effectiveWeight(edge: ZkEdge, now: number): number {
  const w = edge.weight ?? 1;
  const fn: EdgeDecayFn = edge.decayFn ?? 'none';
  if (edge.validFrom && new Date(edge.validFrom).getTime() > now) return 0;
  if (edge.validUntil) {
    const end = new Date(edge.validUntil).getTime();
    if (now >= end) return 0;
    if (fn === 'linear') {
      const start = edge.validFrom ? new Date(edge.validFrom).getTime() : end - 1;
      const total = end - start;
      const elapsed = now - start;
      if (total <= 0) return w;
      const fraction = Math.max(0, 1 - elapsed / total);
      return w * fraction;
    }
    if (fn === 'exp') {
      const half = edge.decayHalfLifeMs;
      if (!half || half <= 0) return w;
      const elapsed = now - (edge.validFrom ? new Date(edge.validFrom).getTime() : now);
      return w * Math.pow(0.5, elapsed / half);
    }
  }
  return w;
}

// ────────────────────────────────────────────────────────────────────────
// Persistence layer (DI shape — caller injects the firestore adapter)
// ────────────────────────────────────────────────────────────────────────

/**
 * Minimal Firestore interface this layer needs. Lets tests inject a fake
 * map-backed store without booting Firebase Admin.
 */
export interface EdgeStore {
  /** Idempotent upsert. Caller already computed the edge id. */
  saveEdge(edge: ZkEdge): Promise<void>;
  /** Hard delete. */
  deleteEdgeById(id: string, tenantId: string): Promise<void>;
  /** Find all edges where `fromNodeId === nodeId`. */
  findOutgoing(nodeId: string, tenantId: string, type?: EdgeType): Promise<ZkEdge[]>;
  /** Find all edges where `toNodeId === nodeId`. */
  findIncoming(nodeId: string, tenantId: string, type?: EdgeType): Promise<ZkEdge[]>;
  /**
   * List a tenant's edges (capped) for tenant-wide maintenance callers.
   * Legacy edges may omit `projectId`, so this method intentionally does not
   * claim project isolation.
   */
  listByTenant(tenantId: string, limit?: number): Promise<ZkEdge[]>;
  /** List only edges stamped for one project (ordered by `createdAt DESC`). */
  listByProject?(
    tenantId: string,
    projectId: string,
    limit?: number,
    opts?: { afterCursor?: string },
  ): Promise<ZkEdge[]>;
}

export class EdgeValidationError extends Error {
  constructor(
    public readonly reason: 'SELF_LOOP' | 'UNKNOWN_TYPE' | 'BIDIRECTIONALITY_VIOLATION' | 'WEIGHT_OUT_OF_RANGE' | 'INVALID_VALIDITY',
    public readonly fromNodeId: string,
    public readonly toNodeId: string,
    public readonly type: string,
  ) {
    super(`Edge validation failed: ${reason} (${fromNodeId} -[${type}]→ ${toNodeId})`);
    this.name = 'EdgeValidationError';
  }
}

/**
 * Create an edge in the canonical direction. Idempotent: crear la misma
 * arista dos veces es un no-op (mismo content-addressed id).
 *
 * Bidireccionalidad obligatoria: este layer guarda SOLO la dirección
 * canónica. Las queries `getRelatedNodes(node)` usan
 * `findOutgoing(node) UNION findIncoming(node)` — la dirección inversa
 * NO se materializa como edge separado (evita doble escritura + posible
 * deriva).
 */
export async function createEdge(
  store: EdgeStore,
  input: {
    fromNodeId: string;
    toNodeId: string;
    type: EdgeType;
    tenantId: string;
    createdBy: string;
    projectId?: string;
    weight?: number;
    validFrom?: string;
    validUntil?: string;
    decayFn?: EdgeDecayFn;
    decayHalfLifeMs?: number;
  },
): Promise<ZkEdge> {
  const edge = buildEdge(input);
  await store.saveEdge(edge);
  return edge;
}

/**
 * Delete an edge in either direction. Encuentra el edge por (from, to, type)
 * Y por (to, from, inverseType) — ambos casos resuelven al mismo edge_id
 * vía content addressing, así un solo deleteById basta.
 */
export async function deleteEdge(
  store: EdgeStore,
  input: {
    /** Prefer the persisted id when deleting a weighted or time-bounded edge. */
    edgeId?: string;
    fromNodeId: string;
    toNodeId: string;
    type: EdgeType;
    tenantId: string;
    weight?: number;
    validFrom?: string;
    validUntil?: string;
  },
): Promise<void> {
  // The default id is only correct for the default edge (weight=1, no
  // validity bounds). Content addressing includes temporal/weight fields, so
  // callers deleting a customized edge must pass its persisted id or the same
  // identity fields used when it was created.
  const id = input.edgeId ?? computeEdgeId(
    input.fromNodeId,
    input.toNodeId,
    input.type,
    input.weight,
    input.validFrom,
    input.validUntil,
  );
  await store.deleteEdgeById(id, input.tenantId);
}

export interface RelatedNode {
  nodeId: string;
  /** Edge type seen from the SOURCE node's perspective. */
  via: EdgeType | InverseEdgeType;
  /** Direction: 'outgoing' (source → other) o 'incoming' (other → source). */
  direction: 'outgoing' | 'incoming';
  edge: ZkEdge;
}

/**
 * Find all nodes related to `nodeId` in either direction.
 *
 * Bidireccionalidad: incluimos outgoing (source → other con `type`) y
 * incoming (other → source con `type` desde el otro lado, que vemos como
 * `inverseType`).
 *
 * El optional `viaType` filtra: si quieres solo "qué EPP requiere este
 * riesgo", pasas type='requires' con `direction: 'outgoing'`.
 */
export async function getRelatedNodes(
  store: EdgeStore,
  nodeId: string,
  tenantId: string,
  opts: {
    viaType?: EdgeType;
    direction?: 'outgoing' | 'incoming' | 'both';
    /** Optional project fence; legacy unscoped edges remain compatible. */
    projectId?: string;
  } = {},
): Promise<RelatedNode[]> {
  const direction = opts.direction ?? 'both';
  const results: RelatedNode[] = [];

  if (direction === 'outgoing' || direction === 'both') {
    const out = await store.findOutgoing(nodeId, tenantId, opts.viaType);
    for (const e of out) {
      if (opts.projectId && e.projectId && e.projectId !== opts.projectId) continue;
      results.push({
        nodeId: e.toNodeId,
        via: e.type,
        direction: 'outgoing',
        edge: e,
      });
    }
  }

  if (direction === 'incoming' || direction === 'both') {
    const inc = await store.findIncoming(nodeId, tenantId, opts.viaType);
    for (const e of inc) {
      if (opts.projectId && e.projectId && e.projectId !== opts.projectId) continue;
      results.push({
        nodeId: e.fromNodeId,
        via: e.inverseType,
        direction: 'incoming',
        edge: e,
      });
    }
  }

  return results;
}

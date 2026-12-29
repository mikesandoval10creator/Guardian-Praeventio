// SPDX-License-Identifier: MIT
// PR F6-6a — Two-lane graphLayer classifier ("structural" | "event").
//
// ZERO IMPORTS leaf module (same pattern as `canonicalKindAlias.ts`):
// safe to import from client bundles, server routes, materializer, and
// migration registry without pulling `ALL_FAMILY_NODES` into the client.

export type GraphLayer = 'structural' | 'event';

/**
 * es-CL `NodeType` labels that represent long-lived anchor entities
 * (normas, riesgos IPER, controles, trabajadores, activos, EPP catálogo,
 * documentos, proyectos, zonas, contratistas, proveedores).
 */
export const STRUCTURAL_NODE_TYPES: ReadonlySet<string> = new Set([
  'Normativa',
  'Normativa Regional',
  'Riesgo',
  'Control',
  'Proyecto',
  'Zona de Seguridad',
  'Trabajador',
  'Máquina',
  'Activo',
  'EPP',
  'Documento',
  'Contratista',
  'Proveedor',
]);

/**
 * Catalog ID prefixes that always represent structural anchors rather than
 * point-in-time events/alerts/telemetry.
 */
export const STRUCTURAL_CANONICAL_PREFIXES = [
  'norma-',
  'site-',
  'asset-',
] as const;

/**
 * Explicit structural catalog IDs outside the prefixes above.
 */
export const STRUCTURAL_CANONICAL_IDS: ReadonlySet<string> = new Set([
  'engineering-control',
  'matriz-iper',
  'estandar-operacional',
  'procedimiento-trabajo-seguro',
  'instructivo-tarea',
  'plan-emergencia',
  'reglamento-interno-riohs',
  'politica-sst',
  'programa-prevencion',
  'acta-cphs',
  'comite-paritario-acta',
]);

function trimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  return s.length > 0 ? s : undefined;
}

export function isValidGraphLayer(value: unknown): value is GraphLayer {
  return value === 'structural' || value === 'event';
}

/**
 * Deterministically classifies a canonical `nodes` document into:
 * - `'structural'`: slow-changing anchor nodes that must never be evicted by
 *   high-volume event streams.
 * - `'event'`: operational events, alerts, crons, inspections, audits,
 *   telemetry, and point-in-time snapshots.
 *
 * When a catalog `canonicalKind`/`sourceType` is present, it takes precedence
 * over `type` so daily climate scans or EPP expiry events that materialize to
 * `type: 'Riesgo'` / `'EPP'` / `'Documento'` stay in the `'event'` lane.
 */
export function resolveGraphLayer(input: {
  type?: string | null;
  canonicalKind?: string | null;
  sourceType?: string | null;
}): GraphLayer {
  const kind = trimmed(input.canonicalKind) ?? trimmed(input.sourceType);
  if (kind) {
    if (STRUCTURAL_CANONICAL_IDS.has(kind)) return 'structural';
    if (STRUCTURAL_CANONICAL_PREFIXES.some((prefix) => kind.startsWith(prefix))) {
      return 'structural';
    }
    // Handles v5-migrated UI nodes where `canonicalKind` was seeded from the es-CL `NodeType`.
    if (STRUCTURAL_NODE_TYPES.has(kind)) return 'structural';
    return 'event';
  }
  const nodeType = trimmed(input.type);
  return nodeType && STRUCTURAL_NODE_TYPES.has(nodeType) ? 'structural' : 'event';
}

/**
 * PR F6-6b — Two-lane subscription budget (500 + 1500 = 2000 total).
 * Structural anchors stay protected from high-volume event eviction while
 * the unfiltered recent lane keeps legacy docs without `graphLayer` visible.
 */
export const TWO_LANE_STRUCTURAL_LIMIT = 500;
export const TWO_LANE_RECENT_LIMIT = 1500;

function updatedAtMs(value: string | undefined): number {
  if (typeof value !== 'string' || value.length === 0) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Merges structural anchor nodes and recent nodes deduplicating by `id`.
 * When a node appears in both lanes, the recent lane wins (fresher snapshot).
 * Sorted by `updatedAt` descending.
 */
export function mergeTwoLaneNodes<T extends { id: string; updatedAt?: string }>(
  structuralNodes: ReadonlyArray<T>,
  recentNodes: ReadonlyArray<T>,
): T[] {
  const byId = new Map<string, T>();
  for (const node of structuralNodes) {
    byId.set(node.id, node);
  }
  for (const node of recentNodes) {
    byId.set(node.id, node);
  }
  return Array.from(byId.values()).sort(
    (a, b) => updatedAtMs(b.updatedAt) - updatedAtMs(a.updatedAt),
  );
}

/**
 * Detects missing Firestore composite index errors so the structural lane can
 * degrade gracefully to the recent lane until indexes are deployed.
 */
export function isMissingIndexError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && code.toLowerCase().includes('failed-precondition')) {
    return true;
  }
  const message = (err as { message?: unknown }).message;
  if (typeof message === 'string') {
    const lower = message.toLowerCase();
    return lower.includes('requires an index') || lower.includes('failed-precondition');
  }
  return false;
}

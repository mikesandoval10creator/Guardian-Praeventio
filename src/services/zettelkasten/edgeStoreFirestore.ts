// Praeventio Guard — Firestore-backed EdgeStore adapter (shared).
//
// Extraído de `src/server/routes/horometro.ts` (2026-05-29) para que tanto
// ese router como el nuevo endpoint de backlinks (§ZK-1) compartan UNA
// materialización del `EdgeStore` (la interfaz DI de `edges.ts`) en vez de
// duplicarla. El store vive en `tenants/{tenantId}/zettelkasten_edges`.

import type { EdgeStore, EdgeType, ZkEdge } from './edges.js';

import type { Firestore, Query } from 'firebase-admin/firestore';

/** Canonical Firestore collection path for a tenant's edges. */
export const EDGE_PATH = (tid: string): string =>
  `tenants/${tid}/zettelkasten_edges`;

export interface EdgeListCursor {
  createdAt: string;
  id: string;
}

const CURSOR_SEP = '|';

/** Encode a composite edge cursor `<createdAt>|<id>`. */
export function encodeEdgeCursor(cursor: EdgeListCursor): string {
  return `${cursor.createdAt}${CURSOR_SEP}${cursor.id}`;
}

/**
 * Parse and validate a composite edge cursor `<createdAt>|<id>`.
 * Returns `null` if malformed (missing separator, invalid ISO timestamp, empty
 * id, extra separator, or whitespace). Never throws.
 */
export function decodeEdgeCursor(raw: string): EdgeListCursor | null {
  const sepIdx = raw.indexOf(CURSOR_SEP);
  if (sepIdx <= 0 || sepIdx === raw.length - 1) return null;
  const createdAt = raw.slice(0, sepIdx);
  const id = raw.slice(sepIdx + 1);
  if (!id || id.includes(CURSOR_SEP) || /\s/.test(id)) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(createdAt)) {
    return null;
  }
  if (Number.isNaN(Date.parse(createdAt))) return null;
  return { createdAt, id };
}

/** Build a Firestore-backed `EdgeStore` (the DI shape `edges.ts` expects). */
export function buildEdgeStore(db: Firestore): EdgeStore {
  return {
    async saveEdge(edge: ZkEdge) {
      // Replace the document instead of merging it. Optional edge fields are
      // mutable metadata (for example projectId and decay parameters) but are
      // deliberately excluded from the content-addressed id. A merge would
      // therefore preserve stale values when an idempotent upsert clears or
      // changes one of those fields, causing project leakage or wrong weights.
      const payload = Object.fromEntries(
        Object.entries(edge).filter(([, value]) => value !== undefined),
      );
      await db
        .collection(EDGE_PATH(edge.tenantId))
        .doc(edge.id)
        .set(payload);
    },
    async deleteEdgeById(id: string, tenantId: string) {
      await db.collection(EDGE_PATH(tenantId)).doc(id).delete();
    },
    async findOutgoing(nodeId: string, tenantId: string, type?: EdgeType) {
      let q: Query = db
        .collection(EDGE_PATH(tenantId))
        .where('fromNodeId', '==', nodeId);
      if (type) q = q.where('type', '==', type);
      const snap = await q.get();
      return snap.docs.map((d) => d.data() as ZkEdge);
    },
    async findIncoming(nodeId: string, tenantId: string, type?: EdgeType) {
      let q: Query = db
        .collection(EDGE_PATH(tenantId))
        .where('toNodeId', '==', nodeId);
      if (type) q = q.where('type', '==', type);
      const snap = await q.get();
      return snap.docs.map((d) => d.data() as ZkEdge);
    },
    async listByTenant(tenantId: string, limit?: number) {
      let q: Query = db.collection(EDGE_PATH(tenantId));
      if (typeof limit === 'number' && limit > 0) q = q.limit(limit);
      const snap = await q.get();
      return snap.docs.map((d) => d.data() as ZkEdge);
    },
    async listByProject(
      tenantId: string,
      projectId: string,
      limit?: number,
      opts?: { afterCursor?: string | EdgeListCursor },
    ) {
      // Ordered by (createdAt DESC, __name__ DESC) so cursor pagination is
      // deterministic across equal timestamps. Covered by the F5-4 composite
      // index (projectId ASC, createdAt DESC) on collectionGroup
      // `zettelkasten_edges` via Firestore's implicit `__name__` tiebreaker
      // matching the last orderBy direction (DESC).
      // Historical note (resolved in F6-9): previously this ordered only by
      // `createdAt DESC` and used `startAfter(createdAt)`, which silently
      // skipped tied-millisecond edges. Composite cursors (`createdAt|id` or
      // `{ createdAt, id }`) now pass both values to `startAfter`. Bare ISO
      // strings remain accepted for legacy callers (e.g. runCentralityRefresh
      // until F6-4) and still exclude equal timestamps.
      let q: Query = db
        .collection(EDGE_PATH(tenantId))
        .where('projectId', '==', projectId)
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc');
      if (opts?.afterCursor) {
        if (typeof opts.afterCursor === 'string') {
          const parsed = decodeEdgeCursor(opts.afterCursor);
          q = parsed
            ? q.startAfter(parsed.createdAt, parsed.id)
            : q.startAfter(opts.afterCursor);
        } else {
          q = q.startAfter(opts.afterCursor.createdAt, opts.afterCursor.id);
        }
      }
      if (typeof limit === 'number' && limit > 0) q = q.limit(limit);
      const snap = await q.get();
      return snap.docs.map((d) => {
        const data = d.data() as ZkEdge;
        return data.id ? data : { ...data, id: d.id };
      });
    },
  };
}

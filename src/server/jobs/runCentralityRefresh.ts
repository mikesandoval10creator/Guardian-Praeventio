// SPDX-License-Identifier: MIT
//
// runCentralityRefresh — daily job that materializes graph degree centrality
// (`degree` + `centralityScore`) onto canonical `nodes` documents so readers
// such as `zkRagContextBuilder` can rank hubs without scanning the full edge
// collection (PR F5-5).
//
// Pattern mirrors `runComplianceSnapshot.ts`:
//   • Iterates projects via `db.collection('projects').limit(projectLimit).get()`
//   • Reads each project's edges with `EdgeStore.listByProject` (cursor-paginated
//     since PR F5-4, ordered by `createdAt DESC`)
//   • Runs `computeDegreeCentrality(edges, nowMs)` and updates only nodes with
//     `degree > 0` at `canonicalNodePath({ tenantId, projectId, zkNodeId })`
//   • Isolated 0-degree nodes are intentionally NOT written (surfaced by
//     `findArchiveCandidates`)
//   • Idempotent: re-running overwrites `{ degree, centralityScore }` with the
//     same values (never accumulates)
//   • Best-effort: per-project and per-node failures log a warning and continue
//     without blocking writes or failing sibling projects
//
// Mounted inside POST /api/maintenance/run-daily-housekeeping (maintenance.ts).

import type { Firestore } from 'firebase-admin/firestore';
import { tracedAsync } from '../../services/observability/tracing.js';
import { logger } from '../../utils/logger.js';
import {
  computeDegreeCentrality,
  centralityScoreOf,
} from '../../services/zettelkasten/centrality.js';
import type { EdgeStore, ZkEdge } from '../../services/zettelkasten/edges.js';
import { buildEdgeStore } from '../../services/zettelkasten/edgeStoreFirestore.js';
import { canonicalNodePath } from '../../services/zettelkasten/canonical/materializer.js';
import type { NodeCentralityFields } from '../../services/zettelkasten/types.js';

// ── Defaults ─────────────────────────────────────────────────────────────────

export const DEFAULT_PROJECT_LIMIT = 500;
export const DEFAULT_EDGE_PAGE_SIZE = 500;
export const DEFAULT_MAX_EDGES_PER_PROJECT = 50_000;

// ── Types ────────────────────────────────────────────────────────────────────

export interface RunCentralityRefreshDeps {
  db: Firestore;
  /** Override clock for deterministic decay calculations in tests. */
  now?: () => Date;
  /** Max projects scanned per run. Default 500. */
  projectLimit?: number;
  /** Page size passed to `EdgeStore.listByProject`. Default 500. */
  edgePageSize?: number;
  /** Defensive ceiling of edges fetched per project. Default 50 000. */
  maxEdgesPerProject?: number;
  /** Optional DI override for tests. Defaults to `buildEdgeStore(db)`. */
  edgeStore?: EdgeStore;
}

export interface RunCentralityRefreshResult {
  /** Number of projects scanned. */
  projects: number;
  /** Canonical `nodes` documents updated with `{ degree, centralityScore }`. */
  updated: number;
  /** Edge endpoints whose canonical doc does not exist (skipped on NOT_FOUND). */
  missingNodes: number;
  /** Non-fatal project/node errors encountered during the run. */
  errors: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function isNotFoundError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (code === 5 || code === 'not-found') return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /no document to update|not[_\s-]?found/i.test(message);
}

async function listAllProjectEdges(
  edgeStore: EdgeStore,
  tenantId: string,
  projectId: string,
  edgePageSize: number,
  maxEdgesPerProject: number,
): Promise<ZkEdge[]> {
  if (!edgeStore.listByProject) {
    throw new Error('edgeStore.listByProject is required for runCentralityRefresh');
  }

  const edges: ZkEdge[] = [];
  const seenEdgeIds = new Set<string>();
  let afterCursor: string | undefined;

  while (edges.length < maxEdgesPerProject) {
    const batchLimit = Math.min(edgePageSize, maxEdgesPerProject - edges.length);
    const page = await edgeStore.listByProject(
      tenantId,
      projectId,
      batchLimit,
      afterCursor ? { afterCursor } : undefined,
    );
    if (page.length === 0) break;

    for (const edge of page) {
      if (seenEdgeIds.has(edge.id)) continue;
      seenEdgeIds.add(edge.id);
      edges.push(edge);
    }

    if (page.length < batchLimit) break;
    const nextCursor = page[page.length - 1]?.createdAt;
    if (!nextCursor || nextCursor === afterCursor) break;
    afterCursor = nextCursor;
  }

  return edges;
}

// ── Main job ─────────────────────────────────────────────────────────────────

/**
 * Materialize `degree` and `centralityScore` on canonical `nodes` documents
 * for every project.
 *
 * Per-project and per-node failures are non-fatal — they are logged and the
 * job continues with remaining nodes/projects.
 */
export async function runCentralityRefresh(
  deps: RunCentralityRefreshDeps,
): Promise<RunCentralityRefreshResult> {
  return tracedAsync(
    'job.centrality_refresh',
    {},
    () => runCentralityRefreshInner(deps),
  );
}

async function runCentralityRefreshInner(
  deps: RunCentralityRefreshDeps,
): Promise<RunCentralityRefreshResult> {
  const { db } = deps;
  const edgeStore = deps.edgeStore ?? buildEdgeStore(db);
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  const projectLimit = Math.max(1, Math.floor(deps.projectLimit ?? DEFAULT_PROJECT_LIMIT));
  const edgePageSize = Math.max(1, Math.floor(deps.edgePageSize ?? DEFAULT_EDGE_PAGE_SIZE));
  const maxEdgesPerProject = Math.max(
    1,
    Math.floor(deps.maxEdgesPerProject ?? DEFAULT_MAX_EDGES_PER_PROJECT),
  );

  const result: RunCentralityRefreshResult = {
    projects: 0,
    updated: 0,
    missingNodes: 0,
    errors: 0,
  };

  let projectsSnap;
  try {
    projectsSnap = await db.collection('projects').limit(projectLimit).get();
  } catch (err) {
    logger.warn?.('centrality_refresh.projects_query_failed', {
      err: String(err),
    });
    result.errors += 1;
    return result;
  }

  for (const projectDoc of projectsSnap.docs) {
    const projectId = projectDoc.id;
    result.projects += 1;

    const rawTenantId = (projectDoc.data() as { tenantId?: unknown } | undefined)?.tenantId;
    const tenantId =
      typeof rawTenantId === 'string' && rawTenantId.trim().length > 0
        ? rawTenantId.trim()
        : undefined;
    const edgeTenantId = tenantId ?? projectId;

    try {
      const edges = await listAllProjectEdges(
        edgeStore,
        edgeTenantId,
        projectId,
        edgePageSize,
        maxEdgesPerProject,
      );
      if (edges.length === 0) continue;

      const centralities = computeDegreeCentrality(edges, nowMs);
      for (const entry of centralities) {
        // Isolated 0-degree nodes are never written (surfaced by findArchiveCandidates).
        if (entry.degree <= 0) continue;

        const patch: Required<NodeCentralityFields> = {
          degree: entry.degree,
          centralityScore: centralityScoreOf(entry),
        };
        const docPath = canonicalNodePath({
          tenantId,
          projectId,
          zkNodeId: entry.nodeId,
        });

        try {
          await db.doc(docPath).update(patch);
          result.updated += 1;
        } catch (nodeErr) {
          if (isNotFoundError(nodeErr)) {
            // F6-6: not every node in a project lives at the canonical path. Engineering
            // controls use `eng_ctrl_{projectId}_{controlId}`, and older writers may have
            // used the raw node id. Try the direct id before counting it as missing, same
            // fallback the MCP adapter uses (zkFirebaseReadAdapter.resolveNodeSnapshot).
            let rescued = false;
            if (entry.nodeId && entry.nodeId !== docPath.replace(/^nodes\//, '')) {
              try {
                await db.doc(`nodes/${entry.nodeId}`).update(patch);
                result.updated += 1;
                rescued = true;
              } catch (directErr) {
                if (!isNotFoundError(directErr)) {
                  logger.warn?.('centrality_refresh.node_update_failed', {
                    projectId,
                    nodeId: entry.nodeId,
                    docPath: `nodes/${entry.nodeId}`,
                    err: String(directErr),
                  });
                  result.errors += 1;
                }
              }
            }
            if (rescued) continue;
            result.missingNodes += 1;
            continue;
          }
          logger.warn?.('centrality_refresh.node_update_failed', {
            projectId,
            nodeId: entry.nodeId,
            docPath,
            err: String(nodeErr),
          });
          result.errors += 1;
        }
      }
    } catch (err) {
      logger.warn?.('centrality_refresh.project_failed', {
        projectId,
        tenantId: edgeTenantId,
        err: String(err),
      });
      result.errors += 1;
    }
  }

  return result;
}

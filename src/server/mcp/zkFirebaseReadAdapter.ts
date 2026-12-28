/**
 * Firebase Admin SDK implementation of `ZkReadAdapter` for the MCP
 * stdio server entrypoint.
 *
 * Read-only by design — el server MCP NUNCA debe escribir al
 * Zettelkasten (la política está enforced upstream en `MCP_TOOLS` que
 * solo declara `zk.getNode` + `zk.listNodes` + `zk.expandSubgraph`).
 *
 * Schema asumido en Firestore (acordado con
 * `services/zettelkasten/canonical/materializer.ts`, alineado en PR F5-6):
 *
 *   nodes/{tenantId}_{projectId}_{zkNodeId} (colección canónica raíz `nodes`)
 *     - id, type, title, description, tags[], connections[],
 *       severity?, projectId?, tenantId, metadata{},
 *       degree?, centralityScore?
 *
 * Aislamiento multi-tenant:
 *   Todas las consultas a la colección compartida `nodes` filtran
 *   explícitamente por `tenantId` y verifican coincidencia estricta de
 *   `data.tenantId === tenantId` antes de devolver un documento.
 *
 * Tenant scope:
 *   El caller del adapter (entrypoint) debe filtrar `listAccessibleTenants`
 *   contra una whitelist de tenants accesibles para el servicio MCP
 *   (claim del token de servicio o env var). Sin filtro upstream, este
 *   adapter NO debería usarse en prod — devuelve todos los tenants
 *   visibles para la cuenta del Admin SDK.
 */

import type { ZkNodeRef, ZkReadAdapter } from '../../services/mcp/zettelkastenServer.js';
import type { NodeCentralityFields } from '../../services/zettelkasten/types.js';

export type ZkFirebaseNodeRef = ZkNodeRef & NodeCentralityFields;

export type ZkFirebaseReadAdapter = Omit<
  ZkReadAdapter,
  'getNode' | 'listNodes' | 'expandSubgraph'
> & {
  getNode(tenantId: string, nodeId: string): Promise<ZkFirebaseNodeRef | null>;
  listNodes(
    tenantId: string,
    filter: { projectId?: string; type?: string; severity?: string; limit?: number },
  ): Promise<ZkFirebaseNodeRef[]>;
  expandSubgraph(
    tenantId: string,
    rootNodeId: string,
    depth: number,
    projectId?: string,
  ): Promise<ZkFirebaseNodeRef[]>;
};

/**
 * Tipo estructural minimalista de Firestore Admin que necesitamos.
 * NO importamos `firebase-admin` aquí — el entrypoint provee el
 * Firestore instance via constructor (lo cual permite testing con
 * mocks puros sin tocar el SDK real).
 */
export interface AdminFirestoreLike {
  collection(path: string): AdminCollectionLike;
}

export interface AdminCollectionLike {
  doc(id: string): AdminDocLike;
  where(field: string, op: string, value: unknown): AdminQueryLike;
  limit(n: number): AdminQueryLike;
  get(): Promise<AdminQuerySnapshot>;
  listDocuments?(): Promise<AdminDocLike[]>;
}

export interface AdminQueryLike {
  where(field: string, op: string, value: unknown): AdminQueryLike;
  limit(n: number): AdminQueryLike;
  get(): Promise<AdminQuerySnapshot>;
}

export interface AdminDocLike {
  id: string;
  get(): Promise<AdminDocSnapshot>;
  collection(path: string): AdminCollectionLike;
}

export interface AdminQuerySnapshot {
  docs: AdminDocSnapshot[];
}

export interface AdminDocSnapshot {
  id: string;
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface ZkFirebaseAdapterConfig {
  firestore: AdminFirestoreLike;
  /** Tenants accesibles para este servidor MCP. Default: vacío
   *  (el caller DEBE poblar a través de claim o whitelist). */
  accessibleTenants: ReadonlyArray<string>;
  /** Hard cap de lecturas y nodos encolados del BFS, incluidos ausentes. Default 200. */
  maxSubgraphNodes?: number;
  /** Hard cap del listNodes. Default 100. */
  maxListNodes?: number;
}

const DEFAULT_MAX_SUBGRAPH = 200;
const DEFAULT_MAX_LIST = 100;
const UTF8_ENCODER = new TextEncoder();

function encodeCanonicalSegment(value: string): string {
  return encodeURIComponent(value).replaceAll('_', '%5F');
}

/**
 * Canonical doc ID in top-level `nodes`, mirroring `canonicalNodePath`
 * (`services/zettelkasten/canonical/materializer.ts`) without dragging
 * node-type registries into the standalone MCP bundle.
 */
export function canonicalNodeDocId(
  tenantId: string,
  projectId: string,
  zkNodeId: string,
): string {
  return `${encodeCanonicalSegment(tenantId)}_${encodeCanonicalSegment(projectId)}_${encodeCanonicalSegment(zkNodeId)}`;
}

// Connections may also be URI references. Only Firestore document IDs
// can be used for reads within the canonical `nodes` collection.
function isFirestoreNodeId(value: string): boolean {
  return value.length > 0
    && !value.includes('/')
    && value !== '.' && value !== '..'
    && !/^__.*__$/.test(value)
    && !/[\uD800-\uDFFF]/u.test(value)
    && UTF8_ENCODER.encode(value).byteLength <= 1500;
}

function matchesTenant(
  data: Record<string, unknown> | undefined,
  tenantId: string,
): boolean {
  return typeof data?.tenantId === 'string' && data.tenantId === tenantId;
}

/**
 * Construye el adapter read-only contra Firestore Admin.
 * NUNCA implementa write — el server MCP es por contrato read-only.
 */
export function createZkFirebaseReadAdapter(
  config: ZkFirebaseAdapterConfig,
): ZkFirebaseReadAdapter {
  const tenants = Array.from(new Set(config.accessibleTenants ?? []));
  const maxSubgraph = config.maxSubgraphNodes ?? DEFAULT_MAX_SUBGRAPH;
  const rawMaxList = config.maxListNodes;
  const maxList = typeof rawMaxList === 'number' && Number.isFinite(rawMaxList)
    ? Math.max(1, Math.floor(rawMaxList))
    : DEFAULT_MAX_LIST;

  function assertTenantAllowed(tenantId: string): void {
    if (!tenants.includes(tenantId)) {
      throw new Error(
        `zkFirebase: tenant '${tenantId}' not in accessible list. Caller must reject upstream.`,
      );
    }
  }

  function nodesCollection(): AdminCollectionLike {
    // Colección canónica raíz `nodes` (PR F5-6): contiene canonicalKind y
    // degree/centralityScore materializados por runCentralityRefresh (PR F5-5).
    return config.firestore.collection('nodes');
  }

  function snapshotToNode(snap: AdminDocSnapshot): ZkFirebaseNodeRef {
    const data = snap.data() ?? {};
    const degree =
      typeof data.degree === 'number' && Number.isFinite(data.degree)
        ? data.degree
        : undefined;
    const centralityScore =
      typeof data.centralityScore === 'number' && Number.isFinite(data.centralityScore)
        ? data.centralityScore
        : undefined;
    return {
      id: typeof data.id === 'string' && data.id.length > 0 ? data.id : snap.id,
      type: String(data.type ?? 'UNKNOWN'),
      title: String(data.title ?? ''),
      description: String(data.description ?? ''),
      tags: Array.isArray(data.tags) ? (data.tags as string[]) : [],
      connections: Array.isArray(data.connections)
        ? data.connections.filter(
          (value: unknown): value is string => typeof value === 'string',
        )
        : [],
      severity:
        typeof data.severity === 'string'
          ? (data.severity as string)
          : undefined,
      projectId:
        typeof data.projectId === 'string'
          ? (data.projectId as string)
          : undefined,
      tenantId:
        typeof data.tenantId === 'string'
          ? (data.tenantId as string)
          : undefined,
      metadata:
        data.metadata && typeof data.metadata === 'object'
          ? (data.metadata as Record<string, unknown>)
          : undefined,
      ...(degree !== undefined ? { degree } : {}),
      ...(centralityScore !== undefined ? { centralityScore } : {}),
    };
  }

  async function resolveNodeSnapshot(
    tenantId: string,
    nodeId: string,
    projectId?: string,
  ): Promise<AdminDocSnapshot | null> {
    const col = nodesCollection();
    if (projectId !== undefined) {
      const canonId = canonicalNodeDocId(tenantId, projectId, nodeId);
      const canonSnap = await col.doc(canonId).get();
      if (canonSnap.exists && matchesTenant(canonSnap.data(), tenantId)) {
        return canonSnap;
      }
      if (canonId !== nodeId) {
        const directSnap = await col.doc(nodeId).get();
        if (directSnap.exists && matchesTenant(directSnap.data(), tenantId)) {
          return directSnap;
        }
      }
      return null;
    }

    const direct = await col.doc(nodeId).get();
    if (direct.exists && matchesTenant(direct.data(), tenantId)) {
      return direct;
    }
    const q = await col
      .where('tenantId', '==', tenantId)
      .where('id', '==', nodeId)
      .limit(1)
      .get();
    const matched = q.docs.find((d) => matchesTenant(d.data(), tenantId));
    return matched ?? null;
  }

  return {
    async listAccessibleTenants() {
      return tenants.slice();
    },

    async getNode(tenantId, nodeId) {
      assertTenantAllowed(tenantId);
      if (!isFirestoreNodeId(nodeId)) throw new Error('zkFirebase: invalid node ID');
      const snap = await resolveNodeSnapshot(tenantId, nodeId);
      if (!snap) return null;
      return snapshotToNode(snap);
    },

    async listNodes(tenantId, filter) {
      assertTenantAllowed(tenantId);
      // Enforcement multi-tenant obligatorio en la colección compartida `nodes`.
      let q: AdminQueryLike = nodesCollection().where('tenantId', '==', tenantId);
      if (filter.projectId) q = q.where('projectId', '==', filter.projectId);
      if (filter.type) q = q.where('type', '==', filter.type);
      if (filter.severity) q = q.where('severity', '==', filter.severity);
      const rawLimit = filter.limit;
      const lim = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.min(maxList, Math.max(1, Math.floor(rawLimit)))
        : maxList;
      q = q.limit(lim);
      const result = await q.get();
      return result.docs
        .filter((d) => matchesTenant(d.data(), tenantId))
        .map(snapshotToNode);
    },

    async expandSubgraph(tenantId, rootNodeId, depth, projectId) {
      assertTenantAllowed(tenantId);
      if (!isFirestoreNodeId(rootNodeId)) throw new Error('zkFirebase: invalid node ID');
      const cappedDepth = Math.max(0, Math.min(depth, 5));
      const visited = new Map<string, ZkFirebaseNodeRef>();
      const queue: Array<{ id: string; depthLeft: number }> = [
        { id: rootNodeId, depthLeft: cappedDepth },
      ];
      const scheduled = new Set<string>([rootNodeId]);
      let cursor = 0;

      // Missing documents also cost a Firestore read. Bound work by scheduled
      // references, rather than successful results, and never retry a missing id.
      while (cursor < queue.length && cursor < maxSubgraph) {
        const { id, depthLeft } = queue[cursor++];

        const snap = await resolveNodeSnapshot(tenantId, id, projectId);
        if (!snap) continue;
        const node = snapshotToNode(snap);
        if (projectId !== undefined && node.projectId !== projectId) continue;
        visited.set(id, node);

        if (depthLeft > 0) {
          for (const connId of node.connections) {
            if (!isFirestoreNodeId(connId)) continue;
            if (scheduled.size >= maxSubgraph) break;
            if (!scheduled.has(connId)) {
              scheduled.add(connId);
              queue.push({ id: connId, depthLeft: depthLeft - 1 });
            }
          }
        }
      }

      return Array.from(visited.values());
    },
  };
}

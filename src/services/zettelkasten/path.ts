// Praeventio Guard — [P1][Mejora-ZK] Camino de razonamiento explicable.
//
// Ticket 3a4aa66d-73fe-81f4-9ff8-fa922905d0c4: el grafo ZK no expone
// helpers de path traversal. Sin un findShortestPath BFS/DFS, la
// explicabilidad de recomendaciones (recommendationExplainer.ts) tiene
// que enlazar "evidencia → recomendación" ad-hoc; no puede mostrar la
// cadena causal real que une la causa con la conclusión.
//
// Este módulo agrega dos helpers puros sobre el grafo (nodos + aristas):
//   - findShortestPath   : BFS que retorna el primer camino entre
//                           fromId y toId (lista de nodeIds).
//   - findPathToAny      : BFS al primer nodo que pertenezca a un set
//                           de candidatos (uso típico: explicabilidad
//                           contra un set de evidencias).
//   - neighbors           : aristas salientes (closed form para tests).
//
// 100% determinístico. Sin IO. Sin LLM. Sin acceso a Firestore —
// el caller trae los nodos/edges en memoria. Esto permite tests
// puros con fixtures pequeños sin tocar el store.

import type { ZkEdge } from "./edges.js";
import { effectiveWeight } from "./edges.js";

/** Minimal node shape for path operations. ZkNodeRef is the real
 *  interface; this is the smallest subset we need for traversal. */
export interface PathNode {
  id: string;
}

/** Outgoing edges from a single node, used to walk the graph.
 *
 * Edges whose `effectiveWeight(edge, now) === 0` (expired / inactive) are
 * excluded, so BFS only traverses "live" edges. `now` defaults to `Date.now()`
 * so callers that omit it get current-time semantics.
 */
export function neighbors<T extends PathNode>(
  nodes: ReadonlyArray<T>,
  edges: ReadonlyArray<ZkEdge>,
  nodeId: string,
  now: number = Date.now(),
): Set<string> {
  const out = new Set<string>();
  const nodeIds = new Set(nodes.map((n) => n.id));
  // Only edges originating from nodeId and pointing to nodes that exist
  // in `nodes` (skip stale edges pointing at deleted nodes), and only
  // edges that are effective (weight > 0) at `now`.
  for (const e of edges) {
    if (e.fromNodeId === nodeId && effectiveWeight(e, now) > 0 && nodeIds.has(e.toNodeId)) {
      out.add(e.toNodeId);
    }
  }
  return out;
}

/**
 * BFS shortest path between two node ids. Returns the list of node ids
 * (including both endpoints) or null if no path exists. Deterministic:
 * when multiple shortest paths exist, returns the one discovered first
 * via FIFO — the underlying BFS order matches the lexicographic order
 * of the edges array (stable insertion order from Firestore stream).
 *
 * Caller is responsible for sanity: `edges` may include references
 * to nodes absent from `nodes`; such dangling edges are ignored at
 * neighbor expansion time.
 */
export function findShortestPath<T extends PathNode>(
  nodes: ReadonlyArray<T>,
  edges: ReadonlyArray<ZkEdge>,
  fromId: string,
  toId: string,
): string[] | null {
  if (fromId === toId) return [fromId];
  const visited = new Set<string>([fromId]);
  // Each entry: [nodeId, path so far].
  const queue: Array<[string, string[]]> = [[fromId, [fromId]]];
  let head = 0;
  while (head < queue.length) {
    const [current, path] = queue[head++];
    for (const next of neighbors(nodes, edges, current)) {
      if (visited.has(next)) continue;
      const newPath = [...path, next];
      if (next === toId) return newPath;
      visited.add(next);
      queue.push([next, newPath]);
    }
  }
  return null;
}

/**
 * BFS shortest path from fromId to ANY node in targetIds. Returns the
 * matching node + the path that reached it, or null if no target is
 * reachable. Used by the explainability layer to locate the closest
 * supporting evidence for a recommendation when several candidates
 * exist.
 */
export function findPathToAny<T extends PathNode>(
  nodes: ReadonlyArray<T>,
  edges: ReadonlyArray<ZkEdge>,
  fromId: string,
  targetIds: ReadonlySet<string>,
): { target: string; path: string[] } | null {
  if (targetIds.size === 0) return null;
  if (targetIds.has(fromId)) return { target: fromId, path: [fromId] };
  const visited = new Set<string>([fromId]);
  const queue: Array<[string, string[]]> = [[fromId, [fromId]]];
  let head = 0;
  while (head < queue.length) {
    const [current, path] = queue[head++];
    for (const next of neighbors(nodes, edges, current)) {
      if (visited.has(next)) continue;
      const newPath = [...path, next];
      if (targetIds.has(next)) return { target: next, path: newPath };
      visited.add(next);
      queue.push([next, newPath]);
    }
  }
  return null;
}

/**
 * Slice of nodes reachable from `fromId` within `maxDepth` hops
 * (inclusive of the start node). Useful for "explaining which subgraph
 * connects this recommendation to its evidence cluster" — bounded BFS.
 */
export function reachableWithin<T extends PathNode>(
  nodes: ReadonlyArray<T>,
  edges: ReadonlyArray<ZkEdge>,
  fromId: string,
  maxDepth: number,
): Set<string> {
  const reached = new Set<string>([fromId]);
  let frontier = new Set<string>([fromId]);
  for (let depth = 0; depth < maxDepth; depth++) {
    const next = new Set<string>();
    for (const nodeId of frontier) {
      for (const neighbor of neighbors(nodes, edges, nodeId)) {
        if (!reached.has(neighbor)) {
          reached.add(neighbor);
          next.add(neighbor);
        }
      }
    }
    if (next.size === 0) break;
    frontier = next;
  }
  return reached;
}

export const CAUSAL_EDGE_TYPES = [
  "mitigates",
  "causes",
  "precedes",
  "derived_from",
  "physical_proximity",
] as const;
export const CAUSAL_EDGE_TYPE_SET: ReadonlySet<string> = new Set(CAUSAL_EDGE_TYPES);

export interface NeighborhoodLink {
  source: string;
  target: string;
  type?: string;
}

export interface NeighborhoodResult {
  nodeIds: Set<string>;
  depths: Map<string, number>;
  truncated: boolean;
}

export interface NeighborhoodOptions {
  maxDepth?: number;
  maxNodes?: number;
  direction?: "both" | "outgoing" | "incoming";
  edgeTypes?: ReadonlyArray<string>;
}

export interface CausalChainStep {
  from: string;
  to: string;
  edgeType: string;
  direction: "outgoing" | "incoming";
}

export interface CausalChain {
  nodeIds: string[];
  steps: CausalChainStep[];
  depth: number;
}

export interface CausalChainOptions {
  maxDepth?: number;
  maxNodes?: number;
  direction?: "both" | "outgoing" | "incoming";
  edgeTypes?: ReadonlyArray<string>;
  maxChains?: number;
}

export const DEFAULT_NEIGHBORHOOD_MAX_DEPTH = 2;
export const DEFAULT_NEIGHBORHOOD_MAX_NODES = 250;
export const DEFAULT_CAUSAL_CHAIN_MAX_DEPTH = 3;
export const DEFAULT_CAUSAL_CHAIN_MAX_CHAINS = 25;

/**
 * Bounded O(V + E) BFS neighborhood extraction around `centerId`.
 * Ignores dangling edges (endpoints outside `nodeIds`) and self-loops.
 * Reports `truncated: true` when an unvisited neighbor within `maxDepth`
 * could not be included because `maxNodes` was reached.
 */
export function extractNeighborhood(
  nodeIds: Iterable<string>,
  links: ReadonlyArray<NeighborhoodLink>,
  centerId: string,
  options?: NeighborhoodOptions,
): NeighborhoodResult {
  const validIds = nodeIds instanceof Set ? nodeIds : new Set(nodeIds);
  if (!validIds.has(centerId)) {
    return { nodeIds: new Set(), depths: new Map(), truncated: false };
  }

  const maxDepth = Math.max(0, Math.floor(options?.maxDepth ?? DEFAULT_NEIGHBORHOOD_MAX_DEPTH));
  const maxNodes = Math.max(1, Math.floor(options?.maxNodes ?? DEFAULT_NEIGHBORHOOD_MAX_NODES));
  const direction = options?.direction ?? "both";
  const allowedTypes = options?.edgeTypes ? new Set(options.edgeTypes) : null;

  const adj = new Map<string, string[]>();
  const pushAdj = (from: string, to: string) => {
    const list = adj.get(from);
    if (list) list.push(to);
    else adj.set(from, [to]);
  };

  for (const link of links) {
    const { source, target, type } = link;
    if (source === target || !validIds.has(source) || !validIds.has(target)) continue;
    if (allowedTypes && (!type || !allowedTypes.has(type))) continue;
    if (direction === "outgoing" || direction === "both") {
      pushAdj(source, target);
    }
    if (direction === "incoming" || direction === "both") {
      pushAdj(target, source);
    }
  }

  const visited = new Set<string>([centerId]);
  const depths = new Map<string, number>([[centerId, 0]]);
  const queue: Array<[string, number]> = [[centerId, 0]];
  let head = 0;
  let truncated = false;

  while (head < queue.length && !truncated) {
    const [current, depth] = queue[head++];
    if (depth >= maxDepth) continue;
    const nextList = adj.get(current);
    if (!nextList) continue;
    for (const next of nextList) {
      if (visited.has(next)) continue;
      if (visited.size >= maxNodes) {
        truncated = true;
        break;
      }
      visited.add(next);
      depths.set(next, depth + 1);
      queue.push([next, depth + 1]);
    }
  }

  return { nodeIds: visited, depths, truncated };
}

/**
 * Convenience wrapper over `extractNeighborhood` for `ZkEdge[]` collections.
 * Filters out expired / inactive edges (`effectiveWeight(edge, now) <= 0`).
 */
export function extractZkNeighborhood<T extends PathNode>(
  nodes: ReadonlyArray<T>,
  edges: ReadonlyArray<ZkEdge>,
  centerId: string,
  options?: NeighborhoodOptions & { now?: number },
): NeighborhoodResult {
  const now = options?.now ?? Date.now();
  const activeLinks: NeighborhoodLink[] = [];
  for (const e of edges) {
    if (effectiveWeight(e, now) > 0) {
      activeLinks.push({ source: e.fromNodeId, target: e.toNodeId, type: e.type });
    }
  }
  return extractNeighborhood(
    nodes.map((n) => n.id),
    activeLinks,
    centerId,
    options,
  );
}

/**
 * Extract bounded, deterministic causal chains rooted at `centerId`
 * (e.g. control --mitigates--> risk --causes--> incident <--derived_from-- lesson).
 * Pure, zero-IO, acyclic at path level.
 */
export function extractCausalChains(
  nodeIds: Iterable<string>,
  links: ReadonlyArray<NeighborhoodLink>,
  centerId: string,
  options?: CausalChainOptions,
): CausalChain[] {
  const validIds = nodeIds instanceof Set ? nodeIds : new Set(nodeIds);
  if (!validIds.has(centerId)) return [];

  const maxDepth = Math.max(0, Math.floor(options?.maxDepth ?? DEFAULT_CAUSAL_CHAIN_MAX_DEPTH));
  const maxNodes = Math.max(1, Math.floor(options?.maxNodes ?? DEFAULT_NEIGHBORHOOD_MAX_NODES));
  const maxChains = Math.max(1, Math.floor(options?.maxChains ?? DEFAULT_CAUSAL_CHAIN_MAX_CHAINS));
  const direction = options?.direction ?? "both";
  const allowedTypes = new Set(options?.edgeTypes ?? CAUSAL_EDGE_TYPES);

  if (maxDepth === 0 || allowedTypes.size === 0) return [];

  interface AdjStep {
    to: string;
    edgeType: string;
    direction: "outgoing" | "incoming";
  }

  const adj = new Map<string, AdjStep[]>();
  const pushAdj = (from: string, step: AdjStep) => {
    const list = adj.get(from);
    if (list) list.push(step);
    else adj.set(from, [step]);
  };

  for (const link of links) {
    const { source, target, type } = link;
    if (source === target || !validIds.has(source) || !validIds.has(target)) continue;
    if (!type || !allowedTypes.has(type)) continue;
    if (direction === "outgoing" || direction === "both") {
      pushAdj(source, { to: target, edgeType: type, direction: "outgoing" });
    }
    if (direction === "incoming" || direction === "both") {
      pushAdj(target, { to: source, edgeType: type, direction: "incoming" });
    }
  }

  const visitedNodes = new Set<string>([centerId]);
  const chains: CausalChain[] = [];
  // BFS queue entries: [pathNodeIds, pathSteps].
  const queue: Array<[string[], CausalChainStep[]]> = [[[centerId], []]];
  let head = 0;

  while (head < queue.length) {
    const [pathNodes, pathSteps] = queue[head++];
    const current = pathNodes[pathNodes.length - 1];
    let extended = false;

    if (pathSteps.length < maxDepth) {
      const nextSteps = adj.get(current) ?? [];
      for (const step of nextSteps) {
        if (pathNodes.includes(step.to)) continue;
        if (!visitedNodes.has(step.to) && visitedNodes.size >= maxNodes) continue;
        visitedNodes.add(step.to);
        extended = true;
        queue.push([
          [...pathNodes, step.to],
          [
            ...pathSteps,
            {
              from: current,
              to: step.to,
              edgeType: step.edgeType,
              direction: step.direction,
            },
          ],
        ]);
      }
    }

    if (!extended && pathSteps.length > 0) {
      chains.push({
        nodeIds: pathNodes,
        steps: pathSteps,
        depth: pathSteps.length,
      });
    }
  }

  chains.sort(
    (a, b) =>
      b.depth - a.depth ||
      a.nodeIds.join(">").localeCompare(b.nodeIds.join(">")),
  );
  return chains.slice(0, maxChains);
}

/**
 * Convenience wrapper over `extractCausalChains` for `ZkEdge[]` collections.
 * Filters out expired / inactive edges (`effectiveWeight(edge, now) <= 0`).
 */
export function extractZkCausalChains<T extends PathNode>(
  nodes: ReadonlyArray<T>,
  edges: ReadonlyArray<ZkEdge>,
  centerId: string,
  options?: CausalChainOptions & { now?: number },
): CausalChain[] {
  const now = options?.now ?? Date.now();
  const activeLinks: NeighborhoodLink[] = [];
  for (const e of edges) {
    if (effectiveWeight(e, now) > 0) {
      activeLinks.push({ source: e.fromNodeId, target: e.toNodeId, type: e.type });
    }
  }
  return extractCausalChains(
    nodes.map((n) => n.id),
    activeLinks,
    centerId,
    options,
  );
}

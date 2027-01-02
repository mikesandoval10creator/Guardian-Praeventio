// SPDX-License-Identifier: MIT
// §6-bis — Artemis ZK Test Map (Zettelkasten as E2E smoke & causal-chain test index).
//
// Pure deterministic builder that joins Zettelkasten catalog `consumerHints`
// with page-level `*-zk-summary` and `*-zk-action-*` `data-testid` anchors so
// Artemis can derive smoke-test targets and Z5 causal-chain E2E routes
// directly from the graph without maintaining a hand-written list of 340 pages.

export interface ZkCatalogNodeRef {
  readonly id: string;
  readonly consumerHints: readonly string[];
  readonly producerHint?: string;
  readonly source?: string;
}

export interface PageTestIdIndex {
  readonly pageFile: string;
  readonly summaryTestIds: readonly string[];
  readonly actionTestIds: readonly string[];
}

export interface ArtemisSmokeTarget {
  readonly pageFile: string;
  readonly summaryTestIds: readonly string[];
  readonly actionTestIds: readonly string[];
  readonly actionable: boolean;
  readonly nodeIds: readonly string[];
}

export interface ArtemisNodeRouteEntry {
  readonly nodeId: string;
  readonly pageFile: string;
  readonly summaryTestIds: readonly string[];
  readonly actionTestIds: readonly string[];
}

export interface ArtemisZkTestMap {
  readonly totalCatalogNodes: number;
  readonly mappedPageCount: number;
  readonly actionablePageCount: number;
  readonly mappedNodeCount: number;
  readonly pages: readonly ArtemisSmokeTarget[];
  readonly nodeIndex: readonly ArtemisNodeRouteEntry[];
}

const SUMMARY_TESTID_RE = /data-testid\s*=\s*["']([a-z0-9-]+-zk-summary)["']/g;
const ACTION_TESTID_RE = /data-testid\s*=\s*["']([a-z0-9-]+-zk-action-[a-z0-9-]+)["']/g;
const PAGE_HINT_RE = /^src\/pages\/[^/]+\.tsx$/;

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/**
 * Extracts `*-zk-summary` and `*-zk-action-*` `data-testid` anchors from TSX source.
 */
export function extractZkTestIdsFromSource(source: string): {
  summaryTestIds: string[];
  actionTestIds: string[];
} {
  const summaries: string[] = [];
  const actions: string[] = [];

  for (const match of source.matchAll(SUMMARY_TESTID_RE)) {
    if (match[1]) summaries.push(match[1]);
  }
  for (const match of source.matchAll(ACTION_TESTID_RE)) {
    if (match[1]) actions.push(match[1]);
  }

  return {
    summaryTestIds: uniqueSorted(summaries),
    actionTestIds: uniqueSorted(actions),
  };
}

/**
 * Joins ZK catalog nodes (`consumerHints`) with scanned page `data-testid` indexes
 * into a deterministic Artemis test map (per-page smoke targets + node-to-page index).
 */
export function buildArtemisZkTestMap(
  nodes: readonly ZkCatalogNodeRef[],
  pageIndexes: readonly PageTestIdIndex[],
): ArtemisZkTestMap {
  const indexByPage = new Map<string, PageTestIdIndex>();
  for (const idx of pageIndexes) {
    indexByPage.set(idx.pageFile, {
      pageFile: idx.pageFile,
      summaryTestIds: uniqueSorted(idx.summaryTestIds),
      actionTestIds: uniqueSorted(idx.actionTestIds),
    });
  }

  const nodeIdsByPage = new Map<string, Set<string>>();
  const nodeIndex: ArtemisNodeRouteEntry[] = [];
  const mappedNodeIds = new Set<string>();

  for (const node of nodes) {
    for (const hint of node.consumerHints) {
      if (!PAGE_HINT_RE.test(hint)) continue;
      const pageIdx = indexByPage.get(hint);
      if (!pageIdx || (pageIdx.summaryTestIds.length === 0 && pageIdx.actionTestIds.length === 0)) {
        continue;
      }

      let set = nodeIdsByPage.get(hint);
      if (!set) {
        set = new Set<string>();
        nodeIdsByPage.set(hint, set);
      }
      set.add(node.id);
      mappedNodeIds.add(node.id);

      nodeIndex.push({
        nodeId: node.id,
        pageFile: hint,
        summaryTestIds: pageIdx.summaryTestIds,
        actionTestIds: pageIdx.actionTestIds,
      });
    }
  }

  const pages: ArtemisSmokeTarget[] = [...nodeIdsByPage.entries()]
    .map(([pageFile, nodeSet]) => {
      const idx = indexByPage.get(pageFile)!;
      return {
        pageFile,
        summaryTestIds: idx.summaryTestIds,
        actionTestIds: idx.actionTestIds,
        actionable: idx.actionTestIds.length > 0,
        nodeIds: uniqueSorted(nodeSet),
      };
    })
    .sort((a, b) => a.pageFile.localeCompare(b.pageFile));

  nodeIndex.sort((a, b) => {
    const byNode = a.nodeId.localeCompare(b.nodeId);
    return byNode !== 0 ? byNode : a.pageFile.localeCompare(b.pageFile);
  });

  const actionablePageCount = pages.filter((p) => p.actionable).length;

  return {
    totalCatalogNodes: nodes.length,
    mappedPageCount: pages.length,
    actionablePageCount,
    mappedNodeCount: mappedNodeIds.size,
    pages,
    nodeIndex,
  };
}

/**
 * Given an ordered list of ZK node IDs from a Z5 causal neighborhood query
 * (`POST /api/zettelkasten/neighborhood`), derives the deduplicated list of
 * Artemis smoke targets preserving causal-chain traversal order.
 */
export function deriveCausalSmokePlan(
  neighborhoodNodeIds: readonly string[],
  map: ArtemisZkTestMap,
): ArtemisSmokeTarget[] {
  const pageByFile = new Map<string, ArtemisSmokeTarget>();
  for (const page of map.pages) {
    pageByFile.set(page.pageFile, page);
  }

  const pagesByNode = new Map<string, string[]>();
  for (const entry of map.nodeIndex) {
    const list = pagesByNode.get(entry.nodeId);
    if (list) list.push(entry.pageFile);
    else pagesByNode.set(entry.nodeId, [entry.pageFile]);
  }

  const seenPages = new Set<string>();
  const orderedTargets: ArtemisSmokeTarget[] = [];

  for (const nodeId of neighborhoodNodeIds) {
    const matchingPages = pagesByNode.get(nodeId) ?? [];
    for (const pageFile of matchingPages) {
      if (seenPages.has(pageFile)) continue;
      const target = pageByFile.get(pageFile);
      if (!target) continue;
      seenPages.add(pageFile);
      orderedTargets.push(target);
    }
  }

  return orderedTargets;
}

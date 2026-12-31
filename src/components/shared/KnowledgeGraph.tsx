import React, { useRef, useState, useMemo, useCallback, useEffect, lazy, Suspense } from 'react';
import ForceGraph2D, { ForceGraphMethods, NodeObject, LinkObject } from 'react-force-graph-2d';
import type { ForceGraphMethods as ForceGraphMethods3D } from 'react-force-graph-3d';
import { useRiskEngine } from '../../hooks/useRiskEngine';
import { useZkEdges } from '../../hooks/useZkEdges';
import { useProject } from '../../contexts/ProjectContext';
import { useFirebase } from '../../contexts/FirebaseContext';
import { NodeType, RiskNode } from '../../types';
import { effectiveWeight, type EdgeType, type ZkEdge } from '../../services/zettelkasten/edges';
import {
  extractNeighborhood,
  extractCausalChains,
  CAUSAL_EDGE_TYPES,
  CAUSAL_EDGE_TYPE_SET,
  DEFAULT_NEIGHBORHOOD_MAX_DEPTH,
  DEFAULT_NEIGHBORHOOD_MAX_NODES,
} from '../../services/zettelkasten/path';
import { resolveEffectiveCanonicalKind } from '../../services/zettelkasten/canonicalKindAlias';
import {
  buildContextualActions,
  type ActionCategory,
  type CallerRole,
  type ContextualAction,
  type NodeKind,
} from '../../services/zettelkasten/contextualActions';
import { createForceGraphLayoutClient, type ForceGraphLayoutClient } from '../../workers/forceGraphClient';

/**
 * Sprint 29 Bucket BB — H22 / H19.
 *
 * Local typed views over the data shapes react-force-graph hands us at
 * runtime. The library declares `LinkObject.source` / `target` as
 * `string | number | NodeObject` because d3 mutates string ids into
 * node references during the simulation tick. Most of the graph logic
 * here only needs the id, so we centralise the conversion in
 * `linkEndpointId()` instead of sprinkling `(l.source as any).id`.
 */
type RFGNode = NodeObject<RiskNode & { name?: string; val?: number }>;
export type KnowledgeGraphLink = LinkObject<RiskNode, { type?: EdgeType; weight?: number }> & {
  type?: EdgeType;
  weight?: number;
};

export const KNOWLEDGE_GRAPH_EDGE_STYLE: Record<EdgeType, { color: string; label: string }> = {
  causes: { color: '#f43f5e', label: 'Causa' },
  mitigates: { color: '#10b981', label: 'Mitiga' },
  requires: { color: '#3b82f6', label: 'Requiere' },
  references: { color: '#a855f7', label: 'Referencia' },
  assigned_to: { color: '#06b6d4', label: 'Asignado a' },
  expires_into: { color: '#f59e0b', label: 'Vence en' },
  generated_by: { color: '#8b5cf6', label: 'Generado por' },
  documented_by: { color: '#64748b', label: 'Documentado por' },
  regulates: { color: '#eab308', label: 'Regula' },
  derived_from: { color: '#14b8a6', label: 'Derivado de' },
  // Reconciliados con ZETTELKASTEN_V2_SPEC §3 (2026-12-23).
  instance_of: { color: '#f97316', label: 'Instancia de' },
  precedes: { color: '#0ea5e9', label: 'Precede' },
  physical_proximity: { color: '#84cc16', label: 'Cercanía física' },
  // PR F5-7 — inventario página × tipo de nodo §3.3.
  inspects: { color: '#ec4899', label: 'Inspecciona' },
  located_in: { color: '#6366f1', label: 'Ubicado en' },
  supersedes: { color: '#d97706', label: 'Reemplaza a' },
  maintains: { color: '#22c55e', label: 'Mantiene' },
  monitors: { color: '#0284c7', label: 'Monitorea' },
};

const OTHER_TYPED_EDGE_COLOR = '#a1a1aa';
const UNTYPED_LINK_COLOR = 'rgba(255, 255, 255, 0.1)';

const NODE_TYPE_TO_KIND: Partial<Record<NodeType, NodeKind>> = {
  [NodeType.WORKER]: 'worker',
  [NodeType.RISK]: 'risk',
  [NodeType.CONTROL]: 'control',
  [NodeType.TRAINING]: 'training',
  [NodeType.EPP]: 'epp',
  [NodeType.DOCUMENT]: 'document',
  [NodeType.REPORT]: 'document',
  [NodeType.INCIDENT]: 'incident',
  [NodeType.LESSON_LEARNED]: 'lesson',
  [NodeType.MACHINE]: 'equipment',
  [NodeType.ASSET]: 'equipment',
  [NodeType.INSPECTION]: 'inspection',
  [NodeType.PROJECT]: 'project',
};

const KNOWN_NODE_KINDS = new Set<string>([
  'worker',
  'risk',
  'control',
  'training',
  'epp',
  'document',
  'incident',
  'lesson',
  'equipment',
  'permit',
  'inspection',
  'project',
]);

export function resolveContextualNodeKind(node: RiskNode): NodeKind | null {
  const metaKind = node.metadata?.kind;
  if (typeof metaKind === 'string' && KNOWN_NODE_KINDS.has(metaKind)) {
    return metaKind as NodeKind;
  }
  return NODE_TYPE_TO_KIND[node.type] ?? null;
}

export function resolveContextualCallerRole(userRole: string | undefined, isAdmin: boolean): CallerRole {
  if (isAdmin || userRole === 'admin' || userRole === 'gerente' || userRole === 'platform_operator') {
    return 'admin';
  }
  if (userRole === 'supervisor' || userRole === 'prevencionista' || userRole === 'medico_ocupacional') {
    return 'supervisor';
  }
  if (userRole === 'auditor') {
    return 'auditor';
  }
  return 'worker';
}

const ACTION_CATEGORY_STYLE: Record<ActionCategory, string> = {
  view: 'bg-zinc-100 dark:bg-white/5 hover:bg-zinc-200 dark:hover:bg-white/10 text-zinc-800 dark:text-zinc-200',
  create: 'bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300',
  mutate: 'bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300',
  export: 'bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300',
  delete: 'bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300',
};

function linkEndpointId(end: string | number | RFGNode | undefined): string {
  if (end == null) return '';
  if (typeof end === 'string') return end;
  if (typeof end === 'number') return String(end);
  return String((end as RFGNode).id ?? '');
}

/** Threshold above which we hand off layout to the Web Worker. */
const WORKER_THRESHOLD = 200;
const EMPTY_LAYOUT_GRAPH = { nodes: [], links: [] };
const EMPTY_ZK_EDGES: ZkEdge[] = [];
/** Threshold above which we frustum-cull invisible nodes. */
const VIRTUALIZATION_THRESHOLD = 1000;
import {
  X,
  Maximize2,
  Minimize2,
  Filter,
  Info,
  WifiOff,
  Moon,
  Search,
  Box,
  AlertTriangle,
  FileText,
  User,
  Zap,
  BookOpen,
  Award,
  HeartPulse,
  Scale,
  ClipboardCheck,
  Shield,
  CheckCircle2,
  Lightbulb,
  Users,
  Package,
  ShoppingCart,
  Eye,
  PenTool,
  History,
  Share2,
  QrCode,
  Wrench,
  FileCheck,
  Clipboard,
  LayoutDashboard,
  ExternalLink,
} from 'lucide-react';
import { getNodeColor, getNodeIcon } from '../../utils/nodeTypeUtils';
import { motion, AnimatePresence } from 'framer-motion';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import * as THREE from 'three';
import { analyzeRootCauses } from '../../services/geminiService';
import { QRCodeSVG } from 'qrcode.react';
import { logger } from '../../utils/logger';
import { analytics } from '../../services/analytics';
// Sprint 20 17th-wave (Bucket D — title= → <Tooltip>): WCAG 1.4.13
// compliant tooltip on the Zen-mode and 2D/3D toggle (icon-only).
import { Tooltip } from './Tooltip';

// Sprint 20 Fase 5 anticipada (Bucket Eta): `react-force-graph-3d` is the
// single biggest chunk dependency in this component (~250 KB brotli, plus
// it transitively pulls the full `three` examples). The user lands on the
// 2D view by default and only ever loads the 3D bundle if they click the
// "Box" toggle — so we lazy-load it via React.lazy and gate the render
// behind <Suspense>. The 2D path stays eager because it's the primary
// experience and the chunk is much smaller (~80 KB brotli).
const ForceGraph3D = lazy(() => import('react-force-graph-3d'));

/**
 * Props for {@link KnowledgeGraph}.
 *
 * `controlledSelectedId` is an OPTIONAL inversion-of-control hook used by
 * deep-link consumers (currently `RiskNetwork.tsx`) to programmatically
 * surface a node when arriving from `/risk-network?node=<id>`. When set
 * AND the matching node has loaded into `getGraphData()`, the component
 * promotes it to `selectedNode` (opening the detail drawer) and pans the
 * 2D camera onto it — matching the click behaviour of `handleNodeClick`.
 *
 * Contract:
 *   - `null` / `undefined` is the uncontrolled default; the component
 *     manages selection through user clicks alone.
 *   - The effect re-runs whenever the prop *or* `nodes.length` changes,
 *     so a deep-link that arrives before nodes settle still resolves
 *     once the graph data is ready (the `RiskNetwork` page deep-link is
 *     validated against loaded ids, so a missing id won't fire here).
 *   - We only react to changes — an external user click (which mutates
 *     internal `selectedNode` directly) is NOT clobbered as long as the
 *     prop hasn't changed.
 *   - The 3D camera path is not exercised today (the deep-link arrives
 *     before users toggle 3D), so we centre via `centerAt` only. 3D
 *     framing is a follow-up if/when a deep-link toggles `is3D` first.
 */
interface KnowledgeGraphProps {
  controlledSelectedId?: string | null;
  /** Explicit opt-in seam; the default client remains TypeScript. */
  layoutClient?: ForceGraphLayoutClient;
  /** Optional callback for contextual action execution (primarily for testing/custom navigation). */
  onContextualAction?: (action: ContextualAction, node: RiskNode) => void;
}

const CONTEXTUAL_ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  user: User,
  'book-open': BookOpen,
  award: Award,
  'heart-pulse': HeartPulse,
  'file-text': FileText,
  gavel: Scale,
  'clipboard-check': ClipboardCheck,
  shield: Shield,
  'check-circle': CheckCircle2,
  lightbulb: Lightbulb,
  users: Users,
  package: Package,
  'shopping-cart': ShoppingCart,
  eye: Eye,
  file: FileText,
  'pen-tool': PenTool,
  history: History,
  'alert-triangle': AlertTriangle,
  search: Search,
  'share-2': Share2,
  'qr-code': QrCode,
  wrench: Wrench,
  'file-check': FileCheck,
  clipboard: Clipboard,
  'layout-dashboard': LayoutDashboard,
};

export function KnowledgeGraph({
  controlledSelectedId,
  layoutClient: suppliedLayoutClient,
  onContextualAction,
}: KnowledgeGraphProps = {}) {
  const { nodes, getGraphData, loading, updateNode } = useRiskEngine();
  const { selectedProject } = useProject();
  const { userRole, isAdmin } = useFirebase();
  const activeProjectId = selectedProject?.id ?? nodes[0]?.projectId ?? null;
  const { edges: rawZkEdges } = useZkEdges(activeProjectId);
  const zkEdges = useMemo(
    () => (rawZkEdges.length === 0 ? EMPTY_ZK_EDGES : rawZkEdges),
    [rawZkEdges],
  );
  const graphRef = useRef<ForceGraphMethods<RiskNode, KnowledgeGraphLink>>(null);
  // The 3D ref keeps `unknown` rather than `any` for the renderer
  // surface; we only need cameraPosition / d3Force / renderer here.
  const graph3DRef = useRef<ForceGraphMethods3D<RiskNode, KnowledgeGraphLink> | undefined>(undefined);
  const [selectedNode, setSelectedNode] = useState<RiskNode | null>(null);
  const [pendingConfirmActionId, setPendingConfirmActionId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [is3D, setIs3D] = useState(false);
  const [isZenMode, setIsZenMode] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [focusDepth, setFocusDepth] = useState<1 | 2 | 3>(DEFAULT_NEIGHBORHOOD_MAX_DEPTH as 1 | 2 | 3);
  const [causalOnly, setCausalOnly] = useState(false);
  const [showQR, setShowQR] = useState(false);
  const [filter, setFilter] = useState<NodeType | 'all' | 'orphan'>('all');
  const [canonicalKindFilter, setCanonicalKindFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [propagatingNode, setPropagatingNode] = useState<string | null>(null);
  const [isSimulatingPropagation, setIsSimulatingPropagation] = useState(false);
  const [propagationResult, setPropagationResult] = useState<any>(null);
  const [isAnalyzingCauses, setIsAnalyzingCauses] = useState(false);
  const [causeAnalysisResult, setCauseAnalysisResult] = useState<any>(null);
  const isOnline = useOnlineStatus();

  // Debounce search query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, 500);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Cache for Three.js objects to prevent memory leaks
  const threeCache = useRef<{
    geometries: Record<string, THREE.SphereGeometry>;
    materials: Record<string, THREE.Material>;
  }>({
    geometries: {},
    materials: {}
  });

  // Cleanup Three.js resources on unmount
  useEffect(() => {
    return () => {
      const { geometries, materials } = threeCache.current;
      Object.values(geometries).forEach(g => g.dispose());
      Object.values(materials).forEach(m => m.dispose());
      
      // Force WebGL context loss if possible
      if (graph3DRef.current) {
        try {
          const renderer = graph3DRef.current.renderer();
          if (renderer) {
            renderer.dispose();
            renderer.forceContextLoss();
          }
        } catch (e) {
          logger.warn("Could not dispose WebGL context", e);
        }
      }
    };
  }, []);

  const baseGraph = useMemo(() => {
    const data = getGraphData();
    const nodeIdLookup = new Map<string, string>();
    for (const node of data.nodes) {
      nodeIdLookup.set(node.id, node.id);
      const zkNodeId = node.metadata?.zkNodeId;
      if (typeof zkNodeId === 'string' && zkNodeId.length > 0) {
        nodeIdLookup.set(zkNodeId, node.id);
      }
    }

    const now = Date.now();
    const links: KnowledgeGraphLink[] = [];
    const typedPairs = new Set<string>();

    for (const edge of zkEdges) {
      if (effectiveWeight(edge, now) <= 0) continue;
      const source = nodeIdLookup.get(edge.fromNodeId);
      const target = nodeIdLookup.get(edge.toNodeId);
      if (!source || !target || source === target) continue;
      links.push({ source, target, type: edge.type, weight: effectiveWeight(edge, now) });
      // Untyped connections are stored reciprocally on both endpoints; suppress
      // the mirror pair so a typed edge is not drawn twice with a gray line.
      typedPairs.add(`${source}|${target}`);
      typedPairs.add(`${target}|${source}`);
    }

    for (const link of data.links) {
      const source = linkEndpointId(link.source as string | RFGNode);
      const target = linkEndpointId(link.target as string | RFGNode);
      if (!source || !target || typedPairs.has(`${source}|${target}`)) continue;
      links.push({ source, target });
    }

    return { nodes: data.nodes, links };
  }, [getGraphData, zkEdges]);

  const availableCanonicalKinds = useMemo(() => {
    const kinds = new Set<string>();
    for (const n of baseGraph.nodes) {
      const effective = resolveEffectiveCanonicalKind(
        n.metadata?.canonicalKind,
        n.metadata?.flowStage,
      );
      if (effective) kinds.add(effective);
    }
    return [...kinds].sort();
  }, [baseGraph.nodes]);

  const focusCenterId = focusMode && selectedNode ? selectedNode.id : null;
  const neighborhoodSlice = useMemo(() => {
    if (!focusCenterId) return null;
    const nodeIds = baseGraph.nodes.map((n) => n.id);
    const links = baseGraph.links.map((l) => ({
      source: linkEndpointId(l.source as string | RFGNode),
      target: linkEndpointId(l.target as string | RFGNode),
      type: l.type,
    }));
    return extractNeighborhood(nodeIds, links, focusCenterId, {
      maxDepth: focusDepth,
      maxNodes: DEFAULT_NEIGHBORHOOD_MAX_NODES,
      direction: 'both',
      ...(causalOnly ? { edgeTypes: CAUSAL_EDGE_TYPES } : {}),
    });
  }, [baseGraph, focusCenterId, focusDepth, causalOnly]);

  const causalChains = useMemo(() => {
    if (!neighborhoodSlice || !focusCenterId) return [];
    const links = baseGraph.links.map((l) => ({
      source: linkEndpointId(l.source as string | RFGNode),
      target: linkEndpointId(l.target as string | RFGNode),
      type: l.type,
    }));
    return extractCausalChains(neighborhoodSlice.nodeIds, links, focusCenterId, {
      maxDepth: focusDepth,
      maxNodes: DEFAULT_NEIGHBORHOOD_MAX_NODES,
      direction: 'both',
      edgeTypes: CAUSAL_EDGE_TYPES,
    });
  }, [baseGraph, focusCenterId, focusDepth, neighborhoodSlice]);

  const topCausalChainTitle = useMemo(() => {
    if (causalChains.length === 0) return undefined;
    const titlesById = new Map(baseGraph.nodes.map((n) => [n.id, n.title || n.id]));
    return causalChains[0].nodeIds.map((id) => titlesById.get(id) ?? id).join(' → ');
  }, [baseGraph.nodes, causalChains]);

  const graphData = useMemo(() => {
    let filteredNodes = baseGraph.nodes;

    if (neighborhoodSlice) {
      filteredNodes = filteredNodes.filter((n) => neighborhoodSlice.nodeIds.has(n.id));
    } else if (filter === 'orphan') {
      const connectedNodeIds = new Set<string>();
      baseGraph.links.forEach(l => {
        connectedNodeIds.add(linkEndpointId(l.source as string | RFGNode));
        connectedNodeIds.add(linkEndpointId(l.target as string | RFGNode));
      });
      filteredNodes = filteredNodes.filter(n => !connectedNodeIds.has(n.id));
    } else if (filter !== 'all') {
      filteredNodes = filteredNodes.filter(n => n.type === filter);
    }

    if (canonicalKindFilter !== 'all') {
      filteredNodes = filteredNodes.filter(
        (n) =>
          resolveEffectiveCanonicalKind(
            n.metadata?.canonicalKind,
            n.metadata?.flowStage,
          ) === canonicalKindFilter,
      );
    }

    if (debouncedSearchQuery) {
      const lowQuery = String(debouncedSearchQuery || '').toLowerCase();
      filteredNodes = filteredNodes.filter(n => 
        n.title.toLowerCase().includes(lowQuery) || 
        (n.description || '').toLowerCase().includes(lowQuery) ||
        n.tags.some(t => t.toLowerCase().includes(lowQuery))
      );
    }
    
    const nodeIds = new Set(filteredNodes.map(n => n.id));
    const filteredLinks = baseGraph.links.filter(l => {
      const inNodes =
        nodeIds.has(linkEndpointId(l.source as string | RFGNode)) &&
        nodeIds.has(linkEndpointId(l.target as string | RFGNode));
      if (!inNodes) return false;
      if (neighborhoodSlice && causalOnly) {
        return Boolean(l.type && CAUSAL_EDGE_TYPE_SET.has(l.type));
      }
      return true;
    });

    return { nodes: filteredNodes, links: filteredLinks };
  }, [baseGraph, filter, canonicalKindFilter, debouncedSearchQuery, neighborhoodSlice, causalOnly]);

  // Stop simulation after 3 seconds to save battery
  useEffect(() => {
    const timer = setTimeout(() => {
      if (graphRef.current) {
        graphRef.current.d3Force('charge')?.strength(0);
        graphRef.current.d3Force('link')?.strength(0);
      }
      if (graph3DRef.current) {
        graph3DRef.current.d3Force('charge')?.strength(0);
        graph3DRef.current.d3Force('link')?.strength(0);
      }
    }, 3000);
    return () => clearTimeout(timer);
  }, [graphData]);

  // ── Sprint 29 Bucket BB H22 ─ Web Worker layout precompute.
  //
  // For graphs above WORKER_THRESHOLD nodes we hand off the initial
  // d3-force layout to a dedicated Worker and then seed the
  // react-force-graph nodes with the resulting `x`/`y` (and `z`)
  // coordinates. Below the threshold we do nothing — the inline
  // simulation that the library runs is fast enough.
  //
  // Each request owns its worker; superseding a graph cancels its compute
  // and cannot deliver old positions to the next graph's listener.
  const defaultLayoutClient = useMemo(() => createForceGraphLayoutClient(), []);
  const layoutClient = suppliedLayoutClient ?? defaultLayoutClient;
  // In 2D, paint inline first and only adopt Rust before interaction.
  const layoutKey = useMemo(() => ({ graphData, is3D, layoutClient }), [graphData, is3D, layoutClient]);
  const [settledLayout, setSettledLayout] = useState<typeof layoutKey | null>(null);
  const [appliedLayout, setAppliedLayout] = useState<typeof layoutKey | null>(null);
  const interactedLayout = useRef<typeof layoutKey | null>(null);
  const optedIn = Boolean(suppliedLayoutClient?.engineInfo().wasmEnabled)
    && graphData.nodes.length >= WORKER_THRESHOLD && typeof Worker !== 'undefined';
  const waitForLayout = optedIn && is3D;
  const progressiveLayout = optedIn && !is3D;
  const markLayoutInteraction = () => {
    if (progressiveLayout) interactedLayout.current = layoutKey;
  };
  const canvasGraphData = waitForLayout && settledLayout !== layoutKey ? EMPTY_LAYOUT_GRAPH : graphData;
  const adoptedCurrentLayout = appliedLayout === layoutKey;

  useEffect(() => {
    const total = graphData.nodes.length;
    if (total < WORKER_THRESHOLD) return undefined;
    if (typeof Worker === 'undefined') return undefined;

    const controller = new AbortController();
    void layoutClient.simulate({
      nodes: (graphData.nodes as RFGNode[]).map((n) => ({ id: String(n.id ?? '') })),
      links: graphData.links.map((l) => ({
        source: linkEndpointId(l.source as string | RFGNode),
        target: linkEndpointId(l.target as string | RFGNode),
      })),
      iterations: 80,
      dim: is3D ? 3 : 2,
    }, { signal: controller.signal }).then((result) => {
      const { positions, engine, engineVersion, fallbackReason } = result;
      if (controller.signal.aborted) return;
      analytics.track('graph.layout.engine_served', {
        engine,
        engine_version: engineVersion,
        ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
        node_count: graphData.nodes.length,
      });
      if (progressiveLayout && (engine !== 'wasm' || interactedLayout.current === layoutKey || controlledSelectedId)) return;
      const byId = new Map(positions.map((p) => [p.id, p]));
      // Mutate the runtime nodes in place — react-force-graph reads
      // x/y/z directly off the same objects we passed in.
      for (const n of graphData.nodes as RFGNode[]) {
        const seed = byId.get(String(n.id ?? ''));
        if (!seed) continue;
        if (progressiveLayout) {
          n.x = seed.x;
          n.y = seed.y;
          n.vx = 0;
          n.vy = 0;
        } else {
          if (waitForLayout || typeof n.x !== 'number') n.x = seed.x;
          if (waitForLayout || typeof n.y !== 'number') n.y = seed.y;
        }
        if (is3D && (waitForLayout || typeof (n as { z?: number }).z !== 'number')) {
          (n as { z?: number }).z = seed.z ?? 0;
        }
      }
      if (progressiveLayout) setAppliedLayout(layoutKey);
    }).catch(() => {
      // Rendering retains its own inline simulation if precompute fails.
      if (!controller.signal.aborted) logger.warn('Graph layout unavailable; retaining inline simulation');
    }).finally(() => {
      if (waitForLayout && !controller.signal.aborted) setSettledLayout(layoutKey);
    });
    return () => controller.abort();
  }, [controlledSelectedId, graphData, is3D, layoutClient, layoutKey, progressiveLayout, waitForLayout]);

  // ── Sprint 29 Bucket BB H22 ─ frustum culling.
  //
  // For graphs above VIRTUALIZATION_THRESHOLD nodes, we track the 2D
  // viewport bounding box and hide nodes that fall outside it. The 2D
  // canvas is opt-in (the 3D renderer already depth-culls in the GPU).
  // We update on `onZoom` / `onZoomEnd` events that the library fires.
  const [viewport2D, setViewport2D] = useState<{ minX: number; maxX: number; minY: number; maxY: number } | null>(null);
  const renderedGraphData = useMemo(() => {
    const graphData = adoptedCurrentLayout ? { ...canvasGraphData } : canvasGraphData;
    if (graphData.nodes.length < VIRTUALIZATION_THRESHOLD) return graphData;
    if (!viewport2D) return graphData;
    // Inflate the viewport by 20% so panning doesn't pop nodes in.
    const dx = (viewport2D.maxX - viewport2D.minX) * 0.2;
    const dy = (viewport2D.maxY - viewport2D.minY) * 0.2;
    const minX = viewport2D.minX - dx;
    const maxX = viewport2D.maxX + dx;
    const minY = viewport2D.minY - dy;
    const maxY = viewport2D.maxY + dy;
    const visible = (graphData.nodes as RFGNode[]).filter((n) => {
      // Coordinates may not be ready yet — keep node visible until
      // d3 attaches them rather than dropping it off-screen.
      if (typeof n.x !== 'number' || typeof n.y !== 'number') return true;
      return n.x >= minX && n.x <= maxX && n.y >= minY && n.y <= maxY;
    });
    const visibleIds = new Set(visible.map((n) => String(n.id ?? '')));
    const links = graphData.links.filter(
      (l) =>
        visibleIds.has(linkEndpointId(l.source as string | RFGNode)) &&
        visibleIds.has(linkEndpointId(l.target as string | RFGNode)),
    );
    return { nodes: visible, links };
  }, [adoptedCurrentLayout, canvasGraphData, viewport2D]);

  const handleSimulatePropagation = async (node: RiskNode) => {
    if (!isOnline) return;
    if (propagatingNode === node.id) {
      setPropagatingNode(null);
      setPropagationResult(null);
      return;
    }

    setPropagatingNode(node.id);
    setIsSimulatingPropagation(true);
    setPropagationResult(null);

    try {
      const { simulateRiskPropagation } = await import('../../services/geminiService');
      const context = graphData.nodes
        .slice(0, 20)
        .map(n => `- ${n.type}: ${n.title}`)
        .join('\n');
      
      const result = await simulateRiskPropagation(node.title, context);
      setPropagationResult(result);
    } catch (error) {
      logger.error('Error simulating propagation:', error);
    } finally {
      setIsSimulatingPropagation(false);
    }
  };

  const affectedNodes = useMemo(() => {
    if (!propagatingNode) return new Set<string>();
    const affected = new Set<string>([propagatingNode]);
    
    if (propagationResult && propagationResult.affectedNodes) {
      const data = getGraphData();
      const affectedTitles = new Set(propagationResult.affectedNodes.map((t: string) => t.toLowerCase()));
      data.nodes.forEach(n => {
        if (affectedTitles.has(n.title.toLowerCase())) {
          affected.add(n.id);
        }
      });
      return affected;
    }

    const data = getGraphData();
    // Simple 1-level propagation for demo while loading
    data.links.forEach(link => {
      const sourceId = linkEndpointId(link.source as string | RFGNode);
      const targetId = linkEndpointId(link.target as string | RFGNode);

      if (sourceId === propagatingNode) affected.add(targetId);
      if (targetId === propagatingNode) affected.add(sourceId);
    });
    
    return affected;
  }, [propagatingNode, getGraphData, propagationResult]);

  const handleAnalyzeCauses = async (node: RiskNode) => {
    if (!isOnline) return;
    
    setIsAnalyzingCauses(true);
    setCauseAnalysisResult(null);
    
    try {
      const data = getGraphData();
      // Gather context from connected nodes
      const connectedLinks = data.links.filter(l =>
        linkEndpointId(l.source as string | RFGNode) === node.id ||
        linkEndpointId(l.target as string | RFGNode) === node.id
      );

      const connectedNodeIds = new Set(connectedLinks.flatMap(l => [
        linkEndpointId(l.source as string | RFGNode),
        linkEndpointId(l.target as string | RFGNode),
      ]));
      
      const contextNodes = data.nodes.filter(n => connectedNodeIds.has(n.id) && n.id !== node.id);
      const contextString = contextNodes.map(n => `${n.type}: ${n.title}`).join('\n');
      
      const result = await analyzeRootCauses(node.title, node.description, contextString);
      setCauseAnalysisResult(result);
    } catch (error) {
      logger.error("Error analyzing causes:", error);
    } finally {
      setIsAnalyzingCauses(false);
    }
  };

  const handleExportPDF = async () => {
    if (!selectedNode) return;

    // Sprint 20 Fase 5 anticipada (Bucket Eta): jspdf is only needed when
    // the user clicks "Exportar PDF" on the node drawer. Dynamic import
    // keeps the ~150 KB jspdf chunk out of the KnowledgeGraph bundle.
    const { default: jsPDF } = await import('jspdf');
    const pdf = new jsPDF('p', 'mm', 'a4');
    const pageWidth = pdf.internal.pageSize.getWidth();
    
    pdf.setFontSize(20);
    pdf.setTextColor(15, 23, 42); // slate-900
    pdf.text('Charla Integral de 5 Minutos', pageWidth / 2, 20, { align: 'center' });
    
    pdf.setFontSize(14);
    pdf.setTextColor(51, 65, 85); // slate-700
    pdf.text(`Tema: ${selectedNode.title}`, 20, 40);
    
    pdf.setFontSize(12);
    pdf.setTextColor(100, 116, 139); // slate-500
    pdf.text(`Tipo: ${selectedNode.type}`, 20, 50);
    
    pdf.setFontSize(11);
    pdf.setTextColor(15, 23, 42); // slate-900
    const splitDescription = pdf.splitTextToSize(selectedNode.description || 'Sin descripción', pageWidth - 40);
    pdf.text(splitDescription, 20, 70);
    
    if (selectedNode.tags && selectedNode.tags.length > 0) {
      pdf.setFontSize(10);
      pdf.setTextColor(100, 116, 139); // slate-500
      pdf.text(`Etiquetas: ${selectedNode.tags.join(', ')}`, 20, 70 + (splitDescription.length * 6) + 10);
    }
    
    pdf.save(`Charla_5_Min_${selectedNode.title.replace(/\s+/g, '_')}.pdf`);
  };

  const getNodeColorWithCritical = (type: NodeType, node?: RiskNode) => {
    if (node && isCriticalNormative(node)) return '#ef4444';
    return getNodeColor(type);
  };

  const handleNodeClick = useCallback((node: RFGNode | RiskNode) => {
    const n = node as RFGNode & { z?: number };
    setSelectedNode(n as RiskNode);
    setPendingConfirmActionId(null);
    if (is3D && graph3DRef.current) {
      // Aim at node from outside it
      const distance = 100;
      const x = n.x ?? 0, y = n.y ?? 0, z = n.z ?? 0;
      const distRatio = 1 + distance / Math.hypot(x, y, z);

      graph3DRef.current.cameraPosition(
        { x: x * distRatio, y: y * distRatio, z: z * distRatio }, // new position
        { x, y, z }, // lookAt ({ x, y, z })
        3000  // ms transition duration
      );
    } else if (!is3D && graphRef.current) {
      graphRef.current.centerAt(n.x, n.y, 1000);
      graphRef.current.zoom(2, 1000);
    }
  }, [is3D]);

  // Apply external `controlledSelectedId` once nodes have loaded.
  //
  // Wiring:
  //   1. RiskNetwork.tsx resolves `?node=<id>` → passes here.
  //   2. We look up the node in `graphData.nodes` (the FILTERED set the
  //      ForceGraph renders, which includes the d3-attached `x`/`y` once
  //      simulation has settled).
  //   3. If found, we set `selectedNode` (opens drawer + drives Backlinks
  //      computation) and pan the camera. We use the same `centerAt(...,
  //      1000)` call as `handleNodeClick` so the UX is consistent.
  //
  // Edge cases:
  //   - Node exists in raw data but is filtered out (e.g. user has the
  //     "orphan" filter active and the deep-linked node is connected):
  //     we silently no-op rather than mutate `filter`. Surfacing this
  //     would require feedback UI that isn't in scope this round.
  //   - `x`/`y` may still be `undefined` on first render before d3 attaches
  //     positions; `centerAt(undefined, undefined, ...)` is a no-op in
  //     react-force-graph, so we set `selectedNode` regardless and the
  //     camera will catch up on the next render where positions exist.
  useEffect(() => {
    if (!controlledSelectedId) return;
    if (graphData.nodes.length === 0) return;
    // If the user already has this node selected, skip — avoids a
    // re-pan loop if the parent re-renders.
    if (selectedNode?.id === controlledSelectedId) return;

    const target = graphData.nodes.find((n) => n.id === controlledSelectedId) as RFGNode | undefined;
    if (!target) return;

    setSelectedNode(target as RiskNode);

    if (!is3D && graphRef.current && typeof target.x === 'number' && typeof target.y === 'number') {
      graphRef.current.centerAt(target.x, target.y, 1000);
      graphRef.current.zoom(2, 1000);
    }
    // Note: depend on `graphData.nodes.length` (not the array) so we
    // re-run once data lands, but don't churn when force-sim updates
    // node coordinates each tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlledSelectedId, graphData.nodes.length, is3D]);

  const callerRole = useMemo(
    () => resolveContextualCallerRole(userRole, isAdmin),
    [userRole, isAdmin],
  );

  const contextualActions = useMemo(() => {
    if (!selectedNode) return [];
    const kind = resolveContextualNodeKind(selectedNode);
    if (!kind) return [];
    return buildContextualActions(
      {
        nodeId: selectedNode.id,
        kind,
        metadata: selectedNode.metadata,
        projectId: activeProjectId ?? selectedNode.projectId ?? '',
        tenantId: typeof selectedNode.metadata?.tenantId === 'string' ? selectedNode.metadata.tenantId : '',
      },
      callerRole,
    );
  }, [selectedNode, activeProjectId, callerRole]);

  const executeContextualAction = useCallback(
    async (action: ContextualAction, node: RiskNode) => {
      logger.debug('knowledge_graph_contextual_action', {
        actionId: action.id,
        category: action.category,
        nodeId: node.id,
      });

      if (onContextualAction) {
        onContextualAction(action, node);
        setPendingConfirmActionId(null);
        return;
      }

      if (action.id === 'control.mark_implemented') {
        const implementedAt = new Date().toISOString();
        const nextMetadata = { ...(node.metadata ?? {}), implemented: true, implementedAt };
        if (updateNode) {
          await updateNode(node.id, { metadata: nextMetadata });
        }
        setSelectedNode((prev) => (prev?.id === node.id ? { ...prev, metadata: nextMetadata } : prev));
        setPendingConfirmActionId(null);
        return;
      }

      setPendingConfirmActionId(null);
      if (action.href) {
        window.location.assign(action.href);
      } else if (action.id === 'worker.view_profile') {
        window.location.assign('/curriculum');
      }
    },
    [onContextualAction, updateNode],
  );

  const activeEdgeTypes = useMemo(() => {
    const present = new Set<EdgeType>();
    for (const link of baseGraph.links) {
      if (link.type) present.add(link.type);
    }
    return Array.from(present);
  }, [baseGraph.links]);

  if (loading) {
    return (
      <div className="w-full h-[600px] flex items-center justify-center bg-zinc-50 dark:bg-zinc-950 rounded-3xl border border-zinc-200 dark:border-white/5">
        <div className="flex flex-col items-center gap-4">
          <div className="w-12 h-12 border-4 border-emerald-500/20 border-t-emerald-500 rounded-full animate-spin" />
          <span className="text-[10px] font-black uppercase tracking-widest text-zinc-500">Sincronizando Red Neuronal...</span>
        </div>
      </div>
    );
  }

  const isCriticalNormative = (node: RiskNode) => {
    if (node.type !== NodeType.NORMATIVE) return false;
    const text = `${node.title} ${node.description}`.toLowerCase();
    return text.includes('cierre') || text.includes('clausura') || text.includes('fatal') || text.includes('muerte') || text.includes('grave') || text.includes('clausura de faena');
  };

  return (
    <div
      onPointerMoveCapture={markLayoutInteraction}
      onPointerDownCapture={markLayoutInteraction}
      onWheelCapture={markLayoutInteraction}
      onKeyDownCapture={markLayoutInteraction}
      className={`relative rounded-3xl border overflow-hidden transition-all duration-500 ${isFullscreen ? 'fixed inset-0 z-50' : 'h-[600px]'} ${isZenMode ? 'bg-black border-transparent' : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-white/5'}`}>
      {/* Header / Controls */}
      <div className={`absolute top-0 left-0 right-0 p-3 sm:p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between z-10 pointer-events-none gap-2 sm:gap-0 transition-opacity duration-500 ${isZenMode ? 'opacity-0 hover:opacity-100' : 'opacity-100'}`}>
        <div className="flex items-center gap-2 sm:gap-4 pointer-events-auto w-full sm:w-auto overflow-x-auto no-scrollbar">
          <div className="bg-white/80 dark:bg-zinc-900/80 backdrop-blur-md border border-zinc-200 dark:border-white/10 p-1.5 sm:p-2 rounded-xl sm:rounded-2xl flex flex-nowrap sm:flex-wrap gap-1.5 sm:gap-2 min-w-max">
            {(['all', NodeType.PROJECT, NodeType.WORKER, NodeType.RISK, NodeType.FINDING, NodeType.AUDIT, NodeType.NORMATIVE, 'orphan'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setFilter(t)}
                className={`px-2 sm:px-3 py-1 sm:py-1.5 rounded-lg sm:rounded-xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all ${
                  filter === t ? 'bg-emerald-500 text-white' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-white/5'
                }`}
              >
                {t === 'all' ? 'Todos' : t === 'orphan' ? 'Huérfanos' : t}
              </button>
            ))}
            {availableCanonicalKinds.length > 0 && (
              <select
                aria-label="Filtrar por tipo canónico"
                data-testid="kg-canonical-kind-filter"
                value={canonicalKindFilter}
                onChange={(e) => setCanonicalKindFilter(e.target.value)}
                className="px-2 sm:px-3 py-1 sm:py-1.5 rounded-lg sm:rounded-xl text-[9px] sm:text-[10px] font-bold bg-white/90 dark:bg-zinc-800 border border-zinc-200 dark:border-white/10 text-zinc-700 dark:text-zinc-200 focus:outline-none focus:border-emerald-500/50"
              >
                <option value="all">Todos los tipos ZK</option>
                {availableCanonicalKinds.map((kind) => (
                  <option key={kind} value={kind}>{kind}</option>
                ))}
              </select>
            )}
          </div>
          {neighborhoodSlice && (
            <div
              data-testid="kg-neighborhood-bar"
              className="bg-white/90 dark:bg-zinc-900/90 backdrop-blur-md border border-emerald-500/30 p-1.5 sm:p-2 rounded-xl sm:rounded-2xl flex items-center gap-1.5 min-w-max"
            >
              <span className="px-2 text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-emerald-600 dark:text-emerald-400">
                Vecindario: {neighborhoodSlice.nodeIds.size} nodos
              </span>
              {neighborhoodSlice.truncated && (
                <span
                  data-testid="kg-neighborhood-truncated"
                  className="px-1.5 py-0.5 rounded-md text-[8px] sm:text-[9px] font-black uppercase tracking-wider bg-amber-500/20 text-amber-700 dark:text-amber-300"
                >
                  Acotado
                </span>
              )}
              {([1, 2, 3] as const).map((depth) => (
                <button
                  key={depth}
                  type="button"
                  data-testid={`kg-focus-depth-${depth}`}
                  onClick={() => setFocusDepth(depth)}
                  className={`px-2 py-1 rounded-lg text-[9px] sm:text-[10px] font-black uppercase tracking-wider transition-all ${
                    focusDepth === depth
                      ? 'bg-emerald-500 text-white'
                      : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-white/5'
                  }`}
                >
                  {depth === 1 ? '1 salto' : `${depth} saltos`}
                </button>
              ))}
              <button
                type="button"
                data-testid="kg-causal-only-toggle"
                aria-pressed={causalOnly}
                onClick={() => setCausalOnly((v) => !v)}
                className={`px-2 py-1 rounded-lg text-[9px] sm:text-[10px] font-black uppercase tracking-wider transition-all ${
                  causalOnly
                    ? 'bg-rose-500 text-white'
                    : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-white/5'
                }`}
              >
                Cadena causal
              </button>
              {causalChains.length > 0 && (
                <span
                  data-testid="kg-causal-chain-count"
                  title={topCausalChainTitle}
                  className="px-1.5 py-0.5 rounded-md text-[8px] sm:text-[9px] font-black uppercase tracking-wider bg-rose-500/15 text-rose-700 dark:text-rose-300"
                >
                  {causalChains.length} cadena(s) causal(es)
                </span>
              )}
              <button
                type="button"
                onClick={() => setFocusMode(false)}
                className="px-2 py-1 rounded-lg text-[9px] sm:text-[10px] font-black uppercase tracking-wider text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/10 transition-all"
              >
                Toda la red
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 pointer-events-auto w-full sm:w-auto">
          <div className="relative group flex-1 sm:flex-none">
            <Search className="absolute left-3 sm:left-4 top-1/2 -translate-y-1/2 w-3.5 h-3.5 sm:w-4 sm:h-4 text-zinc-500 group-focus-within:text-emerald-500 transition-colors" />
            <input
              type="text"
              placeholder="Buscar nodos..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-9 sm:pl-11 pr-3 sm:pr-4 py-2 sm:py-3 bg-white/80 dark:bg-zinc-900/80 backdrop-blur-md border border-zinc-200 dark:border-white/10 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/50 transition-all w-full sm:w-48 sm:focus:w-64"
            />
          </div>
          <Tooltip content="Modo Zen">
            <button
              onClick={() => setIsZenMode(!isZenMode)}
              aria-label="Modo Zen"
              className={`p-2 sm:p-3 backdrop-blur-md border rounded-xl sm:rounded-2xl transition-all ${isZenMode ? 'bg-emerald-500 text-white border-emerald-500' : 'bg-white/80 dark:bg-zinc-900/80 border-zinc-200 dark:border-white/10 text-zinc-500 hover:text-zinc-900 dark:hover:text-white'}`}
            >
              <Moon className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
            </button>
          </Tooltip>
          <Tooltip content={is3D ? 'Cambiar a vista 2D' : 'Cambiar a vista 3D'}>
            <button
              onClick={() => setIs3D(!is3D)}
              aria-label={is3D ? 'Cambiar a vista 2D' : 'Cambiar a vista 3D'}
              className={`p-2 sm:p-3 bg-white/80 dark:bg-zinc-900/80 backdrop-blur-md border border-zinc-200 dark:border-white/10 rounded-xl sm:rounded-2xl transition-all shrink-0 ${is3D ? 'text-emerald-500 border-emerald-500/50' : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'}`}
            >
              <Box className="w-4 h-4 sm:w-5 sm:h-5" />
            </button>
          </Tooltip>
          <button
            onClick={() => setIsFullscreen(!isFullscreen)}
            className="p-2 sm:p-3 bg-white/80 dark:bg-zinc-900/80 backdrop-blur-md border border-zinc-200 dark:border-white/10 rounded-xl sm:rounded-2xl text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white transition-all shrink-0"
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4 sm:w-5 sm:h-5" /> : <Maximize2 className="w-4 h-4 sm:w-5 sm:h-5" />}
          </button>
        </div>
      </div>

      {/* Graph Canvas — 3D path is wrapped in Suspense because ForceGraph3D
          is React.lazy'd (see import at top of file). Fallback mirrors the
          loader UX of the page-level Suspense for visual consistency. */}
      {is3D ? (
        <Suspense fallback={
          <div className="w-full h-full flex items-center justify-center bg-zinc-50 dark:bg-zinc-950">
            <div className="flex flex-col items-center gap-4">
              <div className="w-12 h-12 border-4 border-emerald-500/20 border-t-emerald-500 rounded-full animate-spin" />
              <span className="text-[10px] font-black uppercase tracking-widest text-zinc-500">Cargando vista 3D...</span>
            </div>
          </div>
        }>
        <ForceGraph3D
          // strictFunctionTypes: react-force-graph-3d genera tipos
          // basados en un default `{ [k: string]: any }` que es DEMASIADO
          // ancho para nuestra forma narrow `RiskNode`. Cast en el
          // boundary porque la lógica de runtime SÍ pasa RiskNode.
          // Usar `any` aquí (en lugar de `unknown`) porque la prop
          // espera la forma con TODOS los métodos del ForceGraphMethods
          // y `unknown` es demasiado restrictivo para asignar.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ref={graph3DRef as any}
          graphData={canvasGraphData}
          nodeLabel="title"
          nodeColor={node => getNodeColorWithCritical((node as RFGNode).type, node as RiskNode)}
          nodeRelSize={6}
          linkDirectionalParticles={2}
          linkDirectionalParticleSpeed={0.005}
          linkWidth={(l) => ((l as KnowledgeGraphLink).type ? 2 : 1)}
          linkColor={(l) => {
            const t = (l as KnowledgeGraphLink).type;
            return t ? (KNOWLEDGE_GRAPH_EDGE_STYLE[t]?.color ?? OTHER_TYPED_EDGE_COLOR) : UNTYPED_LINK_COLOR;
          }}
          linkDirectionalArrowLength={(l) => ((l as KnowledgeGraphLink).type ? 5 : 0)}
          linkDirectionalArrowRelPos={1}
          linkLabel={(l) => {
            const t = (l as KnowledgeGraphLink).type;
            return t ? (KNOWLEDGE_GRAPH_EDGE_STYLE[t]?.label ?? t) : '';
          }}
          onNodeClick={handleNodeClick as unknown as (node: unknown, event: MouseEvent) => void}
          backgroundColor={isZenMode ? '#000000' : '#09090b'}
          nodeThreeObject={((node: RFGNode) => {
            const color = getNodeColorWithCritical(node.type, node as RiskNode);
            const isAffected = affectedNodes.has(String(node.id ?? ''));
            
            // Get or create geometry
            const geoKey = isAffected ? 'affected' : 'normal';
            if (!threeCache.current.geometries[geoKey]) {
              threeCache.current.geometries[geoKey] = new THREE.SphereGeometry(isAffected ? 8 : 5);
            }
            const geometry = threeCache.current.geometries[geoKey];

            // Get or create material
            const matKey = `${color}-${isAffected}`;
            if (!threeCache.current.materials[matKey]) {
              threeCache.current.materials[matKey] = new THREE.MeshLambertMaterial({
                color: color,
                transparent: true,
                opacity: isAffected ? 1 : 0.8,
                emissive: color,
                emissiveIntensity: isAffected ? 0.8 : 0.2
              });
            }
            const material = threeCache.current.materials[matKey];

            const mesh = new THREE.Mesh(geometry, material);

            // Add a glow effect if affected
            if (isAffected) {
              const glowMatKey = `glow-${color}`;
              if (!threeCache.current.materials[glowMatKey]) {
                threeCache.current.materials[glowMatKey] = new THREE.MeshBasicMaterial({
                  color: color,
                  transparent: true,
                  opacity: 0.3,
                  blending: THREE.AdditiveBlending
                });
              }
              const glowMaterial = threeCache.current.materials[glowMatKey];
              
              const glowGeoKey = 'glow';
              if (!threeCache.current.geometries[glowGeoKey]) {
                threeCache.current.geometries[glowGeoKey] = new THREE.SphereGeometry(12);
              }
              const glowGeometry = threeCache.current.geometries[glowGeoKey];
              
              const glowMesh = new THREE.Mesh(glowGeometry, glowMaterial);
              
              // Simple animation for the glow
              const animateGlow = () => {
                const scale = 1 + Math.sin(Date.now() / 200) * 0.2;
                glowMesh.scale.set(scale, scale, scale);
                requestAnimationFrame(animateGlow);
              };
              animateGlow();
              
              mesh.add(glowMesh);
            }

            return mesh;
          }) as unknown as (node: unknown) => THREE.Object3D}
        />
        </Suspense>
      ) : (
        <ForceGraph2D
          // ForceGraph2D wants a MutableRefObject over its widened
          // NodeObject<T> shape; our local RefObject<ForceGraphMethods<RiskNode>>
          // is structurally compatible at runtime. Cast through `any`
          // to bridge the React 19 RefObject<T | null> → MutableRefObject<T | undefined>
          // mismatch that strictNullChecks exposes.
          ref={graphRef as any}
          graphData={renderedGraphData}
          nodeLabel="title"
          nodeColor={node => getNodeColorWithCritical((node as RFGNode).type, node as RiskNode)}
          nodeRelSize={6}
          linkDirectionalParticles={2}
          linkDirectionalParticleSpeed={0.005}
          linkWidth={(l) => ((l as KnowledgeGraphLink).type ? 2 : 1)}
          linkColor={(l) => {
            const t = (l as KnowledgeGraphLink).type;
            return t ? (KNOWLEDGE_GRAPH_EDGE_STYLE[t]?.color ?? OTHER_TYPED_EDGE_COLOR) : UNTYPED_LINK_COLOR;
          }}
          linkDirectionalArrowLength={(l) => ((l as KnowledgeGraphLink).type ? 5 : 0)}
          linkDirectionalArrowRelPos={1}
          linkLabel={(l) => {
            const t = (l as KnowledgeGraphLink).type;
            return t ? (KNOWLEDGE_GRAPH_EDGE_STYLE[t]?.label ?? t) : '';
          }}
          onNodeClick={handleNodeClick}
          // Sprint 29 Bucket BB H22 — frustum culling input. We only
          // care about the result above VIRTUALIZATION_THRESHOLD;
          // the no-op below the threshold is cheap.
          onZoomEnd={() => {
            if (graphData.nodes.length < VIRTUALIZATION_THRESHOLD) return;
            const ref = graphRef.current;
            if (!ref) return;
            try {
              const tl = ref.screen2GraphCoords(0, 0);
              const w = (typeof window !== 'undefined' ? window.innerWidth : 1024);
              const h = (typeof window !== 'undefined' ? window.innerHeight : 768);
              const br = ref.screen2GraphCoords(w, h);
              setViewport2D({
                minX: Math.min(tl.x, br.x),
                maxX: Math.max(tl.x, br.x),
                minY: Math.min(tl.y, br.y),
                maxY: Math.max(tl.y, br.y),
              });
            } catch { /* screen2GraphCoords is unstable during mount */ }
          }}
          backgroundColor={isZenMode ? '#000000' : '#09090b'}
          nodeCanvasObject={(node: RFGNode, ctx, globalScale) => {
            const label = node.title;
            const fontSize = 12 / globalScale;
            const color = getNodeColorWithCritical(node.type, node as RiskNode);
            const nx = node.x ?? 0;
            const ny = node.y ?? 0;
            const nid = String(node.id ?? '');

            // Draw node glow
            const gradient = ctx.createRadialGradient(nx, ny, 0, nx, ny, 10);
            gradient.addColorStop(0, `${color}44`);
            gradient.addColorStop(1, 'transparent');
            ctx.fillStyle = gradient;
            ctx.beginPath();
            ctx.arc(nx, ny, 10, 0, 2 * Math.PI);
            ctx.fill();

            // Draw node circle
            ctx.beginPath();
            ctx.arc(nx, ny, 4, 0, 2 * Math.PI, false);
            ctx.fillStyle = color;
            ctx.fill();

            // Propagation effect
            if (affectedNodes.has(nid)) {
              ctx.beginPath();
              ctx.arc(nx, ny, 4 * (1.5 + Math.sin(Date.now() / 200) * 0.2), 0, 2 * Math.PI, false);
              ctx.strokeStyle = color;
              ctx.lineWidth = 0.5 / globalScale;
              ctx.stroke();
            }

            // Draw border
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
            ctx.lineWidth = 1 / globalScale;
            ctx.stroke();

            // Draw label
            if (globalScale > 1.2) {
              ctx.font = `${fontSize}px Inter`;
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';

              // Text shadow for readability
              ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
              ctx.shadowBlur = 4;

              ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
              ctx.fillText(label, nx, ny + 12);

              // Reset shadow
              ctx.shadowBlur = 0;
            }
          }}
        />
      )}

      {/* Detail Panel */}
      <AnimatePresence>
        {selectedNode && (
          <motion.div
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            className="absolute top-0 right-0 bottom-0 w-full sm:w-80 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xl border-l border-zinc-200 dark:border-white/10 p-6 sm:p-8 z-20 overflow-y-auto"
          >
            <button
              onClick={() => setSelectedNode(null)}
              className="absolute top-4 right-4 sm:top-6 sm:right-6 p-2 text-zinc-500 hover:text-zinc-900 dark:hover:text-white transition-colors bg-zinc-100 dark:bg-zinc-800/50 rounded-full"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="space-y-6 sm:space-y-8 mt-4 sm:mt-0">
              <div className="flex flex-col items-center text-center gap-3 sm:gap-4">
                <div className={`p-3 sm:p-4 rounded-2xl sm:rounded-3xl bg-opacity-20 ${
                  selectedNode.type === NodeType.WORKER ? 'bg-emerald-500 text-emerald-500' :
                  selectedNode.type === NodeType.RISK ? 'bg-rose-500 text-rose-500' :
                  selectedNode.type === NodeType.EPP ? 'bg-blue-500 text-blue-500' :
                  'bg-zinc-500 text-zinc-500'
                }`}>
                  {React.createElement(getNodeIcon(selectedNode.type), { className: 'w-6 h-6 sm:w-8 sm:h-8' })}
                </div>
                <div>
                  <span className="text-[9px] sm:text-[10px] font-black uppercase tracking-[0.2em] text-zinc-500 mb-1 block">
                    {selectedNode.type}
                  </span>
                  {(() => {
                    const effectiveKind = resolveEffectiveCanonicalKind(
                      selectedNode.metadata?.canonicalKind,
                      selectedNode.metadata?.flowStage,
                    );
                    return effectiveKind ? (
                      <span className="inline-block mb-1.5 px-2 py-0.5 rounded-full text-[9px] font-bold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                        ZK: {effectiveKind}
                      </span>
                    ) : null;
                  })()}
                  <h3 className="text-lg sm:text-xl font-black uppercase tracking-tight text-zinc-900 dark:text-white leading-tight">
                    {selectedNode.title}
                  </h3>
                </div>
              </div>

              <div className="space-y-3 sm:space-y-4">
                <h4 className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-zinc-500">Descripción</h4>
                <p className="text-[11px] sm:text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                  {selectedNode.description}
                </p>
              </div>

              {selectedNode.metadata?.normativa && (
                <div className="space-y-3 sm:space-y-4">
                  <h4 className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-zinc-500">Normativa Asociada</h4>
                  <div className="p-3 sm:p-4 bg-violet-500/10 border border-violet-500/20 rounded-xl sm:rounded-2xl">
                    <p className="text-[10px] sm:text-[11px] text-violet-400 font-medium leading-relaxed">
                      {selectedNode.metadata.normativa}
                    </p>
                  </div>
                </div>
              )}

              {/*
                * Backlinks panel — Round 14 Task 3.
                *
                * Shows every node that *points to* the currently selected
                * node (i.e. the inbound edges). Distinct from the outgoing
                * `selectedNode.connections` list because the graph stores
                * bidirectional edges as two separate arrayUnion writes
                * (see networkBackend.ts step 4): a node can technically
                * appear here without being in `selectedNode.connections`
                * if a write was partially applied. We compute fresh from
                * the live `nodes` array each render so any drift surfaces
                * immediately rather than relying on stale `connections`.
                *
                * Clicking a backlink pivots the drawer to that node by
                * routing through `handleNodeClick`, so the camera pan +
                * Backlinks recompute fire as if the user had clicked
                * directly on the graph.
                */}
              {(() => {
                const backlinks = nodes.filter(
                  (n) => n.id !== selectedNode.id && Array.isArray(n.connections) && n.connections.includes(selectedNode.id),
                );
                return (
                  <div className="space-y-3 sm:space-y-4">
                    <h4 className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-zinc-500">
                      Referencias entrantes
                      {backlinks.length > 0 && (
                        <span className="ml-2 px-1.5 py-0.5 bg-zinc-100 dark:bg-white/5 rounded text-zinc-600 dark:text-zinc-400 text-[8px]">
                          {backlinks.length}
                        </span>
                      )}
                    </h4>
                    {backlinks.length === 0 ? (
                      <p className="text-[10px] sm:text-[11px] text-zinc-500 dark:text-zinc-500 italic leading-relaxed">
                        Ningún nodo apunta a este aún.
                      </p>
                    ) : (
                      <ul className="space-y-1.5 sm:space-y-2">
                        {backlinks.map((bl) => {
                          const Icon = getNodeIcon(bl.type);
                          return (
                            <li key={bl.id}>
                              <button
                                type="button"
                                onClick={() => {
                                  // 13th wave analytics: a backlink click IS a
                                  // ZK link traversal between two nodes. Fire
                                  // first so a slow handler never drops the
                                  // event; the actual pivot follows.
                                  try {
                                    void analytics.track('knowledge.zk.link.traversed', {
                                      zk_node_id_from: selectedNode.id,
                                      zk_node_id_to: bl.id,
                                      link_kind: 'backlink',
                                    });
                                  } catch { /* analytics must never break user flow */ }
                                  handleNodeClick(bl);
                                }}
                                className="w-full flex items-center gap-2 px-2.5 py-2 bg-zinc-50 dark:bg-white/5 hover:bg-zinc-100 dark:hover:bg-white/10 rounded-lg sm:rounded-xl transition-colors text-left"
                              >
                                <span
                                  className="shrink-0 w-2 h-2 rounded-full"
                                  style={{ backgroundColor: getNodeColor(bl.type) }}
                                  aria-hidden="true"
                                />
                                <Icon className="w-3 h-3 text-zinc-500 dark:text-zinc-400 shrink-0" />
                                <span className="text-[10px] sm:text-[11px] font-bold text-zinc-700 dark:text-zinc-300 truncate">
                                  {bl.title}
                                </span>
                                <span className="ml-auto text-[8px] font-black uppercase tracking-widest text-zinc-400 dark:text-zinc-600 shrink-0">
                                  {bl.type}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                );
              })()}

              {selectedNode.tags.length > 0 && (
                <div className="space-y-3 sm:space-y-4">
                  <h4 className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-zinc-500">Etiquetas</h4>
                  <div className="flex flex-wrap gap-1.5 sm:gap-2">
                    {isCriticalNormative(selectedNode) && (
                      <span className="px-2 sm:px-3 py-1 bg-red-500 rounded-md sm:rounded-lg text-[8px] sm:text-[9px] font-bold text-white uppercase tracking-widest flex items-center gap-1 shadow-[0_0_10px_rgba(239,68,68,0.5)]">
                        <AlertTriangle className="w-3 h-3" />
                        Riesgo de Cierre de Faena
                      </span>
                    )}
                    {selectedNode.tags.map(tag => (
                      <span key={tag} className="px-2 sm:px-3 py-1 bg-zinc-100 dark:bg-white/5 rounded-md sm:rounded-lg text-[8px] sm:text-[9px] font-bold text-zinc-600 dark:text-zinc-400 uppercase tracking-widest">
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {contextualActions.length > 0 && (
                <div className="space-y-2.5 pt-4 border-t border-zinc-200 dark:border-white/5" data-testid="contextual-actions-section">
                  <h4 className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-zinc-500">
                    Acciones Contextuales
                  </h4>
                  <div className="flex flex-col gap-2">
                    {contextualActions.map((action) => {
                      const ActionIcon = CONTEXTUAL_ICON_MAP[action.icon] ?? ExternalLink;
                      const isConfirming = pendingConfirmActionId === action.id;
                      const button = (
                        <button
                          key={action.id}
                          type="button"
                          onClick={() => {
                            if (action.requiresConfirm && !isConfirming) {
                              setPendingConfirmActionId(action.id);
                              return;
                            }
                            void executeContextualAction(action, selectedNode);
                          }}
                          className={`w-full py-2.5 px-3.5 rounded-xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all active:scale-95 flex items-center justify-between gap-2 ${ACTION_CATEGORY_STYLE[action.category]}`}
                        >
                          <span className="flex items-center gap-2 truncate">
                            <ActionIcon className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate">{action.label}</span>
                          </span>
                          {action.requiresConfirm && !isConfirming && (
                            <span className="text-[8px] opacity-75 shrink-0">Confirmar</span>
                          )}
                        </button>
                      );

                      return (
                        <div key={action.id} className="space-y-1.5">
                          {action.tooltip ? (
                            <Tooltip content={action.tooltip}>{button}</Tooltip>
                          ) : (
                            button
                          )}
                          {isConfirming && (
                            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/30">
                              <span className="text-[9px] font-bold text-amber-700 dark:text-amber-300">
                                ¿Confirmar acción?
                              </span>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => void executeContextualAction(action, selectedNode)}
                                  className="px-2.5 py-1 rounded-lg bg-amber-500 text-white text-[9px] font-black uppercase tracking-wider"
                                >
                                  Sí, confirmar
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPendingConfirmActionId(null)}
                                  className="px-2 py-1 rounded-lg bg-zinc-200 dark:bg-white/10 text-zinc-700 dark:text-zinc-300 text-[9px] font-bold uppercase tracking-wider"
                                >
                                  Cancelar
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="pt-6 sm:pt-8 border-t border-zinc-200 dark:border-white/5 flex flex-col gap-2 sm:gap-3">
                {/* Contextual Actions based on Node Type */}
                {selectedNode.type === NodeType.RISK && (
                  <>
                    <button 
                      onClick={() => window.location.href = `/pts?title=${encodeURIComponent(selectedNode.title)}&desc=${encodeURIComponent(selectedNode.description)}&normative=${encodeURIComponent(selectedNode.metadata?.normativa || '')}`}
                      className="w-full py-3 sm:py-4 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all active:scale-95 flex items-center justify-center gap-2"
                    >
                      <FileText className="w-4 h-4" /> Generar PTS Automático
                    </button>
                    <button 
                      onClick={() => handleAnalyzeCauses(selectedNode)}
                      disabled={isAnalyzingCauses || !isOnline}
                      className={`w-full py-3 sm:py-4 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all flex items-center justify-center gap-2 ${
                        !isOnline 
                          ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500 cursor-not-allowed'
                          : 'bg-rose-500/10 hover:bg-rose-500/20 text-rose-600 dark:text-rose-400'
                      } disabled:opacity-50`}
                    >
                      {isAnalyzingCauses ? <AlertTriangle className="w-4 h-4 animate-pulse" /> : <Search className="w-4 h-4" />}
                      {isAnalyzingCauses ? 'Analizando Causas...' : 'Analizar Causas Raíz'}
                    </button>
                  </>
                )}
                
                {selectedNode.type === NodeType.WORKER && (
                  <button 
                    onClick={() => window.location.href = `/curriculum`}
                    className="w-full py-3 sm:py-4 bg-blue-500/10 hover:bg-blue-500/20 text-blue-600 dark:text-blue-400 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all active:scale-95 flex items-center justify-center gap-2"
                  >
                    <User className="w-4 h-4" /> Ver Currículum Preventivo
                  </button>
                )}

                {selectedNode.type === NodeType.NORMATIVE && (
                  <button
                    onClick={() => {
                      // ── Round 16 (R1): prefer a deep-link to the
                      // specific BCN Norma/Parte when the node carries
                      // those identifiers. Falls back to the search
                      // results page when the metadata is missing —
                      // existing nodes need to be enriched with
                      // `bcnNormaId` (and optionally `bcnIdParte`)
                      // before this fallback can be removed (deferred
                      // to a future round; track via the A2 NIT).
                      const meta = (selectedNode.metadata ?? {}) as {
                        bcnNormaId?: string | number;
                        bcnIdParte?: string | number;
                      };
                      let url: string;
                      if (meta.bcnNormaId) {
                        const params = new URLSearchParams({
                          idNorma: String(meta.bcnNormaId),
                        });
                        if (meta.bcnIdParte) {
                          params.set('idParte', String(meta.bcnIdParte));
                        }
                        url = `https://www.bcn.cl/leychile/navegar?${params.toString()}`;
                      } else {
                        url = `https://www.bcn.cl/leychile/consulta/busqueda?texto=${encodeURIComponent(selectedNode.title)}`;
                      }
                      window.open(url, '_blank');
                    }}
                    className="w-full py-3 sm:py-4 bg-violet-500/10 hover:bg-violet-500/20 text-violet-600 dark:text-violet-400 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all active:scale-95 flex items-center justify-center gap-2"
                  >
                    <FileText className="w-4 h-4" /> Leer Ley Completa (BCN)
                  </button>
                )}

                <button 
                  onClick={() => handleSimulatePropagation(selectedNode)}
                  disabled={isSimulatingPropagation || !isOnline}
                  className={`w-full py-3 sm:py-4 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all flex items-center justify-center gap-2 ${
                    !isOnline 
                      ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500 cursor-not-allowed'
                      : propagatingNode === selectedNode.id 
                        ? 'bg-rose-500 text-white' 
                        : 'bg-amber-500/20 text-amber-600 dark:text-amber-500 hover:bg-amber-500/30'
                  } disabled:opacity-50`}
                >
                  {!isOnline ? (
                    <WifiOff className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                  ) : (
                    <Zap className={`w-3.5 h-3.5 sm:w-4 sm:h-4 ${isSimulatingPropagation ? 'animate-pulse' : ''}`} />
                  )}
                  {!isOnline ? 'Requiere Conexión' : isSimulatingPropagation ? 'Analizando...' : propagatingNode === selectedNode.id ? 'Detener Análisis' : 'Analizar Propagación'}
                </button>
                <button 
                  onClick={() => setFocusMode(!focusMode)}
                  className={`w-full py-3 sm:py-4 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all flex items-center justify-center gap-2 ${
                    focusMode
                      ? 'bg-emerald-500 text-white'
                      : 'bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  <Filter className="w-4 h-4" /> {focusMode ? 'Mostrar Toda la Red' : 'Enfocar Vecindario'}
                </button>
                <button 
                  onClick={handleExportPDF}
                  className="w-full py-3 sm:py-4 bg-orange-500/10 hover:bg-orange-500/20 text-orange-600 dark:text-orange-400 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all active:scale-95 flex items-center justify-center gap-2"
                >
                  <FileText className="w-4 h-4" /> Exportar Charla 5 Min
                </button>
                <button 
                  onClick={() => setShowQR(!showQR)}
                  className="w-full py-3 sm:py-4 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-600 dark:text-indigo-400 rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all active:scale-95 flex items-center justify-center gap-2"
                >
                  <Box className="w-4 h-4" /> {showQR ? 'Ocultar QR' : 'Sincronización P2P (QR)'}
                </button>
                <button className="w-full py-3 sm:py-4 bg-zinc-100 dark:bg-white/5 hover:bg-zinc-200 dark:hover:bg-white/10 text-zinc-900 dark:text-white rounded-xl sm:rounded-2xl text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-all active:scale-95">
                  Ver Nodo Completo
                </button>
              </div>

              {showQR && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  className="mt-4 sm:mt-6 p-4 bg-white dark:bg-zinc-800 rounded-xl sm:rounded-2xl flex flex-col items-center justify-center gap-4"
                >
                  <p className="text-xs text-zinc-500 text-center">
                    Escanea este código con otro dispositivo para transferir este nodo de conocimiento (Air-gapped).
                  </p>
                  <div className="p-4 bg-white rounded-xl">
                    <QRCodeSVG 
                      value={JSON.stringify({
                        id: selectedNode.id,
                        title: selectedNode.title,
                        type: selectedNode.type,
                        description: selectedNode.description,
                        tags: selectedNode.tags
                      })} 
                      size={200}
                      level="H"
                      includeMargin={true}
                    />
                  </div>
                </motion.div>
              )}

              {propagationResult && propagatingNode === selectedNode.id && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="mt-4 sm:mt-6 p-3 sm:p-4 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/20 rounded-xl sm:rounded-2xl space-y-3 sm:space-y-4"
                >
                  <div className="flex items-center gap-2 text-rose-600 dark:text-rose-500">
                    <AlertTriangle className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                    <h4 className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest">Análisis de Propagación</h4>
                  </div>
                  
                  <div>
                    <p className="text-[11px] sm:text-xs text-zinc-700 dark:text-zinc-300 leading-relaxed">
                      {propagationResult.explanation}
                    </p>
                  </div>

                  {propagationResult.recommendedActions && propagationResult.recommendedActions.length > 0 && (
                    <div className="space-y-1.5 sm:space-y-2">
                      <h5 className="text-[9px] sm:text-[10px] font-bold uppercase tracking-widest text-zinc-500">Acciones Recomendadas</h5>
                      <ul className="space-y-1.5 sm:space-y-2">
                        {propagationResult.recommendedActions.map((action: string, i: number) => (
                          <li key={i} className="text-[11px] sm:text-xs text-zinc-600 dark:text-zinc-400 flex items-start gap-2">
                            <span className="text-rose-500 mt-0.5">•</span>
                            <span>{action}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </motion.div>
              )}
              {causeAnalysisResult && selectedNode.type === NodeType.RISK && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="mt-4 sm:mt-6 p-3 sm:p-4 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/20 rounded-xl sm:rounded-2xl space-y-3 sm:space-y-4"
                >
                  <div className="flex items-center gap-2 text-rose-600 dark:text-rose-500">
                    <Search className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                    <h4 className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest">Ruta de Prevención (Causas Raíz)</h4>
                  </div>
                  
                  <div>
                    <p className="text-[11px] sm:text-xs text-zinc-700 dark:text-zinc-300 leading-relaxed">
                      {causeAnalysisResult.explanation}
                    </p>
                  </div>

                  {causeAnalysisResult.rootCauses && causeAnalysisResult.rootCauses.length > 0 && (
                    <div className="space-y-1.5 sm:space-y-2">
                      <h5 className="text-[9px] sm:text-[10px] font-bold uppercase tracking-widest text-zinc-500">Causas Principales a Investigar</h5>
                      <ul className="space-y-1.5 sm:space-y-2">
                        {causeAnalysisResult.rootCauses.map((cause: string, i: number) => (
                          <li key={i} className="text-[11px] sm:text-xs text-zinc-600 dark:text-zinc-400 flex items-start gap-2">
                            <span className="text-rose-500 mt-0.5">•</span>
                            <span>{cause}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {causeAnalysisResult.recommendedActions && causeAnalysisResult.recommendedActions.length > 0 && (
                    <div className="space-y-1.5 sm:space-y-2">
                      <h5 className="text-[9px] sm:text-[10px] font-bold uppercase tracking-widest text-zinc-500">Acciones en Terreno</h5>
                      <ul className="space-y-1.5 sm:space-y-2">
                        {causeAnalysisResult.recommendedActions.map((action: string, i: number) => (
                          <li key={i} className="text-[11px] sm:text-xs text-zinc-600 dark:text-zinc-400 flex items-start gap-2">
                            <span className="text-emerald-500 mt-0.5">✓</span>
                            <span>{action}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </motion.div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Legend */}
      <div className="hidden sm:block absolute bottom-6 left-6 p-4 bg-white/80 dark:bg-zinc-900/80 backdrop-blur-md border border-zinc-200 dark:border-white/10 rounded-2xl space-y-2 pointer-events-none">
        <h4 className="text-[8px] font-black uppercase tracking-widest text-zinc-500 mb-2">Leyenda</h4>
        <div className="flex flex-col gap-2">
          {([NodeType.PROJECT, NodeType.WORKER, NodeType.RISK, NodeType.FINDING, NodeType.AUDIT, NodeType.NORMATIVE] as const).map(t => (
            <div key={t} className="flex items-center gap-2">
              <div className="w-2 h-2 rounded-full" style={{ backgroundColor: getNodeColor(t) }} />
              <span className="text-[9px] font-bold text-zinc-600 dark:text-zinc-400 uppercase tracking-widest">{t}</span>
            </div>
          ))}
        </div>
        {activeEdgeTypes.length > 0 && (
          <div className="pt-2 mt-2 border-t border-zinc-200 dark:border-white/10 space-y-1.5" data-testid="typed-edge-legend">
            <h4 className="text-[8px] font-black uppercase tracking-widest text-zinc-500">Relaciones</h4>
            <div className="flex flex-col gap-1.5">
              {activeEdgeTypes.map((type) => (
                <div key={type} className="flex items-center gap-2">
                  <div className="w-4 h-0.5 rounded" style={{ backgroundColor: KNOWLEDGE_GRAPH_EDGE_STYLE[type].color }} />
                  <span className="text-[9px] font-bold text-zinc-600 dark:text-zinc-400 uppercase tracking-widest">
                    {KNOWLEDGE_GRAPH_EDGE_STYLE[type].label}
                  </span>
                </div>
              ))}
            </div>
            <p className="text-[8px] font-bold text-zinc-400 dark:text-zinc-500">La flecha indica el sentido</p>
          </div>
        )}
      </div>
    </div>
  );
}

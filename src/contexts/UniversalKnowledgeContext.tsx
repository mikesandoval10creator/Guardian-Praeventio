import React, { createContext, useContext, useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { RiskNode, EnvironmentContext } from '../types';
import type { EdgeType } from '../services/zettelkasten/edges';
import { db, collection, onSnapshot, query, orderBy, where, limit, handleFirestoreError, OperationType } from '../services/firebase';
import { useFirebase } from './FirebaseContext';
import { useProject } from './ProjectContext';
import { fetchEnvironmentContext } from '../services/orchestratorService';
import {
  connectGraphNodes,
  createGraphNode,
  migrateGraphNodes,
} from '../services/zettelkasten/graphMutations';
import {
  buildProjectEdges,
  filterProjectNodes,
} from '../services/zettelkasten/knowledgeBoundary';

import { get, set } from 'idb-keyval';
import { logger } from '../utils/logger';
import {
  applyMigrations,
  needsUpgrade,
} from '../services/migration/registry';
import {
  TWO_LANE_STRUCTURAL_LIMIT,
  TWO_LANE_RECENT_LIMIT,
  mergeTwoLaneNodes,
  isMissingIndexError,
  isValidGraphLayer,
  resolveGraphLayer,
} from '../services/zettelkasten/graphLayer';

export interface KnowledgeGraph {
  nodes: RiskNode[];
  edges: { from: string; to: string }[];
}

// F5-1 / F6-6b — presupuesto del suscriptor de nodos en dos carriles
// (500 anclas estructurales + 1500 recientes legacy-safe = 2000).
export const UNIVERSAL_KNOWLEDGE_NODE_LIMIT = 2000;
export const UNIVERSAL_KNOWLEDGE_STRUCTURAL_LIMIT = TWO_LANE_STRUCTURAL_LIMIT;
export const UNIVERSAL_KNOWLEDGE_RECENT_LIMIT = TWO_LANE_RECENT_LIMIT;

interface UniversalKnowledgeContextType {
  nodes: RiskNode[];
  loading: boolean;
  truncated: boolean;
  projectClusters: Record<string, RiskNode[]>;
  environment: EnvironmentContext | null;
  communityGlossary: any[];
  graph: KnowledgeGraph;
  stats: {
    totalNodes: number;
    totalConnections: number;
    nodesByType: Record<string, number>;
    highRiskNodes: number;
    projectCount: number;
    avgConnections: string;
  };
  createNode: (data: Omit<RiskNode, 'id'>) => Promise<string>;
  createEdge: (fromId: string, toId: string, type?: EdgeType) => Promise<void>;
}

const UniversalKnowledgeContext = createContext<UniversalKnowledgeContextType | undefined>(undefined);

export function UniversalKnowledgeProvider({ children }: { children: React.ReactNode }) {
  const [nodes, setNodes] = useState<RiskNode[]>([]);
  const nodesRef = useRef<RiskNode[]>([]);
  const [communityGlossary, setCommunityGlossary] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [truncated, setTruncated] = useState(false);
  const [environment, setEnvironment] = useState<EnvironmentContext | null>(null);
  const { isAuthReady, user, userIndustry } = useFirebase();
  const { selectedProject } = useProject();
  const environmentProjectLat = selectedProject?.coordinates?.lat;
  const environmentProjectLng = selectedProject?.coordinates?.lng;

  // Fetch Environment Data (Orchestrator)
  useEffect(() => {
    let isMounted = true;
    const hasCoordinates =
      typeof environmentProjectLat === 'number' &&
      Number.isFinite(environmentProjectLat) &&
      environmentProjectLat >= -90 &&
      environmentProjectLat <= 90 &&
      typeof environmentProjectLng === 'number' &&
      Number.isFinite(environmentProjectLng) &&
      environmentProjectLng >= -180 &&
      environmentProjectLng <= 180;

    if (!hasCoordinates) {
      setEnvironment(null);
      return () => {
        isMounted = false;
      };
    }

    const loadEnvironment = async () => {
      try {
        const envData = await fetchEnvironmentContext(
          environmentProjectLat,
          environmentProjectLng,
        );
        if (isMounted) {
          setEnvironment(envData);
        }
      } catch (error) {
        logger.error('Error loading environment context:', error);
      }
    };

    loadEnvironment();

    // Refresh environment data every 15 minutes
    const interval = setInterval(loadEnvironment, 15 * 60 * 1000);

    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, [
    selectedProject?.id,
    environmentProjectLat,
    environmentProjectLng,
  ]);

  useEffect(() => {
    if (!isAuthReady || !user) {
      nodesRef.current = [];
      setNodes([]);
      setCommunityGlossary([]);
      setTruncated(false);
      setLoading(false);
      return undefined;
    }

    // No project selected â†’ don't subscribe yet. We surface an empty list
    // and `loading=false` so consumers can render their "select a project"
    // empty states. Without this guard we would issue a wide-open
    // collection query that the security rules would reject (and hammer
    // Firestore on every render).
    if (!selectedProject) {
      nodesRef.current = [];
      setNodes([]);
      setTruncated(false);
      setLoading(false);
      return undefined;
    }

    // Scope the subscription to the active project. Global knowledge is not
    // included from the top-level `nodes` collection until it has an explicit
    // publication model with tenant authorization. Querying `projectId in
    // [active, global]` would fail the Firestore list rule for `global` and
    // could turn a project graph into an authorization/error boundary.
    // This also keeps the data shape consistent with useRiskEngine.ts.
    const activeProjectId = selectedProject.id;
    let structuralNodes: RiskNode[] = [];
    let recentNodes: RiskNode[] = [];
    let structuralTruncated = false;
    let recentTruncated = false;
    const queuedMigrationIds = new Set<string>();

    const processSnapshot = (snapshot: {
      docs: Array<{ id: string; data: () => Record<string, unknown> }>;
    }): RiskNode[] => {
      // Sprint 24 (Bucket MM.2): lazy schema upgrade on read.
      const upgradesPending: string[] = [];
      const snapshotNodes = snapshot.docs.map((doc) => {
        const data = doc.data();
        const raw = {
          id: doc.id,
          ...data,
          description: data.description || data.content || '',
        };
        if (needsUpgrade(raw)) {
          const upgraded = applyMigrations(raw);
          if (!queuedMigrationIds.has(doc.id)) {
            queuedMigrationIds.add(doc.id);
            upgradesPending.push(doc.id);
          }
          return upgraded as RiskNode;
        }
        return raw as RiskNode;
      });

      if (upgradesPending.length > 0) {
        const persist = () => {
          void migrateGraphNodes(upgradesPending, activeProjectId).catch((err) => {
            logger.warn('Lazy schema upgrade queue failed', {
              nodeIds: upgradesPending,
              error: String(err),
            });
          });
        };
        const ric = globalThis.requestIdleCallback;
        if (typeof ric === 'function') {
          ric(persist, { timeout: 2000 });
        } else {
          Promise.resolve().then(persist);
        }
      }

      return filterProjectNodes(snapshotNodes, activeProjectId);
    };

    const publishMerged = () => {
      const combined = mergeTwoLaneNodes(structuralNodes, recentNodes);
      const snapshotIds = new Set(combined.map((node) => node.id));
      const pendingLocalNodes = nodesRef.current.filter(
        (node) =>
          node.isPendingSync &&
          node.projectId === activeProjectId &&
          !snapshotIds.has(node.id),
      );
      const mergedNodes = [...pendingLocalNodes, ...combined];

      nodesRef.current = mergedNodes;
      setNodes(mergedNodes);
      setTruncated(structuralTruncated || recentTruncated);
    };

    // Carril A (structural, limit 500): protege anclas estructurales contra
    // expulsión por ráfagas de eventos; degrada en silencio si el índice
    // compuesto aún no fue desplegado (`failed-precondition`).
    const structuralQuery = query(
      collection(db, 'nodes'),
      where('projectId', '==', activeProjectId),
      where('graphLayer', '==', 'structural'),
      orderBy('updatedAt', 'desc'),
      limit(UNIVERSAL_KNOWLEDGE_STRUCTURAL_LIMIT),
    );
    const unsubscribeStructural = onSnapshot(structuralQuery, (snapshot) => {
      structuralTruncated = snapshot.docs.length >= UNIVERSAL_KNOWLEDGE_STRUCTURAL_LIMIT;
      if (structuralTruncated) {
        logger.warn('UniversalKnowledgeProvider: structural nodes lane hit the cap', {
          limit: UNIVERSAL_KNOWLEDGE_STRUCTURAL_LIMIT,
          projectId: activeProjectId,
        });
      }
      structuralNodes = processSnapshot(snapshot);
      publishMerged();
    }, (error) => {
      if (isMissingIndexError(error)) {
        logger.warn('UniversalKnowledgeProvider: structural graphLayer index missing; falling back to recent lane', {
          projectId: activeProjectId,
        });
      } else {
        logger.warn('UniversalKnowledgeProvider: structural nodes lane failed; keeping recent lane', {
          projectId: activeProjectId,
          error: String(error),
        });
      }
      structuralNodes = [];
      structuralTruncated = false;
      publishMerged();
    });

    // Carril B (recent / legacy-safe, limit 1500): sin filtro `graphLayer`
    // para mantener visibles los documentos históricos sin backfill.
    const recentQuery = query(
      collection(db, 'nodes'),
      where('projectId', '==', activeProjectId),
      orderBy('updatedAt', 'desc'),
      limit(UNIVERSAL_KNOWLEDGE_RECENT_LIMIT),
    );
    const unsubscribeRecent = onSnapshot(recentQuery, (snapshot) => {
      recentTruncated = snapshot.docs.length >= UNIVERSAL_KNOWLEDGE_RECENT_LIMIT;
      if (recentTruncated) {
        logger.warn('UniversalKnowledgeProvider: recent nodes lane hit the cap', {
          limit: UNIVERSAL_KNOWLEDGE_RECENT_LIMIT,
          projectId: activeProjectId,
        });
      }
      recentNodes = processSnapshot(snapshot);
      publishMerged();
      setLoading(false);
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, 'nodes');
      setLoading(false);
    });

    // Fetch Community Glossary for the user's industry
    // We don't need real-time updates for glossary, just fetch once per session
    import('../services/firebase').then(({ getDocs, where }) => {
      const glossaryQuery = query(
        collection(db, 'community_glossary'),
        where('industry', 'in', [userIndustry, 'General'])
      );
      getDocs(glossaryQuery).then(snapshot => {
        const glossary = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        setCommunityGlossary(glossary);
        // Save to IndexedDB for offline access
        set(`community_glossary_${userIndustry}`, glossary);
      }).catch(async (error) => {
        logger.error("Error fetching community glossary:", error);
        // Try to load from IndexedDB if offline
        const cached = await get(`community_glossary_${userIndustry}`);
        if (cached) {
          setCommunityGlossary(cached as any[]);
        }
      });
    });

    return () => {
      if (typeof unsubscribeStructural === 'function') unsubscribeStructural();
      if (typeof unsubscribeRecent === 'function') unsubscribeRecent();
    };
  }, [isAuthReady, user, userIndustry, selectedProject?.id]);

  const projectClusters = useMemo(() => {
    return nodes.reduce((acc, node) => {
      const projectId = node.projectId || 'global';
      if (!acc[projectId]) acc[projectId] = [];
      acc[projectId].push(node);
      return acc;
    }, {} as Record<string, RiskNode[]>);
  }, [nodes]);

  const graph = useMemo<KnowledgeGraph>(() => {
    return { nodes, edges: buildProjectEdges(nodes) };
  }, [nodes]);

  const createNode = useCallback(async (data: Omit<RiskNode, 'id'>): Promise<string> => {
    if (!user) throw new Error('User must be authenticated to create nodes');
    if (!selectedProject) throw new Error('A project must be selected to create nodes');

    // The project is selected by the provider, never by an arbitrary caller.
    // Do not allow a stale/foreign projectId nested in the node payload to
    // cross the mutation boundary.
    const { projectId: _ignoredProjectId, ...projectData } = data;
    const nodeId = await createGraphNode(projectData, selectedProject.id);
    const now = new Date().toISOString();
    const optimisticNode: RiskNode = {
      ...projectData,
      id: nodeId,
      projectId: selectedProject.id,
      graphLayer: isValidGraphLayer(projectData.graphLayer)
        ? projectData.graphLayer
        : resolveGraphLayer({
            type: projectData.type,
            canonicalKind:
              typeof projectData.metadata?.canonicalKind === 'string'
                ? projectData.metadata.canonicalKind
                : undefined,
          }),
      metadata: { ...projectData.metadata, authorId: user.uid },
      createdAt: now,
      updatedAt: now,
      isPendingSync: true,
    };
    // Keep nodesRef synchronously up to date so sequential createNode -> createEdge
    // calls in the same async handler see the new node before React re-renders.
    nodesRef.current = [
      optimisticNode,
      ...nodesRef.current.filter((node) => node.id !== nodeId),
    ];
    // Preserve Firestore SDK's previous latency-compensated UX while the
    // server-authoritative operation drains from the offline queue.
    setNodes((current) => [
      optimisticNode,
      ...current.filter((node) => node.id !== nodeId),
    ]);
    return nodeId;
  }, [user, selectedProject]);

  const createEdge = useCallback(async (fromId: string, toId: string, type?: EdgeType): Promise<void> => {
    if (!selectedProject) throw new Error('A project must be selected to connect nodes');
    if (fromId === toId) throw new Error('A node cannot connect to itself');
    const projectNodeIds = new Set(
      filterProjectNodes(nodesRef.current, selectedProject.id).map((node) => node.id),
    );
    if (!projectNodeIds.has(fromId) || !projectNodeIds.has(toId)) {
      throw new Error('Both nodes must belong to the selected project');
    }

    await connectGraphNodes(fromId, toId, selectedProject.id, type);
    const applyConnection = (current: RiskNode[]) => current.map((node) => {
      if (node.id === fromId) {
        return { ...node, connections: Array.from(new Set([...node.connections, toId])), isPendingSync: true };
      }
      if (node.id === toId) {
        return { ...node, connections: Array.from(new Set([...node.connections, fromId])), isPendingSync: true };
      }
      return node;
    });
    nodesRef.current = applyConnection(nodesRef.current);
    setNodes(applyConnection);
  }, [selectedProject]);

  const stats = useMemo(() => {
    const nodesByType: Record<string, number> = {};
    let totalConnections = 0;
    let highRiskNodes = 0;
    const projectIds = new Set<string>();

    nodes.forEach(node => {
      nodesByType[node.type] = (nodesByType[node.type] || 0) + 1;
      totalConnections += node.connections.length;
      if (node.projectId) projectIds.add(node.projectId);

      // Heuristic for high risk nodes (can be refined)
      if (node.type === 'Riesgo' && (node.tags.includes('Crítico') || node.tags.includes('Alto'))) {
        highRiskNodes++;
      }
    });

    return {
      totalNodes: nodes.length,
      totalConnections: totalConnections / 2, // Bi-directional
      nodesByType,
      highRiskNodes,
      projectCount: projectIds.size,
      avgConnections: nodes.length > 0 ? (totalConnections / nodes.length).toFixed(1) : '0'
    };
  }, [nodes]);

  // Plan 2026-05-23 perf — memoize value. createNode + createEdge ya
  // están en useCallback (líneas 222-242), stats ya en useMemo (línea 244),
  // projectClusters + graph + communityGlossary están en useMemo arriba.
  // Consumers: Zettelkasten page, KnowledgeGraph, SafetyCoach, varios
  // hooks que leen nodes para RAG. Sin esta memo, cada render del
  // Provider re-rendereaba toda la cadena de UI del grafo de conocimiento.
  const contextValue = useMemo(
    () => ({ nodes, loading, truncated, projectClusters, environment, communityGlossary, graph, stats, createNode, createEdge }),
    [nodes, loading, truncated, projectClusters, environment, communityGlossary, graph, stats, createNode, createEdge],
  );

  return (
    <UniversalKnowledgeContext.Provider value={contextValue}>
      {children}
    </UniversalKnowledgeContext.Provider>
  );
}

export function useUniversalKnowledge() {
  const context = useContext(UniversalKnowledgeContext);
  if (context === undefined) {
    throw new Error('useUniversalKnowledge must be used within a UniversalKnowledgeProvider');
  }
  return context;
}

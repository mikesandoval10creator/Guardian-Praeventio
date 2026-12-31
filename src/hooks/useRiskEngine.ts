import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { RiskNode, NodeType } from '../types';
import { db, collection, onSnapshot, query, orderBy, handleFirestoreError, OperationType, where, limit } from '../services/firebase';
import { useFirebase } from '../contexts/FirebaseContext';
import { autoConnectNodes, enrichNodeData, generateEmbeddingsBatch } from '../services/geminiService';
import { useOnlineStatus } from './useOnlineStatus';
import { usePendingActions } from './usePendingActions';
import { matrixSyncManager } from '../services/syncManager';
import { useProject } from '../contexts/ProjectContext';
import { logger } from '../utils/logger';
import { connectGraphNodes } from '../services/zettelkasten/graphMutations';
import { isNodeActiveForCalculations } from '../services/knowledge/ingestionReview';
import type { EdgeType } from '../services/zettelkasten/edges';
import {
  TWO_LANE_STRUCTURAL_LIMIT,
  TWO_LANE_RECENT_LIMIT,
  mergeTwoLaneNodes,
  isMissingIndexError,
  isValidGraphLayer,
  resolveGraphLayer,
} from '../services/zettelkasten/graphLayer';

// PR 1D / F6-6b — presupuesto del suscriptor de nodos en dos carriles
// (500 anclas estructurales + 1500 recientes legacy-safe = 2000).
export const RISK_ENGINE_NODE_LIMIT = 2000;
export const RISK_ENGINE_STRUCTURAL_LIMIT = TWO_LANE_STRUCTURAL_LIMIT;
export const RISK_ENGINE_RECENT_LIMIT = TWO_LANE_RECENT_LIMIT;

export const useRiskEngine = () => {
  const [fetchedNodes, setFetchedNodes] = useState<RiskNode[]>([]);
  const [loading, setLoading] = useState(true);
  // Round 14 Task 5: surface the Firestore subscription error so consumer
  // pages (RiskNetwork, Audits, ...) can render a Spanish-CL error banner.
  // We still funnel through `handleFirestoreError` for telemetry / logging
  // — the new state is purely a UI hook. Cleared back to `null` whenever
  // the subscription is reset or a successful snapshot arrives.
  const [error, setError] = useState<Error | null>(null);
  const { isAuthReady, user } = useFirebase();
  const healerRanRef = useRef(false);
  const { selectedProject } = useProject();
  const isOnline = useOnlineStatus();
  const pendingActions = usePendingActions();
  const [syncOperations, setSyncOperations] = useState<any[]>([]);

  useEffect(() => {
    const unsubscribe = matrixSyncManager.subscribe(() => {
      setSyncOperations(matrixSyncManager.getPendingOperations());
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!isAuthReady || !user || !selectedProject) {
      setFetchedNodes([]);
      setError(null);
      setLoading(false);
      return undefined;
    }

    const activeProjectId = selectedProject.id;
    let structuralNodes: RiskNode[] = [];
    let recentNodes: RiskNode[] = [];
    let recentSettled = false;

    const mapDocs = (docs: Array<{ id: string; data: () => Record<string, unknown> }>) =>
      docs
        .map((doc) => {
          const data = doc.data();
          return {
            id: doc.id,
            ...data,
            description: data.description || data.content || '',
          };
        }) as RiskNode[];

    const publishMerged = () => {
      setFetchedNodes(mergeTwoLaneNodes(structuralNodes, recentNodes));
    };

    // Carril A (structural, limit 500): protege normas, IPER, controles y
    // activos de ser expulsados por ráfagas de eventos. Degrada en silencio si
    // el índice compuesto aún no fue desplegado (`failed-precondition`).
    const structuralQuery = query(
      collection(db, 'nodes'),
      where('projectId', '==', activeProjectId),
      where('graphLayer', '==', 'structural'),
      orderBy('updatedAt', 'desc'),
      limit(RISK_ENGINE_STRUCTURAL_LIMIT),
    );
    const unsubscribeStructural = onSnapshot(structuralQuery, (snapshot) => {
      if (snapshot.docs.length >= RISK_ENGINE_STRUCTURAL_LIMIT) {
        logger.warn('useRiskEngine: structural nodes lane hit the cap', {
          limit: RISK_ENGINE_STRUCTURAL_LIMIT,
          projectId: activeProjectId,
        });
      }
      // Firestore is the authority, but keep a strict client-side boundary too.
      structuralNodes = mapDocs(snapshot.docs).filter((node) => node.projectId === activeProjectId);
      publishMerged();
      if (recentSettled) {
        setLoading(false);
      }
    }, (err) => {
      if (isMissingIndexError(err)) {
        logger.warn('useRiskEngine: structural graphLayer index missing; falling back to recent lane', {
          projectId: activeProjectId,
        });
      } else {
        logger.warn('useRiskEngine: structural nodes lane failed; keeping recent lane', {
          projectId: activeProjectId,
          error: String(err),
        });
      }
      structuralNodes = [];
      publishMerged();
    });

    // Carril B (recent / legacy-safe, limit 1500): sin filtro `graphLayer`
    // para que documentos históricos sin backfill sigan visibles.
    const recentQuery = query(
      collection(db, 'nodes'),
      where('projectId', '==', activeProjectId),
      orderBy('updatedAt', 'desc'),
      limit(RISK_ENGINE_RECENT_LIMIT),
    );
    const unsubscribeRecent = onSnapshot(recentQuery, (snapshot) => {
      if (snapshot.docs.length >= RISK_ENGINE_RECENT_LIMIT) {
        logger.warn('useRiskEngine: recent nodes lane hit the cap', {
          limit: RISK_ENGINE_RECENT_LIMIT,
          projectId: activeProjectId,
        });
      }
      // Firestore is the authority, but keep a strict client-side boundary too:
      // stale/malformed snapshots must never leak nodes from another project.
      recentNodes = mapDocs(snapshot.docs).filter((node) => node.projectId === activeProjectId);
      recentSettled = true;
      publishMerged();
      setError(null);
      setLoading(false);
    }, (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'nodes');
      } catch (handledErr) {
        logger.warn('useRiskEngine: recent nodes lane failed', {
          projectId: activeProjectId,
          error: String(handledErr),
        });
      }
      setError(err as Error);
      setLoading(false);
    });

    return () => {
      if (typeof unsubscribeStructural === 'function') unsubscribeStructural();
      if (typeof unsubscribeRecent === 'function') unsubscribeRecent();
    };
  }, [isAuthReady, user, selectedProject]);

  const nodes = useMemo(() => {
    const pendingNodes = pendingActions
      .filter(action => action.data?.createNode && action.data?.nodeData)
      .map(action => ({
        ...action.data.nodeData,
        projectId: selectedProject?.id ?? action.data.nodeData.projectId,
        id: `pending-${action.timestamp}`, // Temporary ID
        createdAt: new Date(action.timestamp).toISOString(),
        updatedAt: new Date(action.timestamp).toISOString(),
        isPendingSync: true
      } as RiskNode))
      .filter(node => !selectedProject?.id || node.projectId === selectedProject.id);

    // We also need to handle updates to nodes if any
    const pendingUpdates = pendingActions
      .filter(action => action.type === 'update' && action.collection === 'nodes')
      .reduce((acc, action) => {
        if (action.data?.id) {
          acc[action.data.id] = action.data;
        }
        return acc;
      }, {} as Record<string, any>);

    const pendingDeletes = new Set(
      pendingActions
        .filter(action => action.type === 'delete' && action.collection === 'nodes')
        .map(action => action.data?.id)
    );

    const syncUpdates = syncOperations.reduce((acc, op) => {
      if (op.type === 'update') acc[op.id] = op.data;
      return acc;
    }, {} as Record<string, any>);

    const syncDeletes = new Set(
      syncOperations.filter(op => op.type === 'delete').map(op => op.id)
    );

    const projectId = selectedProject?.id;
    const syncNewNodes = syncOperations
      .filter(op => op.type === 'set')
      .map(op => ({ ...op.data, projectId: projectId ?? op.data?.projectId, isPendingSync: true } as RiskNode))
      .filter(node => !projectId || node.projectId === projectId);

    const mergedNodes = fetchedNodes
      .filter(node => !pendingDeletes.has(node.id) && !syncDeletes.has(node.id))
      .map(node => {
        let updatedNode = { ...node };
        if (pendingUpdates[node.id]) {
          updatedNode = { ...updatedNode, ...pendingUpdates[node.id], isPendingSync: true };
        }
        if (syncUpdates[node.id]) {
          updatedNode = { ...updatedNode, ...syncUpdates[node.id], isPendingSync: true };
        }
        return updatedNode;
      });

    return [...pendingNodes, ...syncNewNodes, ...mergedNodes]
      .filter(isNodeActiveForCalculations)
      .sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
  }, [fetchedNodes, pendingActions, syncOperations, selectedProject]);

  useEffect(() => {
    matrixSyncManager.setNodesProvider(() => nodes);
  }, [nodes]);

  // Background Auto-Healer: runs once per session to avoid exhausting API quota
  useEffect(() => {
    if (!user || fetchedNodes.length === 0 || healerRanRef.current) return undefined;
    healerRanRef.current = true;

    const healIncompleteNodes = async () => {
      const incompleteNodes = fetchedNodes.filter(node => 
        !node.title || 
        !node.description || 
        node.title === 'Sin título' || 
        node.description === 'Sin descripción' ||
        (node.type === NodeType.RISK && (!node.metadata || !node.metadata.criticidad))
      );

      // Process one by one to avoid rate limits
      for (const node of incompleteNodes.slice(0, 5)) { // Limit to 5 per session to avoid overwhelming the API
        try {
          logger.debug(`Auto-healing node ${node.id}`);
          const enrichedData = await enrichNodeData(node);
          
          if (enrichedData.title !== node.title || enrichedData.description !== node.description) {
            // Route healer through the sync queue so offline edits aren't lost
            // and so a concurrent queued update for the same id doesn't lose
            // a last-write-wins race against this direct write.
            matrixSyncManager.enqueueUpdate(node.id, {
              title: enrichedData.title,
              description: enrichedData.description,
              metadata: enrichedData.metadata,
              updatedAt: new Date().toISOString(),
            });
            logger.debug(`Node ${node.id} healed (queued)`);
          }
        } catch (error) {
          logger.error(`Failed to heal node ${node.id}`, error);
        }
      }
    };

    // Run healer after a short delay to not block initial render
    const timeoutId = setTimeout(() => {
      healIncompleteNodes();
    }, 5000);

    return () => clearTimeout(timeoutId);
  }, [fetchedNodes, user]);

  const addNode = useCallback(async (nodeData: Omit<RiskNode, 'id' | 'createdAt' | 'updatedAt'>) => {
    if (!user || !selectedProject) return null;

    // P158-01: never silently overwrite an explicit projectId with a different
    // active project (e.g. supervisor switched projects during an async AI call).
    // Abort rather than writing cross-project without server membership check.
    if (nodeData.projectId && nodeData.projectId !== selectedProject.id) {
      logger.warn('useRiskEngine.addNode: aborted cross-project write', {
        requestedProjectId: nodeData.projectId,
        activeProjectId: selectedProject.id,
      });
      return null;
    }
    const targetProjectId = nodeData.projectId || selectedProject.id;

    let enrichedData = { ...nodeData };
    
    // If critical information is missing, ask AI to generate the real, accurate data
    if (!enrichedData.title || !enrichedData.description || enrichedData.title === 'Sin título' || enrichedData.description === 'Sin descripción') {
      enrichedData = await enrichNodeData(enrichedData);
    }
    
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    
    const newNode: RiskNode = {
      ...enrichedData,
      projectId: targetProjectId,
      graphLayer: isValidGraphLayer(enrichedData.graphLayer)
        ? enrichedData.graphLayer
        : resolveGraphLayer({
            type: enrichedData.type,
            canonicalKind:
              typeof enrichedData.metadata?.canonicalKind === 'string'
                ? enrichedData.metadata.canonicalKind
                : undefined,
          }),
      tags: Array.isArray(enrichedData.tags) ? enrichedData.tags : [],
      connections: Array.isArray(enrichedData.connections) ? enrichedData.connections : [],
      id,
      createdAt: now,
      updatedAt: now,
    };

    try {
      // Await the durable enqueue: enqueueSet writes the op to IndexedDB
      // (guardian_sync_queue) inside `saveQueue()`. If we don't await, addNode
      // resolves before the write lands — so a fast modal close + reload (the
      // offline-resilience flow) can navigate away before the op is persisted,
      // and the fresh page's loadQueue finds an EMPTY queue → the finding never
      // flushes on reconnect. Awaiting makes "finding saved" mean "durably
      // queued", which is the whole point of an offline-first write.
      await matrixSyncManager.enqueueSet(newNode);

      // Generate vector embedding async so semantic search works for new nodes
      const embeddingText = `${newNode.title} ${newNode.description} ${newNode.tags.join(' ')}`.trim();
      if (embeddingText) {
        generateEmbeddingsBatch([embeddingText])
          .then(([embedding]) => {
            if (embedding?.length) {
              matrixSyncManager.enqueueUpdate(id, { embedding });
            }
          })
          .catch(() => {}); // node works without embedding
      }

      return newNode;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `nodes/${id}`);
      return null;
    }
  }, [user, selectedProject]);

  const addConnection = useCallback(async (id1: string, id2: string, type?: EdgeType): Promise<boolean> => {
    if (!user) return false;
    
    const node1 = nodes.find(n => n.id === id1);
    const node2 = nodes.find(n => n.id === id2);
    
    if (!node1 || !node2 || !selectedProject) return false;
    if (node1.projectId !== selectedProject.id || node2.projectId !== selectedProject.id) return false;

    try {
      // Keep every graph mutation on the canonical Zettelkasten writer.
      // The server preserves the legacy untyped connection projection while
      // preventing this hook from bypassing zettelkasten_edges.
      if (type) {
        await connectGraphNodes(id1, id2, selectedProject.id, type);
      } else {
        await connectGraphNodes(id1, id2, selectedProject.id);
      }
      return true;
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, 'nodes');
      return false;
    }
  }, [user, nodes, selectedProject]);

  const updateNode = useCallback(async (id: string, updates: Partial<RiskNode>, expectedUpdatedAt?: string) => {
    if (!user || !selectedProject) return;
    const currentNode = nodes.find(node => node.id === id);
    if (!currentNode || currentNode.projectId !== selectedProject.id) return;

    // Concurrent edit detection: compare caller's version against live in-memory node
    if (expectedUpdatedAt) {
      const liveNode = fetchedNodes.find(n => n.id === id);
      if (liveNode?.updatedAt && liveNode.updatedAt !== expectedUpdatedAt) {
        window.dispatchEvent(new CustomEvent('sync-conflict', {
          detail: {
            collection: 'nodes',
            id,
            localUpdatedAt: expectedUpdatedAt,
            serverUpdatedAt: liveNode.updatedAt,
            online: true,
            nodeTitle: liveNode.title,
          }
        }));
        // Still apply (Last-Write-Wins) but user is notified via SyncConflictBanner
      }
    }

    const now = new Date().toISOString();
    const finalUpdates = { ...updates, updatedAt: now };
    try {
      matrixSyncManager.enqueueUpdate(id, finalUpdates);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `nodes/${id}`);
    }
  }, [user, fetchedNodes, nodes, selectedProject]);

  const deleteNode = useCallback(async (id: string) => {
    if (!user || !selectedProject) return;
    const targetNode = nodes.find(node => node.id === id);
    if (!targetNode || targetNode.projectId !== selectedProject.id) return;
    try {
      // Cascade: scrub the deleted id from every neighbor's `connections` so
      // the array doesn't grow toward the 200-edge rules cap with dangling
      // references. Without this every deletion leaves orphan edges that
      // `getGraphData` silently drops at render time but persist on disk.
      const now = new Date().toISOString();
      const neighbors = nodes.filter(n => n.id !== id && n.connections.includes(id));
      for (const neighbor of neighbors) {
        matrixSyncManager.enqueueUpdate(neighbor.id, {
          connections: neighbor.connections.filter(c => c !== id),
          updatedAt: now,
        });
      }
      matrixSyncManager.enqueueDelete(id);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `nodes/${id}`);
    }
  }, [user, nodes, selectedProject]);

  const getConnectedNodes = useCallback((id: string) => {
    const node = nodes.find(n => n.id === id);
    if (!node) return [];
    return nodes.filter(n => node.connections.includes(n.id));
  }, [nodes]);

  const searchNodes = useCallback((queryStr: string) => {
    const lowerQuery = String(queryStr || '').toLowerCase();
    return nodes.filter(n => 
      n.title.toLowerCase().includes(lowerQuery) || 
      (n.description || '').toLowerCase().includes(lowerQuery) ||
      n.tags.some(t => t.toLowerCase().includes(lowerQuery))
    );
  }, [nodes]);

  const getGraphData = useCallback(() => {
    const links: { source: string; target: string }[] = [];
    const processed = new Set<string>();

    nodes.forEach(node => {
      node.connections.forEach(targetId => {
        if (!nodes.some(target => target.id === targetId && target.projectId === selectedProject?.id)) return;
        const linkId = [node.id, targetId].sort().join('-');
        if (!processed.has(linkId)) {
          links.push({ source: node.id, target: targetId });
          processed.add(linkId);
        }
      });
    });

    return {
      nodes: nodes.map(n => ({
        ...n,
        // For react-force-graph
        name: n.title,
        val: 1
      })),
      links
    };
  }, [nodes, selectedProject]);

  return {
    nodes,
    loading,
    error,
    addNode,
    updateNode,
    deleteNode,
    addConnection,
    connectNodes: addConnection, // Alias for backward compatibility
    getConnectedNodes,
    searchNodes,
    getGraphData,
  };
};

// Praeventio Guard — §ZK-5 PR-3c: hook para fetchear ZkEdge[] del backend.
//
// El endpoint POST /api/zettelkasten/get-edges (PR-3a, mergeado) retorna el
// ZkEdge[] COMPLETO con weight, validFrom, validUntil, decayFn, decayHalfLifeMs.
// Este hook cierra el loop frontend consumiendo esas aristas y exponiéndolas
// para que graphAnalytics (nodesToRiskGraphWithEdges) aplique effectiveWeight().
//
// Contracto:
//   - Si no hay projectId → no fetch (devuelve edges: []).
//   - Si hay projectId → POST /api/zettelkasten/get-edges con { projectId, limit }.
//   - Retorna { edges, loading, error }.
//   - Si el fetch falla → fallback a edges=[] (comportamiento legacy sigue).

import { useState, useEffect, useCallback, useRef } from 'react';
import type { ZkEdge } from '../services/zettelkasten/edges';
import { apiAuthHeaderOrThrow } from '../lib/apiAuth';
import { logger } from '../utils/logger';

export const ZK_EDGES_LIMIT = 2000;

function mergeEdgesById(prev: ZkEdge[], incoming: ZkEdge[]): ZkEdge[] {
  if (incoming.length === 0) return prev;
  const seen = new Set(prev.map((e) => e.id).filter(Boolean));
  const merged = [...prev];
  for (const edge of incoming) {
    if (edge.id && seen.has(edge.id)) continue;
    if (edge.id) seen.add(edge.id);
    merged.push(edge);
  }
  return merged;
}

/**
 * Hook que fetchea las aristas ZkEdge de un proyecto desde el backend.
 *
 * @param projectId - ID del proyecto activo. Si es undefined/null, no hace fetch.
 * @returns { edges, loading, error, truncated, limit, nextCursor, loadMore }
 *
 * Pattern: similar a useUniversalKnowledge — guarda projectId en dependency,
 * fetch con AbortController, normaliza la respuesta a ZkEdge[].
 */
export function useZkEdges(projectId?: string | null): {
  edges: ZkEdge[];
  loading: boolean;
  error?: string;
  truncated: boolean;
  limit: number | null;
  nextCursor: string | null;
  loadMore: () => Promise<void>;
} {
  const [edges, setEdges] = useState<ZkEdge[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [truncated, setTruncated] = useState(false);
  const [limit, setLimit] = useState<number | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const requestSequence = useRef(0);
  const loadingMoreRef = useRef(false);

  const fetchEdges = useCallback(
    async (pid: string, sequence: number, cursor: string | null) => {
      const isLoadMore = cursor !== null;
      setLoading(true);
      setError(undefined);
      if (!isLoadMore) {
        setTruncated(false);
        setLimit(null);
        setNextCursor(null);
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);

      try {
        const authHeader = await apiAuthHeaderOrThrow();
        const body = isLoadMore
          ? { projectId: pid, limit: ZK_EDGES_LIMIT, cursor }
          : { projectId: pid, limit: ZK_EDGES_LIMIT };
        const res = await fetch('/api/zettelkasten/get-edges', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(authHeader ? { Authorization: authHeader } : {}),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!res.ok) {
          const detail = await res.json().catch(() => ({}));
          throw new Error(`HTTP ${res.status}: ${detail.error ?? res.statusText}`);
        }

        // El endpoint /get-edges ya retorna ZkEdge[] completo (PR-3a, ver brief)
        // junto con `truncated`, `limit` (PR 1D) y `nextCursor` (F5-4).
        const data = (await res.json()) as {
          edges?: ZkEdge[];
          truncated?: boolean;
          limit?: number;
          nextCursor?: string | null;
        };
        const aristas = Array.isArray(data.edges) ? data.edges : [];
        const isTruncated = data.truncated === true;
        const effectiveLimit =
          typeof data.limit === 'number' ? data.limit : ZK_EDGES_LIMIT;
        const resolvedNextCursor =
          isTruncated &&
          typeof data.nextCursor === 'string' &&
          data.nextCursor.length > 0
            ? data.nextCursor
            : null;

        if (requestSequence.current === sequence) {
          setEdges((prev) =>
            isLoadMore ? mergeEdgesById(prev, aristas) : aristas,
          );
          setTruncated(isTruncated);
          setLimit(effectiveLimit);
          setNextCursor(resolvedNextCursor);
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          // Request cancelado — no seteamos error, es operacional.
          return;
        }
        if (requestSequence.current !== sequence) return;
        const msg = err instanceof Error ? err.message : String(err);
        logger.error('useZkEdges fetch failed', { projectId: pid, error: msg });
        setError(msg);
        if (!isLoadMore) {
          setEdges([]);
          setTruncated(false);
          setLimit(null);
          setNextCursor(null);
        }
      } finally {
        clearTimeout(timeoutId);
        if (requestSequence.current === sequence) {
          setLoading(false);
        }
      }
    },
    [],
  );

  const loadMore = useCallback(async () => {
    if (!projectId || !nextCursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const sequence = requestSequence.current;
    try {
      await fetchEdges(projectId, sequence, nextCursor);
    } finally {
      if (requestSequence.current === sequence) {
        loadingMoreRef.current = false;
      }
    }
  }, [projectId, nextCursor, fetchEdges]);

  useEffect(() => {
    const sequence = ++requestSequence.current;
    loadingMoreRef.current = false;

    if (!projectId) {
      setEdges([]);
      setError(undefined);
      setTruncated(false);
      setLimit(null);
      setNextCursor(null);
      setLoading(false);
      return;
    }

    // Clear the previous project's graph immediately. An older response may
    // still resolve after a project switch, so only the current sequence can
    // publish data or loading/error state.
    setEdges([]);
    setTruncated(false);
    setLimit(null);
    setNextCursor(null);
    void fetchEdges(projectId, sequence, null);
  }, [projectId, fetchEdges]);

  return { edges, loading, error, truncated, limit, nextCursor, loadMore };
}

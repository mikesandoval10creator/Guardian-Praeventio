// SPDX-License-Identifier: MIT
// PR 7-A — Guards puros de doble vía para escrituras del Zettelkasten.
//
// Evita bucles reactivos (causationDepth > MAX_CHAIN_DEPTH), duplicados en
// ventana determinista y explosiones de aristas por emisión. 100% puro,
// sin I/O ni reloj implícito fuera de `nowMs` opcional.

/** Profundidad causal máxima permitida: 0 = primaria, 1..3 = derivada, >3 = bloqueada. */
export const MAX_CHAIN_DEPTH = 3;

/** Techo duro de aristas producidas por una sola emisión o proyección. */
export const MAX_EDGES_PER_EMISSION = 50;

/** Ventana determinista por defecto para deduplicación (5 min). */
export const DEFAULT_DEDUPE_WINDOW_MS = 5 * 60 * 1000;

export interface ChainDepthGuardResult {
  allowed: boolean;
  depth: number;
  maxDepth: number;
}

/**
 * Lee `metadata.causationDepth` de forma defensiva.
 * Cualquier valor ausente, negativo, no numérico o no finito se trata como 0.
 */
export function readChainDepth(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): number {
  const raw = metadata?.causationDepth;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.floor(raw);
}

/** Evalúa si un nodo cumple el tope de profundidad causal antes de escribirlo. */
export function checkChainDepthGuard(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  maxDepth: number = MAX_CHAIN_DEPTH,
): ChainDepthGuardResult {
  const effectiveMax =
    Number.isFinite(maxDepth) && maxDepth >= 0 ? Math.floor(maxDepth) : MAX_CHAIN_DEPTH;
  const depth = readChainDepth(metadata);
  return {
    allowed: depth <= effectiveMax,
    depth,
    maxDepth: effectiveMax,
  };
}

/** Calcula la profundidad causal del siguiente eslabón derivado. */
export function nextChainDepth(
  parentMetadata: Readonly<Record<string, unknown>> | null | undefined,
): number {
  return readChainDepth(parentMetadata) + 1;
}

export interface DeterministicDedupeKeyInput {
  projectId: string;
  type: string;
  entityKey: string;
  nowMs?: number;
  windowMs?: number;
}

/**
 * Construye una clave de deduplicación determinista agrupada por ventana temporal.
 * Dos emisiones con la misma clave dentro del mismo bucket colapsan al mismo identificador.
 */
export function buildDeterministicDedupeKey(
  input: DeterministicDedupeKeyInput,
): string {
  const windowMs =
    typeof input.windowMs === 'number' && Number.isFinite(input.windowMs) && input.windowMs > 0
      ? input.windowMs
      : DEFAULT_DEDUPE_WINDOW_MS;
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) && input.nowMs >= 0
      ? input.nowMs
      : 0;
  const bucket = Math.floor(nowMs / windowMs);
  return `${input.projectId}|${input.type}|${input.entityKey}|w${bucket}`;
}

export interface CapEdgesResult<T> {
  edges: T[];
  capped: boolean;
  droppedCount: number;
}

/** Acota determinísticamente el número de aristas emitidas por una operación. */
export function capEdgesPerEmission<T>(
  edges: ReadonlyArray<T>,
  maxEdges: number = MAX_EDGES_PER_EMISSION,
): CapEdgesResult<T> {
  const effectiveMax =
    Number.isFinite(maxEdges) && maxEdges >= 0 ? Math.floor(maxEdges) : 0;
  if (edges.length <= effectiveMax) {
    return {
      edges: [...edges],
      capped: false,
      droppedCount: 0,
    };
  }
  return {
    edges: edges.slice(0, effectiveMax),
    capped: true,
    droppedCount: edges.length - effectiveMax,
  };
}

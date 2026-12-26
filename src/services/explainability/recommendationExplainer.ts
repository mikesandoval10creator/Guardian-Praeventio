// Praeventio Guard — Sprint 41 Fase F.28: Explicabilidad de Recomendaciones.
//
// Cierra Plan F.28 "Cada output 'porque...' derivado del grafo (B.7)".
//
// Toma una recomendación arbitraria + las evidencias que la
// fundamentan y produce una explicación human-readable trazable:
//   - WHY: lista de hechos del Zettelkasten que la respaldan
//   - WHO: actor responsable (basado en role del nodo)
//   - WHAT: acción concreta sugerida
//   - WHEN: ventana temporal aplicable
//   - DETERMINISTIC vs INFERRED: marca qué partes son reglas duras vs IA
//
// PR F2-7: conecta `findShortestPath` y `findPathToAny` (`../zettelkasten/path.js`)
// para calcular la cadena causal real cuando el caller provee el sub-grafo en
// memoria (`input.graph`). Sigue 100% puro (sin Firestore ni IO) y retrocompatible:
// cuando `input.graph` se omite, el output es idéntico al anterior.
//
// 100% determinístico. Cada hecho se cita con (zk:id) — política
// heredada de la contextualAssistant (C.10).

import {
  findPathToAny,
  findShortestPath,
  type PathNode,
} from '../zettelkasten/path.js';
import type { ZkEdge } from '../zettelkasten/edges.js';

// ────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────

export type EvidenceKind =
  | 'graph_node'
  | 'legal_rule'
  | 'historical_pattern'
  | 'sensor_reading'
  | 'incident_correlation'
  | 'expert_input'
  | 'llm_inference';

export interface Evidence {
  /** ID estable del hecho. */
  id: string;
  kind: EvidenceKind;
  /** Descripción human-readable. */
  description: string;
  /** Cita para mostrar al usuario. (zk:abc) para grafo, (DS-594) para legal, etc. */
  citation: string;
  /** Peso relativo en la decisión (0-1, opcional). */
  weight?: number;
}

export type RecommendationConfidence = 'high' | 'medium' | 'low';

export interface Recommendation {
  id: string;
  /** Texto de la recomendación (qué hacer). */
  action: string;
  /** Quién es responsable. */
  responsibleRole?: string;
  /** Hasta cuándo aplica (ISO o "permanente"). */
  validUntil?: string;
  /** Categoría. */
  category: string;
}

export interface ExplainGraphContext {
  /** Nodos del sub-grafo en memoria (mínimo `{ id }`). */
  nodes: ReadonlyArray<PathNode>;
  /** Aristas tipadas del sub-grafo en memoria. */
  edges: ReadonlyArray<ZkEdge>;
  /** Nodo origen explícito (opcional). */
  fromNodeId?: string;
  /** Nodo destino explícito (opcional). */
  toNodeId?: string;
}

export interface ExplainedRecommendation {
  recommendation: Recommendation;
  /** WHY: hechos que respaldan la recomendación. */
  whyEvidences: Evidence[];
  /** Markdown human-readable con citas. */
  rationaleMarkdown: string;
  confidence: RecommendationConfidence;
  /** Lista de citations únicas para footer. */
  citations: string[];
  /** True si TODA la evidencia es determinística (sin LLM). */
  isFullyDeterministic: boolean;
  /** LLM share redondeado para UI display (2 decimales). */
  llmInferenceShare: number;
  /** LLM share exacto (sin redondeo) — usar para comparaciones de umbrales. */
  llmInferenceShareExact: number;
  /**
   * Cadena causal ordenada de nodeIds calculada vía BFS (`path.ts`).
   * Solo se incluye cuando `input.graph` fue provisto. Vacía si el grafo está
   * vacío o los nodos están desconectados (nunca inventa caminos).
   */
  causalChain?: string[];
  /** Citas `(zk:id)` en orden correspondientes a `causalChain`. */
  causalChainCitations?: string[];
}

// ────────────────────────────────────────────────────────────────────────
// Confidence inference
// ────────────────────────────────────────────────────────────────────────

const DETERMINISTIC_KINDS: EvidenceKind[] = [
  'graph_node',
  'legal_rule',
  'sensor_reading',
  'historical_pattern',
  'incident_correlation',
  'expert_input',
];

function isDeterministic(e: Evidence): boolean {
  return DETERMINISTIC_KINDS.includes(e.kind);
}

function inferConfidence(
  evidences: Evidence[],
  llmShare: number,
): RecommendationConfidence {
  if (evidences.length === 0) return 'low';
  // High: ≥3 determinísticas + ≤20% LLM
  // Medium: 2+ determinísticas + ≤50% LLM
  // Low: cualquier otro
  const det = evidences.filter(isDeterministic).length;
  if (det >= 3 && llmShare <= 0.2) return 'high';
  if (det >= 2 && llmShare <= 0.5) return 'medium';
  return 'low';
}

// ────────────────────────────────────────────────────────────────────────
// Causal chain traversal (PR F2-7 — pure BFS via `path.ts`)
// ────────────────────────────────────────────────────────────────────────

// CodeQL js/polynomial-redos: el rango tiene que excluir '(' para que el
// motor no pueda recorrer el mismo tramo dos veces (mismo patron que
// src/services/mcp/projectAnalysis.ts:119). Las citas validas son (zk:id)
// con ids sin parentesis, asi que no cambia el comportamiento.
const ZK_CITATION_RE = /\(zk:([^()\s]+)\)/;

function extractEvidenceNodeIds(
  evidences: ReadonlyArray<Evidence>,
  nodeIdSet: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | undefined) => {
    if (!id || seen.has(id) || !nodeIdSet.has(id)) return;
    seen.add(id);
    out.push(id);
  };

  for (const e of evidences) {
    const match = typeof e.citation === 'string' ? ZK_CITATION_RE.exec(e.citation) : null;
    if (match?.[1]) {
      push(match[1]);
    } else if (e.kind === 'graph_node') {
      push(e.id);
    }
  }
  return out;
}

function resolveCausalChain(
  recommendation: Recommendation,
  evidences: ReadonlyArray<Evidence>,
  graph: ExplainGraphContext,
): string[] {
  if (!graph.nodes || graph.nodes.length === 0 || !graph.edges || graph.edges.length === 0) {
    return [];
  }

  const nodeIdSet = new Set<string>();
  for (const n of graph.nodes) {
    if (typeof n.id === 'string' && n.id.length > 0) {
      nodeIdSet.add(n.id);
    }
  }
  if (nodeIdSet.size === 0) return [];

  const evidenceNodeIds = extractEvidenceNodeIds(evidences, nodeIdSet);
  const explicitFrom = graph.fromNodeId && nodeIdSet.has(graph.fromNodeId)
    ? graph.fromNodeId
    : undefined;
  const explicitTo = graph.toNodeId && nodeIdSet.has(graph.toNodeId)
    ? graph.toNodeId
    : undefined;

  if (explicitFrom && explicitTo) {
    return findShortestPath(graph.nodes, graph.edges, explicitFrom, explicitTo) ?? [];
  }

  if (explicitFrom) {
    const targets = new Set<string>(
      evidenceNodeIds.filter((id) => id !== explicitFrom),
    );
    if (nodeIdSet.has(recommendation.id) && recommendation.id !== explicitFrom) {
      targets.add(recommendation.id);
    }
    return findPathToAny(graph.nodes, graph.edges, explicitFrom, targets)?.path ?? [];
  }

  if (explicitTo) {
    for (const startId of evidenceNodeIds) {
      if (startId === explicitTo) continue;
      const found = findShortestPath(graph.nodes, graph.edges, startId, explicitTo);
      if (found) return found;
    }
    return [];
  }

  if (evidenceNodeIds.length >= 2) {
    for (const startId of evidenceNodeIds) {
      const targetSet = new Set<string>(
        evidenceNodeIds.filter((id) => id !== startId),
      );
      const hit = findPathToAny(graph.nodes, graph.edges, startId, targetSet);
      if (hit) return hit.path;
    }
    return [];
  }

  if (
    evidenceNodeIds.length === 1
    && nodeIdSet.has(recommendation.id)
    && recommendation.id !== evidenceNodeIds[0]
  ) {
    const onlyEvidenceId = evidenceNodeIds[0];
    return (
      findShortestPath(graph.nodes, graph.edges, onlyEvidenceId, recommendation.id)
      ?? findShortestPath(graph.nodes, graph.edges, recommendation.id, onlyEvidenceId)
      ?? []
    );
  }

  return [];
}

// ────────────────────────────────────────────────────────────────────────
// Builder
// ────────────────────────────────────────────────────────────────────────

export interface ExplainInput {
  recommendation: Recommendation;
  evidences: Evidence[];
  /** Sub-grafo opcional en memoria para derivar la cadena causal real con `path.ts`. */
  graph?: ExplainGraphContext;
}

const KIND_LABEL: Record<EvidenceKind, string> = {
  graph_node: 'Nodo del grafo',
  legal_rule: 'Regla legal',
  historical_pattern: 'Patrón histórico',
  sensor_reading: 'Lectura sensor',
  incident_correlation: 'Correlación con incidente',
  expert_input: 'Input experto',
  llm_inference: 'Inferencia IA (sugerida)',
};

export function explainRecommendation(input: ExplainInput): ExplainedRecommendation {
  const { recommendation, evidences, graph } = input;
  // Codex P2 PR #107: si caller proporciona weight, usar weighted share.
  // Sin weights → fallback a count-based.
  const totalWeight = evidences.reduce((s, e) => s + (e.weight ?? 1), 0);
  const llmWeight = evidences
    .filter((e) => e.kind === 'llm_inference')
    .reduce((s, e) => s + (e.weight ?? 1), 0);
  const llmShare = totalWeight > 0 ? llmWeight / totalWeight : 0;
  const llmCount = evidences.filter((e) => e.kind === 'llm_inference').length;
  const confidence = inferConfidence(evidences, llmShare);

  // Build markdown
  let md = `### ${recommendation.action}\n`;
  if (recommendation.responsibleRole) {
    md += `**Responsable**: ${recommendation.responsibleRole}  \n`;
  }
  if (recommendation.validUntil) {
    md += `**Válido hasta**: ${recommendation.validUntil}  \n`;
  }
  md += `**Confianza**: ${confidence.toUpperCase()}`;
  if (llmShare > 0) {
    md += ` (incluye ${Math.round(llmShare * 100)}% inferencia IA)`;
  }
  md += '\n\n';

  if (evidences.length === 0) {
    md += '_Sin evidencias asociadas — recomendación basada únicamente en política._\n';
  } else {
    md += '#### Fundamentos\n';
    for (const e of evidences) {
      const det = isDeterministic(e) ? '✓' : '🤖';
      md += `- ${det} [${KIND_LABEL[e.kind]}] ${e.description} ${e.citation}\n`;
    }
  }

  // Dedupe citations preservando orden
  const seen = new Set<string>();
  const citations: string[] = [];
  for (const e of evidences) {
    if (!seen.has(e.citation)) {
      seen.add(e.citation);
      citations.push(e.citation);
    }
  }

  // PR F2-7 — Cadena causal opcional cuando `input.graph` viene presente.
  let causalChain: string[] | undefined;
  let causalChainCitations: string[] | undefined;
  if (graph !== undefined) {
    causalChain = resolveCausalChain(recommendation, evidences, graph);
    causalChainCitations = causalChain.map((id) => `(zk:${id})`);
    if (causalChainCitations.length > 0) {
      md += '\n#### Cadena causal\n';
      md += `${causalChainCitations.join(' → ')}\n`;
      for (const cite of causalChainCitations) {
        if (!seen.has(cite)) {
          seen.add(cite);
          citations.push(cite);
        }
      }
    }
  }

  const isFullyDeterministic = llmCount === 0 && evidences.length > 0;

  return {
    recommendation,
    whyEvidences: evidences,
    rationaleMarkdown: md,
    confidence,
    citations,
    isFullyDeterministic,
    // Codex P2 PR #107: exponemos AMBOS — exact (sin redondeo, para
    // comparaciones precisas en partitionByActionability) y display
    // (redondeado, solo para UI).
    llmInferenceShare: Math.round(llmShare * 100) / 100,
    llmInferenceShareExact: llmShare,
    ...(causalChain !== undefined ? { causalChain, causalChainCitations } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────
// Bulk
// ────────────────────────────────────────────────────────────────────────

export function explainBatch(
  inputs: ExplainInput[],
): ExplainedRecommendation[] {
  return inputs.map(explainRecommendation);
}

// ────────────────────────────────────────────────────────────────────────
// Filter: solo recomendaciones suficientemente respaldadas
// ────────────────────────────────────────────────────────────────────────

/**
 * Las recomendaciones con confidence='low' o llmShare>0.5 NO deberían
 * mostrarse al usuario operativo sin disclaimer adicional. Este helper
 * separa el set en "actionable" vs "needs_review".
 */
export function partitionByActionability(
  explained: ExplainedRecommendation[],
  options: { now?: Date } = {},
): { actionable: ExplainedRecommendation[]; needsReview: ExplainedRecommendation[] } {
  const actionable: ExplainedRecommendation[] = [];
  const needsReview: ExplainedRecommendation[] = [];
  const nowMs = (options.now ?? new Date()).getTime();
  for (const e of explained) {
    // Codex P2 PR #107: recomendaciones expiradas NUNCA son actionable.
    const validUntil = e.recommendation.validUntil;
    if (validUntil && Number.isFinite(Date.parse(validUntil)) && Date.parse(validUntil) < nowMs) {
      needsReview.push(e);
      continue;
    }
    // Codex P2 PR #107: usar llmInferenceShareExact (no redondeado) en el
    // umbral 0.3 para no promover 0.3043 a actionable por redondeo.
    if (
      e.confidence === 'high' ||
      (e.confidence === 'medium' && e.llmInferenceShareExact <= 0.3)
    ) {
      actionable.push(e);
    } else {
      needsReview.push(e);
    }
  }
  return { actionable, needsReview };
}

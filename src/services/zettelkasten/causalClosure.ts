// Praeventio Guard — OLA 3 · Z5-ter (Índice de Cierre Causal PDCA).
//
// Servicio puro, determinístico y sin IO que mide la tasa real de cierre
// preventivo por proyecto:
//   Incidente -> RCA -> CAPA verificada -> Lección aprendida -> Microcapacitación
//
// Detecta las "cadenas abiertas" y su nodo faltante para que gerencia y CPHS
// actúen donde realmente se cierra el ciclo preventivo.
//
// Garantías:
//   - Determinístico: mismo input (en cualquier orden) -> mismo output.
//   - ADR 0030: aislamiento estricto por `projectId`.
//   - Cero PII: nunca lee ni emite `workerRut`, `rut`, `email`, `phone` ni nombres.

import type { RiskNode } from '../../types';
import { effectiveWeight, type ZkEdge } from './edges.js';

export type CausalClosureStage = 'rca' | 'capa' | 'lesson' | 'microtraining';

export const CAUSAL_CLOSURE_STAGES: ReadonlyArray<CausalClosureStage> = [
  'rca',
  'capa',
  'lesson',
  'microtraining',
] as const;

export const CAUSAL_CLOSURE_STAGE_LABELS: Record<CausalClosureStage, string> = {
  rca: 'Análisis Causa Raíz (RCA)',
  capa: 'CAPA verificada',
  lesson: 'Lección aprendida',
  microtraining: 'Microcapacitación',
};

const STAGE_ACTION_ROUTES: Record<
  CausalClosureStage,
  { actionPath: string; actionLabel: string }
> = {
  rca: { actionPath: '/incidents', actionLabel: 'Completar RCA' },
  capa: { actionPath: '/capa', actionLabel: 'Verificar CAPA' },
  lesson: { actionPath: '/lessons', actionLabel: 'Registrar lección' },
  microtraining: { actionPath: '/training', actionLabel: 'Asignar microcap.' },
};

export interface OpenCausalChain {
  incidentId: string;
  incidentTitle: string;
  projectId: string | null;
  completedStages: CausalClosureStage[];
  missingStages: CausalClosureStage[];
  nextMissingStage: CausalClosureStage;
  nextMissingLabel: string;
  completionPercent: number;
  actionPath: string;
  actionLabel: string;
}

export interface CausalClosureStageCoverage {
  rca: number;
  capa: number;
  lesson: number;
  microtraining: number;
}

export interface CausalClosureReport {
  projectId: string | null;
  hasData: boolean;
  totalIncidents: number;
  completeChains: number;
  openChainsCount: number;
  /** Índice PDCA 0–100 (100 cuando no hay incidentes registrados, con hasData=false). */
  closureIndex: number;
  stageCoverage: CausalClosureStageCoverage;
  openChains: OpenCausalChain[];
}

export interface CausalClosureOptions {
  projectId?: string;
  edges?: ReadonlyArray<ZkEdge>;
  nowMs?: number;
  maxOpenChains?: number;
}

export interface ProjectCausalClosureSummary {
  projectId: string;
  totalIncidents: number;
  completeChains: number;
  openChainsCount: number;
  closureIndex: number;
}

const DEFAULT_MAX_OPEN_CHAINS = 15;

const INCIDENT_TYPES = new Set(['INCIDENT', 'ACCIDENT', 'NEAR_MISS']);
const RCA_TYPES = new Set(['RCA', 'ROOT_CAUSE', 'INVESTIGATION', 'CAUSE']);
const CAPA_TYPES = new Set([
  'CAPA',
  'CORRECTIVE_ACTION',
  'PREVENTIVE_ACTION',
  'ACTION',
  'ACTION_ITEM',
  'CONTROL',
]);
const LESSON_TYPES = new Set([
  'LESSON',
  'LESSON_LEARNED',
  'CAPSULE',
  'SAFETY_CAPSULE',
  'WISDOM',
]);
const MICROTRAINING_TYPES = new Set([
  'TRAINING',
  'MICROTRAINING',
  'MICRO_TRAINING',
  'BRIEFING',
  'TOOLBOX_TALK',
  'CHARLA',
]);

const VERIFIED_CAPA_STATUSES = new Set([
  'verified',
  'closed',
  'completed',
  'approved',
  'effective',
  'verificada',
  'cerrada',
  'completada',
]);

function normalizeToken(value: unknown): string {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function normalizeLower(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function getMetadata(node: RiskNode): Record<string, unknown> {
  const meta = (node as unknown as { metadata?: unknown }).metadata;
  return meta && typeof meta === 'object' ? (meta as Record<string, unknown>) : {};
}

function getCanonicalKind(node: RiskNode): string {
  const raw = (node as unknown as { canonicalKind?: unknown }).canonicalKind;
  if (typeof raw === 'string' && raw.trim()) return raw.trim().toLowerCase();
  const meta = getMetadata(node);
  return typeof meta.canonicalKind === 'string'
    ? meta.canonicalKind.trim().toLowerCase()
    : '';
}

function getTags(node: RiskNode): string[] {
  const rawTags = (node as unknown as { tags?: unknown }).tags;
  if (!Array.isArray(rawTags)) return [];
  return rawTags
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim().toLowerCase());
}

function getNodeProjectId(node: RiskNode): string | null {
  const direct = (node as unknown as { projectId?: unknown }).projectId;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const meta = getMetadata(node);
  if (typeof meta.projectId === 'string' && meta.projectId.trim()) {
    return meta.projectId.trim();
  }
  return null;
}

function isIncidentNode(node: RiskNode): boolean {
  const type = normalizeToken(node.type);
  if (INCIDENT_TYPES.has(type)) return true;
  const kind = getCanonicalKind(node);
  return (
    kind.includes('incident') ||
    kind.includes('accident') ||
    kind.includes('near_miss')
  );
}

function isRcaNode(node: RiskNode): boolean {
  const type = normalizeToken(node.type);
  if (RCA_TYPES.has(type)) return true;
  const kind = getCanonicalKind(node);
  if (kind.includes('rca') || kind.includes('root_cause') || kind.includes('investigation')) {
    return true;
  }
  return getTags(node).some((t) => t === 'rca' || t === 'causa-raiz' || t === 'root-cause');
}

function isVerifiedCapaNode(node: RiskNode): boolean {
  const type = normalizeToken(node.type);
  const kind = getCanonicalKind(node);
  const tags = getTags(node);
  const isCapa =
    CAPA_TYPES.has(type) ||
    kind.includes('capa') ||
    kind.includes('corrective') ||
    kind.includes('preventive_action') ||
    tags.some((t) => t === 'capa' || t === 'corrective-action');
  if (!isCapa) return false;

  const meta = getMetadata(node);
  if (meta.verified === true || meta.effectivenessVerified === true) return true;
  const status = normalizeLower(
    (node as unknown as { status?: unknown }).status ?? meta.status,
  );
  return VERIFIED_CAPA_STATUSES.has(status);
}

function isLessonNode(node: RiskNode): boolean {
  const type = normalizeToken(node.type);
  if (LESSON_TYPES.has(type)) return true;
  const kind = getCanonicalKind(node);
  if (kind.includes('lesson') || kind.includes('capsule') || kind.includes('wisdom')) {
    return true;
  }
  return getTags(node).some((t) => t === 'lesson' || t === 'leccion' || t === 'leccion-aprendida');
}

function isMicrotrainingNode(node: RiskNode): boolean {
  const type = normalizeToken(node.type);
  if (MICROTRAINING_TYPES.has(type)) return true;
  const kind = getCanonicalKind(node);
  if (
    kind.includes('microtraining') ||
    kind.includes('micro_training') ||
    kind.includes('training') ||
    kind.includes('toolbox') ||
    kind.includes('briefing')
  ) {
    return true;
  }
  return getTags(node).some(
    (t) =>
      t === 'microtraining' ||
      t === 'microcapacitacion' ||
      t === 'charla-5-min' ||
      t === 'toolbox-talk',
  );
}

function classifyNodeStage(node: RiskNode): CausalClosureStage | null {
  if (isRcaNode(node)) return 'rca';
  if (isVerifiedCapaNode(node)) return 'capa';
  if (isLessonNode(node)) return 'lesson';
  if (isMicrotrainingNode(node)) return 'microtraining';
  return null;
}

function collectEmbeddedStagesOnIncident(incident: RiskNode): Set<CausalClosureStage> {
  const stages = new Set<CausalClosureStage>();
  const meta = getMetadata(incident);
  if (
    meta.hasRca === true ||
    meta.rcaCompleted === true ||
    (typeof meta.rcaId === 'string' && meta.rcaId.trim().length > 0) ||
    (typeof meta.rootCause === 'string' && meta.rootCause.trim().length > 0)
  ) {
    stages.add('rca');
  }
  if (meta.capaVerified === true || meta.verifiedCapaId) {
    stages.add('capa');
  }
  if (meta.lessonPublished === true || meta.lessonId) {
    stages.add('lesson');
  }
  if (meta.microtrainingCompleted === true || meta.microtrainingId) {
    stages.add('microtraining');
  }
  return stages;
}

function buildAdjacency(
  nodes: ReadonlyArray<RiskNode>,
  edges: ReadonlyArray<ZkEdge> | undefined,
  nowMs: number,
  projectId?: string,
): Map<string, Set<string>> {
  const validIds = new Set(nodes.map((n) => n.id));
  const adj = new Map<string, Set<string>>();
  const addLink = (a: string, b: string) => {
    if (!a || !b || a === b || !validIds.has(a) || !validIds.has(b)) return;
    let sa = adj.get(a);
    if (!sa) {
      sa = new Set();
      adj.set(a, sa);
    }
    sa.add(b);
    let sb = adj.get(b);
    if (!sb) {
      sb = new Set();
      adj.set(b, sb);
    }
    sb.add(a);
  };

  for (const node of nodes) {
    const connections = (node as unknown as { connections?: unknown }).connections;
    if (Array.isArray(connections)) {
      for (const target of connections) {
        if (typeof target === 'string') addLink(node.id, target);
      }
    }
    const related = (node as unknown as { relatedNodes?: unknown }).relatedNodes;
    if (Array.isArray(related)) {
      for (const target of related) {
        if (typeof target === 'string') addLink(node.id, target);
      }
    }
    const meta = getMetadata(node);
    for (const key of ['incidentId', 'rcaId', 'capaId', 'lessonId', 'sourceNodeId', 'parentId']) {
      const ref = meta[key];
      if (typeof ref === 'string') addLink(node.id, ref);
    }
  }

  if (edges) {
    for (const edge of edges) {
      if (projectId && edge.projectId && edge.projectId !== projectId) continue;
      if (effectiveWeight(edge, nowMs) <= 0) continue;
      addLink(edge.fromNodeId, edge.toNodeId);
    }
  }

  return adj;
}

function collectReachableNodes(
  startId: string,
  adj: Map<string, Set<string>>,
  maxDepth = 4,
): Set<string> {
  const visited = new Set<string>([startId]);
  const queue: Array<[string, number]> = [[startId, 0]];
  let head = 0;

  while (head < queue.length) {
    const [current, depth] = queue[head++];
    if (depth >= maxDepth) continue;
    const neighbors = adj.get(current);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push([next, depth + 1]);
      }
    }
  }

  return visited;
}

function sanitizeTitle(node: RiskNode): string {
  const raw = typeof node.title === 'string' ? node.title.trim() : '';
  if (!raw) return `Incidente ${node.id}`;
  return raw.length > 96 ? `${raw.slice(0, 93)}...` : raw;
}

/**
 * Calcula el Índice de Cierre Causal PDCA (0–100) y las cadenas abiertas
 * para un proyecto (o para el portafolio completo si `projectId` se omite).
 */
export function computeCausalClosure(
  nodes: ReadonlyArray<RiskNode>,
  options?: CausalClosureOptions,
): CausalClosureReport {
  const projectId = options?.projectId?.trim() || undefined;
  const nowMs = options?.nowMs ?? Date.now();
  const maxOpenChains = Math.max(
    1,
    Math.floor(options?.maxOpenChains ?? DEFAULT_MAX_OPEN_CHAINS),
  );

  // ADR 0030: strict project scoping when projectId is specified.
  const scopedNodes = projectId
    ? nodes.filter((n) => getNodeProjectId(n) === projectId)
    : [...nodes];

  const nodesById = new Map(scopedNodes.map((n) => [n.id, n]));
  const adj = buildAdjacency(scopedNodes, options?.edges, nowMs, projectId);

  const incidents = scopedNodes
    .filter(isIncidentNode)
    .sort((a, b) => a.id.localeCompare(b.id));

  const stageCoverage: CausalClosureStageCoverage = {
    rca: 0,
    capa: 0,
    lesson: 0,
    microtraining: 0,
  };

  if (incidents.length === 0) {
    return {
      projectId: projectId ?? null,
      hasData: false,
      totalIncidents: 0,
      completeChains: 0,
      openChainsCount: 0,
      closureIndex: 100,
      stageCoverage,
      openChains: [],
    };
  }

  let totalStagePoints = 0;
  let completeChains = 0;
  const openChains: OpenCausalChain[] = [];

  for (const incident of incidents) {
    const presentStages = collectEmbeddedStagesOnIncident(incident);
    const reachableIds = collectReachableNodes(incident.id, adj, 4);

    for (const rid of reachableIds) {
      if (rid === incident.id) continue;
      const relatedNode = nodesById.get(rid);
      if (!relatedNode) continue;
      const stage = classifyNodeStage(relatedNode);
      if (stage) presentStages.add(stage);
    }

    const completedStages = CAUSAL_CLOSURE_STAGES.filter((s) => presentStages.has(s));
    const missingStages = CAUSAL_CLOSURE_STAGES.filter((s) => !presentStages.has(s));

    for (const s of completedStages) {
      stageCoverage[s] += 1;
    }

    const completionPercent = Math.round(
      (completedStages.length / CAUSAL_CLOSURE_STAGES.length) * 100,
    );
    totalStagePoints += completionPercent;

    if (missingStages.length === 0) {
      completeChains += 1;
    } else {
      const nextMissingStage = missingStages[0];
      const action = STAGE_ACTION_ROUTES[nextMissingStage];
      openChains.push({
        incidentId: incident.id,
        incidentTitle: sanitizeTitle(incident),
        projectId: getNodeProjectId(incident),
        completedStages,
        missingStages,
        nextMissingStage,
        nextMissingLabel: CAUSAL_CLOSURE_STAGE_LABELS[nextMissingStage],
        completionPercent,
        actionPath: action.actionPath,
        actionLabel: action.actionLabel,
      });
    }
  }

  // Deterministic ordering: lowest completion first, then incidentId ascending.
  openChains.sort(
    (a, b) =>
      a.completionPercent - b.completionPercent ||
      a.incidentId.localeCompare(b.incidentId),
  );

  const closureIndex = Math.round(totalStagePoints / incidents.length);

  return {
    projectId: projectId ?? null,
    hasData: true,
    totalIncidents: incidents.length,
    completeChains,
    openChainsCount: openChains.length,
    closureIndex,
    stageCoverage,
    openChains: openChains.slice(0, maxOpenChains),
  };
}

/**
 * Calcula el resumen del Índice de Cierre Causal PDCA agrupado por proyecto.
 */
export function computeProjectCausalClosures(
  nodes: ReadonlyArray<RiskNode>,
  options?: Omit<CausalClosureOptions, 'projectId'>,
): ProjectCausalClosureSummary[] {
  const projectIds = new Set<string>();
  for (const node of nodes) {
    if (!isIncidentNode(node)) continue;
    const pid = getNodeProjectId(node);
    if (pid) projectIds.add(pid);
  }

  const summaries: ProjectCausalClosureSummary[] = [];
  for (const pid of Array.from(projectIds).sort()) {
    const report = computeCausalClosure(nodes, { ...options, projectId: pid });
    summaries.push({
      projectId: pid,
      totalIncidents: report.totalIncidents,
      completeChains: report.completeChains,
      openChainsCount: report.openChainsCount,
      closureIndex: report.closureIndex,
    });
  }

  return summaries.sort(
    (a, b) =>
      a.closureIndex - b.closureIndex ||
      b.openChainsCount - a.openChainsCount ||
      a.projectId.localeCompare(b.projectId),
  );
}

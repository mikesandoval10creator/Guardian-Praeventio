// Praeventio Guard — OLA 3 · Z5-bis (Síntesis Causal Pre-Turno).
//
// Servicio puro, determinístico y 100% sin LLM que recorre las cadenas causales
// de Z5 (`extractCausalChains`) antes de iniciar turno o en cambio de guardia
// para sintetizar cadenas de riesgo activas por proyecto:
//   control crítico vencido --mitigates--> riesgo --causes--> incidente/cuasi-accidente <--derived_from-- lección
//
// Garantías:
//   - Determinístico: mismo input (en cualquier orden) → mismo output.
//   - ADR 0030: filtra estrictamente por `projectId` cuando se especifica.
//   - Cero PII: nunca lee ni emite `workerRut`, `rut`, `email`, `phone` ni nombres.
//   - Sin IO ni llamadas a modelos.

import type { RiskNode } from '../../types';
import { effectiveWeight, type ZkEdge } from './edges.js';
import { extractCausalChains, type NeighborhoodLink } from './path.js';

export type CausalChainSeverity = 'critical' | 'high' | 'medium';

export interface ActiveCausalChainItem {
  id: string;
  severity: CausalChainSeverity;
  controlIds: string[];
  riskIds: string[];
  incidentIds: string[];
  lessonIds: string[];
  summary: string;
  actionPath: string;
  actionLabel: string;
  nodeIds: string[];
  depth: number;
}

export interface PreShiftCausalSynthesisOptions {
  projectId?: string;
  edges?: ReadonlyArray<ZkEdge>;
  nowMs?: number;
  windowDays?: number;
  maxChains?: number;
}

export interface PreShiftCausalSynthesisResult {
  projectId: string | null;
  expiredCriticalControls: number;
  recentIncidents: number;
  linkedLessons: number;
  totalActiveChains: number;
  headline: string | null;
  chains: ActiveCausalChainItem[];
}

const DEFAULT_WINDOW_DAYS = 30;
const DEFAULT_MAX_CHAINS = 5;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const CONTROL_TYPES = new Set([
  'CONTROL',
  'CRITICAL_CONTROL',
  'BARRIER',
  'PPE',
  'EPP',
  'EQUIPMENT',
  'CHECKLIST',
]);

const RISK_TYPES = new Set([
  'RISK',
  'HAZARD',
  'IPER',
  'RISK_MATRIX',
  'ALERT',
  'CLIMATE',
  'ENVIRONMENTAL',
]);

const INCIDENT_TYPES = new Set([
  'INCIDENT',
  'NEAR_MISS',
  'ACCIDENT',
  'FINDING',
  'NON_CONFORMITY',
  'STOPPAGE',
]);

const LESSON_TYPES = new Set([
  'LESSON',
  'LESSON_LEARNED',
  'CAPA',
  'TRAINING',
  'MICRO_TRAINING',
  'SAFETY_TALK',
  'PROCEDURE',
]);

const EXPIRED_STATUS_TOKENS = new Set([
  'expired',
  'overdue',
  'vencido',
  'vencida',
  'failed',
  'breached',
  'non_compliant',
  'critico',
  'critical',
]);

function normalizeType(node: RiskNode): string {
  return String(node.type ?? '').trim().toUpperCase();
}

function classifyRole(
  node: RiskNode,
): 'control' | 'risk' | 'incident' | 'lesson' | 'other' {
  const t = normalizeType(node);
  if (CONTROL_TYPES.has(t)) return 'control';
  if (INCIDENT_TYPES.has(t)) return 'incident';
  if (LESSON_TYPES.has(t)) return 'lesson';
  if (RISK_TYPES.has(t)) return 'risk';

  const tags = (node.tags ?? []).map((x) => x.toLowerCase());
  if (tags.some((x) => x.includes('control') || x.includes('barrera') || x.includes('epp'))) {
    return 'control';
  }
  if (tags.some((x) => x.includes('incidente') || x.includes('cuasi') || x.includes('near-miss'))) {
    return 'incident';
  }
  if (tags.some((x) => x.includes('leccion') || x.includes('lección') || x.includes('capa'))) {
    return 'lesson';
  }
  if (tags.some((x) => x.includes('riesgo') || x.includes('peligro') || x.includes('iper'))) {
    return 'risk';
  }
  return 'other';
}

function isExpiredOrBreachedControl(node: RiskNode, nowMs: number): boolean {
  const meta = (node.metadata ?? {}) as Record<string, unknown>;
  const status = String(meta.status ?? meta.state ?? '').trim().toLowerCase();
  if (EXPIRED_STATUS_TOKENS.has(status)) return true;

  if (meta.expired === true || meta.overdue === true || meta.isExpired === true) {
    return true;
  }

  const expiresAtRaw = meta.expiresAt ?? meta.dueDate ?? meta.nextReviewAt;
  if (typeof expiresAtRaw === 'string' && expiresAtRaw.length > 0) {
    const parsed = Date.parse(expiresAtRaw);
    if (Number.isFinite(parsed) && parsed < nowMs) return true;
  } else if (typeof expiresAtRaw === 'number' && Number.isFinite(expiresAtRaw)) {
    if (expiresAtRaw < nowMs) return true;
  }

  const tags = (node.tags ?? []).map((x) => x.toLowerCase());
  return tags.some(
    (x) => x === 'vencido' || x === 'expired' || x === 'overdue' || x === 'breached',
  );
}

function isRecentNode(node: RiskNode, nowMs: number, windowDays: number): boolean {
  const meta = (node.metadata ?? {}) as Record<string, unknown>;
  const rawDate =
    (typeof meta.occurredAt === 'string' && meta.occurredAt) ||
    (typeof meta.reportedAt === 'string' && meta.reportedAt) ||
    node.updatedAt ||
    node.createdAt;
  if (!rawDate) return true;
  const ts = Date.parse(rawDate);
  if (!Number.isFinite(ts)) return true;
  const windowMs = Math.max(1, windowDays) * MS_PER_DAY;
  return nowMs - ts <= windowMs && ts <= nowMs + MS_PER_DAY;
}

function inferCausalLinkType(
  fromRole: ReturnType<typeof classifyRole>,
  toRole: ReturnType<typeof classifyRole>,
): string | null {
  if (fromRole === 'control' && toRole === 'risk') return 'mitigates';
  if (fromRole === 'risk' && toRole === 'incident') return 'causes';
  if (fromRole === 'lesson' && (toRole === 'incident' || toRole === 'risk')) {
    return 'derived_from';
  }
  if (fromRole === 'incident' && toRole === 'lesson') return 'derived_from';
  return null;
}

function buildLinks(
  projectNodes: ReadonlyArray<RiskNode>,
  byId: ReadonlyMap<string, RiskNode>,
  edges: ReadonlyArray<ZkEdge> | undefined,
  nowMs: number,
): NeighborhoodLink[] {
  const links: NeighborhoodLink[] = [];
  const seen = new Set<string>();

  const pushUnique = (source: string, target: string, type: string) => {
    if (source === target || !byId.has(source) || !byId.has(target)) return;
    const key = `${source}|${target}|${type}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ source, target, type });
  };

  if (edges && edges.length > 0) {
    const sortedEdges = [...edges].sort((a, b) =>
      `${a.fromNodeId}|${a.toNodeId}|${a.type}`.localeCompare(
        `${b.fromNodeId}|${b.toNodeId}|${b.type}`,
      ),
    );
    for (const edge of sortedEdges) {
      if (effectiveWeight(edge, nowMs) <= 0) continue;
      pushUnique(edge.fromNodeId, edge.toNodeId, edge.type);
    }
    return links;
  }

  for (const node of projectNodes) {
    const fromRole = classifyRole(node);
    const conns = [...(node.connections ?? [])].sort();
    for (const targetId of conns) {
      const target = byId.get(targetId);
      if (!target) continue;
      const toRole = classifyRole(target);
      const inferred = inferCausalLinkType(fromRole, toRole);
      if (inferred) {
        pushUnique(node.id, target.id, inferred);
      }
    }
  }

  return links;
}

function severityRank(severity: CausalChainSeverity): number {
  if (severity === 'critical') return 3;
  if (severity === 'high') return 2;
  return 1;
}

function buildHeadline(
  expiredControls: number,
  recentIncidents: number,
  linkedLessons: number,
  windowDays: number,
): string | null {
  if (expiredControls === 0 && recentIncidents === 0) return null;

  const ctrlLabel =
    expiredControls === 1
      ? '1 control crítico vencido protege'
      : `${expiredControls} controles críticos vencidos protegen`;

  const incLabel =
    recentIncidents === 1
      ? `1 incidente/cuasi-accidente en los últimos ${windowDays} días`
      : `${recentIncidents} incidentes/cuasi-accidentes en los últimos ${windowDays} días`;

  const lessonSuffix =
    linkedLessons > 0 ? ' — ver lecciones' : ' — revisar controles';

  if (expiredControls > 0 && recentIncidents > 0) {
    return `${ctrlLabel} riesgos que ya generaron ${incLabel}${lessonSuffix}`;
  }
  if (expiredControls > 0) {
    return `${ctrlLabel} riesgos activos en este proyecto${lessonSuffix}`;
  }
  return `Riesgos activos vinculados a ${incLabel}${lessonSuffix}`;
}

export function synthesizePreShiftCausalChains(
  nodes: ReadonlyArray<RiskNode>,
  options: PreShiftCausalSynthesisOptions = {},
): PreShiftCausalSynthesisResult {
  const projectId = options.projectId ?? null;
  const nowMs = options.nowMs ?? Date.now();
  const windowDays = options.windowDays ?? DEFAULT_WINDOW_DAYS;
  const maxChains = Math.max(1, options.maxChains ?? DEFAULT_MAX_CHAINS);

  const projectNodes = nodes
    .filter((n) => (!projectId ? true : n.projectId === projectId))
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id));

  if (projectNodes.length === 0) {
    return {
      projectId,
      expiredCriticalControls: 0,
      recentIncidents: 0,
      linkedLessons: 0,
      totalActiveChains: 0,
      headline: null,
      chains: [],
    };
  }

  const byId = new Map<string, RiskNode>();
  for (const n of projectNodes) {
    byId.set(n.id, n);
  }

  const nodeIds = new Set(byId.keys());
  const links = buildLinks(projectNodes, byId, options.edges, nowMs);

  if (links.length === 0) {
    return {
      projectId,
      expiredCriticalControls: 0,
      recentIncidents: 0,
      linkedLessons: 0,
      totalActiveChains: 0,
      headline: null,
      chains: [],
    };
  }

  const expiredControls = projectNodes.filter(
    (n) => classifyRole(n) === 'control' && isExpiredOrBreachedControl(n, nowMs),
  );
  const riskRoots = projectNodes.filter((n) => classifyRole(n) === 'risk');
  const roots = expiredControls.length > 0 ? expiredControls : riskRoots;

  const dedupSignatures = new Set<string>();
  const collected: ActiveCausalChainItem[] = [];
  const allExpiredControls = new Set<string>();
  const allRecentIncidents = new Set<string>();
  const allLinkedLessons = new Set<string>();

  for (const root of roots) {
    const rawChains = extractCausalChains(nodeIds, links, root.id, {
      maxDepth: 3,
      maxNodes: 25,
      maxChains: 8,
    });

    for (const chain of rawChains) {
      const sortedKey = [...chain.nodeIds].sort().join('|');
      if (dedupSignatures.has(sortedKey)) continue;

      const controlIds: string[] = [];
      const riskIds: string[] = [];
      const incidentIds: string[] = [];
      const lessonIds: string[] = [];

      for (const id of chain.nodeIds) {
        const node = byId.get(id);
        if (!node) continue;
        const role = classifyRole(node);
        if (role === 'control' && isExpiredOrBreachedControl(node, nowMs)) {
          controlIds.push(id);
        } else if (role === 'risk') {
          riskIds.push(id);
        } else if (role === 'incident' && isRecentNode(node, nowMs, windowDays)) {
          incidentIds.push(id);
        } else if (role === 'lesson') {
          lessonIds.push(id);
        }
      }

      if (controlIds.length === 0 && incidentIds.length === 0) continue;
      if (riskIds.length === 0 && incidentIds.length === 0) continue;

      dedupSignatures.add(sortedKey);
      controlIds.forEach((id) => allExpiredControls.add(id));
      incidentIds.forEach((id) => allRecentIncidents.add(id));
      lessonIds.forEach((id) => allLinkedLessons.add(id));

      const severity: CausalChainSeverity =
        controlIds.length > 0 && incidentIds.length > 0
          ? 'critical'
          : controlIds.length > 0 || incidentIds.length > 0
            ? 'high'
            : 'medium';

      const summary =
        buildHeadline(
          controlIds.length,
          incidentIds.length,
          lessonIds.length,
          windowDays,
        ) ?? `Cadena causal activa (${chain.nodeIds.length} nodos)`;

      const hasLessons = lessonIds.length > 0;
      collected.push({
        id: `chain:${chain.nodeIds.join('->')}`,
        severity,
        controlIds: controlIds.sort(),
        riskIds: riskIds.sort(),
        incidentIds: incidentIds.sort(),
        lessonIds: lessonIds.sort(),
        summary,
        actionPath: hasLessons ? '/zettelkasten' : '/critical-controls',
        actionLabel: hasLessons ? 'Ver lecciones' : 'Revisar controles críticos',
        nodeIds: chain.nodeIds,
        depth: chain.depth,
      });
    }
  }

  collected.sort((a, b) => {
    const sevDiff = severityRank(b.severity) - severityRank(a.severity);
    if (sevDiff !== 0) return sevDiff;
    const incDiff = b.incidentIds.length - a.incidentIds.length;
    if (incDiff !== 0) return incDiff;
    const ctrlDiff = b.controlIds.length - a.controlIds.length;
    if (ctrlDiff !== 0) return ctrlDiff;
    return a.id.localeCompare(b.id);
  });

  const chains = collected.slice(0, maxChains);
  const headline =
    chains.length > 0
      ? buildHeadline(
          allExpiredControls.size,
          allRecentIncidents.size,
          allLinkedLessons.size,
          windowDays,
        )
      : null;

  return {
    projectId,
    expiredCriticalControls: allExpiredControls.size,
    recentIncidents: allRecentIncidents.size,
    linkedLessons: allLinkedLessons.size,
    totalActiveChains: collected.length,
    headline,
    chains,
  };
}

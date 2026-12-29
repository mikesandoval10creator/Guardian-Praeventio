// SPDX-License-Identifier: MIT
//
// graphScale — pure capacity-budget model for a project's Zettelkasten graph.
//
// Derived from the measured emitters on main (150dfeb6): 11 interactive routes
// + 4 scheduled jobs (3 daily: checkExpiredPpe, checkExpiredBrigadeResources,
// runComplianceSnapshot; 1 weekly: weeklyDigest).
//
// Monthly growth (W = workers, T = activeProcesses):
//   PR F6-5: removed phantom `tasksPerWorkerPerDay: 0.3` emitter (inflated
//   estimates by 44.3%–64.5%) and added explicit `anchorNodes` (N_anclas).
//   N_month    = (0.05*W + 2)*30 + 4.3 + 1.7*T
//              = 64.3 + 1.5*W + 1.7*T
// Total over m months:
//   N_total(m) = N_anclas + m * (64.3 + 1.5*W + 1.7*T)
// Annual growth (horizonMonths = 12, N_anclas = 0):
//   N_year     = 771.6 + 18*W + 20.4*T
// Edges tuple:
//   E          = k_edges * N  with k_edges in [3, 6] (default 4.5).
//
// IMPORTANT: this budget is purely informational (planning, alerts, sizing,
// cost). It MUST NEVER reject or block a write.

export interface GraphBudgetInput {
  /** Number of workers on the project (W). */
  workers: number;
  /** Number of active tasks/processes on the project (T). */
  activeProcesses: number;
  /** Forecast horizon in months. Defaults to 12. */
  horizonMonths?: number;
  /** Expected edges per node (k_edges in [3, 6]). Defaults to 4.5. */
  edgeDensity?: number;
  /** Static structural anchors N_anclas (normas, riesgos IPER, controles, activos). Defaults to 0. */
  anchorNodes?: number;
}

export interface GraphBudget {
  /** Expected total nodes (N_nodes) over the horizon. */
  nodes: number;
  /** Expected total edges (E_edges = edgeDensity * nodes). */
  edges: number;
  /** Static structural anchors (N_anclas). */
  nodesAnchors: number;
  /** Append-only cron snapshot nodes (daily/weekly snapshots). */
  nodesCronAppendOnly: number;
  /** Activity-driven event nodes (PPE expirations + interactive routes). */
  nodesEvents: number;
  /** Edge density used for the estimate. */
  edgeDensity: number;
  /** Human-readable summary of model assumptions. */
  assumptions: string;
}

export const SCALE_MODEL = {
  /** Daily fixed cron emissions (brigade/compliance snapshots). */
  cronsDailyFixed: 2,
  /** Daily PPE replacement emissions per worker. */
  ppePerWorkerPerDay: 0.05,
  /** Weekly digest emissions per project. */
  digestPerWeek: 1,
  /** Average weeks per month used in the measured formula. */
  weeksPerMonth: 4.3,
  /** Days per month used in the measured formula. */
  daysPerMonth: 30,
  /** Sum of interactive route events per active process per month. */
  routeEventsPerTask: 1.7,
  /** Measured reference count for structural anchor catalog types (~195–210). */
  typicalAnchorNodes: 200,
  /** Default forecast horizon in months. */
  defaultHorizonMonths: 12,
  /** Midpoint of k_edges in [3, 6] until real edge density is measured. */
  defaultEdgeDensity: 4.5,
} as const;

function nonNegativeFinite(value: number, fallback = 0): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function estimateProjectBudget(input: GraphBudgetInput): GraphBudget {
  const workers = nonNegativeFinite(input.workers);
  const activeProcesses = nonNegativeFinite(input.activeProcesses);
  const horizonMonths = nonNegativeFinite(
    input.horizonMonths ?? SCALE_MODEL.defaultHorizonMonths,
    SCALE_MODEL.defaultHorizonMonths,
  );
  const edgeDensity = nonNegativeFinite(
    input.edgeDensity ?? SCALE_MODEL.defaultEdgeDensity,
    SCALE_MODEL.defaultEdgeDensity,
  );
  const anchorNodes = Math.round(nonNegativeFinite(input.anchorNodes ?? 0));

  const cronAppendOnlyPerMonth =
    SCALE_MODEL.cronsDailyFixed * SCALE_MODEL.daysPerMonth +
    SCALE_MODEL.digestPerWeek * SCALE_MODEL.weeksPerMonth;
  const eventsPerMonth =
    SCALE_MODEL.ppePerWorkerPerDay * workers * SCALE_MODEL.daysPerMonth +
    SCALE_MODEL.routeEventsPerTask * activeProcesses;

  const nodesAnchors = anchorNodes;
  const nodesCronAppendOnly = Math.round(cronAppendOnlyPerMonth * horizonMonths);
  const nodesEvents = Math.round(eventsPerMonth * horizonMonths);
  const nodes = nodesAnchors + nodesCronAppendOnly + nodesEvents;
  const edges = Math.round(edgeDensity * nodes);

  return {
    nodes,
    edges,
    nodesAnchors,
    nodesCronAppendOnly,
    nodesEvents,
    edgeDensity,
    assumptions:
      `N_total(m) = N_anclas(${nodesAnchors}) + m*(64.3 + 1.5*W + 1.7*T); ` +
      `horizon=${horizonMonths}mo; k_edges=${edgeDensity} (provisional [3,6])`,
  };
}

export function estimateNodesOnly(
  workers: number,
  activeProcesses: number,
  horizonMonths: number = SCALE_MODEL.defaultHorizonMonths,
  anchorNodes = 0,
): number {
  return estimateProjectBudget({ workers, activeProcesses, horizonMonths, anchorNodes }).nodes;
}

/** Informational only — NEVER used to reject or block writes. */
export function isOverBudget(actual: number, budget: GraphBudget): boolean {
  return actual > budget.nodes;
}

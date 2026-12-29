import { describe, expect, it } from 'vitest';
import {
  SCALE_MODEL,
  estimateNodesOnly,
  estimateProjectBudget,
  isOverBudget,
} from './graphScale';

describe('graphScale (F5-3 / F6-5 recalibrated capacity budget contract)', () => {
  it('retires the non-existent tasksPerWorkerPerDay emitter from SCALE_MODEL', () => {
    expect('tasksPerWorkerPerDay' in SCALE_MODEL).toBe(false);
    expect(SCALE_MODEL.typicalAnchorNodes).toBe(200);
  });

  it('matches the recalibrated monthly table without tasksPerWorkerPerDay (anchorNodes=0)', () => {
    expect(estimateNodesOnly(10, 20, 1)).toBe(113);
    expect(estimateNodesOnly(50, 100, 1)).toBe(309);
    expect(estimateNodesOnly(200, 400, 1)).toBe(1044);
    expect(estimateNodesOnly(1000, 2000, 1)).toBe(4964);
  });

  it('computes the recalibrated annual formula with explicit N_anclas + cronAppendOnly + events', () => {
    const withoutAnchors = estimateProjectBudget({ workers: 50, activeProcesses: 100 });
    expect(withoutAnchors.nodesAnchors).toBe(0);
    expect(withoutAnchors.nodesCronAppendOnly).toBe(Math.round(64.3 * 12));
    expect(withoutAnchors.nodesEvents).toBe(Math.round((1.5 * 50 + 1.7 * 100) * 12));
    expect(withoutAnchors.nodes).toBe(3712);
    expect(
      withoutAnchors.nodesAnchors +
        withoutAnchors.nodesCronAppendOnly +
        withoutAnchors.nodesEvents,
    ).toBe(withoutAnchors.nodes);

    const withAnchors = estimateProjectBudget({
      workers: 50,
      activeProcesses: 100,
      anchorNodes: SCALE_MODEL.typicalAnchorNodes,
    });
    expect(withAnchors.nodesAnchors).toBe(200);
    expect(withAnchors.nodes).toBe(3912);
    expect(withAnchors.assumptions).toContain('N_anclas(200)');
    expect(withAnchors.assumptions).toContain('64.3 + 1.5*W + 1.7*T');
  });

  it('crosses the 2000-node cap for a medium project (W=50, T=100, N_anclas=200) between month 5 and 6', () => {
    const m5 = estimateNodesOnly(50, 100, 5, SCALE_MODEL.typicalAnchorNodes);
    const m6 = estimateNodesOnly(50, 100, 6, SCALE_MODEL.typicalAnchorNodes);
    expect(m5).toBe(1747);
    expect(m5).toBeLessThan(2000);
    expect(m6).toBe(2056);
    expect(m6).toBeGreaterThan(2000);
  });

  it('computes edges as edgeDensity * nodes with default k_edges=4.5', () => {
    const defaultBudget = estimateProjectBudget({ workers: 50, activeProcesses: 100 });
    expect(defaultBudget.edgeDensity).toBe(SCALE_MODEL.defaultEdgeDensity);
    expect(defaultBudget.edges).toBe(Math.round(4.5 * defaultBudget.nodes));

    const denseBudget = estimateProjectBudget({
      workers: 50,
      activeProcesses: 100,
      edgeDensity: 6,
    });
    expect(denseBudget.edgeDensity).toBe(6);
    expect(denseBudget.edges).toBe(6 * denseBudget.nodes);
  });

  it('reports isOverBudget strictly as an informational comparison', () => {
    const budget = estimateProjectBudget({ workers: 10, activeProcesses: 20, horizonMonths: 1 });
    expect(isOverBudget(budget.nodes, budget)).toBe(false);
    expect(isOverBudget(budget.nodes + 1, budget)).toBe(true);
  });

  it('guards negative and non-finite inputs without producing NaN', () => {
    const budget = estimateProjectBudget({
      workers: -5,
      activeProcesses: Number.NaN,
      horizonMonths: 0,
      edgeDensity: -1,
      anchorNodes: -10,
    });
    expect(Number.isFinite(budget.nodes)).toBe(true);
    expect(budget.nodesAnchors).toBe(0);
    expect(budget.nodesCronAppendOnly).toBe(Math.round(64.3 * 12));
    expect(budget.nodesEvents).toBe(0);
    expect(budget.edgeDensity).toBe(4.5);
  });
});

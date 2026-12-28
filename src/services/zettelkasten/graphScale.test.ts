import { describe, expect, it } from 'vitest';
import {
  SCALE_MODEL,
  estimateNodesOnly,
  estimateProjectBudget,
  isOverBudget,
} from './graphScale';

describe('graphScale (F5-3 capacity budget contract)', () => {
  it('matches the measured monthly table across the 4 project scales', () => {
    expect(estimateNodesOnly(10, 20, 1)).toBe(203);
    expect(estimateNodesOnly(50, 100, 1)).toBe(759);
    expect(estimateNodesOnly(200, 400, 1)).toBe(2844);
    expect(estimateNodesOnly(1000, 2000, 1)).toBe(13964);
  });

  it('computes the corrected annual formula (20.4*T + 126*W + 771.6) with default horizon=12', () => {
    const budget = estimateProjectBudget({ workers: 50, activeProcesses: 100 });
    expect(budget.nodes).toBe(Math.round(20.4 * 100 + 126 * 50 + 771.6));
    expect(budget.nodes).toBe(9112);
    expect(budget.nodesUpsert).toBe(Math.round(64.3 * 12));
    expect(budget.nodesLifetime).toBe(Math.round((10.5 * 50 + 1.7 * 100) * 12));
    expect(budget.nodesUpsert + budget.nodesLifetime).toBe(budget.nodes);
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
    });
    expect(Number.isFinite(budget.nodes)).toBe(true);
    expect(budget.nodesUpsert).toBe(Math.round(64.3 * 12));
    expect(budget.nodesLifetime).toBe(0);
    expect(budget.edgeDensity).toBe(4.5);
  });
});

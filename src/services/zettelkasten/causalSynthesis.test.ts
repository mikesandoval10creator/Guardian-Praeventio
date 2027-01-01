import { describe, it, expect } from 'vitest';
import type { RiskNode } from '../../types';
import { EDGE_INVERSES, type ZkEdge } from './edges';
import { synthesizePreShiftCausalChains } from './causalSynthesis';

const NOW_MS = Date.parse('2026-05-15T12:00:00.000Z');

function makeNode(
  overrides: Partial<RiskNode> & { id: string; type: RiskNode['type'] },
): RiskNode {
  return {
    title: overrides.id,
    description: '',
    tags: [],
    metadata: {},
    connections: [],
    projectId: 'proj-alpha',
    createdAt: '2026-05-01T10:00:00.000Z',
    updatedAt: '2026-05-10T10:00:00.000Z',
    ...overrides,
  };
}

function makeEdge(
  fromNodeId: string,
  toNodeId: string,
  type: ZkEdge['type'],
): ZkEdge {
  return {
    id: `${fromNodeId}_${toNodeId}_${type}`,
    fromNodeId,
    toNodeId,
    type,
    inverseType: EDGE_INVERSES[type],
    weight: 1,
    createdAt: '2026-05-01T10:00:00.000Z',
    createdBy: 'system',
    tenantId: 'tenant-1',
    projectId: 'proj-alpha',
  };
}

describe('synthesizePreShiftCausalChains (Z5-bis)', () => {
  it('is 100% deterministic regardless of input ordering', () => {
    const nodes: RiskNode[] = [
      makeNode({
        id: 'ctrl-1',
        type: 'CONTROL' as RiskNode['type'],
        metadata: { status: 'expired' },
        connections: ['risk-1'],
      }),
      makeNode({
        id: 'risk-1',
        type: 'RISK' as RiskNode['type'],
        connections: ['inc-1'],
      }),
      makeNode({
        id: 'inc-1',
        type: 'INCIDENT' as RiskNode['type'],
        updatedAt: '2026-05-12T08:00:00.000Z',
        connections: ['lesson-1'],
      }),
      makeNode({
        id: 'lesson-1',
        type: 'LESSON' as RiskNode['type'],
        connections: ['inc-1'],
      }),
    ];

    const edges: ZkEdge[] = [
      makeEdge('ctrl-1', 'risk-1', 'mitigates'),
      makeEdge('risk-1', 'inc-1', 'causes'),
      makeEdge('lesson-1', 'inc-1', 'derived_from'),
    ];

    const first = synthesizePreShiftCausalChains(nodes, {
      projectId: 'proj-alpha',
      edges,
      nowMs: NOW_MS,
    });
    const reversed = synthesizePreShiftCausalChains([...nodes].reverse(), {
      projectId: 'proj-alpha',
      edges: [...edges].reverse(),
      nowMs: NOW_MS,
    });

    expect(first).toEqual(reversed);
    expect(first.totalActiveChains).toBe(1);
    expect(first.expiredCriticalControls).toBe(1);
    expect(first.recentIncidents).toBe(1);
    expect(first.linkedLessons).toBe(1);
    expect(first.chains[0].severity).toBe('critical');
    expect(first.headline).toContain('1 control crítico vencido');
    expect(first.headline).toContain('ver lecciones');
  });

  it('enforces ADR 0030 project isolation and emits zero PII (no workerRut)', () => {
    const nodes: RiskNode[] = [
      makeNode({
        id: 'ctrl-alpha',
        type: 'CONTROL' as RiskNode['type'],
        projectId: 'proj-alpha',
        metadata: { status: 'overdue', workerRut: '12.345.678-9' },
        connections: ['risk-alpha'],
      }),
      makeNode({
        id: 'risk-alpha',
        type: 'RISK' as RiskNode['type'],
        projectId: 'proj-alpha',
        connections: ['inc-alpha'],
      }),
      makeNode({
        id: 'inc-alpha',
        type: 'INCIDENT' as RiskNode['type'],
        projectId: 'proj-alpha',
        metadata: { workerRut: '98.765.432-1' },
        updatedAt: '2026-05-14T10:00:00.000Z',
      }),
      makeNode({
        id: 'ctrl-other',
        type: 'CONTROL' as RiskNode['type'],
        projectId: 'proj-beta',
        metadata: { status: 'expired' },
        connections: ['risk-other'],
      }),
      makeNode({
        id: 'risk-other',
        type: 'RISK' as RiskNode['type'],
        projectId: 'proj-beta',
      }),
    ];

    const res = synthesizePreShiftCausalChains(nodes, {
      projectId: 'proj-alpha',
      nowMs: NOW_MS,
    });

    expect(res.totalActiveChains).toBe(1);
    expect(res.chains[0].nodeIds).not.toContain('ctrl-other');
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('12.345.678-9');
    expect(serialized).not.toContain('98.765.432-1');
    expect(serialized).not.toContain('workerRut');
  });

  it('returns empty synthesis when no active chains exist', () => {
    const res = synthesizePreShiftCausalChains([], {
      projectId: 'proj-alpha',
      nowMs: NOW_MS,
    });
    expect(res.totalActiveChains).toBe(0);
    expect(res.headline).toBeNull();
    expect(res.chains).toEqual([]);
  });
});

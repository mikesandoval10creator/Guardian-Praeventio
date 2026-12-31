// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { buildWorkersZkSignal, summarizeWorkersZkNodes, WORKERS_ZK_NODE_META } from './Workers';
import type { WorkerLifecycleZkNodeType } from '../services/zettelkasten/types';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.CONTROL,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeWorkersZkNodes', () => {
  it('scopes to the selected project and groups canonical worker signals', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'worker-medical-clearance' }),
      makeNode('n2', 'p1', { canonicalKind: 'worker-hv-electrical-permit' }),
      makeNode('n3', 'p1', { canonicalKind: 'epp-replacement-due' }),
      makeNode('n4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'epp-inspection' }),
      makeNode('n5', 'p1', { sourceType: 'microtraining-assigned' }),
      makeNode('n6', 'p1', { canonicalKind: 'microtraining-completed' }),
      makeNode('n7', 'p1', { canonicalKind: 'cert-altura' }),
      makeNode('n8', 'p1', { canonicalKind: 'cert-rigger' }),
      makeNode('n9', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('n10', 'p2', { canonicalKind: 'worker-medical-clearance' }),
    ];

    const summary = summarizeWorkersZkNodes(nodes, 'p1');
    expect(summary).toEqual({
      total: 8,
      medicalClearances: 1,
      hvPermits: 1,
      eppSignals: 2,
      trainingSignals: 2,
      certifications: 2,
    });
  });

  it('returns zeros when no relevant worker signals exist', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('n2', 'p1', {}),
    ];
    expect(summarizeWorkersZkNodes(nodes, 'p1')).toEqual({
      total: 0,
      medicalClearances: 0,
      hvPermits: 0,
      eppSignals: 0,
      trainingSignals: 0,
      certifications: 0,
    });
  });

  it('aggregates across projects when projectId is omitted', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'worker-medical-clearance' }),
      makeNode('n2', 'p2', { canonicalKind: 'worker-hv-electrical-permit' }),
    ];
    expect(summarizeWorkersZkNodes(nodes).total).toBe(2);
  });
});

describe('buildWorkersZkSignal (PR F9-5, zero PII)', () => {
  const ALL_KINDS = Object.keys(WORKERS_ZK_NODE_META) as WorkerLifecycleZkNodeType[];

  it('builds valid zero-PII payloads for all 13 canonical worker lifecycle IDs', () => {
    expect(ALL_KINDS).toHaveLength(13);
    for (const kind of ALL_KINDS) {
      const payload = buildWorkersZkSignal({
        projectId: 'proj-1',
        kind,
        roleCategory: 'operario',
        metricValue: 12,
      });
      expect(payload, kind).not.toBeNull();
      expect(payload?.type).toBe(kind);
      expect(payload?.connections).toEqual(['proj-1']);
      expect(payload?.metadata).toEqual({
        source: 'workers',
        roleCategory: 'operario',
        metricValue: 12,
      });
      const keys = Object.keys(payload?.metadata ?? {});
      for (const forbidden of ['workerRut', 'workerUid', 'workerId', 'userEmail', 'userName', 'phone']) {
        expect(keys).not.toContain(forbidden);
      }
    }
  });

  it('returns null when projectId is empty', () => {
    expect(buildWorkersZkSignal({ projectId: '   ', kind: 'worker-profile' })).toBeNull();
  });
});

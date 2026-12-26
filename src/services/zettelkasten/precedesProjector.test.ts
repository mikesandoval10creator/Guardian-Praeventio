// SPDX-License-Identifier: MIT
// PR F2-4 — Unit tests for `precedesProjector.ts`.

import { describe, it, expect, vi } from 'vitest';
import {
  INCIDENT_STAGE_TIMESTAMP_FIELDS,
  emitPrecedesEdges,
  extractIncidentStageTimestamp,
  projectPrecedesEdges,
  type CreatePrecedesEdgeFn,
  type PrecedesNodeInput,
} from './precedesProjector.js';

describe('extractIncidentStageTimestamp (PR F2-4)', () => {
  it('recognizes all 7 distinct timestamp fields of the incident PDCA chain', () => {
    expect(INCIDENT_STAGE_TIMESTAMP_FIELDS).toHaveLength(7);

    for (const field of INCIDENT_STAGE_TIMESTAMP_FIELDS) {
      const extracted = extractIncidentStageTimestamp({
        incidentId: 'inc-1',
        [field]: '2026-12-26T10:00:00.000Z',
      });
      expect(extracted).toEqual({
        field,
        iso: '2026-12-26T10:00:00.000Z',
        ms: Date.parse('2026-12-26T10:00:00.000Z'),
      });
    }
  });

  it('returns null when timestamp is missing or unparseable', () => {
    expect(extractIncidentStageTimestamp({ incidentId: 'inc-1' })).toBeNull();
    expect(extractIncidentStageTimestamp({ occurredAtIso: 'not-a-date' })).toBeNull();
    expect(extractIncidentStageTimestamp(null)).toBeNull();
  });
});

describe('projectPrecedesEdges (PR F2-4)', () => {
  it('emits 1 precedes edge from earlier to later node for the same incidentId (t1 < t2)', () => {
    const nodes: PrecedesNodeInput[] = [
      {
        id: 'node-report',
        metadata: { incidentId: 'inc-1', occurredAtIso: '2026-12-26T08:00:00.000Z' },
      },
      {
        id: 'node-open',
        metadata: { incidentId: 'inc-1', openedAtIso: '2026-12-26T09:00:00.000Z' },
      },
    ];

    const edges = projectPrecedesEdges(nodes);
    expect(edges).toEqual([
      {
        fromNodeId: 'node-report',
        toNodeId: 'node-open',
        type: 'precedes',
        metadata: {
          incidentId: 'inc-1',
          fromTimestampIso: '2026-12-26T08:00:00.000Z',
          toTimestampIso: '2026-12-26T09:00:00.000Z',
          fromTimestampField: 'occurredAtIso',
          toTimestampField: 'openedAtIso',
        },
      },
    ]);
  });

  it('reverses edge direction when timestamps are inverted (temporal != causal)', () => {
    const nodes: PrecedesNodeInput[] = [
      {
        id: 'node-root-cause',
        metadata: { incidentId: 'inc-inv', concludedAtIso: '2026-12-26T12:00:00.000Z' },
      },
      {
        id: 'node-lesson',
        metadata: { incidentId: 'inc-inv', publishedAtIso: '2026-12-26T10:30:00.000Z' },
      },
    ];

    const edges = projectPrecedesEdges(nodes);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.fromNodeId).toBe('node-lesson');
    expect(edges[0]?.toNodeId).toBe('node-root-cause');
    expect(edges[0]?.type).toBe('precedes');
  });

  it('skips nodes without a valid stage timestamp (never invents order)', () => {
    const nodes: PrecedesNodeInput[] = [
      {
        id: 'node-with-ts',
        metadata: { incidentId: 'inc-2', occurredAtIso: '2026-12-26T08:00:00.000Z' },
      },
      {
        id: 'node-no-ts',
        metadata: { incidentId: 'inc-2' },
      },
      {
        id: 'node-bad-ts',
        metadata: { incidentId: 'inc-2', closedAtIso: 'invalid-iso' },
      },
    ];

    expect(projectPrecedesEdges(nodes)).toEqual([]);
  });

  it('never crosses nodes from distinct incidentIds', () => {
    const nodes: PrecedesNodeInput[] = [
      {
        id: 'inc1-a',
        metadata: { incidentId: 'inc-A', occurredAtIso: '2026-12-26T08:00:00.000Z' },
      },
      {
        id: 'inc2-a',
        metadata: { incidentId: 'inc-B', occurredAtIso: '2026-12-26T08:05:00.000Z' },
      },
      {
        id: 'inc1-b',
        metadata: { incidentId: 'inc-A', assignedAtIso: '2026-12-26T09:00:00.000Z' },
      },
      {
        id: 'inc2-b',
        metadata: { incidentId: 'inc-B', completedAtIso: '2026-12-26T09:10:00.000Z' },
      },
    ];

    const edges = projectPrecedesEdges(nodes);
    expect(edges).toHaveLength(2);
    expect(edges.map((e) => `${e.fromNodeId}->${e.toNodeId}`)).toEqual([
      'inc1-a->inc1-b',
      'inc2-a->inc2-b',
    ]);
  });

  it('breaks timestamp ties deterministically by nodeId (localeCompare) and does not emit both (a,b) and (b,a)', () => {
    const sameIso = '2026-12-26T11:00:00.000Z';
    const nodes: PrecedesNodeInput[] = [
      { id: 'worker-b-done', metadata: { incidentId: 'inc-tie', completedAtIso: sameIso } },
      { id: 'worker-a-done', metadata: { incidentId: 'inc-tie', completedAtIso: sameIso } },
      // Duplicate nodeId in input should not produce self-loop or reverse pair
      { id: 'worker-a-done', metadata: { incidentId: 'inc-tie', completedAtIso: sameIso } },
    ];

    const edges = projectPrecedesEdges(nodes);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.fromNodeId).toBe('worker-a-done');
    expect(edges[0]?.toNodeId).toBe('worker-b-done');
  });

  it('skips same-direction existing causal pairs while preserving temporal inversions and cross-worker steps', () => {
    const nodes: PrecedesNodeInput[] = [
      { id: 'n-report', metadata: { incidentId: 'inc-3', occurredAtIso: '2026-12-26T08:00:00.000Z' } },
      { id: 'n-open', metadata: { incidentId: 'inc-3', openedAtIso: '2026-12-26T08:30:00.000Z' } },
      { id: 'n-worker-a', metadata: { incidentId: 'inc-3', completedAtIso: '2026-12-26T09:00:00.000Z' } },
      { id: 'n-worker-b', metadata: { incidentId: 'inc-3', completedAtIso: '2026-12-26T09:15:00.000Z' } },
    ];

    const edges = projectPrecedesEdges(nodes, {
      existingCausalEdges: [
        // Already causally linked in same forward direction -> skip
        { fromNodeId: 'n-report', toNodeId: 'n-open' },
        // Causal edge in opposite direction (temporal inversion) -> keep precedes!
        { fromNodeId: 'n-worker-a', toNodeId: 'n-open' },
      ],
    });

    expect(edges.map((e) => `${e.fromNodeId}->${e.toNodeId}`)).toEqual([
      'n-open->n-worker-a',
      'n-worker-a->n-worker-b',
    ]);
  });
});

describe('emitPrecedesEdges (best-effort DI runner)', () => {
  it('emits via injected createEdge and isolates per-edge failures without throwing', async () => {
    const calls: string[] = [];
    const onError = vi.fn();
    const createEdge: CreatePrecedesEdgeFn = async (input) => {
      calls.push(`${input.fromNodeId}->${input.toNodeId}:${input.type}`);
      if (input.fromNodeId === 'node-fail') {
        throw new Error('transient store failure');
      }
    };

    const result = await emitPrecedesEdges(
      [
        { fromNodeId: 'node-fail', toNodeId: 'node-b', type: 'precedes' },
        { fromNodeId: 'node-b', toNodeId: 'node-c', type: 'precedes' },
      ],
      { tenantId: 't-1', projectId: 'p-1', createdBy: 'u-1' },
      { createEdge, onError },
    );

    expect(result).toEqual({ emitted: 1, failed: 1 });
    expect(calls).toEqual([
      'node-fail->node-b:precedes',
      'node-b->node-c:precedes',
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

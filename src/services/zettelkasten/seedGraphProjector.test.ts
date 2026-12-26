// SPDX-License-Identifier: MIT
// PR F2-5 — Unit tests for `seedGraphProjector.ts`.

import { describe, it, expect, vi } from 'vitest';
import { NodeType } from '../../types/index.js';
import {
  emitSeedGraphEdges,
  projectSeedGraphEdges,
  type ConnectSeedNodesFn,
  type SeedGraphNodeInput,
} from './seedGraphProjector.js';

describe('projectSeedGraphEdges (PR F2-5)', () => {
  it('emits regulates (NORMATIVE -> RISK) and requires (RISK -> EPP) only', () => {
    const nodes: SeedGraphNodeInput[] = [
      { id: 'norm-ley-16744', type: NodeType.NORMATIVE, title: 'Ley 16.744' },
      { id: 'norm-ds-594', type: NodeType.NORMATIVE, title: 'DS 594/1999' },
      { id: 'risk-fisico', type: NodeType.RISK, title: 'Riesgo Físico General' },
      { id: 'epp-basico', type: NodeType.EPP, title: 'EPP Básico Obra' },
      { id: 'ctrl-admin', type: NodeType.CONTROL, title: 'Control Administrativo Base' },
    ];

    const edges = projectSeedGraphEdges(nodes);
    expect(edges).toEqual([
      { fromNodeId: 'norm-ds-594', toNodeId: 'risk-fisico', type: 'regulates' },
      { fromNodeId: 'norm-ley-16744', toNodeId: 'risk-fisico', type: 'regulates' },
      { fromNodeId: 'risk-fisico', toNodeId: 'epp-basico', type: 'requires' },
    ]);

    const allowedTypes = new Set(['regulates', 'requires']);
    expect(edges.every((e) => allowedTypes.has(e.type))).toBe(true);
  });

  it('emits 0 edges when required endpoints are missing (never invents targets)', () => {
    // Caso SII buildProjectSeeds: solo crea RISK (sin NORMATIVE ni EPP)
    const onlyRisks: SeedGraphNodeInput[] = [
      { id: 'seed-risk-GP-MIN-1-p1', type: NodeType.RISK },
      { id: 'seed-risk-GP-MIN-2-p1', type: NodeType.RISK },
    ];
    expect(projectSeedGraphEdges(onlyRisks)).toEqual([]);

    // Solo NORMATIVE y EPP sin RISK
    const noRisks: SeedGraphNodeInput[] = [
      { id: 'norm-1', type: NodeType.NORMATIVE },
      { id: 'epp-1', type: NodeType.EPP },
    ];
    expect(projectSeedGraphEdges(noRisks)).toEqual([]);
  });

  it('is deterministic and idempotent regardless of input order, and prevents self-loops/duplicates', () => {
    const orderA: SeedGraphNodeInput[] = [
      { id: 'epp-1', type: NodeType.EPP },
      { id: 'risk-b', type: NodeType.RISK },
      { id: 'norm-1', type: NodeType.NORMATIVE },
      { id: 'risk-a', type: NodeType.RISK },
      // Duplicado del mismo id (no debe duplicar ni crear self-loop)
      { id: 'norm-1', type: NodeType.RISK },
      { id: '   ', type: NodeType.RISK },
    ];

    const orderB: SeedGraphNodeInput[] = [
      { id: 'risk-a', type: NodeType.RISK },
      { id: 'norm-1', type: NodeType.NORMATIVE },
      { id: 'risk-b', type: NodeType.RISK },
      { id: 'epp-1', type: NodeType.EPP },
    ];

    const edgesA = projectSeedGraphEdges(orderA);
    const edgesB = projectSeedGraphEdges(orderB);

    expect(edgesA).toEqual(edgesB);
    expect(edgesA.every((e) => e.fromNodeId !== e.toNodeId)).toBe(true);
    expect(edgesA).toEqual([
      { fromNodeId: 'norm-1', toNodeId: 'risk-a', type: 'regulates' },
      { fromNodeId: 'norm-1', toNodeId: 'risk-b', type: 'regulates' },
      { fromNodeId: 'risk-a', toNodeId: 'epp-1', type: 'requires' },
      { fromNodeId: 'risk-b', toNodeId: 'epp-1', type: 'requires' },
    ]);
  });
});

describe('emitSeedGraphEdges (best-effort DI runner)', () => {
  it('connects projected edges via injected connectNodes and isolates per-edge failures', async () => {
    const calls: string[] = [];
    const onError = vi.fn();
    const connectNodes: ConnectSeedNodesFn = async (fromId, toId, projectId, type) => {
      calls.push(`${projectId}:${fromId}->${toId}:${type}`);
      if (fromId === 'norm-fail') {
        throw new Error('transient queue failure');
      }
    };

    const result = await emitSeedGraphEdges(
      [
        { fromNodeId: 'norm-fail', toNodeId: 'risk-1', type: 'regulates' },
        { fromNodeId: 'risk-1', toNodeId: 'epp-1', type: 'requires' },
      ],
      'proj-1',
      { connectNodes, onError },
    );

    expect(result).toEqual({ emitted: 1, failed: 1 });
    expect(calls).toEqual([
      'proj-1:norm-fail->risk-1:regulates',
      'proj-1:risk-1->epp-1:requires',
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

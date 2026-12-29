// SPDX-License-Identifier: MIT
// PR F2-1 — Unit tests for `engineeringControlMitigatesProjector.ts`.

import { describe, it, expect, vi } from 'vitest';
import {
  buildControlNodeDoc,
  controlNodeIdFor,
  emitMitigatesEdges,
  projectMitigatesEdges,
  type CreateMitigatesEdgeFn,
  type MitigatesControlInput,
} from './engineeringControlMitigatesProjector.js';
import { CATALOG_NODE_TYPE_IDS } from '../zettelkasten/nodeTypes.js';

describe('projectMitigatesEdges (PR F2-1)', () => {
  const riskMap = new Map<string, string>([
    ['caida_altura', 'risk-altura-1'],
    ['ruido', 'risk-ruido-1'],
  ]);

  it('emits a mitigates edge for an operative control with a matching project risk', () => {
    const controls: MitigatesControlInput[] = [
      {
        id: 'ctrl-1',
        controlNodeId: 'eng_ctrl_p1_ctrl-1',
        mitigatesRiskCategory: 'caida_altura',
        status: 'operativo',
      },
    ];

    const edges = projectMitigatesEdges(controls, riskMap);
    expect(edges).toEqual([
      {
        fromNodeId: 'eng_ctrl_p1_ctrl-1',
        toNodeId: 'risk-altura-1',
        type: 'mitigates',
        metadata: {
          controlId: 'ctrl-1',
          riskCategory: 'caida_altura',
        },
      },
    ]);
  });

  it('does NOT emit when control status is not operativo (fuera_servicio / mantenimiento_pendiente)', () => {
    const controls: MitigatesControlInput[] = [
      {
        id: 'ctrl-oos',
        controlNodeId: 'eng_ctrl_p1_ctrl-oos',
        mitigatesRiskCategory: 'caida_altura',
        status: 'fuera_servicio',
      },
      {
        id: 'ctrl-maint',
        controlNodeId: 'eng_ctrl_p1_ctrl-maint',
        mitigatesRiskCategory: 'ruido',
        status: 'mantenimiento_pendiente',
      },
    ];

    expect(projectMitigatesEdges(controls, riskMap)).toEqual([]);
  });

  it('omits controls without a controlNodeId or without a matching risk category in the project', () => {
    const controls: MitigatesControlInput[] = [
      {
        id: 'ctrl-no-node',
        controlNodeId: undefined,
        mitigatesRiskCategory: 'caida_altura',
        status: 'operativo',
      },
      {
        id: 'ctrl-empty-node',
        controlNodeId: '   ',
        mitigatesRiskCategory: 'caida_altura',
        status: 'operativo',
      },
      {
        id: 'ctrl-no-risk',
        controlNodeId: 'eng_ctrl_p1_ctrl-no-risk',
        mitigatesRiskCategory: 'radiacion_ionizante',
        status: 'operativo',
      },
    ];

    expect(projectMitigatesEdges(controls, riskMap)).toEqual([]);
  });

  it('deduplicates repeated (controlNodeId, riskNodeId) pairs and skips self-loops', () => {
    const controls: MitigatesControlInput[] = [
      {
        id: 'ctrl-1',
        controlNodeId: 'eng_ctrl_p1_ctrl-1',
        mitigatesRiskCategory: 'caida_altura',
        status: 'operativo',
      },
      {
        id: 'ctrl-1-dup',
        controlNodeId: 'eng_ctrl_p1_ctrl-1',
        mitigatesRiskCategory: 'caida_altura',
        status: 'operativo',
      },
      {
        id: 'ctrl-self',
        controlNodeId: 'risk-ruido-1',
        mitigatesRiskCategory: 'ruido',
        status: 'operativo',
      },
    ];

    const edges = projectMitigatesEdges(controls, riskMap);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.fromNodeId).toBe('eng_ctrl_p1_ctrl-1');
    expect(edges[0]?.toNodeId).toBe('risk-altura-1');
  });

  it('supports case-insensitive trimmed category lookup fallback', () => {
    const controls: MitigatesControlInput[] = [
      {
        id: 'ctrl-ci',
        controlNodeId: 'eng_ctrl_p1_ctrl-ci',
        mitigatesRiskCategory: '  Caida_Altura ',
        status: 'operativo',
      },
    ];

    const edges = projectMitigatesEdges(controls, riskMap);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.toNodeId).toBe('risk-altura-1');
  });
});

describe('controlNodeIdFor & buildControlNodeDoc', () => {
  it('builds a deterministic Control node document with schemaVersion 5', () => {
    const id = controlNodeIdFor('proj-1', 'ctrl/01');
    expect(id).toBe('eng_ctrl_proj-1_ctrl_01');

    const doc = buildControlNodeDoc({
      controlId: 'ctrl/01',
      projectId: 'proj-1',
      tenantId: 't-1',
      name: 'Baranda perimetral',
      description: 'Baranda metálica de 1.1m en borde de losa',
      level: 'engineering',
      riskCategory: 'caida_altura',
      responsibleUid: 'u-resp',
      createdBy: 'u-creator',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    });

    expect(doc.id).toBe(id);
    expect(doc.type).toBe('Control');
    expect(doc.schemaVersion).toBe(5);
    expect(doc.projectId).toBe('proj-1');
    expect(doc.tenantId).toBe('t-1');
    expect(doc.metadata.sourceType).toBe('engineering-control');
    expect(doc.metadata.canonicalKind).toBe('estandar-operacional');
    expect(CATALOG_NODE_TYPE_IDS.has(doc.metadata.canonicalKind)).toBe(true);
    expect(doc.metadata.controlId).toBe('ctrl/01');
    expect(doc.metadata.riskCategory).toBe('caida_altura');
  });
});

describe('emitMitigatesEdges (best-effort DI runner)', () => {
  it('emits via injected createEdge and isolates per-edge errors without throwing', async () => {
    const calls: string[] = [];
    const onError = vi.fn();
    const createEdge: CreateMitigatesEdgeFn = async (input) => {
      calls.push(`${input.fromNodeId}->${input.toNodeId}:${input.type}`);
      if (input.toNodeId === 'risk-fail') {
        throw new Error('transient store failure');
      }
    };

    const result = await emitMitigatesEdges(
      [
        { fromNodeId: 'ctrl-a', toNodeId: 'risk-fail', type: 'mitigates' },
        { fromNodeId: 'ctrl-b', toNodeId: 'risk-ok', type: 'mitigates' },
      ],
      { tenantId: 't-1', projectId: 'p-1', createdBy: 'u-1' },
      { createEdge, onError },
    );

    expect(result).toEqual({ emitted: 1, failed: 1 });
    expect(calls).toEqual([
      'ctrl-a->risk-fail:mitigates',
      'ctrl-b->risk-ok:mitigates',
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

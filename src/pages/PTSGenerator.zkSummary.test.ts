// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizePtsGeneratorZkNodes } from './PTSGenerator';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.DOCUMENT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

const ALL_IDS = [
  'procedimiento-trabajo-seguro',
  'instructivo-tarea',
  'estandar-operacional',
  'check-list-cinco-pasos',
  'ats-analisis-trabajo-seguro',
  'permit-trabajo-altura',
  'permit-trabajo-caliente',
  'permit-espacio-confinado',
  'permit-electrico-bt',
  'permit-electrico-mt-at',
  'permit-izaje-critico',
  'permit-excavacion',
  'permit-trabajo-nocturno',
];

describe('summarizePtsGeneratorZkNodes', () => {
  it('groups all 13 PTS/procedure and critical work permit nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      ...ALL_IDS.map((kind, i) =>
        makeNode(
          `p${i}`,
          'p1',
          i === 0 ? { sourceType: kind } : i === 1 ? { canonicalKind: 'safety-learning', flowStage: kind } : { canonicalKind: kind },
        ),
      ),
      makeNode('pending-page', 'p1', { canonicalKind: 'permit-buceo' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'ats-analisis-trabajo-seguro' }),
    ];

    expect(summarizePtsGeneratorZkNodes(nodes, 'p1')).toEqual({
      total: 13,
      procedures: 5,
      permits: 8,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizePtsGeneratorZkNodes([], 'p1')).toEqual({
      total: 0,
      procedures: 0,
      permits: 0,
    });
    expect(summarizePtsGeneratorZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});

// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeNormativesZkNodes } from './Normatives';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.NORMATIVE,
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
  // Minería/Geotecnia (12)
  'norma-DS-248',
  'norma-DS-248-Art-12',
  'norma-DS-248-Art-31',
  'norma-resolucion-1500-SERNAGEOMIN',
  'norma-resolucion-1500-Art-5',
  'norma-DS-132-Art-32',
  'norma-DS-132-Art-201',
  'norma-DS-132-Art-220',
  'norma-Eurocodigo-7',
  'norma-Eurocodigo-7-Sec-2',
  'norma-IEC-61400-2',
  'norma-IEC-61400-2-Cap-7',
  // Incendio/Eléctrico/Sustancias (15)
  'norma-NCh-432',
  'norma-NCh-432-Cap-5',
  'norma-NCh-1646',
  'norma-NCh-1646-Cap-3',
  'norma-NFPA-14',
  'norma-NFPA-14-Cap-7',
  'norma-NFPA-30',
  'norma-NFPA-30-Cap-9',
  'norma-DS-43-Art-22',
  'norma-DS-43-Art-46',
  'norma-DS-66-Art-43',
  'norma-DS-594-Art-23',
  'norma-DS-594-Art-41',
  'norma-NCh-Elec-4-Sec-9',
  'norma-NCh-Elec-4-Sec-13',
  // Gobernanza DS 44 / ISO 45001 / Altura (14)
  'norma-DS-594-Art-78',
  'norma-OSHA-1926-451-b',
  'norma-OSHA-1910-146-c',
  'norma-DS-40-Art-14',
  'norma-DS-40-Art-21',
  'norma-DS-54-Art-1',
  'norma-DS-54-Art-24',
  'norma-DS-76-Art-3',
  'norma-DS-76-Art-7',
  'norma-Ley-16744-Art-66',
  'norma-Ley-16744-Art-68',
  'norma-ISO-45001-Cap-6',
  'norma-ISO-45001-Cap-8',
  'norma-ISO-45001-Cap-10',
];

describe('summarizeNormativesZkNodes', () => {
  it('groups all 41 active normative trunks/articles scoped to projectId', () => {
    const nodes: RiskNode[] = [
      ...ALL_IDS.map((kind, i) =>
        makeNode(
          `n${i}`,
          'p1',
          i === 0 ? { sourceType: kind } : i === 1 ? { canonicalKind: 'safety-learning', flowStage: kind } : { canonicalKind: kind },
        ),
      ),
      makeNode('obsolete', 'p1', { canonicalKind: 'norma-OHSAS-18001' }),
      makeNode('placeholder', 'p1', { canonicalKind: 'norma-art' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'norma-DS-248' }),
    ];

    expect(summarizeNormativesZkNodes(nodes, 'p1')).toEqual({
      total: 41,
      miningGeotech: 12,
      fireHazmatElec: 15,
      governanceHeight: 14,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeNormativesZkNodes([], 'p1')).toEqual({
      total: 0,
      miningGeotech: 0,
      fireHazmatElec: 0,
      governanceHeight: 0,
    });
    expect(summarizeNormativesZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});

// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeDs67SimulatorZkNodes } from './Ds67Simulator';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.REPORT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeDs67SimulatorZkNodes', () => {
  it('groups mutual/DIAT-DIEP, KPI rates and SUSESO/injury reports with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('m1', 'proj-1', { canonicalKind: 'mutual-rate-cotizacion' }),
      makeNode('m2', 'proj-1', { canonicalKind: 'denuncia-mutual' }),
      makeNode('m3', 'proj-1', { sourceType: 'diat' }),
      makeNode('m4', 'proj-1', { canonicalKind: 'diep' }),
      makeNode('k1', 'proj-1', { canonicalKind: 'kpi-tasa-frecuencia' }),
      makeNode('k2', 'proj-1', { canonicalKind: 'kpi-tasa-gravedad' }),
      makeNode('k3', 'proj-1', { canonicalKind: 'kpi-tasa-accidentabilidad' }),
      makeNode('r1', 'proj-1', { canonicalKind: 'reporte-mensual-mutual' }),
      makeNode('r2', 'proj-1', { canonicalKind: 'reporte-anual-superintendencia' }),
      makeNode('r3', 'proj-1', { canonicalKind: 'lost-time-injury' }),
      makeNode('r4', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'fatality' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'mutual-rate-cotizacion' }),
    ];

    expect(summarizeDs67SimulatorZkNodes(nodes, 'proj-1')).toEqual({
      total: 11,
      mutualCotizacion: 4,
      accidentRates: 3,
      regulatoryReports: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeDs67SimulatorZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeDs67SimulatorZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});

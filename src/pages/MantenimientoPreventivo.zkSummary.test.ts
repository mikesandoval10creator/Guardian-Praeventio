// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeMantenimientoZkNodes } from './MantenimientoPreventivo';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.ASSET,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeMantenimientoZkNodes', () => {
  it('groups all 46 asset-* nodes across lifting/scaffolding, fire/hazmat/power and fleet/tools', () => {
    const lifting = [
      'asset-grua-torre', 'asset-grua-movil', 'asset-grua-pluma', 'asset-grua-puente',
      'asset-andamio-tubular', 'asset-andamio-colgante', 'asset-andamio-multidireccional',
      'asset-plataforma-elevadora', 'asset-tijera', 'asset-brazo-articulado',
    ];
    const fireHazmat = [
      'asset-hidrante', 'asset-bie', 'asset-rociador', 'asset-extintor',
      'asset-tanque-hazmat', 'asset-tanque-combustible', 'asset-tanque-glp',
      'asset-cilindro-gas', 'asset-bombona-soldadura', 'asset-tuberia-proceso',
      'asset-tuberia-incendio', 'asset-ducto-ventilacion', 'asset-bomba-centrifuga',
      'asset-compresor-aire', 'asset-generador', 'asset-tablero-electrico-bt',
      'asset-tablero-electrico-mt', 'asset-tablero-electrico-at', 'asset-transformador',
      'asset-ups', 'asset-banco-baterias',
    ];
    const fleet = [
      'asset-camion-tolva', 'asset-camion-cisterna', 'asset-camion-pluma',
      'asset-cargador-frontal', 'asset-bulldozer', 'asset-excavadora',
      'asset-perforadora', 'asset-jumbo', 'asset-lhd', 'asset-soldadora-arc',
      'asset-soldadora-mig', 'asset-soldadora-tig', 'asset-radial',
      'asset-taladro-percutor', 'asset-sierra-circular',
    ];
    const nodes: RiskNode[] = [
      ...lifting.map((k, i) => makeNode(`l-${i}`, 'p1', { canonicalKind: k })),
      ...fireHazmat.map((k, i) => makeNode(`f-${i}`, 'p1', i === 0 ? { sourceType: k } : { canonicalKind: k })),
      ...fleet.map((k, i) => makeNode(`t-${i}`, 'p1', i === 0 ? { canonicalKind: 'safety-learning', flowStage: k } : { canonicalKind: k })),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'asset-grua-torre' }),
    ];

    expect(summarizeMantenimientoZkNodes(nodes, 'p1')).toEqual({
      total: 46,
      liftingScaffolding: 10,
      fireHazmatUtilities: 21,
      fleetTools: 15,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeMantenimientoZkNodes([], 'p1').total).toBe(0);
    expect(summarizeMantenimientoZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});

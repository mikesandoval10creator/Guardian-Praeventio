import { describe, it, expect } from 'vitest';
import type { RiskNode } from '../../types';
import type { ZkEdge } from './edges';
import {
  computeCausalClosure,
  computeProjectCausalClosures,
} from './causalClosure';

function makeNode(
  overrides: Omit<Partial<RiskNode>, 'type'> & { type?: string } & Record<string, unknown>,
): RiskNode {
  const { type, ...rest } = overrides;
  return {
    id: String(overrides.id ?? 'n-1'),
    type: (type ?? 'INCIDENT') as RiskNode['type'],
    title: String(overrides.title ?? 'Nodo'),
    description: String(overrides.description ?? ''),
    tags: [],
    metadata: {},
    connections: [],
    createdAt: String(overrides.createdAt ?? '2026-12-15T10:00:00.000Z'),
    updatedAt: String(overrides.updatedAt ?? '2026-12-15T10:00:00.000Z'),
    ...rest,
  } as unknown as RiskNode;
}

function makeEdge(
  fromNodeId: string,
  toNodeId: string,
  type: ZkEdge['type'] = 'derived_from',
  projectId = 'proj-a',
): ZkEdge {
  return {
    id: `${fromNodeId}-${toNodeId}-${type}`,
    fromNodeId,
    toNodeId,
    type,
    inverseType: 'references' as ZkEdge['inverseType'],
    createdBy: 'test-user',
    tenantId: 'tenant-test',
    weight: 1,
    projectId,
    createdAt: '2026-12-15T10:00:00.000Z',
  };
}

describe('computeCausalClosure (Z5-ter)', () => {
  it('scores 100 with 0 open chains for a complete PDCA chain (RCA -> CAPA verificada -> lección -> microcapacitación)', () => {
    const nodes: RiskNode[] = [
      makeNode({ id: 'inc-1', type: 'INCIDENT', title: 'Caída de objeto en faena', projectId: 'proj-a' }),
      makeNode({ id: 'rca-1', type: 'RCA', title: 'RCA: falta de rodapié', projectId: 'proj-a' }),
      makeNode({ id: 'capa-1', type: 'CAPA', title: 'Instalar rodapiés', status: 'verified', projectId: 'proj-a' }),
      makeNode({ id: 'les-1', type: 'LESSON', title: 'Lección aprendida rodapiés', projectId: 'proj-a' }),
      makeNode({ id: 'trn-1', type: 'MICROTRAINING', title: 'Charla 5 min orden y rodapiés', projectId: 'proj-a' }),
    ];
    const edges: ZkEdge[] = [
      makeEdge('rca-1', 'inc-1', 'derived_from', 'proj-a'),
      makeEdge('capa-1', 'rca-1', 'mitigates', 'proj-a'),
      makeEdge('les-1', 'inc-1', 'derived_from', 'proj-a'),
      makeEdge('trn-1', 'les-1', 'derived_from', 'proj-a'),
    ];

    const report = computeCausalClosure(nodes, { projectId: 'proj-a', edges });
    expect(report.hasData).toBe(true);
    expect(report.totalIncidents).toBe(1);
    expect(report.completeChains).toBe(1);
    expect(report.openChainsCount).toBe(0);
    expect(report.closureIndex).toBe(100);
    expect(report.stageCoverage).toEqual({
      rca: 1,
      capa: 1,
      lesson: 1,
      microtraining: 1,
    });
    expect(report.openChains).toEqual([]);
  });

  it('detects missing lesson (sin lección) with completionPercent 75 and nextMissingStage=lesson', () => {
    const nodes: RiskNode[] = [
      makeNode({
        id: 'inc-no-lesson',
        type: 'INCIDENT',
        title: 'Cuasi-accidente izaje',
        projectId: 'proj-a',
        connections: ['rca-2', 'capa-2', 'trn-2'],
      }),
      makeNode({ id: 'rca-2', type: 'RCA', projectId: 'proj-a' }),
      makeNode({ id: 'capa-2', type: 'CAPA', status: 'closed', projectId: 'proj-a' }),
      makeNode({ id: 'trn-2', type: 'TRAINING', projectId: 'proj-a' }),
    ];

    const report = computeCausalClosure(nodes, { projectId: 'proj-a' });
    expect(report.closureIndex).toBe(75);
    expect(report.completeChains).toBe(0);
    expect(report.openChainsCount).toBe(1);
    expect(report.openChains[0].missingStages).toEqual(['lesson']);
    expect(report.openChains[0].nextMissingStage).toBe('lesson');
    expect(report.openChains[0].completionPercent).toBe(75);
  });

  it('does not count unverified CAPA as verified (sin CAPA verificada)', () => {
    const nodes: RiskNode[] = [
      makeNode({
        id: 'inc-no-capa',
        type: 'INCIDENT',
        title: 'Contacto eléctrico menor',
        projectId: 'proj-a',
        connections: ['rca-3', 'capa-pending', 'les-3', 'trn-3'],
      }),
      makeNode({ id: 'rca-3', type: 'RCA', projectId: 'proj-a' }),
      makeNode({ id: 'capa-pending', type: 'CAPA', status: 'open', projectId: 'proj-a' }),
      makeNode({ id: 'les-3', type: 'LESSON', projectId: 'proj-a' }),
      makeNode({ id: 'trn-3', type: 'MICROTRAINING', projectId: 'proj-a' }),
    ];

    const report = computeCausalClosure(nodes, { projectId: 'proj-a' });
    expect(report.closureIndex).toBe(75);
    expect(report.openChains).toHaveLength(1);
    expect(report.openChains[0].missingStages).toEqual(['capa']);
    expect(report.openChains[0].nextMissingStage).toBe('capa');
  });

  it('returns hasData=false and closureIndex=100 when project has no incidents', () => {
    const report = computeCausalClosure([], { projectId: 'proj-empty' });
    expect(report.hasData).toBe(false);
    expect(report.totalIncidents).toBe(0);
    expect(report.closureIndex).toBe(100);
    expect(report.openChains).toEqual([]);
  });

  it('enforces ADR 0030 project isolation, determinism, and zero PII', () => {
    const nodes: RiskNode[] = [
      makeNode({
        id: 'inc-a',
        type: 'INCIDENT',
        title: 'Incidente Proyecto A',
        projectId: 'proj-a',
        metadata: { workerRut: '12.345.678-9', email: 'secret@example.com' },
      }),
      makeNode({
        id: 'rca-foreign',
        type: 'RCA',
        projectId: 'proj-b',
        connections: ['inc-a'],
      }),
      makeNode({
        id: 'inc-b',
        type: 'INCIDENT',
        title: 'Incidente Proyecto B',
        projectId: 'proj-b',
        metadata: { hasRca: true, capaVerified: true, lessonPublished: true, microtrainingCompleted: true },
      }),
    ];

    const reportA = computeCausalClosure(nodes, { projectId: 'proj-a' });
    const reportAReversed = computeCausalClosure([...nodes].reverse(), { projectId: 'proj-a' });
    expect(reportA).toEqual(reportAReversed);
    expect(reportA.totalIncidents).toBe(1);
    expect(reportA.closureIndex).toBe(0);
    expect(reportA.openChains[0].nextMissingStage).toBe('rca');
    expect(JSON.stringify(reportA)).not.toContain('12.345.678-9');
    expect(JSON.stringify(reportA)).not.toContain('secret@example.com');

    const perProject = computeProjectCausalClosures(nodes);
    expect(perProject).toEqual([
      {
        projectId: 'proj-a',
        totalIncidents: 1,
        completeChains: 0,
        openChainsCount: 1,
        closureIndex: 0,
      },
      {
        projectId: 'proj-b',
        totalIncidents: 1,
        completeChains: 1,
        openChainsCount: 0,
        closureIndex: 100,
      },
    ]);
  });
});

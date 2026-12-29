import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../../types';
import type { ZkEdge } from '../zettelkasten/edges';
import {
  buildExpressBundleData,
  extractRelationalAuditChains,
} from './expressBundlePayload';

function edge(overrides: Pick<ZkEdge, 'id' | 'fromNodeId' | 'toNodeId' | 'type' | 'inverseType'> & Partial<ZkEdge>): ZkEdge {
  return {
    createdAt: '2026-07-30T10:00:00.000Z',
    createdBy: 'system',
    tenantId: 't1',
    projectId: 'p1',
    ...overrides,
  };
}

function node(overrides: Partial<RiskNode> & Pick<RiskNode, 'id' | 'type' | 'title'>): RiskNode {
  return {
    description: '',
    tags: [],
    metadata: {},
    connections: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('buildExpressBundleData', () => {
  it('maps schema-valid EPP, legal, photo and audit evidence', () => {
    const data = buildExpressBundleData([
      node({
        id: 'epp-1', type: NodeType.EPP, title: 'Casco', projectId: 'p1',
        metadata: {
          workerName: 'Ana', workerRut: '11.111.111-1', label: 'Casco MSA',
          receivedAt: '2026-01-02', expiresAt: '2028-01-02',
        },
      }),
      node({
        id: 'law-1', type: NodeType.NORMATIVE, title: 'DS 44', projectId: 'p1',
        metadata: {
          category: 'document', recommendation: 'Mantener registro vigente',
          legalCitation: 'DS 44 art. 12', urgency: 'critical',
        },
      }),
      node({
        id: 'photo-1', type: NodeType.DOCUMENT, title: 'Baranda instalada', projectId: 'p1',
        metadata: {
          evidenceType: 'photo', storageUrl: 'https://storage/photo.jpg',
          takenAt: '2026-07-30T12:00:00.000Z', caption: 'Control implementado',
        },
      }),
      node({
        id: 'audit-1', type: NodeType.AUDIT, title: 'Auditoría julio', projectId: 'p1',
        metadata: {
          status: 'completed', action: 'audit.completed',
          timestamp: '2026-07-30T13:00:00.000Z', userId: 'u1', details: { score: 95 },
        },
      }),
    ], 'p1', new Date('2026-07-30T14:00:00.000Z'));

    expect(data.eppAssignments).toEqual([
      {
        workerName: 'Ana', workerRut: '11.111.111-1',
        items: [{ label: 'Casco MSA', receivedAt: '2026-01-02', expiresAt: '2028-01-02' }],
      },
    ]);
    expect(data.applicableProtocols).toEqual([
      {
        ruleId: 'law-1', category: 'document', recommendation: 'Mantener registro vigente',
        legalCitation: 'DS 44 art. 12', urgency: 'critical',
      },
    ]);
    expect(data.photoEvidences).toEqual([
      {
        id: 'photo-1', caption: 'Control implementado',
        storageUrl: 'https://storage/photo.jpg', takenAt: '2026-07-30T12:00:00.000Z',
      },
    ]);
    expect(data.recentAuditLogs).toEqual([
      {
        action: 'audit.completed', timestamp: '2026-07-30T13:00:00.000Z',
        userId: 'u1', details: { score: 95 },
      },
    ]);
    expect(data.complianceSnapshot.byCategory.every((item) => item.light !== 'green')).toBe(true);
  });

  it('drops foreign, unknown and incomplete records instead of coercing them', () => {
    const data = buildExpressBundleData([
      node({
        id: 'foreign', type: NodeType.DOCUMENT, title: 'Otro tenant', projectId: 'p2',
        metadata: { status: 'vigente', type: 'RIOHS' },
      }),
      node({
        id: 'unknown-doc', type: NodeType.DOCUMENT, title: 'Estado desconocido', projectId: 'p1',
        metadata: { status: 'quizás', type: 'RIOHS' },
      }),
      node({
        id: 'bad-training', type: NodeType.TRAINING, title: 'Altura', projectId: 'p1',
        metadata: { workerName: 'Ana', status: 'vigente' },
      }),
      node({
        id: 'inactive', type: NodeType.WORKER, title: 'Ex trabajador', projectId: 'p1',
        metadata: { rut: '1-9', role: 'Operario', status: 'inactive' },
      }),
      node({
        id: 'statusless-worker', type: NodeType.WORKER, title: 'Estado desconocido', projectId: 'p1',
        metadata: { rut: '2-7', role: 'Operario' },
      }),
      node({
        id: 'array-details', type: NodeType.AUDIT, title: 'Log malformado', projectId: 'p1',
        metadata: {
          action: 'audit.completed', timestamp: '2026-07-30T13:00:00.000Z', details: ['bad'],
        },
      }),
      node({
        id: 'bad-law', type: NodeType.NORMATIVE, title: 'Regla', projectId: 'p1',
        metadata: {
          category: 'document', recommendation: 'Hacer algo',
          legalCitation: 'Ley X', urgency: 'eventual',
        },
      }),
      node({
        id: 'bad-epp', type: NodeType.EPP, title: 'Casco', projectId: 'p1',
        metadata: { workerName: 'Ana', workerRut: '1-9' },
      }),
    ], 'p1');

    expect(data.documents).toEqual([]);
    expect(data.trainings).toEqual([]);
    expect(data.activeWorkers).toEqual([]);
    expect(data.applicableProtocols).toEqual([]);
    expect(data.eppAssignments).toEqual([]);
    expect(data.recentAuditLogs).toEqual([]);
    expect(data.complianceSnapshot.overall).toBe('yellow');
    expect(data.complianceSnapshot.byCategory.every((item) => item.light !== 'green')).toBe(true);
  });

  it('marks expired documents and trainings red with traceable item ids', () => {
    const data = buildExpressBundleData([
      node({
        id: 'doc-expired', type: NodeType.DOCUMENT, title: 'RIOHS', projectId: 'p1',
        metadata: { type: 'RIOHS', status: 'vencido' },
      }),
      node({
        id: 'training-expired', type: NodeType.TRAINING, title: 'Altura', projectId: 'p1',
        metadata: {
          workerName: 'Ana', workerRut: '11.111.111-1', status: 'vencido',
        },
      }),
    ], 'p1');

    expect(data.complianceSnapshot.overall).toBe('red');
    expect(data.complianceSnapshot.byCategory).toEqual(expect.arrayContaining([
      expect.objectContaining({
        category: 'documentation', light: 'red', criticalItemIds: ['doc-expired'],
      }),
      expect.objectContaining({
        category: 'training', light: 'red', criticalItemIds: ['training-expired'],
      }),
    ]));
  });

  it('extracts mitigates + documented_by ZK chains and upgrades audits to green when fully documented', () => {
    const nodes = [
      node({
        id: 'risk-iper-1', type: NodeType.FINDING, title: 'Hallazgo caída de altura', projectId: 'p1',
        metadata: { canonicalKind: 'iper-finding', severity: 'high' },
      }),
      node({
        id: 'ctrl-1', type: NodeType.CONTROL, title: 'Baranda perimetral', projectId: 'p1',
        metadata: { canonicalKind: 'estandar-operacional' },
      }),
      node({
        id: 'audit-chain-1', type: NodeType.REPORT, title: 'Verificación cadena hash', projectId: 'p1',
        metadata: { canonicalKind: 'audit-chain-verified', status: 'Completada' },
      }),
      node({
        id: 'photo-1', type: NodeType.DOCUMENT, title: 'Foto baranda', projectId: 'p1',
        metadata: {
          evidenceType: 'photo', storageUrl: 'https://storage/baranda.jpg',
          takenAt: '2026-07-30T12:00:00.000Z',
        },
      }),
    ];
    const edges: ZkEdge[] = [
      edge({ id: 'e1', fromNodeId: 'ctrl-1', toNodeId: 'risk-iper-1', type: 'mitigates', inverseType: 'mitigated_by' }),
      edge({ id: 'e2', fromNodeId: 'ctrl-1', toNodeId: 'audit-chain-1', type: 'documented_by', inverseType: 'documents' }),
      edge({ id: 'e3', fromNodeId: 'ctrl-1', toNodeId: 'photo-1', type: 'documented_by', inverseType: 'documents' }),
      // Edge from another project must be ignored.
      edge({ id: 'e-foreign', fromNodeId: 'ctrl-1', toNodeId: 'risk-iper-1', type: 'mitigates', inverseType: 'mitigated_by', projectId: 'p2' }),
    ];

    const chains = extractRelationalAuditChains(nodes, edges, 'p1');
    expect(chains).toEqual([
      {
        riskId: 'risk-iper-1',
        riskTitle: 'Hallazgo caída de altura',
        controlId: 'ctrl-1',
        controlTitle: 'Baranda perimetral',
        controlKind: 'estandar-operacional',
        evidenceIds: ['audit-chain-1', 'photo-1'],
        evidenceTitles: ['Verificación cadena hash', 'Foto baranda'],
      },
    ]);

    const data = buildExpressBundleData(nodes, 'p1', new Date('2026-07-30T14:00:00.000Z'), edges);
    expect(data.iperMatrix).toEqual([
      {
        id: 'risk-iper-1',
        risk: 'Hallazgo caída de altura',
        severity: 'high',
        mitigation: 'Control: Baranda perimetral (documentado por: Verificación cadena hash, Foto baranda)',
      },
    ]);
    expect(data.complianceSnapshot.byCategory).toEqual(expect.arrayContaining([
      expect.objectContaining({
        category: 'audits',
        light: 'green',
        warningCount: 0,
      }),
    ]));
  });

  it('does not upgrade audits to green when mitigating control lacks documented_by evidence', () => {
    const nodes = [
      node({
        id: 'risk-1', type: NodeType.RISK, title: 'Riesgo eléctrico', projectId: 'p1',
        metadata: { canonicalKind: 'matriz-iper', severity: 'critical' },
      }),
      node({
        id: 'ctrl-legacy', type: NodeType.CONTROL, title: 'Enclavamiento LOTO', projectId: 'p1',
        metadata: { sourceType: 'engineering-control' },
      }),
      node({
        id: 'audit-1', type: NodeType.AUDIT, title: 'Auditoría interna', projectId: 'p1',
        metadata: { canonicalKind: 'auditoria-interna', status: 'Completada' },
      }),
    ];
    const edges: ZkEdge[] = [
      edge({ id: 'e1', fromNodeId: 'ctrl-legacy', toNodeId: 'risk-1', type: 'mitigates', inverseType: 'mitigated_by' }),
    ];

    const data = buildExpressBundleData(nodes, 'p1', new Date('2026-07-30T14:00:00.000Z'), edges);
    expect(data.iperMatrix[0]?.mitigation).toBe('Control: Enclavamiento LOTO');
    expect(data.complianceSnapshot.byCategory).toEqual(expect.arrayContaining([
      expect.objectContaining({
        category: 'audits',
        light: 'yellow',
      }),
    ]));
  });
});

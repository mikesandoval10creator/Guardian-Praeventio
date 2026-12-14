import { describe, it, expect } from 'vitest';
import {
  buildKnowledgeGraphSnapshot,
  buildOrphanNotifications,
} from './useZettelkastenIntelligence';
import { NodeType, type RiskNode, type TrainingSession, type Worker } from '../types';

describe('buildOrphanNotifications (orphan-notif dedup, pure)', () => {
  it('returns nothing when there are no orphans', () => {
    expect(
      buildOrphanNotifications([], [], new Set(), new Set()),
    ).toEqual([]);
  });

  it('creates a high-severity orphan_risk notif for a risk with no existing notif', () => {
    const out = buildOrphanNotifications(
      [{ id: 'r1', title: 'Caída a distinto nivel' }],
      [],
      new Set(),
      new Set(),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      type: 'orphan_risk',
      relatedId: 'r1',
      severity: 'high',
      title: 'Riesgo Huérfano Detectado',
    });
    expect(out[0].message).toContain('Caída a distinto nivel');
  });

  it('creates a medium-severity orphan_worker notif for a worker with no existing notif', () => {
    const out = buildOrphanNotifications(
      [],
      [{ id: 'w1', name: 'Juan Pérez' }],
      new Set(),
      new Set(),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      type: 'orphan_worker',
      relatedId: 'w1',
      severity: 'medium',
      title: 'Trabajador sin Capacitación',
    });
    expect(out[0].message).toContain('Juan Pérez');
  });

  it('skips orphans whose relatedId already has a notification (dedup)', () => {
    const out = buildOrphanNotifications(
      [
        { id: 'r1', title: 'A' },
        { id: 'r2', title: 'B' },
      ],
      [
        { id: 'w1', name: 'X' },
        { id: 'w2', name: 'Y' },
      ],
      new Set(['r1']), // r1 already notified
      new Set(['w2']), // w2 already notified
    );
    const ids = out.map(n => n.relatedId).sort();
    expect(ids).toEqual(['r2', 'w1']);
  });

  it('returns nothing when every orphan already has a notification', () => {
    const out = buildOrphanNotifications(
      [{ id: 'r1', title: 'A' }],
      [{ id: 'w1', name: 'X' }],
      new Set(['r1']),
      new Set(['w1']),
    );
    expect(out).toEqual([]);
  });

  it('tolerates missing title/name without throwing', () => {
    const out = buildOrphanNotifications(
      [{ id: 'r1' }],
      [{ id: 'w1' }],
      new Set(),
      new Set(),
    );
    expect(out).toHaveLength(2);
    expect(out[0].message).toContain('""'); // empty quoted title
    expect(out[1].message).toContain('El trabajador');
  });
});

function makeRiskNode(overrides: Partial<RiskNode> & Pick<RiskNode, 'id' | 'type' | 'title'>): RiskNode {
  return {
    description: overrides.title,
    tags: [],
    metadata: {},
    connections: [],
    projectId: 'proj-1',
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('buildKnowledgeGraphSnapshot (endpoint ID resolution)', () => {
  it('resolves worker node IDs via nodeId / metadata.workerId / sourceRefId and preserves connections', () => {
    const workerDoc: Worker = {
      id: 'w-doc-1',
      nodeId: 'w-node-1',
      name: 'Ana Soto',
      role: 'Electricista',
      email: 'ana@example.cl',
      status: 'active',
      joinedAt: '2026-05-18T00:00:00.000Z',
      eppIds: ['epp-doc-1'],
    };
    const workerDoc2: Worker = {
      id: 'w-doc-2',
      name: 'Luis Paz',
      role: 'Soldador',
      email: 'luis@example.cl',
      status: 'active',
      joinedAt: '2026-05-18T00:00:00.000Z',
    };
    const trainings: TrainingSession[] = [
      {
        id: 'tr-doc-1',
        title: 'Uso correcto de EPP',
        date: '2026-05-19',
        duration: 60,
        status: 'completed',
        attendees: ['w-doc-1'],
      },
    ];
    const fetchedNodes: RiskNode[] = [
      makeRiskNode({
        id: 'w-node-1',
        type: NodeType.WORKER,
        title: 'Ana Soto',
        connections: ['epp-node-1', 'tr-node-1'],
      }),
      makeRiskNode({
        id: 'w-node-2',
        type: NodeType.WORKER,
        title: 'Luis Paz',
        metadata: { workerId: 'w-doc-2' },
        connections: [],
      }),
      makeRiskNode({ id: 'epp-node-1', type: NodeType.EPP, title: 'Casco dieléctrico' }),
      makeRiskNode({
        id: 'tr-node-1',
        type: NodeType.TRAINING,
        title: 'Inducción general de riesgos',
        metadata: { sourceRefId: 'induccion_general_riesgos' },
      }),
      makeRiskNode({
        id: 'proj-node-1',
        type: NodeType.PROJECT,
        title: 'Faena Norte',
        metadata: { sourceRefId: 'proj-1' },
        connections: ['norm-node-1'],
      }),
      makeRiskNode({ id: 'norm-node-1', type: NodeType.NORMATIVE, title: 'Ley 16.744' }),
    ];

    const snapshot = buildKnowledgeGraphSnapshot({
      fetchedNodes,
      workers: [workerDoc, workerDoc2],
      trainings,
      selectedProject: { id: 'proj-1', name: 'Faena Norte' },
    });

    expect(snapshot.workers.map((w) => w.id)).toEqual(['w-node-1', 'w-node-2']);
    expect(snapshot.projects.map((p) => p.id)).toEqual(['proj-node-1']);
    expect(snapshot.workerEppConnections.get('w-node-1')).toEqual(['epp-node-1', 'epp-doc-1']);
    expect(snapshot.workerTrainingConnections.get('w-node-1')).toEqual([
      'tr-node-1',
      'induccion_general_riesgos',
      'tr-doc-1',
    ]);
    expect(snapshot.projectNormatives.get('proj-node-1')).toEqual(['norm-node-1']);
  });
});

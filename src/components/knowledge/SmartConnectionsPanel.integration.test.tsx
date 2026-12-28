// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SmartAction, URLContext } from '../../hooks/useZettelkastenIntelligence';
import { detectAllSmartActions } from '../../services/zettelkasten/smartActions';
import { NodeType } from '../../types';
import { UniversalKnowledgeProvider } from '../../contexts/UniversalKnowledgeContext';
import { SmartConnectionsPanel } from './SmartConnectionsPanel';

const H = vi.hoisted(() => {
  let seq = 0;
  return {
    user: { uid: 'user-1' },
    selectedProject: { id: 'proj-1', name: 'Faena Norte' },
    nextId: () => `node-${++seq}`,
    resetSeq: () => {
      seq = 0;
    },
    createGraphNode: vi.fn(),
    connectGraphNodes: vi.fn(),
    smartActions: [] as SmartAction[],
    initialSnapshotDocs: [] as Array<{ id: string; data: () => Record<string, unknown> }>,
    emitSnapshot: null as null | ((snap: { docs: Array<{ id: string; data: () => Record<string, unknown> }> }) => void),
  };
});

vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
    button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button {...props}>{children}</button>
    ),
  },
}));

vi.mock('../../contexts/FirebaseContext', () => ({
  useFirebase: () => ({
    isAuthReady: true,
    user: H.user,
    userIndustry: 'Construcción',
  }),
}));

vi.mock('../../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: H.selectedProject,
  }),
}));

vi.mock('../../services/orchestratorService', () => ({
  fetchEnvironmentContext: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../services/firebase', () => ({
  db: {},
  collection: vi.fn(),
  query: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  where: vi.fn(),
  onSnapshot: (_q: unknown, onNext: (snap: { docs: typeof H.initialSnapshotDocs }) => void) => {
    H.emitSnapshot = onNext;
    onNext({ docs: H.initialSnapshotDocs });
    return () => {
      H.emitSnapshot = null;
    };
  },
  getDocs: vi.fn().mockResolvedValue({ docs: [] }),
  handleFirestoreError: vi.fn(),
  OperationType: { LIST: 'list' },
}));

vi.mock('../../services/zettelkasten/graphMutations', () => ({
  createGraphNode: H.createGraphNode,
  connectGraphNodes: H.connectGraphNodes,
  migrateGraphNodes: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('idb-keyval', () => ({
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../hooks/useZettelkastenIntelligence', () => {
  const setSmartPanelVisible = vi.fn();
  return {
    useZettelkastenIntelligence: () => ({
      smartActions: H.smartActions,
      currentContext: 'risks' as URLContext,
      smartPanelVisible: true,
      setSmartPanelVisible,
    }),
  };
});

vi.mock('../../utils/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

beforeEach(() => {
  H.resetSeq();
  H.createGraphNode.mockImplementation(async () => H.nextId());
  H.connectGraphNodes.mockResolvedValue(undefined);
  H.initialSnapshotDocs = [
    {
      id: 'risk-1',
      data: () => ({
        type: NodeType.RISK,
        title: 'Trabajo en altura',
        description: 'Riesgo de caída',
        tags: [],
        metadata: {},
        connections: [],
        projectId: 'proj-1',
        createdAt: '2026-05-01T00:00:00.000Z',
        updatedAt: '2026-05-01T00:00:00.000Z',
      }),
    },
  ];
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SmartConnectionsPanel + UniversalKnowledgeProvider integration', () => {
  it('executes create_node followed by create_edge in the same confirmation batch without stale nodes closure', async () => {
    H.smartActions = [
      {
        id: 'risk-epp-risk-1',
        label: 'Sugerir EPP para el trabajador',
        description: 'Riesgo "Trabajo en altura" requiere Arnés de seguridad.',
        context: ['risks'],
        icon: 'Shield',
        priority: 'high',
        proposedMutations: [
          {
            operation: 'create_node',
            nodeKind: 'epp',
            nodeId: 'draft-arnes',
            payload: { title: 'Arnés de seguridad' },
          },
          {
            operation: 'create_edge',
            edgeFromId: 'risk-1',
            edgeToId: 'draft-arnes',
            edgeKind: 'requires',
          },
        ],
      },
    ];

    render(
      <UniversalKnowledgeProvider>
        <SmartConnectionsPanel />
      </UniversalKnowledgeProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Sugerir EPP para el trabajador/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia aplicada al grafo (2 cambios).');
    expect(H.createGraphNode).toHaveBeenCalledOnce();
    expect(H.connectGraphNodes).toHaveBeenCalledOnce();
    expect(H.connectGraphNodes).toHaveBeenCalledWith('risk-1', 'node-1', 'proj-1', 'requires');
  });

  it('materializes symbolic normative and project endpoints before connecting regulates edges', async () => {
    H.smartActions = [
      {
        id: 'norm-proj-1-0',
        label: 'Sugerir normativas del proyecto',
        description: 'Proyecto sin normativa wireada.',
        context: ['risks'],
        icon: 'BookOpen',
        priority: 'high',
        proposedMutations: [
          {
            operation: 'create_edge',
            edgeFromId: 'ley_16744',
            edgeToId: 'proj-1',
            edgeKind: 'regulates',
          },
          {
            operation: 'create_edge',
            edgeFromId: 'ds_44_2024',
            edgeToId: 'proj-1',
            edgeKind: 'regulates',
          },
        ],
      },
    ];

    render(
      <UniversalKnowledgeProvider>
        <SmartConnectionsPanel />
      </UniversalKnowledgeProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Sugerir normativas del proyecto/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia aplicada al grafo (2 cambios).');
    await waitFor(() => expect(H.connectGraphNodes).toHaveBeenCalledTimes(2));
    // ley_16744 (node-1), proj-1 (node-2), ds_44_2024 (node-3)
    expect(H.createGraphNode).toHaveBeenCalledTimes(3);
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(1, 'node-1', 'node-2', 'proj-1', 'regulates');
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(2, 'node-3', 'node-2', 'proj-1', 'regulates');
  });

  it('preserves pending optimistic nodes if onSnapshot fires between createNode and createEdge', async () => {
    H.createGraphNode.mockImplementationOnce(async () => {
      const id = H.nextId();
      // Simulate Firestore emitting a snapshot before the newly enqueued node lands on the server
      H.emitSnapshot?.({ docs: H.initialSnapshotDocs });
      return id;
    });
    H.smartActions = [
      {
        id: 'risk-epp-risk-1',
        label: 'Sugerir EPP para el trabajador',
        description: 'Riesgo "Trabajo en altura" requiere Arnés de seguridad.',
        context: ['risks'],
        icon: 'Shield',
        priority: 'high',
        proposedMutations: [
          {
            operation: 'create_node',
            nodeKind: 'epp',
            nodeId: 'draft-arnes',
            payload: { title: 'Arnés de seguridad' },
          },
          {
            operation: 'create_edge',
            edgeFromId: 'risk-1',
            edgeToId: 'draft-arnes',
            edgeKind: 'requires',
          },
        ],
      },
    ];

    render(
      <UniversalKnowledgeProvider>
        <SmartConnectionsPanel />
      </UniversalKnowledgeProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Sugerir EPP para el trabajador/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia aplicada al grafo (2 cambios).');
    expect(H.connectGraphNodes).toHaveBeenCalledWith('risk-1', 'node-1', 'proj-1', 'requires');
  });

  it('executes real detectAllSmartActions mutations while reusing existing worker, normative, and EPP nodes by metadata/title', async () => {
    H.initialSnapshotDocs = [
      {
        id: 'risk-1',
        data: () => ({
          type: NodeType.RISK,
          title: 'Trabajo en altura',
          description: 'Riesgo de caída',
          tags: [],
          metadata: {},
          connections: [],
          projectId: 'proj-1',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
        }),
      },
      {
        id: 'worker-graph-1',
        data: () => ({
          type: NodeType.WORKER,
          title: 'Juan Pérez',
          description: 'Electricista',
          tags: [],
          metadata: { workerId: 'worker-doc-1' },
          connections: [],
          projectId: 'proj-1',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
        }),
      },
      {
        id: 'seeded-ley-16744',
        data: () => ({
          type: NodeType.NORMATIVE,
          title: 'Ley 16.744',
          description: 'Base legal',
          tags: [],
          metadata: { seededBy: 'nodeSeedService' },
          connections: [],
          projectId: 'proj-1',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
        }),
      },
      {
        id: 'existing-arnes',
        data: () => ({
          type: NodeType.EPP,
          title: 'Arnés seguridad',
          description: 'Arnés existente',
          tags: [],
          metadata: {},
          connections: [],
          projectId: 'proj-1',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T00:00:00.000Z',
        }),
      },
    ];

    const detected = detectAllSmartActions(
      {
        workers: [{ id: 'worker-doc-1', name: 'Juan Pérez', cargo: 'electricista' }],
        projects: [{ id: 'proj-1', name: 'Faena Norte', industry: 'GP-CONS-EDI' }],
        workerEppConnections: new Map(),
        workerTrainingConnections: new Map(),
        projectNormatives: new Map(),
      },
      '2026-05-21T04:00:00.000Z',
    );
    const eppSuggestion = detected.find((s) => s.kind === 'create-worker-epp-connection')!;
    const normSuggestion = detected.find((s) => s.kind === 'suggest-normatives-for-project')!;
    expect(eppSuggestion).toBeDefined();
    expect(normSuggestion).toBeDefined();

    H.smartActions = [
      {
        id: eppSuggestion.id,
        label: 'Conectar EPP a Trabajador',
        description: eppSuggestion.message,
        context: ['workers', 'epp'],
        icon: 'Link',
        priority: eppSuggestion.priority,
        rationale: eppSuggestion.rationale,
        proposedMutations: eppSuggestion.proposedMutations,
      },
      {
        id: normSuggestion.id,
        label: 'Sugerir normativas del proyecto',
        description: normSuggestion.message,
        context: ['risks'],
        icon: 'BookOpen',
        priority: normSuggestion.priority,
        rationale: normSuggestion.rationale,
        proposedMutations: normSuggestion.proposedMutations,
      },
      {
        id: 'risk-epp-risk-1',
        label: 'Sugerir EPP para el trabajador',
        description: 'Riesgo "Trabajo en altura" requiere EPP.',
        context: ['risks'],
        icon: 'Shield',
        priority: 'high',
        proposedMutations: [
          {
            operation: 'create_edge',
            edgeFromId: 'risk-1',
            edgeToId: 'Arnés seguridad',
            edgeKind: 'requires',
          },
          {
            operation: 'create_edge',
            edgeFromId: 'risk-1',
            edgeToId: 'Casco',
            edgeKind: 'requires',
          },
        ],
      },
    ];

    render(
      <UniversalKnowledgeProvider>
        <SmartConnectionsPanel />
      </UniversalKnowledgeProvider>,
    );

    // 1) Worker EPP suggestion: reuses worker-graph-1 via metadata.workerId, materializes 3 electricista EPPs
    fireEvent.click(screen.getByRole('button', { name: /Conectar EPP a Trabajador/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia aplicada al grafo (3 cambios).');
    expect(H.createGraphNode).toHaveBeenCalledTimes(3);
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(1, 'worker-graph-1', 'node-1', 'proj-1', 'requires');
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(2, 'worker-graph-1', 'node-2', 'proj-1', 'requires');
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(3, 'worker-graph-1', 'node-3', 'proj-1', 'requires');

    // 2) Project normatives suggestion: reuses seeded-ley-16744 by (NORMATIVE, 'Ley 16.744'), creates proj-1 + ds_44_2024 + ds_594
    fireEvent.click(screen.getByRole('button', { name: /Sugerir normativas del proyecto/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia aplicada al grafo (3 cambios).');
    expect(H.createGraphNode).toHaveBeenCalledTimes(6);
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(4, 'seeded-ley-16744', 'node-4', 'proj-1', 'regulates');
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(5, 'node-5', 'node-4', 'proj-1', 'regulates');
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(6, 'node-6', 'node-4', 'proj-1', 'regulates');

    // 3) Risk EPP suggestion: reuses existing-arnes by (EPP, 'Arnés seguridad'), creates Casco once
    fireEvent.click(screen.getByRole('button', { name: /Sugerir EPP para el trabajador/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia aplicada al grafo (2 cambios).');
    expect(H.createGraphNode).toHaveBeenCalledTimes(7);
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(7, 'risk-1', 'existing-arnes', 'proj-1', 'requires');
    expect(H.connectGraphNodes).toHaveBeenNthCalledWith(8, 'risk-1', 'node-7', 'proj-1', 'requires');
  });
});

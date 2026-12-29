// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeType, type RiskNode } from '../../types';
import type { ZkEdge } from '../../services/zettelkasten/edges';

const mocks = vi.hoisted(() => ({
  nodes: [] as RiskNode[],
  links: [] as Array<{ source: string; target: string }>,
  zkEdges: [] as ZkEdge[],
  projectId: 'p1' as string | null,
  userRole: 'worker',
  isAdmin: false,
  updateNode: vi.fn(async () => {}),
  capturedProps: null as null | {
    graphData: { nodes: RiskNode[]; links: Array<{ source: string; target: string; type?: string }> };
    linkColor: (l: unknown) => string;
    linkWidth: (l: unknown) => number;
    linkDirectionalArrowLength: (l: unknown) => number;
    linkLabel: (l: unknown) => string;
    onNodeClick: (node: RiskNode) => void;
  },
}));

vi.mock('../../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({
    nodes: mocks.nodes,
    getGraphData: () => ({ nodes: mocks.nodes, links: mocks.links }),
    loading: false,
    updateNode: mocks.updateNode,
  }),
}));

vi.mock('../../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: mocks.projectId ? { id: mocks.projectId } : null,
  }),
}));

vi.mock('../../contexts/FirebaseContext', () => ({
  useFirebase: () => ({
    userRole: mocks.userRole,
    isAdmin: mocks.isAdmin,
  }),
}));

vi.mock('../../hooks/useZkEdges', () => ({
  useZkEdges: (pid?: string | null) => ({
    edges: pid ? mocks.zkEdges : [],
    loading: false,
  }),
}));

vi.mock('../../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => true,
}));

vi.mock('../../services/geminiService', () => ({
  analyzeRootCauses: vi.fn(),
}));

vi.mock('../../services/analytics', () => ({
  analytics: { track: vi.fn() },
}));

vi.mock('react-force-graph-2d', () => ({
  default: React.forwardRef<unknown, NonNullable<typeof mocks.capturedProps>>((props, _ref) => {
    mocks.capturedProps = props;
    return <canvas data-testid="force-graph-2d" />;
  }),
}));

vi.mock('react-force-graph-3d', () => ({
  default: React.forwardRef(() => null),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...rest }: React.PropsWithChildren<Record<string, unknown>>) => (
      <div {...rest}>{children}</div>
    ),
  },
  AnimatePresence: ({ children }: React.PropsWithChildren) => children,
}));

import { KnowledgeGraph, KNOWLEDGE_GRAPH_EDGE_STYLE } from './KnowledgeGraph';

function makeNode(overrides: Partial<RiskNode> & { id: string; type: NodeType; title: string }): RiskNode {
  return {
    description: 'Descripción de prueba',
    tags: [],
    metadata: {},
    connections: [],
    projectId: 'p1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeEdge(overrides: Partial<ZkEdge> & { id: string; fromNodeId: string; toNodeId: string; type: ZkEdge['type'] }): ZkEdge {
  return {
    inverseType: 'required_by',
    createdAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'u1',
    tenantId: 't1',
    projectId: 'p1',
    weight: 1,
    decayFn: 'none',
    ...overrides,
  };
}

beforeEach(() => {
  mocks.nodes = [
    makeNode({ id: 'ctrl-1', type: NodeType.CONTROL, title: 'Arnés certificado', connections: ['risk-1'] }),
    makeNode({ id: 'risk-1', type: NodeType.RISK, title: 'Caída de altura', connections: ['ctrl-1'] }),
    makeNode({ id: 'worker-1', type: NodeType.WORKER, title: 'Juan Pérez', connections: [] }),
  ];
  mocks.links = [
    { source: 'ctrl-1', target: 'risk-1' },
    { source: 'risk-1', target: 'worker-1' },
  ];
  mocks.zkEdges = [
    makeEdge({
      id: 'e1',
      fromNodeId: 'ctrl-1',
      toNodeId: 'risk-1',
      type: 'mitigates',
      inverseType: 'mitigated_by',
    }),
  ];
  mocks.projectId = 'p1';
  mocks.userRole = 'worker';
  mocks.isAdmin = false;
  mocks.updateNode.mockReset().mockResolvedValue(undefined);
  mocks.capturedProps = null;
});

afterEach(() => {
  cleanup();
});

describe('KnowledgeGraph — typed edges & contextual actions', () => {
  it('merges typed ZkEdges with untyped connections, deduplicates mirror links, and configures semantic colors/arrows', () => {
    render(<KnowledgeGraph />);

    expect(mocks.capturedProps).not.toBeNull();
    const { graphData, linkColor, linkWidth, linkDirectionalArrowLength, linkLabel } = mocks.capturedProps!;

    // ctrl-1 <-> risk-1 untyped link is suppressed because typed edge ctrl-1 -> risk-1 covers it;
    // risk-1 -> worker-1 stays as an untyped link.
    expect(graphData.links).toHaveLength(2);

    const typedLink = graphData.links.find((l) => l.source === 'ctrl-1' && l.target === 'risk-1');
    const untypedLink = graphData.links.find((l) => l.source === 'risk-1' && l.target === 'worker-1');

    expect(typedLink?.type).toBe('mitigates');
    expect(linkColor(typedLink)).toBe(KNOWLEDGE_GRAPH_EDGE_STYLE.mitigates.color);
    expect(linkWidth(typedLink)).toBe(2);
    expect(linkDirectionalArrowLength(typedLink)).toBe(5);
    expect(linkLabel(typedLink)).toBe('Mitiga');

    expect(untypedLink?.type).toBeUndefined();
    expect(linkColor(untypedLink)).toBe('rgba(255, 255, 255, 0.1)');
    expect(linkWidth(untypedLink)).toBe(1);
    expect(linkDirectionalArrowLength(untypedLink)).toBe(0);
    expect(linkLabel(untypedLink)).toBe('');

    expect(screen.getByTestId('typed-edge-legend')).toHaveTextContent('Mitiga');
    expect(screen.getByTestId('typed-edge-legend')).toHaveTextContent('La flecha indica el sentido');
  });

  it('skips expired ZkEdges (effectiveWeight === 0)', () => {
    mocks.links = [];
    mocks.zkEdges = [
      makeEdge({
        id: 'e-expired',
        fromNodeId: 'ctrl-1',
        toNodeId: 'risk-1',
        type: 'mitigates',
        inverseType: 'mitigated_by',
        validUntil: '2020-01-01T00:00:00.000Z',
      }),
    ];

    render(<KnowledgeGraph />);
    expect(mocks.capturedProps?.graphData.links).toHaveLength(0);
    expect(screen.queryByTestId('typed-edge-legend')).toBeNull();
  });

  it('does not treat a node connected only via typed ZkEdge as an orphan', () => {
    mocks.links = [];
    mocks.zkEdges = [
      makeEdge({
        id: 'e1',
        fromNodeId: 'ctrl-1',
        toNodeId: 'risk-1',
        type: 'mitigates',
        inverseType: 'mitigated_by',
      }),
    ];

    render(<KnowledgeGraph />);
    fireEvent.click(screen.getByRole('button', { name: 'Huérfanos' }));

    expect(mocks.capturedProps?.graphData.nodes.map((n) => n.id)).toEqual(['worker-1']);
  });

  it('surfaces role-gated contextual actions in the node drawer for workers vs supervisors', async () => {
    mocks.userRole = 'operario';
    const { rerender } = render(<KnowledgeGraph controlledSelectedId="worker-1" />);

    const section = await screen.findByTestId('contextual-actions-section');
    expect(section).toHaveTextContent('Ver perfil');
    expect(section).toHaveTextContent('Dar reconocimiento');
    expect(section).not.toHaveTextContent('Asignar capacitación');
    expect(section).not.toHaveTextContent('Ver historial médico');

    mocks.userRole = 'prevencionista';
    rerender(<KnowledgeGraph controlledSelectedId="worker-1" />);
    const updatedSection = await screen.findByTestId('contextual-actions-section');
    expect(updatedSection).toHaveTextContent('Asignar capacitación');
    expect(updatedSection).toHaveTextContent('Ver historial médico');
  });

  it('invokes onContextualAction for risk actions and requires inline confirmation for control.mark_implemented', async () => {
    const onContextualAction = vi.fn();
    mocks.userRole = 'admin';
    mocks.isAdmin = true;

    const { rerender } = render(
      <KnowledgeGraph controlledSelectedId="risk-1" onContextualAction={onContextualAction} />,
    );

    const actionsSection = await screen.findByTestId('contextual-actions-section');
    const ptsBtn = within(actionsSection).getByRole('button', { name: 'Generar PTS' });
    fireEvent.click(ptsBtn);
    expect(onContextualAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'risk.generate_pts', href: '/risk/risk-1/pts/new' }),
      expect.objectContaining({ id: 'risk-1' }),
    );

    // Switch to control node and test confirmation flow without custom callback
    rerender(<KnowledgeGraph controlledSelectedId="ctrl-1" />);
    const markBtn = await screen.findByRole('button', { name: /Marcar implementado/i });
    fireEvent.click(markBtn);

    expect(mocks.updateNode).not.toHaveBeenCalled();
    expect(screen.getByText('¿Confirmar acción?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Sí, confirmar' }));
    await waitFor(() => {
      expect(mocks.updateNode).toHaveBeenCalledWith('ctrl-1', {
        metadata: expect.objectContaining({ implemented: true }),
      });
    });
  });

  it('slices graph via BFS neighborhood with selectable hop depth (1/2/3) and restores full graph', async () => {
    mocks.nodes = [
      makeNode({ id: 'n0', type: NodeType.RISK, title: 'Nodo 0', connections: ['n1'] }),
      makeNode({ id: 'n1', type: NodeType.CONTROL, title: 'Nodo 1', connections: ['n0', 'n2'] }),
      makeNode({ id: 'n2', type: NodeType.TRAINING, title: 'Nodo 2', connections: ['n1', 'n3'] }),
      makeNode({ id: 'n3', type: NodeType.WORKER, title: 'Nodo 3', connections: ['n2'] }),
    ];
    mocks.links = [
      { source: 'n0', target: 'n1' },
      { source: 'n1', target: 'n2' },
      { source: 'n2', target: 'n3' },
    ];
    mocks.zkEdges = [];

    render(<KnowledgeGraph controlledSelectedId="n0" />);
    const focusBtn = await screen.findByRole('button', { name: /Enfocar Vecindario/i });
    fireEvent.click(focusBtn);

    const bar = await screen.findByTestId('kg-neighborhood-bar');
    // Default depth = 2 -> n0, n1, n2
    expect(bar).toHaveTextContent('Vecindario: 3 nodos');
    expect(mocks.capturedProps?.graphData.nodes.map((n) => n.id)).toEqual(['n0', 'n1', 'n2']);

    fireEvent.click(screen.getByTestId('kg-focus-depth-1'));
    expect(screen.getByTestId('kg-neighborhood-bar')).toHaveTextContent('Vecindario: 2 nodos');
    expect(mocks.capturedProps?.graphData.nodes.map((n) => n.id)).toEqual(['n0', 'n1']);

    fireEvent.click(screen.getByTestId('kg-focus-depth-3'));
    expect(screen.getByTestId('kg-neighborhood-bar')).toHaveTextContent('Vecindario: 4 nodos');
    expect(mocks.capturedProps?.graphData.nodes.map((n) => n.id)).toEqual(['n0', 'n1', 'n2', 'n3']);

    fireEvent.click(within(screen.getByTestId('kg-neighborhood-bar')).getByRole('button', { name: 'Toda la red' }));
    expect(screen.queryByTestId('kg-neighborhood-bar')).toBeNull();
    expect(mocks.capturedProps?.graphData.nodes.map((n) => n.id)).toEqual(['n0', 'n1', 'n2', 'n3']);
  });
});

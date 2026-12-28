// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SmartAction, URLContext } from '../../hooks/useZettelkastenIntelligence';
import { NodeType, type RiskNode } from '../../types';
import { SmartConnectionsPanel } from './SmartConnectionsPanel';

const h = vi.hoisted(() => ({
  nodes: [] as RiskNode[],
  createNode: vi.fn(),
  createEdge: vi.fn(),
  setSmartPanelVisible: vi.fn(),
  smartActions: [] as SmartAction[],
  currentContext: 'workers' as URLContext,
  smartPanelVisible: true,
}));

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

vi.mock('../../hooks/useZettelkastenIntelligence', () => ({
  useZettelkastenIntelligence: () => ({
    smartActions: h.smartActions,
    currentContext: h.currentContext,
    smartPanelVisible: h.smartPanelVisible,
    setSmartPanelVisible: h.setSmartPanelVisible,
  }),
}));

vi.mock('../../contexts/UniversalKnowledgeContext', () => ({
  useUniversalKnowledge: () => ({
    nodes: h.nodes,
    createNode: h.createNode,
    createEdge: h.createEdge,
  }),
}));

vi.mock('../../utils/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

function makeNode(id: string, type: NodeType, title: string): RiskNode {
  return {
    id,
    type,
    title,
    description: title,
    tags: [],
    metadata: {},
    connections: [],
    projectId: 'proj-1',
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
  };
}

beforeEach(() => {
  h.nodes = [makeNode('worker-1', NodeType.WORKER, 'Juan Pérez')];
  h.smartPanelVisible = true;
  h.currentContext = 'workers';
  h.smartActions = [
    {
      id: 'epp-conn-w1-0',
      label: 'Conectar EPP a Trabajador',
      description: 'Juan Pérez no tiene EPP asignado en el grafo.',
      context: ['workers', 'epp'],
      icon: 'Link',
      priority: 'high',
      rationale: 'DS 594 art. 53: empleador DEBE proporcionar EPP gratuito.',
      proposedMutations: [
        {
          operation: 'create_node',
          nodeKind: 'epp',
          nodeId: 'draft-helmet',
          payload: {
            title: 'Casco dieléctrico',
            description: 'EPP recomendado para faena eléctrica',
          },
        },
        {
          operation: 'create_edge',
          edgeFromId: 'worker-1',
          edgeToId: 'draft-helmet',
          edgeKind: 'requires',
        },
      ],
    },
  ];
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SmartConnectionsPanel', () => {
  it('requires explicit confirmation before executing proposedMutations (never auto-applies)', () => {
    render(<SmartConnectionsPanel />);

    fireEvent.click(screen.getByRole('button', { name: /Conectar EPP a Trabajador/i }));

    expect(screen.getByTestId('smart-action-confirmation')).toBeInTheDocument();
    expect(screen.getByText(/Sugerencia preventiva \(no bloqueante\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Cambios propuestos \(2\):/i)).toBeInTheDocument();
    expect(screen.getByText(/Crear nodo: Casco dieléctrico/i)).toBeInTheDocument();
    expect(screen.getByText(/Conectar worker-1 → draft-helmet \(requires\)/i)).toBeInTheDocument();
    expect(h.createNode).not.toHaveBeenCalled();
    expect(h.createEdge).not.toHaveBeenCalled();
  });

  it('canceling confirmation returns to the action list without mutating the graph', () => {
    render(<SmartConnectionsPanel />);

    fireEvent.click(screen.getByRole('button', { name: /Conectar EPP a Trabajador/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

    expect(screen.queryByTestId('smart-action-confirmation')).not.toBeInTheDocument();
    expect(h.createNode).not.toHaveBeenCalled();
    expect(h.createEdge).not.toHaveBeenCalled();
  });

  it('executes create_node and create_edge mutations via UniversalKnowledgeContext upon confirmation', async () => {
    h.createNode.mockResolvedValue('node-helmet-created');
    h.createEdge.mockResolvedValue(undefined);

    render(<SmartConnectionsPanel />);

    fireEvent.click(screen.getByRole('button', { name: /Conectar EPP a Trabajador/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));

    await waitFor(() => expect(h.createNode).toHaveBeenCalledOnce());
    expect(h.createNode).toHaveBeenCalledWith(
      expect.objectContaining({
        type: NodeType.EPP,
        title: 'Casco dieléctrico',
        description: 'EPP recomendado para faena eléctrica',
        metadata: expect.objectContaining({
          smartActionId: 'epp-conn-w1-0',
          sourceRefId: 'draft-helmet',
        }),
      }),
    );

    await waitFor(() => expect(h.createEdge).toHaveBeenCalledOnce());
    expect(h.createEdge).toHaveBeenCalledWith('worker-1', 'node-helmet-created', 'requires');

    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia aplicada al grafo (2 cambios).');
    expect(screen.getByText('Aplicada')).toBeInTheDocument();
  });

  it('materializes missing symbolic endpoints once per ref before connecting edges', async () => {
    h.nodes = [];
    let seq = 0;
    h.createNode.mockImplementation(async () => `created-${++seq}`);
    h.createEdge.mockResolvedValue(undefined);
    h.smartActions = [
      {
        id: 'epp-conn-w1-0',
        label: 'Conectar EPP a Trabajador',
        description: 'Juan Pérez no tiene EPP asignado en el grafo.',
        context: ['workers', 'epp'],
        icon: 'Link',
        priority: 'high',
        proposedMutations: [
          {
            operation: 'create_edge',
            edgeFromId: 'worker-1',
            edgeToId: 'helmet_dielectric',
            edgeKind: 'requires',
          },
          {
            operation: 'create_edge',
            edgeFromId: 'worker-1',
            edgeToId: 'gloves_dielectric',
            edgeKind: 'requires',
          },
        ],
      },
    ];

    render(<SmartConnectionsPanel />);
    fireEvent.click(screen.getByRole('button', { name: /Conectar EPP a Trabajador/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));

    await waitFor(() => expect(h.createEdge).toHaveBeenCalledTimes(2));
    // worker-1 created once + helmet_dielectric + gloves_dielectric = 3 nodes
    expect(h.createNode).toHaveBeenCalledTimes(3);
    expect(h.createNode).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: NodeType.WORKER,
        metadata: expect.objectContaining({ sourceRefId: 'worker-1' }),
      }),
    );
    expect(h.createNode).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: NodeType.EPP,
        title: 'Casco dieléctrico',
        metadata: expect.objectContaining({ sourceRefId: 'helmet_dielectric' }),
      }),
    );
    expect(h.createNode).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        type: NodeType.EPP,
        title: 'Guantes dieléctricos',
        metadata: expect.objectContaining({ sourceRefId: 'gloves_dielectric' }),
      }),
    );
    expect(h.createEdge).toHaveBeenNthCalledWith(1, 'created-1', 'created-2', 'requires');
    expect(h.createEdge).toHaveBeenNthCalledWith(2, 'created-1', 'created-3', 'requires');
  });

  it('surfaces Spanish-CL error feedback and does not mark action applied when mutations fail', async () => {
    h.nodes = [
      makeNode('ley_16744', NodeType.NORMATIVE, 'Ley 16.744'),
      makeNode('proj-1', NodeType.PROJECT, 'Proyecto'),
    ];
    h.smartActions = [
      {
        id: 'norm-p1-0',
        label: 'Sugerir normativas del proyecto',
        description: 'Conectar normativa base Ley 16.744.',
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
        ],
      },
    ];
    h.createEdge.mockRejectedValue(new Error('Both nodes must belong to the selected project'));

    render(<SmartConnectionsPanel />);

    fireEvent.click(screen.getByRole('button', { name: /Sugerir normativas del proyecto/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y aplicar' }));

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(
      'No se pudieron aplicar los cambios sugeridos. Verifica que los nodos existan en el proyecto e inténtalo nuevamente.',
    );
    expect(status).not.toHaveTextContent('Both nodes must belong');
    expect(h.createNode).not.toHaveBeenCalled();
    expect(screen.queryByText('Aplicada')).not.toBeInTheDocument();
  });

  it('handles advisory-only actions without proposedMutations without calling graph writers', async () => {
    h.smartActions = [
      {
        id: 'suggest-normatives-for-project',
        label: 'Sugerir normativas del proyecto',
        description: 'Identifica normativas aplicables según el contexto.',
        context: ['general'],
        icon: 'BookOpen',
        priority: 'medium',
      },
    ];

    render(<SmartConnectionsPanel />);

    fireEvent.click(screen.getByRole('button', { name: /Sugerir normativas del proyecto/i }));
    expect(screen.getByText(/no incluye cambios automáticos pendientes/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Entendido' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia informativa revisada.');
    expect(h.createNode).not.toHaveBeenCalled();
    expect(h.createEdge).not.toHaveBeenCalled();
  });

  it('mantiene el contenedor externo pointer-events-none y acota altura móvil (max-h-28) para no bloquear tarjetas inferiores', () => {
    h.smartActions = [
      {
        id: 'suggest-normatives-for-project',
        label: 'Sugerir normativas del proyecto',
        description: 'Identifica normativas aplicables según el contexto.',
        context: ['general'],
        icon: 'BookOpen',
        priority: 'medium',
      },
    ];

    const { container } = render(<SmartConnectionsPanel />);
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.className).toContain('pointer-events-none');
    const panel = screen.getByTestId('smart-connections-panel');
    expect(panel.className).toContain('pointer-events-auto');
    expect(panel.className).toContain('max-h-28');
    expect(panel.className).toContain('sm:max-h-[70vh]');
  });

  it('treats create_node with an unknown nodeKind as non-executable advisory instead of falling back to NodeType.RISK', async () => {
    h.smartActions = [
      {
        id: 'unknown-kind-action',
        label: 'Sugerencia con tipo desconocido',
        description: 'No debe fabricar un nodo Riesgo.',
        context: ['general'],
        icon: 'Sparkles',
        priority: 'low',
        proposedMutations: [
          {
            operation: 'create_node',
            nodeKind: 'unknown-kind-xyz',
            nodeId: 'draft-unknown',
            payload: { title: 'Desconocido' },
          },
        ],
      },
    ];

    render(<SmartConnectionsPanel />);
    fireEvent.click(screen.getByRole('button', { name: /Sugerencia con tipo desconocido/i }));

    expect(screen.queryByRole('button', { name: 'Confirmar y aplicar' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Entendido' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Sugerencia informativa revisada.');
    expect(h.createNode).not.toHaveBeenCalled();
    expect(h.createEdge).not.toHaveBeenCalled();
  });
});

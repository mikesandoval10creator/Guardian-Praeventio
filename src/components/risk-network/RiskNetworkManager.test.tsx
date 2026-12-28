// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeType, type RiskNode } from '../../types';
import { EDGE_TYPES } from '../../services/zettelkasten/edges';

const mocks = vi.hoisted(() => ({
  nodes: [] as RiskNode[],
  loading: false,
  project: { id: 'p1', name: 'Proyecto Alpha' } as { id: string; name: string } | null,
  addConnection: vi.fn(async () => {}),
  addNode: vi.fn(async () => null),
  addNotification: vi.fn(),
  apiAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}));

vi.mock('../../contexts/UniversalKnowledgeContext', () => ({
  useUniversalKnowledge: () => ({
    nodes: mocks.nodes,
    loading: mocks.loading,
  }),
}));

vi.mock('../../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({
    addConnection: mocks.addConnection,
    addNode: mocks.addNode,
  }),
}));

vi.mock('../../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: mocks.project,
  }),
}));

vi.mock('../../contexts/NotificationContext', () => ({
  useNotifications: () => ({
    addNotification: mocks.addNotification,
  }),
}));

vi.mock('../../lib/apiAuth', () => ({
  apiAuthHeaders: () => mocks.apiAuthHeaders(),
}));

vi.mock('react-window', () => ({
  List: ({
    rowCount,
    rowComponent: RowComponent,
    rowProps,
  }: {
    rowCount: number;
    rowComponent: React.ComponentType<{ index: number; style: React.CSSProperties }>;
    rowProps: Record<string, unknown>;
  }) => (
    <div data-testid="node-list">
      {Array.from({ length: rowCount }, (_, index) => (
        <RowComponent key={index} index={index} style={{}} {...rowProps} />
      ))}
    </div>
  ),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...rest }: React.PropsWithChildren<Record<string, unknown>>) => (
      <div {...rest}>{children}</div>
    ),
  },
  AnimatePresence: ({ children }: React.PropsWithChildren) => children,
}));

import { RiskNetworkManager } from './RiskNetworkManager';

function makeNode(id: string, type: NodeType, title: string, connections: string[] = []): RiskNode {
  return {
    id,
    type,
    title,
    description: `Descripción ${title}`,
    tags: [],
    metadata: {},
    connections,
    projectId: 'p1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

beforeEach(() => {
  mocks.nodes = [
    makeNode('ctrl-1', NodeType.CONTROL, 'Arnés de seguridad', ['risk-1']),
    makeNode('risk-1', NodeType.RISK, 'Caída desde altura', ['ctrl-1']),
    makeNode('epp-1', NodeType.EPP, 'Casco dieléctrico', []),
  ];
  mocks.loading = false;
  mocks.project = { id: 'p1', name: 'Proyecto Alpha' };
  mocks.addConnection.mockReset().mockResolvedValue(undefined);
  mocks.addNode.mockReset().mockResolvedValue(null);
  mocks.addNotification.mockReset();
  mocks.apiAuthHeaders.mockReset().mockResolvedValue({ Authorization: 'Bearer test-token' });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('RiskNetworkManager — typed edges & backlinks', () => {
  it('exposes all EDGE_TYPES in the relationship selector and forwards the selected EdgeType to addConnection', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        nodeId: 'ctrl-1',
        summary: {
          totalRelated: 0,
          totalIncoming: 0,
          totalOutgoing: 0,
          uniqueNodeCount: 0,
          edgeTypeBreakdown: {},
        },
        topReferencing: [],
        related: [],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<RiskNetworkManager />);

    // Select source node
    fireEvent.click(screen.getByRole('button', { name: /Arnés de seguridad/i }));

    // Verify all canonical EDGE_TYPES are available in the selector
    const select = await screen.findByLabelText('Tipo de relación');
    const optionValues = Array.from(select.querySelectorAll('option')).map((opt) => opt.getAttribute('value'));
    expect(optionValues).toEqual([...EDGE_TYPES]);

    fireEvent.change(select, { target: { value: 'mitigates' } });

    // Pick destination node and establish synapse
    fireEvent.click(screen.getByRole('button', { name: /Conectar/i }));
    const targetCandidates = screen.getAllByRole('button', { name: /Caída desde altura.*Riesgo/i });
    fireEvent.click(targetCandidates[targetCandidates.length - 1]);
    fireEvent.click(screen.getByRole('button', { name: /Establecer Sinapsis/i }));

    await waitFor(() => {
      expect(mocks.addConnection).toHaveBeenCalledWith('ctrl-1', 'risk-1', 'mitigates');
    });
  });

  it('fetches and renders POST /api/zettelkasten/backlinks for the selected node and allows pivoting', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { nodeId?: string };
      if (body.nodeId === 'risk-1') {
        return {
          ok: true,
          json: async () => ({
            nodeId: 'risk-1',
            summary: {
              totalRelated: 2,
              totalIncoming: 1,
              totalOutgoing: 1,
              uniqueNodeCount: 2,
              edgeTypeBreakdown: { mitigated_by: 1, requires: 1 },
            },
            topReferencing: [{ nodeId: 'ctrl-1', count: 1 }],
            related: [
              { nodeId: 'ctrl-1', via: 'mitigated_by', direction: 'incoming' },
              { nodeId: 'epp-1', via: 'requires', direction: 'outgoing' },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          nodeId: body.nodeId,
          summary: {
            totalRelated: 0,
            totalIncoming: 0,
            totalOutgoing: 0,
            uniqueNodeCount: 0,
            edgeTypeBreakdown: {},
          },
          topReferencing: [],
          related: [],
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<RiskNetworkManager />);

    const nodeList = screen.getByTestId('node-list');
    fireEvent.click(within(nodeList).getByRole('button', { name: /Caída desde altura/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/zettelkasten/backlinks',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-token',
          }),
          body: JSON.stringify({ projectId: 'p1', nodeId: 'risk-1', topK: 5 }),
        }),
      );
    });

    const backlinksSection = screen.getByTestId('rnm-backlinks-section');
    await waitFor(() => {
      expect(backlinksSection).toHaveTextContent('Entrantes: 1');
      expect(backlinksSection).toHaveTextContent('Salientes: 1');
      expect(backlinksSection).toHaveTextContent('Mitigado por: Arnés de seguridad');
      expect(backlinksSection).toHaveTextContent('Requiere: Casco dieléctrico');
    });

    // Clicking a related node pivots selection and fetches backlinks for that node
    fireEvent.click(within(backlinksSection).getByRole('button', { name: /Requiere: Casco dieléctrico/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/zettelkasten/backlinks',
        expect.objectContaining({
          body: JSON.stringify({ projectId: 'p1', nodeId: 'epp-1', topK: 5 }),
        }),
      );
    });
  });

  it('degrades gracefully when POST /api/zettelkasten/backlinks fails', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    vi.stubGlobal('fetch', fetchMock);

    render(<RiskNetworkManager />);
    fireEvent.click(screen.getByRole('button', { name: /Caída desde altura/i }));

    const backlinksSection = await screen.findByTestId('rnm-backlinks-section');
    await waitFor(() => {
      expect(backlinksSection).toHaveTextContent('No se pudieron cargar las referencias tipadas.');
    });
    // Connection authoring remains unblocked
    expect(screen.getByRole('button', { name: /Conectar/i })).toBeEnabled();
  });

  it('allows selecting and emitting a new F5-7 edge type (inspects)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        nodeId: 'ctrl-1',
        summary: {
          totalRelated: 0,
          totalIncoming: 0,
          totalOutgoing: 0,
          uniqueNodeCount: 0,
          edgeTypeBreakdown: {},
        },
        topReferencing: [],
        related: [],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<RiskNetworkManager />);
    fireEvent.click(screen.getByRole('button', { name: /Arnés de seguridad/i }));

    const select = await screen.findByLabelText('Tipo de relación');
    fireEvent.change(select, { target: { value: 'inspects' } });

    fireEvent.click(screen.getByRole('button', { name: /Conectar/i }));
    const targetCandidates = screen.getAllByRole('button', { name: /Casco dieléctrico.*EPP/i });
    fireEvent.click(targetCandidates[targetCandidates.length - 1]);
    fireEvent.click(screen.getByRole('button', { name: /Establecer Sinapsis/i }));

    await waitFor(() => {
      expect(mocks.addConnection).toHaveBeenCalledWith('ctrl-1', 'epp-1', 'inspects');
    });
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeType, type RiskNode } from '../../types';
import { RiskNetworkExplorer } from './RiskNetworkExplorer';

const runtime = vi.hoisted(() => ({
  nodes: [] as RiskNode[],
}));

vi.mock('react-force-graph-2d', () => ({
  default: ({ graphData }: { graphData: { nodes: Array<{ id: string }> } }) => (
    <div data-testid="mock-fg">{graphData.nodes.map((n) => n.id).join(',')}</div>
  ),
}));

vi.mock('../../contexts/UniversalKnowledgeContext', () => ({
  useUniversalKnowledge: () => ({
    nodes: runtime.nodes,
    stats: {},
    loading: false,
  }),
}));

vi.mock('../../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: null }),
}));

vi.mock('../../lib/apiAuth', () => ({
  apiAuthHeaders: vi.fn(async () => ({})),
}));

function makeNode(id: string, type: NodeType, metadata: Record<string, unknown> = {}): RiskNode {
  return {
    id,
    type,
    title: `Nodo ${id}`,
    description: `Desc ${id}`,
    tags: [],
    metadata,
    connections: [],
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
  };
}

describe('RiskNetworkExplorer — filtro canonicalKind + fallback flowStage (PR F7-4)', () => {
  beforeEach(() => {
    runtime.nodes = [];
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('oculta el selector de tipo canónico cuando ningún nodo tiene canonicalKind ni flowStage', () => {
    runtime.nodes = [makeNode('legacy-1', NodeType.RISK)];
    render(<RiskNetworkExplorer />);

    expect(screen.queryByTestId('rne-canonical-kind-filter')).toBeNull();
    expect(screen.getByTestId('mock-fg').textContent).toBe('legacy-1');
  });

  it('lista los canonicalKind efectivos (incluyendo histórico EPP via flowStage) y filtra correctamente', () => {
    runtime.nodes = [
      makeNode('ergo-1', NodeType.ERGONOMICS, { canonicalKind: 'ergonomics-assessment' }),
      makeNode('epp-hist', NodeType.LESSON_LEARNED, {
        canonicalKind: 'safety-learning',
        flowStage: 'epp-inspection-event',
      }),
      makeNode('legacy-2', NodeType.RISK),
    ];

    render(<RiskNetworkExplorer />);

    const select = screen.getByTestId('rne-canonical-kind-filter') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((o) => o.value);
    expect(optionValues).toEqual(['All', 'epp-inspection-event', 'ergonomics-assessment']);

    fireEvent.change(select, { target: { value: 'ergonomics-assessment' } });
    expect(screen.getByTestId('mock-fg').textContent).toBe('ergo-1');

    fireEvent.change(select, { target: { value: 'epp-inspection-event' } });
    expect(screen.getByTestId('mock-fg').textContent).toBe('epp-hist');

    fireEvent.change(select, { target: { value: 'All' } });
    expect(screen.getByTestId('mock-fg').textContent).toBe('ergo-1,epp-hist,legacy-2');
  });
});

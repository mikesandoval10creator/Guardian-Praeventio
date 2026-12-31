// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NodeType, type RiskNode } from '../types';

const H = vi.hoisted(() => ({
  selectedProject: { id: 'p1', name: 'Faena Norte' } as { id: string; name: string } | null,
  zkNodes: [] as RiskNode[],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fb?: string) => (typeof fb === 'string' ? fb : _k),
  }),
}));
vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: Record<string, unknown> & { children?: React.ReactNode }) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
  };
});
vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: H.selectedProject }),
}));
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: H.zkNodes, loading: false }),
}));
vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: () => ({ data: [] }),
}));
vi.mock('../components/ergonomics/AddErgonomicsModal', () => ({
  AddErgonomicsModal: () => null,
}));
vi.mock('../components/ergonomics/AIPostureAnalysisModal', () => ({
  AIPostureAnalysisModal: () => null,
}));

import { Ergonomics, summarizeErgonomicsZkNodes } from './Ergonomics';

function makeErgoZkNode(
  id: string,
  projectId: string,
  canonicalKind: string,
  useSourceType = false,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.ERGONOMICS,
    title: id,
    description: '',
    tags: [],
    connections: [],
    metadata: useSourceType ? { sourceType: canonicalKind } : { canonicalKind },
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
  };
}

beforeEach(() => {
  H.selectedProject = { id: 'p1', name: 'Faena Norte' };
  H.zkNodes = [];
});

afterEach(() => cleanup());

describe('<Ergonomics /> ZK summary receiver', () => {
  it('hides ergonomics-zk-summary when there are no matching ZK nodes', () => {
    H.zkNodes = [makeErgoZkNode('n-other', 'p1', 'permit-issued')];
    render(<Ergonomics />);
    expect(screen.queryByTestId('ergonomics-zk-summary')).toBeNull();
  });

  it('renders ergonomics-zk-summary with alias resolution and project isolation', () => {
    H.zkNodes = [
      makeErgoZkNode('a1', 'p1', 'ergonomics-assessment'),
      makeErgoZkNode('o1', 'p1', 'overexertion-event', true),
      makeErgoZkNode('f1', 'p1', 'respirator-fatigue'),
      makeErgoZkNode('f2', 'p1', 'circadian-alertness-assessment'),
      makeErgoZkNode('x1', 'p2', 'ergonomics-assessment'),
    ];
    render(<Ergonomics />);
    const strip = screen.getByTestId('ergonomics-zk-summary');
    expect(strip.textContent).toContain('Evaluaciones REBA/RULA: 1');
    expect(strip.textContent).toContain('Sobreesfuerzo/Vibración: 1');
    expect(strip.textContent).toContain('Fatiga/Circadiano: 2');
  });
});

describe('summarizeErgonomicsZkNodes', () => {
  it('returns zeros without projectId and ignores unrelated kinds', () => {
    const nodes = [
      makeErgoZkNode('a1', 'p1', 'ergonomics-assessment'),
      makeErgoZkNode('u1', 'p1', 'near-miss'),
    ];
    expect(summarizeErgonomicsZkNodes(nodes, null)).toEqual({
      assessments: 0,
      overexertion: 0,
      fatigue: 0,
      total: 0,
    });
    expect(summarizeErgonomicsZkNodes(nodes, 'p1')).toEqual({
      assessments: 1,
      overexertion: 0,
      fatigue: 0,
      total: 1,
    });
  });
});

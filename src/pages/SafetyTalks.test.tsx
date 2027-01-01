// @vitest-environment jsdom
// Z4 Wave 1 — verifies actionable ZK strip navigation in SafetyTalks.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NodeType, type RiskNode } from '../types';

const mockNavigate = vi.fn();

vi.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fb?: string) => (typeof fb === 'string' ? fb : _k),
  }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: { uid: 'u1', displayName: 'Sup' } }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: { id: 'p1', name: 'Faena Norte' } }),
}));

let mockNodes: RiskNode[] = [];
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: mockNodes }),
}));

vi.mock('../services/safetyTalks/safetyTalksStore', () => ({
  saveTalk: vi.fn(),
  subscribeTalks: (_pid: string, cb: (rows: unknown[]) => void) => {
    cb([]);
    return () => undefined;
  },
}));

vi.mock('../components/safetyTalks/DailyTalkSuggestion', () => ({
  DailyTalkSuggestion: () => <div data-testid="daily-talk-suggestion-stub" />,
}));

import { SafetyTalks } from './SafetyTalks';

function makeNode(id: string, canonicalKind: string): RiskNode {
  return {
    id,
    projectId: 'p1',
    type: NodeType.RISK,
    title: id,
    description: '',
    tags: [],
    connections: [],
    metadata: { canonicalKind },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

describe('SafetyTalks — Z4 actionable ZK strip', () => {
  beforeEach(() => {
    mockNavigate.mockReset();
    mockNodes = [];
  });

  it('navigates to knowledge-base, lessons, and incidents/report from ZK strip buttons', () => {
    mockNodes = [
      makeNode('s1', 'training-charla-5min'),
      makeNode('l1', 'lessons-learned-published'),
      makeNode('r1', 'near-miss'),
    ];
    render(<SafetyTalks />);

    expect(screen.getByTestId('safety-talks-zk-summary')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('safety-talks-zk-action-sessions'));
    expect(mockNavigate).toHaveBeenLastCalledWith('/knowledge-base');

    fireEvent.click(screen.getByTestId('safety-talks-zk-action-lessons'));
    expect(mockNavigate).toHaveBeenLastCalledWith('/lessons');

    fireEvent.click(screen.getByTestId('safety-talks-zk-action-incidents'));
    expect(mockNavigate).toHaveBeenLastCalledWith('/incidents/report');

    expect(mockNavigate).toHaveBeenCalledTimes(3);
  });
});

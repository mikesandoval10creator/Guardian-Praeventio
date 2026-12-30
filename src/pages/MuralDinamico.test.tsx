// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NodeType, type RiskNode } from '../types';

const H = vi.hoisted(() => ({
  nodes: [] as RiskNode[],
  projectId: 'proj-1' as string | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: H.projectId ? { id: H.projectId, name: 'Faena Norte' } : null,
  }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({
    user: { uid: 'u-1', displayName: 'Supervisor' },
  }),
}));

vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({
    nodes: H.nodes,
  }),
}));

vi.mock('../services/firebase', () => ({
  db: {},
  collection: vi.fn(),
  query: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  serverTimestamp: vi.fn(),
  onSnapshot: vi.fn(() => () => undefined),
  handleFirestoreError: vi.fn(),
  OperationType: {
    LIST: 'list',
    CREATE: 'create',
    UPDATE: 'update',
    DELETE: 'delete',
  },
}));

vi.mock('firebase/firestore', () => ({
  updateDoc: vi.fn(),
  doc: vi.fn(),
  arrayUnion: vi.fn(),
  arrayRemove: vi.fn(),
  deleteDoc: vi.fn(),
}));

import { MuralDinamico } from './MuralDinamico';

function makeNode(overrides: Partial<RiskNode> & Pick<RiskNode, 'id' | 'title' | 'type'>): RiskNode {
  return {
    description: 'desc',
    tags: [],
    metadata: {},
    connections: [],
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    projectId: 'proj-1',
    ...overrides,
  };
}

describe('MuralDinamico — tactical ZK signals receiver', () => {
  beforeEach(() => {
    H.projectId = 'proj-1';
    H.nodes = [];
  });

  it('renders tactical canonical ZK signals for the selected project and filters out unrelated or cross-project nodes', () => {
    H.nodes = [
      makeNode({
        id: 'n-cphs',
        title: 'Comunicado CPHS semana 52',
        type: NodeType.DOCUMENT,
        metadata: { canonicalKind: 'comunicado-cphs' },
        updatedAt: '2026-12-29T12:00:00.000Z',
      }),
      makeNode({
        id: 'n-lesson',
        title: 'Lección aprendida grúa torre',
        type: NodeType.LESSON_LEARNED,
        metadata: { canonicalKind: 'lessons-learned-published' },
        updatedAt: '2026-12-29T11:00:00.000Z',
      }),
      makeNode({
        id: 'n-stop',
        title: 'Paralización sector sur',
        type: NodeType.EMERGENCY,
        metadata: { canonicalKind: 'orden-paralizacion' },
        updatedAt: '2026-12-29T10:00:00.000Z',
      }),
      makeNode({
        id: 'n-unrelated',
        title: 'Inspección rutinaria bodega',
        type: NodeType.INSPECTION,
        metadata: { canonicalKind: 'inspection-area' },
      }),
      makeNode({
        id: 'n-other-proj',
        title: 'Comunicado de otro proyecto',
        type: NodeType.DOCUMENT,
        projectId: 'proj-2',
        metadata: { canonicalKind: 'comunicado-cphs' },
      }),
    ];

    render(<MuralDinamico />);

    const panel = screen.getByTestId('mural-zk-signals');
    expect(panel).toBeTruthy();
    expect(screen.getByText('Comunicado CPHS semana 52')).toBeTruthy();
    expect(screen.getByText('comunicado-cphs')).toBeTruthy();
    expect(screen.getByText('Lección aprendida grúa torre')).toBeTruthy();
    expect(screen.getByText('lessons-learned-published')).toBeTruthy();
    expect(screen.getByText('Paralización sector sur')).toBeTruthy();
    expect(screen.getByText('orden-paralizacion')).toBeTruthy();
    expect(screen.queryByText('Inspección rutinaria bodega')).toBeNull();
    expect(screen.queryByText('Comunicado de otro proyecto')).toBeNull();
  });

  it('omits the ZK signals strip when there are no tactical signals for the selected project', () => {
    H.nodes = [
      makeNode({
        id: 'n-plain',
        title: 'Riesgo menor',
        type: NodeType.RISK,
        metadata: { canonicalKind: 'hydrant-alert' },
      }),
    ];

    render(<MuralDinamico />);

    expect(screen.queryByTestId('mural-zk-signals')).toBeNull();
  });
});

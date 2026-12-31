// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NodeType, type RiskNode } from '../types';
import type { SiteBookEntry } from '../services/siteBook/siteBookService';

const H = vi.hoisted(() => ({
  selectedProject: { id: 'p1', name: 'Faena Norte' } as { id: string; name: string } | null,
  user: { uid: 'u1' } as { uid: string } | null,
  zkNodes: [] as RiskNode[],
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: H.selectedProject }),
}));
vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: H.user }),
}));
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: H.zkNodes }),
}));
vi.mock('../services/siteBook/siteBookStore', () => ({
  subscribeSiteBookEntries: (_pid: string, cb: (list: SiteBookEntry[]) => void) => {
    cb([]);
    return () => {};
  },
}));
vi.mock('../components/siteBook/NewEntryForm', () => ({
  NewEntryForm: () => <div data-testid="new-entry-form" />,
}));
vi.mock('../components/siteBook/SiteBookViewer', () => ({
  SiteBookViewer: () => <div data-testid="site-book-viewer" />,
}));
vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: vi.fn(async () => 'Bearer test-token'),
}));
vi.mock('../utils/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : _k,
  }),
}));

import { SiteBook, summarizeSiteBookZkNodes } from './SiteBook';

function makeSiteBookZkNode(
  id: string,
  projectId: string,
  canonicalKind: string,
  useSourceType = false,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.ASSET,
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
  H.user = { uid: 'u1' };
  H.zkNodes = [];
});

afterEach(() => cleanup());

describe('<SiteBook /> ZK summary receiver', () => {
  it('hides site-book-zk-summary when there are no matching ZK nodes', () => {
    H.zkNodes = [makeSiteBookZkNode('n-other', 'p1', 'near-miss')];
    render(<SiteBook />);
    expect(screen.queryByTestId('site-book-zk-summary')).toBeNull();
  });

  it('renders site-book-zk-summary isolated to the selected project', () => {
    H.zkNodes = [
      makeSiteBookZkNode('s1', 'p1', 'site-zona-explosion-atex'),
      makeSiteBookZkNode('s2', 'p1', 'site-bodega', true),
      makeSiteBookZkNode('e1', 'p1', 'libro-obras-entry'),
      makeSiteBookZkNode('x1', 'p2', 'site-faena'),
    ];
    render(<SiteBook />);
    const strip = screen.getByTestId('site-book-zk-summary');
    expect(strip.textContent).toContain('Zonas/Anclas: 2');
    expect(strip.textContent).toContain('Asientos indexados: 1');
  });
});

describe('summarizeSiteBookZkNodes', () => {
  it('returns zeros when projectId is missing and ignores unrelated kinds', () => {
    const nodes = [
      makeSiteBookZkNode('s1', 'p1', 'site-faena'),
      makeSiteBookZkNode('u1', 'p1', 'permit-issued'),
    ];
    expect(summarizeSiteBookZkNodes(nodes, null)).toEqual({
      topologyAnchors: 0,
      logEntries: 0,
      total: 0,
    });
    expect(summarizeSiteBookZkNodes(nodes, 'p1')).toEqual({
      topologyAnchors: 1,
      logEntries: 0,
      total: 1,
    });
  });
});

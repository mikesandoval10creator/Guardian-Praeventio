// @vitest-environment jsdom
//
// WP-U3 + Audit-P46 (ticket 43aaa66d-73fe-81c1-afb7-c8c2f73b70f6):
//   - Preserves selectCompletedTrainings unit tests (no fabrication).
//   - Verifies PortableCurriculum calls /api/curriculum/claims with `apiAuthHeader()`
//     (`Bearer ...`, never raw `getIdToken()`), skips fetch when offline with an
//     honest notice, and aborts in-flight requests on unmount via AbortController.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  user: { uid: 'u-curr-1', displayName: 'Ana Torres', email: 'ana@faena.cl' } as {
    uid: string;
    displayName?: string;
    email?: string;
  } | null,
  isOnline: true,
  apiAuthHeader: vi.fn(async () => 'Bearer tok-abc'),
}));

vi.mock('../services/firebase', () => ({ auth: {}, db: {} }));
vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
  }),
}));
vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: { children?: React.ReactNode }) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
  };
});
vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: mocks.user }),
}));
vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mocks.isOnline,
}));
vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: () => mocks.apiAuthHeader(),
}));
vi.mock('../components/curriculum/ClaimForm', () => ({
  ClaimForm: () => null,
}));
vi.mock('../components/curriculum/ClaimStatus', () => ({
  ClaimStatus: ({ claim }: { claim: { id: string; claim?: string } }) =>
    React.createElement('div', { 'data-testid': `claim-status-${claim.id}` }, claim.claim ?? claim.id),
}));
vi.mock('../utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('firebase/firestore', () => ({
  collection: vi.fn(),
  doc: vi.fn(),
  getDoc: vi.fn(async () => ({ data: () => ({}) })),
  getDocs: vi.fn(async () => ({ docs: [] })),
  limit: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
}));

import { PortableCurriculum, selectCompletedTrainings } from './PortableCurriculum';
import type { CurriculumHistoryEvent } from '../services/curriculum/historyAggregator';

function ev(over: Partial<CurriculumHistoryEvent> & { action: string }): CurriculumHistoryEvent {
  return { timestamp: '2026-05-10T12:00:00Z', ...over } as unknown as CurriculumHistoryEvent;
}

describe('selectCompletedTrainings — real completed-training rows (no fabrication)', () => {
  it('returns empty when there are no training.*.completed events', () => {
    expect(
      selectCompletedTrainings([ev({ action: 'safety.iper.created' }), ev({ action: 'gamification.badge' })]),
    ).toEqual([]);
  });

  it('includes ONLY training.*.completed events, excluding other modules', () => {
    const rows = selectCompletedTrainings([
      ev({ action: 'training.altura.completed' }),
      ev({ action: 'safety.report.created' }),
      ev({ action: 'training.confined-space.completed' }),
      ev({ action: 'training.altura.started' }), // not completed → excluded
    ]);
    expect(rows.map((r) => r.label)).toEqual(['altura', 'confined space']);
  });

  it('prefers a real details.title over the humanized course id', () => {
    const rows = selectCompletedTrainings([
      ev({ action: 'training.x.completed', details: { title: 'Trabajo en Altura DS 594' } as any }),
    ]);
    expect(rows[0].label).toBe('Trabajo en Altura DS 594');
  });

  it('carries the formatted date and a stable key', () => {
    const rows = selectCompletedTrainings([
      ev({ action: 'training.loto.completed', timestamp: '2026-05-10T12:00:00Z' }),
    ]);
    expect(rows[0].date).not.toBe('');
    expect(rows[0].key).toContain('training.loto.completed');
  });
});

describe('<PortableCurriculum /> — Audit-P46 apiAuthHeader, offline guard & AbortController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user = { uid: 'u-curr-1', displayName: 'Ana Torres', email: 'ana@faena.cl' };
    mocks.isOnline = true;
    mocks.apiAuthHeader.mockResolvedValue('Bearer tok-abc');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('fetches /api/curriculum/claims with apiAuthHeader() Bearer token (never raw getIdToken) and renders profile', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ claims: [{ id: 'c1', claim: 'Operador grúa 5 años' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<PortableCurriculum />);

    expect(screen.getByText('Ana Torres')).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/curriculum/claims',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer tok-abc' }),
          signal: expect.any(AbortSignal),
        }),
      );
    });

    expect(await screen.findByTestId('claim-status-c1')).toBeInTheDocument();
  });

  it('skips /api/curriculum/claims fetch and renders honest offline notice when offline', async () => {
    mocks.isOnline = false;
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ claims: [] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<PortableCurriculum />);

    expect(screen.getByTestId('curriculum-offline-notice')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('aborts in-flight claims request on unmount via AbortController', async () => {
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal('fetch', fetchMock);

    const { unmount } = render(<PortableCurriculum />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });
});

// @vitest-environment jsdom
//
// Audit-2026-12-22 — ProcessDetailModal Idempotency-Key contract tests.
// Mirrors the StartProcessModal.test.tsx harness.

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Process } from '../../types/organic';

vi.mock('firebase/firestore', () => ({
  collection: vi.fn(() => ({})),
  query: vi.fn(() => ({})),
  where: vi.fn(() => ({})),
  onSnapshot: vi.fn(() => () => {}),
}));

vi.mock('../../services/firebase', () => ({
  auth: { currentUser: { getIdToken: async () => 'fake-token' } },
  db: {},
}));

vi.mock('../../services/analytics', () => ({
  analytics: { track: vi.fn() },
}));

vi.mock('./CloseProcessModal', () => ({
  CloseProcessModal: () => null,
}));

vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: any) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
    AnimatePresence: ({ children }: any) => children,
  };
});

import { ProcessDetailModal } from './ProcessDetailModal';

const UUID_OR_FALLBACK_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|fallback-.+)$/i;

const activeProcess: Process = {
  id: 'proc-99',
  crewId: 'crew-1',
  projectId: 'proj-1',
  type: 'soldadura',
  name: 'Soldadura viga',
  description: '',
  startedAt: new Date().toISOString(),
  endedAt: null,
  plannedEndDate: null,
  status: 'active',
  complianceScore: 100,
  incidentsDuringProcess: 0,
  alertsResponded: 0,
  xpAwardedAtClose: null,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ProcessDetailModal', () => {
  it('POST /api/processes/:id/status sends Idempotency-Key, reuses on retry after error, and rotates after success', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'boom' }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, status: 'paused' }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, status: 'active' }) } as any);
    globalThis.fetch = fetchMock;

    const { rerender } = render(
      <ProcessDetailModal isOpen={true} process={activeProcess} onClose={() => {}} />
    );

    fireEvent.click(screen.getByRole('button', { name: /pausar/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    // Retry pausing — MUST reuse the exact same Idempotency-Key.
    fireEvent.click(screen.getByRole('button', { name: /pausar/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const key1 = (fetchMock.mock.calls[0]![1] as any).headers['Idempotency-Key'];
    const key2 = (fetchMock.mock.calls[1]![1] as any).headers['Idempotency-Key'];
    expect(key1).toMatch(UUID_OR_FALLBACK_RE);
    expect(key2).toBe(key1);

    // Subsequent transition (resume) after success — MUST use a fresh key.
    rerender(
      <ProcessDetailModal
        isOpen={true}
        process={{ ...activeProcess, status: 'paused' }}
        onClose={() => {}}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /reanudar/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    const key3 = (fetchMock.mock.calls[2]![1] as any).headers['Idempotency-Key'];
    expect(key3).toMatch(UUID_OR_FALLBACK_RE);
    expect(key3).not.toBe(key1);
  });
});

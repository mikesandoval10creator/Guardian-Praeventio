// @vitest-environment jsdom
//
// Sprint 20 — Bucket D — CloseProcessModal integration tests.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Process } from '../../types/organic';

// ─── Mocks ─────────────────────────────────────────────────────────────────

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, fb?: string) => fb ?? _k }),
}));

vi.mock('../../services/firebase', () => ({
  auth: { currentUser: { getIdToken: async () => 'fake-token' } },
  db: {},
}));

// canvas-confetti throws in jsdom; just stub it.
vi.mock('canvas-confetti', () => ({
  default: vi.fn(),
}));

vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: any) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
    AnimatePresence: ({ children }: any) => children,
  };
});

import { CloseProcessModal, computeAutoCompliance } from './CloseProcessModal';

const UUID_OR_FALLBACK_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|fallback-.+)$/i;

const baseProcess: Process = {
  id: 'proc-1',
  crewId: 'crew-1',
  projectId: 'proj-1',
  type: 'concreto',
  name: 'Hormigonado losa',
  description: '',
  startedAt: new Date().toISOString(),
  endedAt: null,
  plannedEndDate: null,
  status: 'active',
  complianceScore: 100,
  incidentsDuringProcess: 0,
  alertsResponded: 2,
  xpAwardedAtClose: null,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CloseProcessModal', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async () =>
      ({ ok: true, json: async () => ({ xpAwarded: 110 }) }) as any
    );
  });

  it('renders process name + auto compliance + XP preview', () => {
    render(
      <CloseProcessModal isOpen={true} process={baseProcess} onClose={() => {}} />
    );
    expect(screen.getByText(/Hormigonado losa/)).toBeInTheDocument();
    // Auto compliance for 0 incidentes + 2 alertas = min(100, 100+10) = 100.
    expect(screen.getByText(/100\s*\/\s*100/)).toBeInTheDocument();
    // XP preview line.
    expect(screen.getByText(/XP estimado/i)).toBeInTheDocument();
  });

  it('happy-path: POSTs to /api/processes/:id/close and fires onClosed + onClose', async () => {
    const onClosed = vi.fn();
    const onClose = vi.fn();
    render(
      <CloseProcessModal
        isOpen={true}
        process={baseProcess}
        onClose={onClose}
        onClosed={onClosed}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /cerrar y celebrar/i }));
    await waitFor(() => expect(onClosed).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/processes/proc-1/close',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('surfaces server error and stays open', async () => {
    globalThis.fetch = vi.fn(async () =>
      ({ ok: false, status: 409, json: async () => ({ error: 'already terminal' }) }) as any
    );
    const onClose = vi.fn();
    render(
      <CloseProcessModal isOpen={true} process={baseProcess} onClose={onClose} />
    );
    fireEvent.click(screen.getByRole('button', { name: /cerrar y celebrar/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/No pudimos completar la acción/i);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('computeAutoCompliance subtracts incidentes and adds alertas (clamped)', () => {
    expect(computeAutoCompliance({ incidentsDuringProcess: 0, alertsResponded: 0 })).toBe(100);
    expect(computeAutoCompliance({ incidentsDuringProcess: 10, alertsResponded: 0 })).toBe(50);
    expect(computeAutoCompliance({ incidentsDuringProcess: 30, alertsResponded: 0 })).toBe(0); // clamp
    expect(computeAutoCompliance({ incidentsDuringProcess: 0, alertsResponded: 50 })).toBe(100); // clamp top
  });

  it('sends Idempotency-Key, reuses it on retry after error, and rotates after reopen', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ xpAwarded: 110 }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ xpAwarded: 110 }) } as any);
    globalThis.fetch = fetchMock;

    const { rerender } = render(
      <CloseProcessModal isOpen={true} process={baseProcess} onClose={() => {}} />
    );

    fireEvent.click(screen.getByRole('button', { name: /cerrar y celebrar/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    // Retry after 503 — same key.
    fireEvent.click(screen.getByRole('button', { name: /cerrar y celebrar/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const key1 = (fetchMock.mock.calls[0]![1] as any).headers['Idempotency-Key'];
    const key2 = (fetchMock.mock.calls[1]![1] as any).headers['Idempotency-Key'];
    expect(key1).toMatch(UUID_OR_FALLBACK_RE);
    expect(key2).toBe(key1);

    // Reopen for a new attempt — fresh key.
    rerender(<CloseProcessModal isOpen={false} process={baseProcess} onClose={() => {}} />);
    rerender(<CloseProcessModal isOpen={true} process={baseProcess} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /cerrar y celebrar/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    const key3 = (fetchMock.mock.calls[2]![1] as any).headers['Idempotency-Key'];
    expect(key3).toMatch(UUID_OR_FALLBACK_RE);
    expect(key3).not.toBe(key1);
  });
});

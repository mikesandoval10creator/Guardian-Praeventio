// @vitest-environment jsdom
//
// Audit-2026-12-22 — CreateCrewModal Idempotency-Key contract tests.
// Mirrors the StartProcessModal.test.tsx harness.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, fb?: string) => fb ?? _k }),
}));

vi.mock('../../services/firebase', () => ({
  auth: { currentUser: { getIdToken: async () => 'fake-token' } },
  db: {},
}));

vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: any) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
    AnimatePresence: ({ children }: any) => children,
  };
});

import { CreateCrewModal } from './CreateCrewModal';

const UUID_OR_FALLBACK_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|fallback-.+)$/i;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CreateCrewModal', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async () =>
      ({ ok: true, json: async () => ({ id: 'crew-123' }) }) as any
    );
  });

  it('POST /api/crews sends Idempotency-Key (UUID from randomId) and calls onCreated + onClose', async () => {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(
      <CreateCrewModal
        isOpen={true}
        projectId="proj-1"
        onClose={onClose}
        onCreated={onCreated}
      />
    );
    fireEvent.change(screen.getByPlaceholderText(/Cuadrilla A/i), {
      target: { value: 'Cuadrilla Norte' },
    });
    fireEvent.click(screen.getByRole('button', { name: /crear cuadrilla/i }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('crew-123'));
    expect(onClose).toHaveBeenCalled();

    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/crews',
      expect.objectContaining({ method: 'POST' })
    );
    const headers = (fetchMock.mock.calls[0]![1] as any).headers;
    expect(headers['Idempotency-Key']).toMatch(UUID_OR_FALLBACK_RE);
  });

  it('reuses the exact same Idempotency-Key on retry after network/HTTP failure and rotates after reopen', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'crew-1' }) } as any)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'crew-2' }) } as any);
    globalThis.fetch = fetchMock;

    const { rerender } = render(
      <CreateCrewModal isOpen={true} projectId="proj-1" onClose={() => {}} />
    );

    fireEvent.change(screen.getByPlaceholderText(/Cuadrilla A/i), {
      target: { value: 'Cuadrilla Retry' },
    });
    fireEvent.click(screen.getByRole('button', { name: /crear cuadrilla/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    // Retry after failure — MUST send the exact same Idempotency-Key.
    fireEvent.click(screen.getByRole('button', { name: /crear cuadrilla/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const key1 = (fetchMock.mock.calls[0]![1] as any).headers['Idempotency-Key'];
    const key2 = (fetchMock.mock.calls[1]![1] as any).headers['Idempotency-Key'];
    expect(key1).toMatch(UUID_OR_FALLBACK_RE);
    expect(key2).toBe(key1);

    // Close and reopen for a new attempt — MUST generate a new key.
    rerender(<CreateCrewModal isOpen={false} projectId="proj-1" onClose={() => {}} />);
    rerender(<CreateCrewModal isOpen={true} projectId="proj-1" onClose={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText(/Cuadrilla A/i), {
      target: { value: 'Cuadrilla Nueva' },
    });
    fireEvent.click(screen.getByRole('button', { name: /crear cuadrilla/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    const key3 = (fetchMock.mock.calls[2]![1] as any).headers['Idempotency-Key'];
    expect(key3).toMatch(UUID_OR_FALLBACK_RE);
    expect(key3).not.toBe(key1);
  });
});

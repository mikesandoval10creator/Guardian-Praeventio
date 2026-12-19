// @vitest-environment jsdom
//
// Settings admin WebAuthn Recovery UI ratchet (P1 ticket
// 39baa66d-73fe-81b1-82e7-f1db3d56d9d4 + P58 ConfirmDialog migration).
//
// Pins that the admin tab exposes a "Revocar Llaves WebAuthn" button
// that opens the accessible ConfirmDialog and, when confirmed, calls
// POST /api/admin/webauthn/revoke with { targetUid }.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import React from 'react';
import { ConfirmDialog } from '../components/shared/ConfirmDialog';

vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: { children?: React.ReactNode }) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, opts?: Record<string, unknown>) => {
      const base =
        typeof fallback === 'string'
          ? fallback
          : fallback && typeof fallback === 'object' && 'defaultValue' in (fallback as Record<string, unknown>)
            ? String((fallback as { defaultValue: unknown }).defaultValue)
            : key;
      let out = String(base);
      const interp =
        opts && typeof opts === 'object'
          ? opts
          : fallback && typeof fallback === 'object'
            ? (fallback as Record<string, unknown>)
            : undefined;
      if (interp) {
        for (const [k, v] of Object.entries(interp)) out = out.replace(`{{${k}}}`, String(v));
      }
      return out;
    },
  }),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeaderOrThrow: async () => 'Bearer test-token',
}));

afterEach(() => {
  cleanup();
});

/**
 * Mirrors the relevant portion of Settings.tsx's admin tab — the
 * WebAuthn Recovery button + accessible ConfirmDialog + fetch handler.
 */
function AdminWebauthnRevokeHarness({ uid }: { uid: string }) {
  const [status, setStatus] = React.useState<string | null>(null);
  const [pendingUid, setPendingUid] = React.useState<string | null>(null);

  const runRevoke = async (targetUid: string) => {
    setStatus('Revocando llaves...');
    try {
      const { apiAuthHeaderOrThrow } = await import('../lib/apiAuth');
      const authHeader = await apiAuthHeaderOrThrow();
      const res = await fetch('/api/admin/webauthn/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authHeader },
        body: JSON.stringify({ targetUid }),
      });
      const data = await res.json();
      setStatus(
        res.ok
          ? `Llaves revocadas: ${data.revoked ?? 0}`
          : `Error: ${data.error}`,
      );
    } catch {
      setStatus('Error de red');
    }
  };

  return (
    <div>
      <button
        type="button"
        data-testid="admin-webauthn-revoke"
        disabled={!uid.trim()}
        onClick={() => {
          const u = uid.trim();
          if (u) setPendingUid(u);
        }}
      >
        Revocar Llaves WebAuthn
      </button>
      <ConfirmDialog
        isOpen={pendingUid !== null}
        danger
        title="Recuperación WebAuthn"
        message={`Revocar WebAuthn de ${pendingUid ?? ''}?`}
        confirmLabel="Revocar Llaves WebAuthn"
        cancelLabel="Cancelar"
        onConfirm={() => {
          const target = pendingUid;
          setPendingUid(null);
          if (target) void runRevoke(target);
        }}
        onCancel={() => setPendingUid(null)}
      />
      {status && (
        <p role="status" aria-live="polite">
          {status}
        </p>
      )}
    </div>
  );
}

describe('Admin → WebAuthn Recovery wire-up', () => {
  it('calls POST /api/admin/webauthn/revoke with { targetUid } and shows success feedback', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ success: true, revoked: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminWebauthnRevokeHarness uid="worker-victim-9" />);

    fireEvent.click(screen.getByTestId('admin-webauthn-revoke'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [calledUrl, calledInit] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe('/api/admin/webauthn/revoke');
    expect(calledInit?.method).toBe('POST');
    expect(JSON.parse(String(calledInit?.body))).toEqual({
      targetUid: 'worker-victim-9',
    });
    const headers = (calledInit?.headers as Record<string, string>) ?? {};
    expect(headers['Authorization']).toBe('Bearer test-token');

    await waitFor(() => {
      expect(screen.getByText(/Llaves revocadas: 2/i)).toBeInTheDocument();
    });

    vi.unstubAllGlobals();
  });

  it('surfaces the server-side error verbatim in the status line', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ error: 'Forbidden: Requires admin role' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminWebauthnRevokeHarness uid="attacker-uid" />);

    fireEvent.click(screen.getByTestId('admin-webauthn-revoke'));
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

    await waitFor(() => {
      expect(screen.getByText(/Forbidden: Requires admin role/)).toBeInTheDocument();
    });

    vi.unstubAllGlobals();
  });

  it('cancels the action when the operator clicks "Cancel" in the confirm dialog', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminWebauthnRevokeHarness uid="worker-9" />);

    fireEvent.click(screen.getByTestId('admin-webauthn-revoke'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));

    // Dialog closes, fetch must NOT be called; operator cancelled.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();

    vi.unstubAllGlobals();
  });
});

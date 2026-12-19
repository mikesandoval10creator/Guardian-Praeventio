// @vitest-environment jsdom
//
// Two users on one shared device (a faena kiosk, a borrowed phone) must never
// see each other's MFA enrollment. Since the TOTP enrollment moved to the
// server (`/api/account/mfa/status`, ticket 39baa66d-73fe-819d-b184-c20e9a45cfbb),
// the per-user scoping is enforced by the server: the component must ask the
// API for the *current* uid's status on mount and on every user switch, and
// never hold a previous user's enrollment in component state.
//
// Replaces the old `encryptedKvStore` version of this suite (the local store is
// no longer the source of truth).

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : _k,
  }),
}));

vi.mock('qrcode.react', () => ({
  QRCodeCanvas: () => React.createElement('div', { 'data-testid': 'qr' }),
}));

// No local KV store may be read or written for enrollment anymore.
const kvCalls = vi.hoisted(() => ({ get: 0, set: 0, del: 0 }));
vi.mock('../services/security/encryptedKvStore', () => ({
  getEncrypted: vi.fn(async () => {
    kvCalls.get += 1;
    return null;
  }),
  setEncrypted: vi.fn(async () => {
    kvCalls.set += 1;
  }),
  deleteEncrypted: vi.fn(async () => {
    kvCalls.del += 1;
  }),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: vi.fn(async () => 'Bearer test-token'),
}));

let userRef: { uid: string; email: string } | null = null;
vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: userRef }),
}));

import { SecurityShield } from './SecurityShield';

const ALICE = { uid: 'uid-alice', email: 'alice@faena.cl' };
const BOB = { uid: 'uid-bob', email: 'bob@faena.cl' };

type StatusBody = {
  enrolled: boolean;
  enrolledAtIso: string | null;
  recoveryCodesRemaining: number;
  recoveryCodesTotal: number;
};

const ENROLLED_ALICE: StatusBody = {
  enrolled: true,
  enrolledAtIso: '2026-07-16T00:00:00.000Z',
  recoveryCodesRemaining: 2,
  recoveryCodesTotal: 10,
};
const NOT_ENROLLED: StatusBody = {
  enrolled: false,
  enrolledAtIso: null,
  recoveryCodesRemaining: 0,
  recoveryCodesTotal: 0,
};

const byUser: Record<string, StatusBody> = {
  [ALICE.uid]: ENROLLED_ALICE,
  [BOB.uid]: NOT_ENROLLED,
};

let statusCalls: Array<{ uid: string | null }> = [];

function installFetch() {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/account/mfa/status') {
      statusCalls.push({ uid: userRef?.uid ?? null });
      const body = userRef ? byUser[userRef.uid] ?? NOT_ENROLLED : NOT_ENROLLED;
      return { ok: true, json: async () => body };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** The enrolled view is the one that reveals recovery codes + the disable button. */
async function expectNotEnrolled() {
  await waitFor(() =>
    expect(screen.getByTestId('mfa-start-enrollment')).toBeInTheDocument(),
  );
  expect(screen.queryByTestId('mfa-disable')).toBeNull();
  expect(screen.getByTestId('mfa-status-badge')).toHaveTextContent(/Inactiva/i);
}

describe('SecurityShield — TOTP enrollment is scoped per user (server)', () => {
  beforeEach(() => {
    statusCalls = [];
    kvCalls.get = 0;
    kvCalls.set = 0;
    kvCalls.del = 0;
    userRef = ALICE;
    installFetch();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('el dueño ve su propio enrolamiento', async () => {
    render(<SecurityShield />);

    await waitFor(() =>
      expect(screen.getByTestId('mfa-disable')).toBeInTheDocument(),
    );
    expect(screen.getByTestId('mfa-status-badge')).toHaveTextContent(/Activa/i);
    expect(statusCalls).toEqual([{ uid: ALICE.uid }]);
  });

  it('otro usuario en el mismo dispositivo NO ve el TOTP ajeno', async () => {
    userRef = BOB;
    render(<SecurityShield />);

    await expectNotEnrolled();
    expect(statusCalls).toEqual([{ uid: BOB.uid }]);
  });

  it('cambiar de usuario re-consulta el status y no conserva el enrolamiento anterior', async () => {
    const { rerender } = render(<SecurityShield />);
    await waitFor(() =>
      expect(screen.getByTestId('mfa-disable')).toBeInTheDocument(),
    );

    userRef = BOB;
    rerender(<SecurityShield />);

    await expectNotEnrolled();
    expect(statusCalls.map((c) => c.uid)).toEqual([ALICE.uid, BOB.uid]);
  });

  it('sin sesión no consulta el status ni muestra enrolamiento', async () => {
    userRef = null;
    render(<SecurityShield />);

    await waitFor(() =>
      expect(screen.getByTestId('mfa-start-enrollment')).toBeInTheDocument(),
    );
    expect(statusCalls).toEqual([]);
    expect(screen.queryByTestId('mfa-disable')).toBeNull();
  });

  it('nunca lee ni escribe el almacenamiento local cifrado para el enrolamiento', async () => {
    render(<SecurityShield />);
    await waitFor(() =>
      expect(screen.getByTestId('mfa-disable')).toBeInTheDocument(),
    );

    expect(kvCalls).toEqual({ get: 0, set: 0, del: 0 });
  });
});

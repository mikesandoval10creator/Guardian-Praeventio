// @vitest-environment jsdom
//
// SECURITY test for the login biometric STEP-UP path (F4) and server-authoritative
// TOTP MFA step (ticket 39baa66d-73fe-819d-b184-c20e9a45cfbb).
// Contract under test:
//   - A login biometric is only honored when the server CRYPTOGRAPHICALLY
//     verifies the WebAuthn assertion (useBiometricAuth authenticate(_, 'login') → true).
//   - When the user's ID token carries `mfaEnrolled: true` without a fresh `mfaAt`,
//     Login MUST hold on the 6-digit TOTP step and fail-closed (`logOut()`) if
//     `POST /api/account/mfa/verify` rejects.
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

type MockUser = {
  uid: string;
  email: string;
  getIdToken?: (forceRefresh?: boolean) => Promise<string>;
  getIdTokenResult?: () => Promise<{ claims: Record<string, unknown> }>;
};

const h = vi.hoisted(() => ({
  authenticate: vi.fn(),
  registerCredential: vi.fn(async () => ({ success: false })),
  isSupported: true,
  currentUser: { uid: 'u1', email: 'a@b.cl' } as MockUser | null,
  signInWithGoogle: vi.fn(async () => {}),
  logOut: vi.fn(async () => {}),
  apiAuthHeader: vi.fn(async () => 'Bearer test-token'),
  analyticsTrack: vi.fn(),
}));

vi.mock('../hooks/useBiometricAuth', () => ({
  useBiometricAuth: () => ({
    isSupported: h.isSupported,
    authenticate: h.authenticate,
    registerCredential: h.registerCredential,
    register: vi.fn(),
    platform: 'web',
  }),
}));
vi.mock('../services/firebase', () => ({
  signInWithGoogle: () => h.signInWithGoogle(),
  logOut: () => h.logOut(),
  auth: { get currentUser() { return h.currentUser; } },
  db: {},
}));
vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: () => h.apiAuthHeader(),
}));
vi.mock('firebase/firestore', () => ({
  doc: vi.fn(() => ({})),
  getDoc: vi.fn(async () => ({ exists: () => true })),
}));
vi.mock('../services/analytics', () => ({
  analytics: { track: (...args: unknown[]) => h.analyticsTrack(...args) },
  userIdHash: vi.fn(async () => 'hash'),
}));
vi.mock('../hooks/useOnlineStatus', () => ({ useOnlineStatus: () => true }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));
vi.mock('react-router-dom', () => ({
  Link: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));
vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: any) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
    AnimatePresence: ({ children }: any) => children,
  };
});

import Login from './Login';

beforeEach(() => {
  h.authenticate.mockReset();
  h.registerCredential.mockReset().mockResolvedValue({ success: false });
  h.signInWithGoogle.mockReset().mockResolvedValue(undefined);
  h.logOut.mockReset().mockResolvedValue(undefined);
  h.apiAuthHeader.mockReset().mockResolvedValue('Bearer test-token');
  h.analyticsTrack.mockReset();
  h.isSupported = true;
  h.currentUser = { uid: 'u1', email: 'a@b.cl' };
  try { window.localStorage.setItem('praeventio_webauthn_enrolled', '1'); } catch { /* */ }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  try { window.localStorage.clear(); } catch { /* */ }
});

describe('Login biometric step-up — fail-closed (F4)', () => {
  it('signs out and shows an error when the server REJECTS the assertion', async () => {
    h.authenticate.mockResolvedValue(false); // server /verify said no
    render(<Login />);
    const btn = screen.getByLabelText('Usar Biometría (Face ID / Huella)');
    fireEvent.click(btn);
    await waitFor(() => {
      // The biometric was actually demanded with the sensitive 'login' purpose.
      expect(h.authenticate).toHaveBeenCalledWith(expect.any(String), 'login');
      // Fail-closed: the session was torn down.
      expect(h.logOut).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('keeps the session when the server VERIFIES the assertion', async () => {
    h.authenticate.mockResolvedValue(true);
    render(<Login />);
    fireEvent.click(screen.getByLabelText('Usar Biometría (Face ID / Huella)'));
    await waitFor(() => {
      expect(h.authenticate).toHaveBeenCalledWith(expect.any(String), 'login');
    });
    expect(h.logOut).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('hides the biometric button when no server credential is enrolled', () => {
    try { window.localStorage.removeItem('praeventio_webauthn_enrolled'); } catch { /* */ }
    render(<Login />);
    expect(screen.queryByLabelText('Usar Biometría (Face ID / Huella)')).toBeNull();
  });
});

describe('Login server-authoritative TOTP MFA step', () => {
  it('prompts for 6-digit TOTP code when mfaEnrolled=true without mfaAt, and calls logOut() on failed verify', async () => {
    try { window.localStorage.removeItem('praeventio_webauthn_enrolled'); } catch { /* */ }
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: 'mfa_invalid_code' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    h.currentUser = {
      uid: 'u-mfa',
      email: 'mfa@b.cl',
      getIdToken: vi.fn(async () => 'refreshed-tok'),
      getIdTokenResult: vi.fn(async () => ({
        claims: { mfaEnrolled: true },
      })),
    };

    render(<Login />);
    fireEvent.click(screen.getByLabelText('Iniciar con Google'));

    await waitFor(() => {
      expect(screen.getByTestId('login-mfa-step')).toBeTruthy();
    });
    // Must not have completed login analytics before MFA verification.
    expect(h.analyticsTrack).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('login-mfa-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('login-mfa-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/account/mfa/verify',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(h.logOut).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('refreshes token and tracks mfa_used: true when TOTP verify succeeds', async () => {
    try { window.localStorage.removeItem('praeventio_webauthn_enrolled'); } catch { /* */ }
    const getIdToken = vi.fn(async () => 'refreshed-tok');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, mfaAt: Date.now() }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    h.currentUser = {
      uid: 'u-mfa',
      email: 'mfa@b.cl',
      getIdToken,
      getIdTokenResult: vi.fn(async () => ({
        claims: { mfaEnrolled: true },
      })),
    };

    render(<Login />);
    fireEvent.click(screen.getByLabelText('Iniciar con Google'));

    await waitFor(() => {
      expect(screen.getByTestId('login-mfa-step')).toBeTruthy();
    });

    fireEvent.change(screen.getByTestId('login-mfa-code-input'), {
      target: { value: '654321' },
    });
    fireEvent.click(screen.getByTestId('login-mfa-submit'));

    await waitFor(() => {
      expect(getIdToken).toHaveBeenCalledWith(true);
      expect(h.analyticsTrack).toHaveBeenCalledWith('auth.user.signed_in', {
        provider: 'google',
        mfa_used: true,
      });
    });
    expect(h.logOut).not.toHaveBeenCalled();
  });
});

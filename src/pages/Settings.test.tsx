// @vitest-environment jsdom
//
// P1 [Seguridad/UX] — Settings real-component tests
// (ticket 43aaa66d-73fe-81b9-b4e0-c8d68046d477).
//
// Verifies:
//   (a) "Cambiar Contraseña" calls Firebase `sendPasswordResetEmail(auth, email)`
//       and ONLY shows the success toast AFTER the promise resolves.
//   (b) Rejection of `sendPasswordResetEmail` surfaces a humanized error toast
//       and NEVER shows a success toast.
//   (c) Accounts without the `'password'` provider (Google/SSO) have the button
//       disabled with an honest hint and 0 calls.
//   (d) Offline state disables the button and makes 0 calls.
//   (e) Admin WebAuthn revoke opens accessible `ConfirmDialog` (no window.confirm).

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type MockUser = {
  uid: string;
  email: string | null;
  displayName?: string | null;
  providerData?: Array<{ providerId: string }>;
};

const mocks = vi.hoisted(() => ({
  user: {
    uid: 'u-pass-1',
    email: 'ana@x.cl',
    displayName: 'Ana',
    providerData: [{ providerId: 'password' }],
  } as MockUser | null,
  isAdmin: false,
  isOnline: true,
  addNotification: vi.fn(),
  navigate: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  auth: { __brand: 'mock-auth' },
  apiAuthHeaderOrThrow: vi.fn(async () => 'Bearer admin-tok'),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, opts?: Record<string, unknown>) => {
      let out = typeof fallback === 'string' ? fallback : key;
      if (opts && typeof opts === 'object') {
        for (const [k, v] of Object.entries(opts)) {
          out = out.replace(`{{${k}}}`, String(v));
        }
      }
      return out;
    },
    i18n: { language: 'es', changeLanguage: vi.fn() },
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

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock('firebase/auth', () => ({
  sendPasswordResetEmail: (...args: unknown[]) => mocks.sendPasswordResetEmail(...args),
}));

vi.mock('firebase/firestore', () => ({
  doc: vi.fn(() => ({})),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => ({}) })),
  updateDoc: vi.fn(async () => undefined),
}));

vi.mock('../services/firebase', () => ({
  auth: mocks.auth,
  db: {},
  logOut: vi.fn(async () => undefined),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: mocks.user, isAdmin: mocks.isAdmin }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mocks.isOnline,
}));

vi.mock('../contexts/NotificationContext', () => ({
  useNotifications: () => ({ addNotification: mocks.addNotification }),
}));

vi.mock('../hooks/usePushNotifications', () => ({
  usePushNotifications: () => ({
    notificationPermissionStatus: 'granted',
    requestPermission: vi.fn(),
  }),
}));

vi.mock('../hooks/useBiometricAuth', () => ({
  useBiometricAuth: () => ({
    authenticate: vi.fn(async () => true),
    isSupported: false,
  }),
}));

vi.mock('../hooks/useFallDetectionPreference', () => ({
  useFallDetectionPreference: () => ({
    enabled: false,
    setEnabled: vi.fn(),
    loading: false,
  }),
}));

vi.mock('../lib/e2eAuth', () => ({
  isE2EMode: () => true,
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: vi.fn(async () => 'Bearer tok'),
  apiAuthHeaderOrThrow: () => mocks.apiAuthHeaderOrThrow(),
}));

vi.mock('idb-keyval', () => ({
  get: vi.fn(async () => 'system'),
  set: vi.fn(async () => undefined),
}));

vi.mock('../utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../components/BunkerManager', () => ({ BunkerManager: () => null }));
vi.mock('../components/settings/WebAuthnKeysSection', () => ({ WebAuthnKeysSection: () => null }));
vi.mock('../components/security/KekRotationPanel', () => ({ KekRotationPanel: () => null }));
vi.mock('../components/compliance/PrivacyComplianceMatrix', () => ({ PrivacyComplianceMatrix: () => null }));
vi.mock('../components/privacy/PrivacyRegimeCard', () => ({ PrivacyRegimeCard: () => null }));
vi.mock('../components/admin/SentryTestButton', () => ({ SentryTestButton: () => null }));
vi.mock('../components/LocalePicker', () => ({ LocalePicker: () => null }));
vi.mock('../components/slm/SlmManagerScreen', () => ({ SlmManagerScreen: () => null }));
vi.mock('../components/identity/TaxIdInput', () => ({ TaxIdInput: () => null }));

import { Settings } from './Settings';

describe('Settings — P58 real password reset and accessible WebAuthn revoke confirm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user = {
      uid: 'u-pass-1',
      email: 'ana@x.cl',
      displayName: 'Ana',
      providerData: [{ providerId: 'password' }],
    };
    mocks.isAdmin = false;
    mocks.isOnline = true;
    mocks.sendPasswordResetEmail.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('(a) calls sendPasswordResetEmail(auth, email) and emits success notification ONLY after resolve', async () => {
    let resolveReset!: () => void;
    mocks.sendPasswordResetEmail.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveReset = resolve;
        }),
    );

    render(<Settings />);
    fireEvent.click(screen.getByText('Seguridad y Privacidad'));

    const btn = screen.getByTestId('settings-change-password-btn');
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);

    expect(mocks.sendPasswordResetEmail).toHaveBeenCalledWith(mocks.auth, 'ana@x.cl');
    // Must NOT emit success before the Firebase promise resolves.
    expect(mocks.addNotification).not.toHaveBeenCalled();

    resolveReset();

    await waitFor(() => {
      expect(mocks.addNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Correo Enviado',
          type: 'success',
        }),
      );
    });
  });

  it('(b) emits humanized error toast and NO success toast when sendPasswordResetEmail rejects', async () => {
    mocks.sendPasswordResetEmail.mockRejectedValueOnce(new Error('auth/too-many-requests'));

    render(<Settings />);
    fireEvent.click(screen.getByText('Seguridad y Privacidad'));
    fireEvent.click(screen.getByTestId('settings-change-password-btn'));

    await waitFor(() => {
      expect(mocks.addNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
        }),
      );
    });
    expect(mocks.addNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' }),
    );
  });

  it('(c) disables password reset button with honest SSO hint when user has no password provider', () => {
    mocks.user = {
      uid: 'u-google-1',
      email: 'ana@x.cl',
      displayName: 'Ana',
      providerData: [{ providerId: 'google.com' }],
    };

    render(<Settings />);
    fireEvent.click(screen.getByText('Seguridad y Privacidad'));

    const btn = screen.getByTestId('settings-change-password-btn');
    expect(btn).toBeDisabled();
    expect(screen.getByTestId('settings-password-sso-hint').textContent).toMatch(/Google\/SSO/i);

    fireEvent.click(btn);
    expect(mocks.sendPasswordResetEmail).not.toHaveBeenCalled();
  });

  it('(d) disables password reset button when offline and makes 0 calls', () => {
    mocks.isOnline = false;

    render(<Settings />);
    fireEvent.click(screen.getByText('Seguridad y Privacidad'));

    const btn = screen.getByTestId('settings-change-password-btn');
    expect(btn).toBeDisabled();

    fireEvent.click(btn);
    expect(mocks.sendPasswordResetEmail).not.toHaveBeenCalled();
  });

  it('(e) admin WebAuthn revoke uses accessible ConfirmDialog instead of window.confirm', async () => {
    mocks.isAdmin = true;
    const windowConfirmSpy = vi.spyOn(window, 'confirm');
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ success: true, revoked: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    try {
      render(<Settings />);
      fireEvent.click(screen.getByText('Administración de Usuarios'));

      fireEvent.change(screen.getByPlaceholderText('UID del usuario (Firebase Auth)'), {
        target: { value: 'worker-42' },
      });
      fireEvent.click(screen.getByTestId('admin-webauthn-revoke'));

      expect(windowConfirmSpy).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog')).toBeTruthy();

      // Cancel closes without calling fetch.
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));
      expect(fetchMock).not.toHaveBeenCalled();

      // Re-open and confirm → calls POST /api/admin/webauthn/revoke.
      fireEvent.click(screen.getByTestId('admin-webauthn-revoke'));
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/admin/webauthn/revoke',
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ targetUid: 'worker-42' }),
          }),
        );
      });
    } finally {
      windowConfirmSpy.mockRestore();
    }
  });
});

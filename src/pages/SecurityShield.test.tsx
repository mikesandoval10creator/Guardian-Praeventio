// @vitest-environment jsdom
//
// SecurityShield server-authoritative TOTP enrollment tests
// (ticket 39baa66d-73fe-819d-b184-c20e9a45cfbb).
// Verifies enrollment routes through `/api/account/mfa/enroll/start` and
// `/api/account/mfa/enroll/confirm` + token refresh, never local `setEncrypted`.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const mocks = vi.hoisted(() => {
  const getIdToken = vi.fn(async () => 'fresh-id-token');
  return {
    getIdToken,
    apiAuthHeader: vi.fn(async () => 'Bearer test-token'),
    setEncrypted: vi.fn(),
    // Stable identity: the component's status effect depends on `user`, so a
    // fresh object per render would re-fetch /status and reset the view.
    shieldUser: { uid: 'u-shield-1', email: 'shield@praeventio.test', getIdToken },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));

vi.mock('qrcode.react', () => ({
  QRCodeCanvas: ({ value }: { value: string }) =>
    React.createElement('canvas', { 'data-testid': 'mock-qr', 'data-value': value }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: mocks.shieldUser }),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: () => mocks.apiAuthHeader(),
}));

vi.mock('../services/security/encryptedKvStore', () => ({
  getEncrypted: vi.fn(),
  setEncrypted: (...args: unknown[]) => mocks.setEncrypted(...args),
  deleteEncrypted: vi.fn(),
}));

import { SecurityShield } from './SecurityShield';

describe('SecurityShield — server-authoritative TOTP enrollment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('calls /api/account/mfa/enroll/start and /enroll/confirm, refreshes ID token, and never calls setEncrypted', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/account/mfa/status') {
        return {
          ok: true,
          json: async () => ({
            enrolled: false,
            enrolledAtIso: null,
            recoveryCodesRemaining: 0,
            recoveryCodesTotal: 0,
          }),
        };
      }
      if (url === '/api/account/mfa/enroll/start') {
        return {
          ok: true,
          json: async () => ({
            provisioningUri: 'otpauth://totp/Praeventio:shield@praeventio.test?secret=JBSWY3DPEHPK3PXP',
            secretBase32: 'JBSWY3DPEHPK3PXP',
            recoveryCodesPlaintext: ['AAAA-BBBB', 'CCCC-DDDD'],
            expiresAtIso: new Date(Date.now() + 600_000).toISOString(),
          }),
        };
      }
      if (url === '/api/account/mfa/enroll/confirm') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            enrolledAtIso: '2026-12-19T17:00:00.000Z',
            recoveryCodesRemaining: 2,
            recoveryCodesTotal: 2,
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<SecurityShield />);

    await waitFor(() => {
      expect(screen.getByTestId('mfa-start-enrollment')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('mfa-start-enrollment'));

    await waitFor(() => {
      expect(screen.getByTestId('mfa-qr-container')).toBeTruthy();
    });
    expect(screen.getByTestId('mfa-secret-display').textContent).toContain('JBSW');

    fireEvent.change(screen.getByTestId('mfa-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('mfa-confirm-code'));

    await waitFor(() => {
      expect(screen.getByTestId('mfa-status-badge').textContent).toBe('MFA Activa');
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account/mfa/enroll/start',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account/mfa/enroll/confirm',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ code: '123456' }),
      }),
    );
    expect(mocks.getIdToken).toHaveBeenCalledWith(true);
    expect(mocks.setEncrypted).not.toHaveBeenCalled();
  });
});

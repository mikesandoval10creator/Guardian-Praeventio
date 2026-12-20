// @vitest-environment jsdom
//
// Audit-P41 (ticket 43aaa66d-73fe-8122-be8d-ed1bb82e4ba6):
// Verifies MyData hydrates ARCO requests via GET /api/compliance/data-requests,
// renders download links (`exportedToUrl`) and rejection reasons, deduplicates
// newly created requests, surfaces GET 500 errors with role="alert" (never a
// misleading empty state), and disables rights + skips GET when offline.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  user: { uid: 'u-mydata-1', email: 'ana@faena.cl' } as { uid: string; email?: string } | null,
  isOnline: true,
  apiAuthHeader: vi.fn(async () => 'Bearer test'),
  applyAnalyticsConsent: vi.fn(),
}));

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

vi.mock('../components/health/MedicalDisclaimer', () => ({
  MedicalDisclaimer: () => null,
}));

vi.mock('../services/compliance/consentSync', () => ({
  applyAnalyticsConsentToLocalStorage: (...args: unknown[]) =>
    mocks.applyAnalyticsConsent(...args),
}));

import { MyData } from './MyData';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('<MyData /> — Audit-P41 ARCO history, error handling & offline mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user = { uid: 'u-mydata-1', email: 'ana@faena.cl' };
    mocks.isOnline = true;
    mocks.apiAuthHeader.mockResolvedValue('Bearer test');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('(a) fetches GET /api/compliance/data-requests with Authorization: Bearer test and renders completed download link + rejection reason', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/compliance/consent') {
        return jsonResponse({ consents: { core_service: { granted: true } } });
      }
      if (url === '/api/compliance/data-requests') {
        return jsonResponse({
          requests: [
            {
              id: 'req-done-1',
              uid: 'u-mydata-1',
              type: 'portability',
              status: 'completed',
              requestedAt: '2026-12-19T10:00:00.000Z',
              exportedToUrl: 'https://storage.googleapis.com/praeventio-exports/export-1.json',
            },
            {
              id: 'req-rej-2',
              uid: 'u-mydata-1',
              type: 'erasure',
              status: 'rejected',
              requestedAt: '2026-12-18T10:00:00.000Z',
              rejectionReason: 'Retención legal vigente Ley 16.744',
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MyData />);

    await waitFor(() => {
      expect(screen.getByTestId('mydata-request-req-done-1')).toBeInTheDocument();
    });

    const requestsCall = fetchMock.mock.calls.find(
      ([u]) => u === '/api/compliance/data-requests',
    );
    expect(requestsCall).toBeDefined();
    expect((requestsCall![1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer test',
    );
    expect(requestsCall![1]?.signal).toBeInstanceOf(AbortSignal);

    const downloadLink = screen.getByTestId(
      'mydata-request-download-req-done-1',
    ) as HTMLAnchorElement;
    expect(downloadLink.href).toBe(
      'https://storage.googleapis.com/praeventio-exports/export-1.json',
    );
    expect(downloadLink.target).toBe('_blank');
    expect(downloadLink.rel).toContain('noopener');

    expect(screen.getByTestId('mydata-request-rejection-req-rej-2').textContent).toContain(
      'Retención legal vigente Ley 16.744',
    );
  });

  it('(b) POST /api/compliance/data-request prepends new request and deduplicates by id', async () => {
    const existingReq = {
      id: 'req-1',
      uid: 'u-mydata-1',
      type: 'access',
      status: 'pending',
      requestedAt: '2026-12-19T12:00:00.000Z',
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/compliance/consent') {
        return jsonResponse({ consents: {} });
      }
      if (url === '/api/compliance/data-requests') {
        return jsonResponse({ requests: [existingReq] });
      }
      if (url === '/api/compliance/data-request' && init?.method === 'POST') {
        // Server returns the same id as an existing item (idempotent/replay case).
        return jsonResponse({ request: existingReq });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MyData />);

    await waitFor(() => {
      expect(screen.getByTestId('mydata-request-req-1')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('mydata-right-access'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, i]) => u === '/api/compliance/data-request' && i?.method === 'POST',
        ),
      ).toBe(true);
    });

    // Must not duplicate req-1 in the rendered list.
    expect(screen.getAllByTestId('mydata-request-req-1')).toHaveLength(1);
  });

  it('(c) GET /api/compliance/data-requests 500 surfaces role="alert" error and does NOT show empty state', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/compliance/consent') {
        return jsonResponse({ consents: {} });
      }
      if (url === '/api/compliance/data-requests') {
        return jsonResponse({ error: 'internal_error' }, 500);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MyData />);

    await waitFor(() => {
      expect(screen.getByTestId('mydata-requests-error')).toBeInTheDocument();
    });
    expect(screen.getByTestId('mydata-requests-error')).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('mydata-requests-empty')).toBeNull();
  });

  it('(d) offline mode disables all 4 right buttons, shows offline notice, and makes 0 GET/POST requests', async () => {
    mocks.isOnline = false;
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({}));
    vi.stubGlobal('fetch', fetchMock);

    render(<MyData />);

    expect(screen.getByTestId('mydata-offline-notice')).toBeInTheDocument();
    expect(screen.getByTestId('mydata-right-access')).toBeDisabled();
    expect(screen.getByTestId('mydata-right-rectification')).toBeDisabled();
    expect(screen.getByTestId('mydata-right-portability')).toBeDisabled();
    expect(screen.getByTestId('mydata-right-erasure')).toBeDisabled();

    fireEvent.click(screen.getByTestId('mydata-right-access'));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

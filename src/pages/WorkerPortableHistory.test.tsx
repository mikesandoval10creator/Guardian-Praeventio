// @vitest-environment jsdom
//
// Praeventio Guard — Sprint 42 Fase F.18 page wrapper tests.
//
// Smoke tests for `<WorkerPortableHistory />`:
//   1. Empty state when no project is selected.
//   2. Loading state while the hook fetches.
//   3. Error state from the hook.
//   4. Render the bundle with all section headers.
//   5. RUT is `[REDACTED]` when consent.allowsPortableExport === false.
//   6. Export buttons are disabled when consent is off.
//   7. Saving consent calls the mutation with the correct payload.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { WorkerPortableHistory } from './WorkerPortableHistory';
import type { PortableHistoryBundle } from '../hooks/usePortableHistory';

const apiAuthHeadersMock = vi.fn<() => Promise<Record<string, string>>>();
vi.mock('../lib/apiAuth', () => ({
  apiAuthHeaders: () => apiAuthHeadersMock(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string | Record<string, unknown>) => {
      if (typeof fallback === 'string') return fallback;
      return _k;
    },
  }),
}));

let mockSelectedProject: { id: string; name: string } | null = null;
let mockIsOnline = true;
let mockUser: { uid: string; email: string | null; displayName: string | null } | null = null;
let mockIsAdmin = false;

type Resp = {
  data: { bundle: PortableHistoryBundle } | null;
  loading: boolean;
  error: Error | null;
  refetch: () => void;
};
let mockResp: Resp;

const updateConsentMock = vi.fn();
const exportMock = vi.fn();
const refetchMock = vi.fn();
const fetchMock = vi.fn();

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mockSelectedProject }),
}));
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: [] }),
}));
vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: mockUser, isAdmin: mockIsAdmin }),
}));
vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mockIsOnline,
}));
vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: () => ({ data: [] as never[] }),
}));
vi.mock('../hooks/usePortableHistory', () => ({
  useWorkerPortableHistory: () => mockResp,
  updatePortableConsent: (...args: unknown[]) => updateConsentMock(...args),
  exportPortableHistory: (...args: unknown[]) => exportMock(...args),
}));

function makeBundle(overrides: Partial<PortableHistoryBundle> = {}): PortableHistoryBundle {
  return {
    schemaVersion: '1.0.0',
    generatedAt: '2026-05-17T10:00:00.000Z',
    workerUid: 'w-1',
    consent: {
      allowsPortableExport: false,
      includesIncidents: false,
      updatedAt: '2026-05-10T00:00:00.000Z',
      updatedByUid: 'w-1',
    },
    identity: {
      fullName: '[REDACTED]',
      rut: '[REDACTED]',
      email: null,
    },
    trainings: [],
    eppDeliveries: [],
    aptitudes: [],
    criticalRoles: [],
    signatures: [],
    incidents: [],
    disclaimer: 'Praeventio nunca diagnostica.',
    ...overrides,
  };
}

beforeEach(() => {
  mockSelectedProject = null;
  mockIsOnline = true;
  mockUser = { uid: 'w-1', email: 'w@example.com', displayName: 'Worker Test' };
  mockIsAdmin = false;
  mockResp = {
    data: null,
    loading: false,
    error: null,
    refetch: refetchMock,
  };
  apiAuthHeadersMock.mockReset().mockResolvedValue({ Authorization: 'Bearer test-token' });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  updateConsentMock.mockReset();
  exportMock.mockReset();
  refetchMock.mockReset();
  updateConsentMock.mockResolvedValue({
    allowsPortableExport: true,
    includesIncidents: false,
    updatedAt: '2026-05-17T10:00:00.000Z',
    updatedByUid: 'w-1',
  });
  exportMock.mockResolvedValue({
    blob: new Blob(['{}'], { type: 'application/json' }),
    filename: 'portable-history-w-1.json',
    checksum: 'abc123def456',
  });
});

describe('<WorkerPortableHistory /> page wrapper (Sprint 42 F.18)', () => {
  it('renderiza el empty-state cuando no hay proyecto seleccionado', () => {
    mockSelectedProject = null;
    render(<WorkerPortableHistory />);
    expect(screen.getByTestId('portable-history-page-empty')).toBeInTheDocument();
    expect(screen.getByText(/selecciona un proyecto/i)).toBeInTheDocument();
  });

  it('renderiza loading mientras el hook trae datos', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: null,
      loading: true,
      error: null,
      refetch: refetchMock,
    };
    render(<WorkerPortableHistory />);
    expect(screen.getByTestId('portable-history-loading')).toBeInTheDocument();
  });

  it('renderiza error con el mensaje del hook', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: null,
      loading: false,
      error: new Error('Network down'),
      refetch: refetchMock,
    };
    render(<WorkerPortableHistory />);
    expect(screen.getByTestId('portable-history-error')).toBeInTheDocument();
    expect(screen.getByText(/conectar con el servidor/i)).toBeInTheDocument();
  });

  it('renderiza el bundle con todas las secciones (sin consent → RUT redactado)', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    const bundle = makeBundle();
    mockResp = {
      data: { bundle },
      loading: false,
      error: null,
      refetch: refetchMock,
    };
    render(<WorkerPortableHistory />);
    expect(screen.getByTestId('portable-history-page')).toBeInTheDocument();
    expect(screen.getByTestId('portable-history-privacy-banner')).toBeInTheDocument();
    expect(screen.getByTestId('portable-history-section-identity')).toBeInTheDocument();
    expect(screen.getByTestId('portable-history-section-trainings')).toBeInTheDocument();
    expect(screen.getByTestId('portable-history-section-epp')).toBeInTheDocument();
    expect(screen.getByTestId('portable-history-section-aptitudes')).toBeInTheDocument();
    expect(screen.getByTestId('portable-history-section-critical-roles')).toBeInTheDocument();
    expect(screen.getByTestId('portable-history-section-signatures')).toBeInTheDocument();
    // RUT redactado por default-consent=false.
    expect(screen.getByTestId('portable-history-identity-rut').textContent).toBe(
      '[REDACTED]',
    );
    expect(
      screen.getByTestId('portable-history-identity-redacted-note'),
    ).toBeInTheDocument();
    // Incidents section debe estar oculto cuando includesIncidents=false.
    expect(
      screen.queryByTestId('portable-history-section-incidents'),
    ).not.toBeInTheDocument();
  });

  it('bloquea los botones de export cuando allowsPortableExport=false', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    const bundle = makeBundle();
    mockResp = {
      data: { bundle },
      loading: false,
      error: null,
      refetch: refetchMock,
    };
    render(<WorkerPortableHistory />);
    const jsonBtn = screen.getByTestId(
      'portable-history-export-json',
    ) as HTMLButtonElement;
    const pdfBtn = screen.getByTestId(
      'portable-history-export-pdf',
    ) as HTMLButtonElement;
    expect(jsonBtn.disabled).toBe(true);
    expect(pdfBtn.disabled).toBe(true);
  });

  it('habilita identidad e incluye sección de incidentes cuando consent=true', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    const bundle = makeBundle({
      consent: {
        allowsPortableExport: true,
        includesIncidents: true,
        updatedAt: '2026-05-17T10:00:00.000Z',
        updatedByUid: 'w-1',
      },
      identity: {
        fullName: 'Juan Pérez',
        rut: '12345678-9',
        email: 'juan@ex.cl',
      },
      incidents: [
        { id: 'inc-1', occurredAt: '2025-12-01T08:00:00.000Z', severity: 'leve' },
      ],
    });
    mockResp = {
      data: { bundle },
      loading: false,
      error: null,
      refetch: refetchMock,
    };
    render(<WorkerPortableHistory />);
    expect(screen.getByTestId('portable-history-identity-rut').textContent).toBe(
      '12345678-9',
    );
    expect(screen.getByTestId('portable-history-identity-name').textContent).toBe(
      'Juan Pérez',
    );
    expect(screen.getByTestId('portable-history-section-incidents')).toBeInTheDocument();
    const jsonBtn = screen.getByTestId(
      'portable-history-export-json',
    ) as HTMLButtonElement;
    expect(jsonBtn.disabled).toBe(false);
  });

  it('hides consent toggles and save button when an admin views another worker', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockIsAdmin = true;
    mockUser = { uid: 'admin-1', email: 'admin@x.cl', displayName: 'Admin Test' };
    const bundle = makeBundle({
      consent: {
        allowsPortableExport: true,
        includesIncidents: false,
        updatedAt: '2026-05-17T10:00:00Z',
        updatedByUid: 'w-1',
      },
      identity: { fullName: 'Juan Pérez', rut: '12.345.678-9', email: 'juan@x.cl' },
    });
    mockResp = {
      data: { bundle },
      loading: false,
      error: null,
      refetch: refetchMock,
    };
    render(<WorkerPortableHistory />);
    expect(
      screen.queryByTestId('portable-history-consent'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('portable-history-consent-save'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('portable-history-consent-export'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('portable-history-personal-passport'),
    ).not.toBeInTheDocument();
  });

  it('guarda el consentimiento llamando updatePortableConsent con los flags correctos', async () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    const bundle = makeBundle();
    mockResp = {
      data: { bundle },
      loading: false,
      error: null,
      refetch: refetchMock,
    };
    render(<WorkerPortableHistory />);
    const exportToggle = screen.getByTestId(
      'portable-history-consent-export',
    ) as HTMLInputElement;
    const incidentsToggle = screen.getByTestId(
      'portable-history-consent-incidents',
    ) as HTMLInputElement;
    fireEvent.click(exportToggle);
    fireEvent.click(incidentsToggle);
    fireEvent.click(screen.getByTestId('portable-history-consent-save'));
    await waitFor(() => expect(updateConsentMock).toHaveBeenCalledTimes(1));
    expect(updateConsentMock).toHaveBeenCalledWith('p-1', 'w-1', {
      allowsPortableExport: true,
      includesIncidents: true,
    });
  });
});

describe('<WorkerPortableHistory /> — Pasaporte Personal (Ley 19.628)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('crea un enlace acotado vía POST /api/personal-passports/:id/shares y permite revocarlo', async () => {
    mockSelectedProject = { id: 'source-a', name: 'Faena Origen' };
    mockResp = {
      data: { bundle: makeBundle() },
      loading: false,
      error: null,
      refetch: refetchMock,
    };

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          shareId: 'pps_abc123',
          expiresAt: 1790000000000,
          shareUrl: 'https://praeventio.app/passport/share/w-1/pps_abc123#sec',
          secret: 'sec',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

    render(<WorkerPortableHistory />);

    expect(screen.getByTestId('portable-history-personal-passport')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('passport-recipient-input'), {
      target: { value: 'recipient-b' },
    });
    fireEvent.change(screen.getByTestId('passport-target-project-input'), {
      target: { value: 'future-b' },
    });
    fireEvent.click(screen.getByTestId('passport-field-shareableAptitudes'));
    fireEvent.click(screen.getByTestId('passport-share-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('passport-share-item-pps_abc123')).toBeInTheDocument();
    });

    const [createUrl, createInit] = fetchMock.mock.calls[0];
    expect(createUrl).toBe('/api/personal-passports/source-a/shares');
    expect(createInit.method).toBe('POST');
    expect(JSON.parse(createInit.body)).toEqual({
      recipientUid: 'recipient-b',
      targetProjectId: 'future-b',
      fields: ['roles', 'capabilities', 'certifications', 'trainings', 'shareableAptitudes'],
      ttlHours: 24,
    });
    expect(screen.getByTestId('passport-share-item-pps_abc123')).toHaveTextContent('Activo');

    fireEvent.click(screen.getByTestId('passport-revoke-pps_abc123'));

    await waitFor(() => {
      expect(screen.getByTestId('passport-share-item-pps_abc123')).toHaveTextContent('Revocado');
    });
    const [revokeUrl, revokeInit] = fetchMock.mock.calls[1];
    expect(revokeUrl).toBe('/api/personal-passports/source-a/shares/pps_abc123/revoke');
    expect(revokeInit.method).toBe('POST');
  });

  it('exporta pasaporte firmado vía GET /api/personal-passports/:id/export', async () => {
    mockSelectedProject = { id: 'source-a', name: 'Faena Origen' };
    mockResp = {
      data: { bundle: makeBundle() },
      loading: false,
      error: null,
      refetch: refetchMock,
    };

    const createObjectUrlSpy = vi.fn(() => 'blob:passport-url');
    const revokeObjectUrlSpy = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('URL', {
      createObjectURL: createObjectUrlSpy,
      revokeObjectURL: revokeObjectUrlSpy,
    });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'X-Passport-Checksum': 'deadbeef1234567890' }),
      blob: async () => new Blob(['{}'], { type: 'application/json' }),
    });

    render(<WorkerPortableHistory />);
    fireEvent.click(screen.getByTestId('passport-export-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('passport-status')).toHaveTextContent('deadbeef1234');
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/personal-passports/source-a/export',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('muestra error humanizado en español-CL cuando falla la creación del enlace', async () => {
    mockSelectedProject = { id: 'source-a', name: 'Faena Origen' };
    mockResp = {
      data: { bundle: makeBundle() },
      loading: false,
      error: null,
      refetch: refetchMock,
    };

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'forbidden' }),
    });

    render(<WorkerPortableHistory />);
    fireEvent.change(screen.getByTestId('passport-recipient-input'), {
      target: { value: 'recipient-b' },
    });
    fireEvent.change(screen.getByTestId('passport-target-project-input'), {
      target: { value: 'future-b' },
    });
    fireEvent.click(screen.getByTestId('passport-share-submit'));

    const errBox = await screen.findByTestId('passport-error');
    expect(errBox).toHaveTextContent(/No tienes permiso para realizar esta acción/i);
    expect(errBox.textContent).not.toContain('http_403');
  });
});

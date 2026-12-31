// @vitest-environment jsdom
//
// Praeventio Guard — D2 slice 2 + P0 [VIDA] dead emergency buttons fix + P28-03:
// SafeDriving incident report goes through the audited server endpoint,
// binds draft + Idempotency-Key per project, rotates key on edit, and avoids
// claiming "NO fue enviado" when a network response is lost.
//
// Hermetic: maps, contexts and auth are mocked. Pattern mirrors
// `OfflineInspection.test.tsx`.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { SafeDriving } from './SafeDriving';

const H = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-1',
    name: 'Faena Norte',
    country: 'CL',
    coordinates: { lat: -33.4489, lng: -70.6693 },
  } as { id: string; name: string; country: string; coordinates: { lat: number; lng: number } } | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string) => (typeof fallback === 'string' ? fallback : _k),
  }),
}));
vi.mock('framer-motion', () => ({
  motion: new Proxy({}, {
    get: () => (props: Record<string, unknown> & { children?: React.ReactNode }) => {
      const { children, ...rest } = props;
      const safe = Object.fromEntries(
        Object.entries(rest).filter(([k]) => !['initial', 'animate', 'exit', 'transition', 'whileHover', 'whileTap'].includes(k)),
      );
      return <div {...(safe as Record<string, unknown>)}>{children}</div>;
    },
  }),
}));
vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: false }),
  GoogleMap: () => null,
  Marker: () => null,
}));
vi.mock('../components/maps/mapConfig', () => ({ getMapLoaderConfig: () => ({}) }));
vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: H.selectedProject,
  }),
}));
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: [] }),
}));
vi.mock('../lib/apiAuth', () => ({ apiAuthHeader: vi.fn(async () => 'Bearer test-token') }));
vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const fetchMock = vi.fn();

beforeEach(() => {
  localStorage.clear();
  H.selectedProject = {
    id: 'proj-1',
    name: 'Faena Norte',
    country: 'CL',
    coordinates: { lat: -33.4489, lng: -70.6693 },
  };
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  // jsdom has no geolocation — the page degrades to 'Ubicación no disponible'.
  vi.stubGlobal('navigator', {
    ...navigator,
    geolocation: {
      getCurrentPosition: (_ok: PositionCallback, fail: PositionErrorCallback) =>
        fail({ code: 1, message: 'denied' } as GeolocationPositionError),
    },
  });
});

afterEach(() => {
  cleanup();
});

async function fillAndSubmit() {
  const view = render(<SafeDriving />);
  fireEvent.click(screen.getByText('Reportar Incidente'));
  fireEvent.click(screen.getByText('Accidente'));
  fireEvent.change(screen.getByPlaceholderText('Describa brevemente la situación...'), {
    target: { value: 'Volcamiento parcial en curva km 12' },
  });
  fireEvent.click(screen.getByText('Enviar Reporte'));
  return view;
}

describe('SafeDriving — incident report via audited endpoint', () => {
  it('POSTs to /api/sprint-k/:pid/driving/incidents with auth + idempotency headers', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, incident: { id: 'i1' }, nodeId: 'n1' }),
    });

    await fillAndSubmit();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/sprint-k/proj-1/driving/incidents');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer test-token');
    expect(headers['Idempotency-Key']).toMatch(/^drv-/);
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      type: 'Accidente',
      description: 'Volcamiento parcial en curva km 12',
      location: 'Ubicación no disponible (Permiso denegado o error)',
    });
    // Identity is NEVER client-supplied.
    expect(body.reportedByUid).toBeUndefined();

    // Success state: button flips to "Reportado", form cleared.
    await waitFor(() => expect(screen.getByText('Reportado')).toBeTruthy());
  });

  it('shows the es-CL error banner and keeps the form on an HTTP error', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'forbidden' }),
    });

    await fillAndSubmit();

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toContain('No pudimos registrar el reporte');
    // No silent drop — the description survives for a retry.
    expect(
      (screen.getByPlaceholderText('Describa brevemente la situación...') as HTMLTextAreaElement).value,
    ).toBe('Volcamiento parcial en curva km 12');
    expect(screen.getByText('Enviar Reporte')).toBeTruthy();
  });

  it('shows an honest unconfirmed banner (never "NO fue enviado") and keeps the form on a network failure', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await fillAndSubmit();

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    const alertText = screen.getByRole('alert').textContent ?? '';
    expect(alertText).toContain('No se pudo confirmar');
    expect(alertText).not.toMatch(/NO fue enviado/i);
    expect(
      (screen.getByPlaceholderText('Describa brevemente la situación...') as HTMLTextAreaElement).value,
    ).toBe('Volcamiento parcial en curva km 12');
  });
});

describe('SafeDriving — P28-03 project isolation, key rotation & durable draft', () => {
  it('clears form, resets reported state, and rotates Idempotency-Key when switching from project A to B', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, incident: { id: 'i1' }, nodeId: 'n1' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, incident: { id: 'i2' }, nodeId: 'n2' }),
      });

    const view = await fillAndSubmit();
    await waitFor(() => expect(screen.getByText('Reportado')).toBeTruthy());

    // Switch to project B: `reported` must reset so B is not blocked and draft is empty.
    H.selectedProject = {
      id: 'proj-2',
      name: 'Faena Sur',
      country: 'CL',
      coordinates: { lat: -36.8, lng: -73.0 },
    };
    view.rerender(<SafeDriving />);

    expect(screen.queryByText('Reportado')).toBeNull();
    expect(
      (screen.getByPlaceholderText('Describa brevemente la situación...') as HTMLTextAreaElement).value,
    ).toBe('');

    // Submitting a new report in project B uses proj-2 URL and a fresh key.
    fireEvent.click(screen.getByText('Falla Mecánica'));
    fireEvent.change(screen.getByPlaceholderText('Describa brevemente la situación...'), {
      target: { value: 'Fuga hidráulica en rampa' },
    });
    fireEvent.click(screen.getByText('Enviar Reporte'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe('/api/sprint-k/proj-2/driving/incidents');
    const firstKey = ((fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];
    const secondKey = ((fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];
    expect(secondKey).toMatch(/^drv-/);
    expect(secondKey).not.toBe(firstKey);
  });

  it('reuses the same Idempotency-Key when retrying without editing, and rotates it when description is edited', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, incident: { id: 'i3' }, nodeId: 'n3' }),
      });

    await fillAndSubmit();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());

    // Retry WITHOUT editing → MUST reuse exact same Idempotency-Key.
    fireEvent.click(screen.getByText('Enviar Reporte'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const key1 = ((fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];
    const key2 = ((fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];
    expect(key2).toBe(key1);

    // Edit description after error → MUST rotate Idempotency-Key to avoid 422 fingerprint mismatch.
    fireEvent.change(screen.getByPlaceholderText('Describa brevemente la situación...'), {
      target: { value: 'Volcamiento parcial en curva km 12 — sin lesionados' },
    });
    fireEvent.click(screen.getByText('Enviar Reporte'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    const key3 = ((fetchMock.mock.calls[2][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];
    expect(key3).toMatch(/^drv-/);
    expect(key3).not.toBe(key1);
  });

  it('persists draft per project across remount in localStorage and clears it after 201', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const view = await fillAndSubmit();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const originalKey = ((fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];

    view.unmount();

    // Remount on same project → draft + key restored.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, incident: { id: 'i4' }, nodeId: 'n4' }),
    });
    render(<SafeDriving />);
    fireEvent.click(screen.getByText('Reportar Incidente'));
    expect(
      (screen.getByPlaceholderText('Describa brevemente la situación...') as HTMLTextAreaElement).value,
    ).toBe('Volcamiento parcial en curva km 12');

    fireEvent.click(screen.getByText('Enviar Reporte'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const restoredKey = ((fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];
    expect(restoredKey).toBe(originalKey);
    await waitFor(() => expect(screen.getByText('Reportado')).toBeTruthy());
    expect(localStorage.getItem('praeventio:safeDriving:draft:proj-1')).toBeNull();
  });
});

describe('SafeDriving — P0 emergency buttons wired', () => {
  it('Adjuntar Foto triggers hidden file input and renders local preview without crashing', () => {
    const createObjUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-photo');
    const revokeObjUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    try {
      render(<SafeDriving />);
      fireEvent.click(screen.getByText('Reportar Incidente'));

      const fileInput = screen.getByTestId('safe-driving-photo-input') as HTMLInputElement;
      expect(fileInput.type).toBe('file');
      expect(fileInput.accept).toBe('image/*');

      const clickSpy = vi.spyOn(fileInput, 'click');
      fireEvent.click(screen.getByRole('button', { name: /Adjuntar Foto/i }));
      expect(clickSpy).toHaveBeenCalledTimes(1);

      const file = new File(['fake-image-bytes'], 'choque-km12.jpg', { type: 'image/jpeg' });
      fireEvent.change(fileInput, { target: { files: [file] } });

      const preview = screen.getByTestId('safe-driving-photo-preview');
      expect(preview).toBeTruthy();
      expect(preview.textContent).toContain('choque-km12.jpg');

      // Removing the photo clears the preview cleanly.
      fireEvent.click(screen.getByRole('button', { name: /Quitar/i }));
      expect(screen.queryByTestId('safe-driving-photo-preview')).toBeNull();
    } finally {
      createObjUrl.mockRestore();
      revokeObjUrl.mockRestore();
    }
  });

  it('Llamar a Central de Emergencias mounts geo-aware EmergencyAuthorityCallPanel with >= 3 tel: links', () => {
    render(<SafeDriving />);
    fireEvent.click(screen.getByText('Reportar Incidente'));

    expect(screen.queryByTestId('emergency-authority-panel')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Llamar a Central de Emergencias/i }));

    const panel = screen.getByTestId('emergency-authority-panel');
    expect(panel).toBeTruthy();
    expect(panel.textContent).toContain('Chile');
    const telLinks = panel.querySelectorAll('a[href^="tel:"]');
    expect(telLinks.length).toBeGreaterThanOrEqual(3);
    expect(panel.querySelector('a[href="tel:131"]')).not.toBeNull();
  });
});

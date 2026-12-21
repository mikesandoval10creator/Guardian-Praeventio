// @vitest-environment jsdom
//
// P130-02 tests for `<CoastalEmergencyMap />`:
//   1. Sends `Idempotency-Key` (never `X-Idempotency-Key`) with `tsunami-...`
//      reused across retries of the same alert.
//   2. Rotates the key when a new alert is triggered after cancelling.
//   3. Cancelling while in-flight aborts the fetch (`signal.aborted === true`)
//      and shows an honest notice even if the deferred fetch later resolves.
//   4. Cancelling after a confirmed send keeps `notifiedCount` and states
//      "Aviso ya enviado" (never claims cancellation/retraction).
//   5. Two rapid triggers send only ONE in-flight fetch.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { CoastalEmergencyMap } from './CoastalEmergencyMap';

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
        Object.entries(rest).filter(
          ([k]) => !['initial', 'animate', 'exit', 'transition', 'whileHover', 'whileTap'].includes(k),
        ),
      );
      return <div {...(safe as Record<string, unknown>)}>{children}</div>;
    },
  }),
}));

vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: false }),
  GoogleMap: () => null,
  Marker: () => null,
  Polyline: () => null,
  Polygon: () => null,
}));

vi.mock('../components/maps/mapConfig', () => ({ getMapLoaderConfig: () => ({}) }));

vi.mock('../services/external/index.js', () => ({
  eonetAdapter: { fetchEvents: vi.fn(async () => []) },
  bboxFromCenter: () => ({ north: 0, south: 0, east: 0, west: 0 }),
  buildCalmRecommendation: () => ({ body: '' }),
  eonetCategoryGlyph: () => '🌊',
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: { id: 'proj-coast-1', name: 'Puerto Valpo' } }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: { uid: 'u-coast-1' } }),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: vi.fn(async () => 'Bearer test-token'),
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('<CoastalEmergencyMap /> — P130-02 cancel & idempotency', () => {
  it('sends Idempotency-Key (never X-Idempotency-Key) and reuses the exact same key on retry of the same alert', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ notified: 3 }),
      });

    render(<CoastalEmergencyMap />);
    fireEvent.click(screen.getByText('Simular Alerta Tsunami'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('coastal-tsunami-retry')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('coastal-tsunami-retry'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const firstHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    const secondHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;

    expect(firstHeaders['X-Idempotency-Key']).toBeUndefined();
    expect(secondHeaders['X-Idempotency-Key']).toBeUndefined();
    expect(firstHeaders['Idempotency-Key']).toMatch(/^tsunami-proj-coast-1-/);
    expect(secondHeaders['Idempotency-Key']).toBe(firstHeaders['Idempotency-Key']);
  });

  it('rotates Idempotency-Key when a new alert is launched after cancelling', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ notified: 2 }),
      });

    render(<CoastalEmergencyMap />);
    fireEvent.click(screen.getByText('Simular Alerta Tsunami'));
    await waitFor(() => expect(screen.getByTestId('coastal-tsunami-retry')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Cancelar Alerta'));
    fireEvent.click(screen.getByText('Simular Alerta Tsunami'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const firstKey = ((fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];
    const secondKey = ((fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>)['Idempotency-Key'];
    expect(firstKey).toMatch(/^tsunami-proj-coast-1-/);
    expect(secondKey).toMatch(/^tsunami-proj-coast-1-/);
    expect(secondKey).not.toBe(firstKey);
  });

  it('aborts the in-flight fetch on Cancel and does not claim sent if the deferred fetch resolves afterwards', async () => {
    let resolveFetch!: (val: unknown) => void;
    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    });

    render(<CoastalEmergencyMap />);
    fireEvent.click(screen.getByText('Simular Alerta Tsunami'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    fireEvent.click(screen.getByText('Cancelar Alerta'));
    expect(capturedSignal?.aborted).toBe(true);

    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.textContent).toMatch(/si el envío ya había salido, la brigada igual recibió el aviso/i);
    expect(statusBox.textContent).not.toMatch(/Brigada notificada/i);

    // Resolving the aborted fetch late must NOT flip the banner to "Brigada notificada".
    await act(async () => {
      resolveFetch({ ok: true, json: async () => ({ notified: 4 }) });
    });
    expect(screen.getByTestId('coastal-tsunami-status').textContent).not.toMatch(/Brigada notificada/i);
    expect(screen.getByTestId('coastal-tsunami-status').textContent).toMatch(/Cancelada en esta pantalla/i);
  });

  it('preserves notifiedCount and displays "Aviso ya enviado" when cancelled after a confirmed send', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ notified: 5 }),
    });

    render(<CoastalEmergencyMap />);
    fireEvent.click(screen.getByText('Simular Alerta Tsunami'));

    await waitFor(() => {
      expect(screen.getByTestId('coastal-tsunami-status').textContent).toContain('Brigada notificada (5 supervisores)');
    });

    fireEvent.click(screen.getByText('Cancelar Alerta'));

    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.textContent).toContain('Aviso ya enviado');
    expect(statusBox.textContent).toContain('5 supervisores');
    expect(statusBox.textContent).not.toMatch(/Cancelada en esta pantalla/i);
  });

  it('guards against double triggers while a request is already in flight', async () => {
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));

    render(<CoastalEmergencyMap />);
    // Same-tick double dispatch on the SAME node: reusing the old text query
    // after the first click would target the "Cancelar Alerta" button that
    // replaced it (which aborts the in-flight fetch — a different scenario,
    // covered by the cancel test above).
    const triggerBtn = screen.getByText('Simular Alerta Tsunami').closest('button') as HTMLButtonElement;
    act(() => {
      triggerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      triggerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 60));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
